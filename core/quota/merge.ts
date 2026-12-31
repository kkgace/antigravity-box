/**
 * 配额规范化 — 分组 / 模型多端点合并与 carryover。
 *
 * 拆分自原 `core/quota.ts`（按职责拆分，详见 core/quota.ts 顶部门面说明）。
 * 纯 helper（无 I/O、无网络）。
 *
 * 端点合并按优先级（production > daily > sandbox），高优先级有效值不被低优先级覆盖，
 * 低优先级只补缺项。carryover 按语义 family+window 匹配，fresh 覆盖；旧值单独带
 * observedAt/stale，不冒充新采样。
 */

import { extractGroupMemberLabels, isOrchestratorMetaModel, normalizeGroupMemberKey, windowRank } from './normalize.js';
import type { Family, NormalizedBucket, NormalizedGroup, NormalizedModel, StaleGroup } from './types.js';

/**
 * 多端点分组合并（输入按优先级从高到低）。键 = family + window（当 family === 'other' 时按 display_name 区分独立组）；
 * 高优先级有效值不被覆盖，低优先级只补缺项。
 */
export function mergeGroupSets(groupSets: NormalizedGroup[][]): NormalizedGroup[] {
  interface BucketAcc { bucket: NormalizedBucket; priority: number }
  const bucketAccByGroup = new Map<string, Map<string, BucketAcc>>();
  const groupMeta = new Map<string, { groupId?: string; family: Family; name: string; description?: string; priority: number; observedAt: number | null }>();
  const groupOrder: string[] = [];
  groupSets.forEach((groups, priority) => {
    for (const group of groups) {
      const groupKey = group.family === 'other'
        ? `other:${(group.display_name || group.group_id || 'other').toLowerCase()}`
        : group.family;
      if (!groupOrder.includes(groupKey)) groupOrder.push(groupKey);
      const current = groupMeta.get(groupKey);
      if (!current || priority < current.priority) {
        groupMeta.set(groupKey, { groupId: group.group_id, family: group.family, name: group.display_name, description: group.description, priority, observedAt: group.observed_at });
      } else {
        if (!current.description && group.description) current.description = group.description;
        if (!current.groupId && group.group_id) current.groupId = group.group_id;
      }
      let groupBuckets = bucketAccByGroup.get(groupKey);
      if (!groupBuckets) {
        groupBuckets = new Map<string, BucketAcc>();
        bucketAccByGroup.set(groupKey, groupBuckets);
      }
      for (const bucket of group.buckets) {
        const bucketSubKey = bucket.window !== 'unspecified'
          ? `win:${bucket.window}`
          : `id:${bucket.bucket_id || 'unspecified'}`;
        const existing = groupBuckets.get(bucketSubKey);
        const usable = bucket.disabled !== true && (bucket.remaining_fraction_known || bucket.reset_time !== null);
        if (!existing) {
          groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority });
          continue;
        }
        // 高优先级优先（input index 0 > 1 > 2）；同优先级取更小/更保守的已知值；低优先级绝不覆盖已 known 的高优先级值。
        if (priority < existing.priority) {
          if (usable) groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority });
          continue;
        }
        if (priority > existing.priority) {
          if ((existing.bucket.disabled === true || !existing.bucket.remaining_fraction_known) && usable) {
            groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority });
          }
          continue;
        }
        if (existing.bucket.disabled !== true && existing.bucket.remaining_fraction_known && !usable) continue;
        if ((existing.bucket.disabled === true || !existing.bucket.remaining_fraction_known) && usable) {
          groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority: existing.priority });
          continue;
        }
        if (
          existing.bucket.disabled !== true &&
          bucket.disabled !== true &&
          existing.bucket.remaining_fraction_known &&
          bucket.remaining_fraction_known &&
          bucket.remaining_fraction !== null &&
          existing.bucket.remaining_fraction !== null &&
          bucket.remaining_fraction < existing.bucket.remaining_fraction
        ) {
          groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority: existing.priority });
        }
      }
    }
  });
  const result: NormalizedGroup[] = [];
  for (const groupKey of groupOrder) {
    const meta = groupMeta.get(groupKey);
    const buckets: NormalizedBucket[] = Array.from(
      bucketAccByGroup.get(groupKey)?.values() ?? [],
      entry => entry.bucket
    );
    if (buckets.length === 0 && !meta) continue;
    buckets.sort((a, b) => windowRank(a.window) - windowRank(b.window) || a.bucket_id.localeCompare(b.bucket_id));
    const observedAt = meta?.observedAt ?? buckets[0]?.observed_at ?? null;
    const source = buckets[0]?.source ?? 'cloud';
    result.push({
      ...(meta?.groupId ? { group_id: meta.groupId } : {}),
      display_name: meta?.name ?? groupKey,
      description: meta?.description,
      family: meta?.family ?? 'other',
      observed_at: observedAt,
      buckets,
      stale: false,
      source,
    });
  }
  return result;
}

function isGroupAbsorbedByFreshDescriptions(oldGroup: NormalizedGroup, freshGroups: NormalizedGroup[]): boolean {
  const candidates = new Set<string>();
  for (const raw of [oldGroup.display_name, oldGroup.group_id, oldGroup.family === 'argon' ? 'gemini-4-argon' : oldGroup.family === 'carbon' ? 'gemini-4-carbon' : '']) {
    if (!raw) continue;
    const norm = normalizeGroupMemberKey(raw);
    if (norm) candidates.add(norm);
  }
  if (candidates.size === 0) return false;
  for (const fg of freshGroups) {
    for (const label of extractGroupMemberLabels(fg.description)) {
      const normLabel = normalizeGroupMemberKey(label);
      if (normLabel && candidates.has(normLabel)) return true;
    }
  }
  return false;
}

/**
 * 语义 carryover：fresh 覆盖 previous 中同 family+window；previous 独有核心组（gemini/claude）及其桶以 stale 追加。
 * 当 freshGroups 已返回权威核心组（或新组 description 已吸收该模型）时，不再永久 carryover 已撤销/合并的非核心独立组。
 */
export function mergeGroupsWithPrevious(
  freshGroups: NormalizedGroup[],
  previousGroups: NormalizedGroup[],
  nowMs: number,
): { groups: NormalizedGroup[]; staleGroups: StaleGroup[] } {
  const result = freshGroups.map(group => ({
    ...group,
    buckets: group.buckets.map(bucket => ({ ...bucket, stale: false })),
  }));
  const staleGroups: StaleGroup[] = [];
  const hasFreshCoreGroups = freshGroups.some(g => g.family === 'gemini' || g.family === 'claude');
  for (const oldGroup of previousGroups) {
    const target = result.find(group =>
      group.family === oldGroup.family &&
      (group.family !== 'other'
        || (Boolean(group.group_id && oldGroup.group_id) && group.group_id === oldGroup.group_id)
        || group.display_name.toLowerCase() === oldGroup.display_name.toLowerCase())
    );
    if (!target) {
      if (isOrchestratorMetaModel(oldGroup.group_id, oldGroup.display_name)) continue;
      const isCoreGroup = oldGroup.family === 'gemini' || oldGroup.family === 'claude';
      if (!isCoreGroup && (hasFreshCoreGroups || isGroupAbsorbedByFreshDescriptions(oldGroup, freshGroups))) {
        continue;
      }
      staleGroups.push({ name: oldGroup.display_name, observed_at: oldGroup.observed_at ?? nowMs / 1000 });
      result.push({ ...oldGroup, stale: true, source: 'carried',
        buckets: oldGroup.buckets.map(bucket => ({ ...bucket, stale: true, source: 'carried' as const })) });
      continue;
    }
    for (const oldBucket of oldGroup.buckets) {
      if (oldBucket.disabled === true) continue;
      const exists = target.buckets.some(bucket => bucket.window === oldBucket.window && bucket.bucket_id === oldBucket.bucket_id)
        || target.buckets.some(bucket => bucket.window === oldBucket.window && bucket.window !== 'unspecified');
      if (exists) continue;
      const observedAt = oldBucket.observed_at ?? oldGroup.observed_at ?? Math.floor(nowMs / 1000);
      target.buckets.push({ ...oldBucket, stale: true, source: 'carried', observed_at: observedAt });
      staleGroups.push({ name: `${oldGroup.display_name} · ${oldBucket.bucket_id || oldBucket.window}`.trim(), observed_at: observedAt });
    }
  }
  for (const group of result) {
    group.buckets.sort((a, b) => windowRank(a.window) - windowRank(b.window) || a.bucket_id.localeCompare(b.bucket_id));
  }
  return { groups: result, staleGroups };
}

// ---------------------------------------------------------------------------
// 模型合并 / carryover
// ---------------------------------------------------------------------------

export function mergeModelCatalogues(catalogues: NormalizedModel[][]): NormalizedModel[] {
  const byId = new Map<string, { model: NormalizedModel; priority: number }>();
  const order: string[] = [];
  catalogues.forEach((models, priority) => {
    for (const model of models) {
      const key = (model.model_id || model.name).toLowerCase();
      if (!key) continue;
      const existing = byId.get(key);
      if (!existing) {
        byId.set(key, { model: { ...model }, priority });
        order.push(key);
        continue;
      }
      // 高优先级元数据优先，缺项用低优先级补；own quota 已知值优先。
      const merged = existing.model;
      if (!merged.display_name && model.display_name) merged.display_name = model.display_name;
      if (merged.disabled === null && model.disabled !== null) merged.disabled = model.disabled;
      if (!merged.model_or_alias && model.model_or_alias) merged.model_or_alias = model.model_or_alias;
      if (!merged.quota_bucket_name && model.quota_bucket_name) merged.quota_bucket_name = model.quota_bucket_name;
      if (!merged.model_provider && model.model_provider) merged.model_provider = model.model_provider;
      if (model.is_internal === true) merged.is_internal = true;
      if (model.deprecated === true) merged.deprecated = true;
      if (model.non_chat_specialized === true) merged.non_chat_specialized = true;
      if (merged.in_model_selector === undefined && model.in_model_selector !== undefined) merged.in_model_selector = model.in_model_selector;
      if (merged.max_tokens === undefined && model.max_tokens !== undefined) merged.max_tokens = model.max_tokens;
      if (merged.max_output_tokens === undefined && model.max_output_tokens !== undefined) merged.max_output_tokens = model.max_output_tokens;
      if (!merged.own_percentage_known && model.own_percentage_known) {
        merged.own_percentage = model.own_percentage;
        merged.own_percentage_known = true;
        merged.own_reset_time = model.own_reset_time;
        merged.own_observed_at = model.own_observed_at;
      }
      if (priority < existing.priority) existing.priority = priority;
    }
  });
  return order.map(key => byId.get(key)!.model);
}

export function mergeModelsWithPrevious(
  freshModels: NormalizedModel[],
  previousModels: NormalizedModel[],
): { models: NormalizedModel[]; carriedCount: number } {
  const result = freshModels.map(model => ({ ...model, stale: false }));
  // 本轮返回了有效模型目录时以 freshModels 为权威目录，不再把已下线/改名的历史模型永久 carryover。
  if (result.length > 0) {
    return { models: result, carriedCount: 0 };
  }
  const seen = new Set<string>();
  let carriedCount = 0;
  for (const old of previousModels) {
    if (
      old.is_internal === true
      || old.deprecated === true
      || old.non_chat_specialized === true
      || isOrchestratorMetaModel(old.model_id || old.name, old.display_name)
    ) {
      continue;
    }
    const key = (old.model_id || old.name).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({
      ...old,
      quota_source: 'carried',
      stale: true,
      own_stale: true,
      percentage: 0,
      percentage_known: false,
      effective_percentage: null,
      effective_known: false,
      reset_time: '',
      own_observed_at: old.own_observed_at ?? null,
    });
    carriedCount++;
  }
  return { models: result, carriedCount };
}
