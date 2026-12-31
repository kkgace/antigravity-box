/**
 * 配额规范化 — family 窗口提取 / 融合 / 写回模型（effective 字段计算）。
 *
 * 拆分自原 `core/quota.ts`（按职责拆分，详见 core/quota.ts 顶部门面说明）。
 * 纯 helper（无 I/O、无网络）。
 */

import { classifyFamily, formatCountdown, windowRank } from './normalize.js';
import type {
  FamilyWindows,
  GroupWindowEntry,
  NormalizedGroup,
  NormalizedModel,
  WindowStatus,
} from './types.js';

/** Model quota is independent of family periods; never infer a 5h window from its reset time. */
export function familyModelQuotaFromModels(models: NormalizedModel[]): Record<'gemini' | 'claude', WindowStatus | null> {
  const result: Record<'gemini' | 'claude', WindowStatus | null> = { gemini: null, claude: null };
  for (const family of ['gemini', 'claude'] as const) {
    const eligible = models.filter(model => model.family === family
      && model.disabled !== true
      && model.is_internal !== true
      && model.deprecated !== true
      && model.non_chat_specialized !== true
      && !(model.quota_bucket_name && classifyFamily({ groupName: model.quota_bucket_name, bucketId: model.quota_bucket_name }) === 'other')
      && model.own_percentage_known && model.own_percentage !== null
      && Number.isFinite(model.own_percentage) && model.own_percentage >= 0 && model.own_percentage <= 100);
    const fresh = eligible.filter(model => !model.own_stale);
    const pool = fresh.length ? fresh : eligible;
    const chosen = [...pool].sort((left, right) => left.own_percentage! - right.own_percentage!
      || (Date.parse(left.own_reset_time ?? '') || Infinity) - (Date.parse(right.own_reset_time ?? '') || Infinity)
      || left.name.localeCompare(right.name))[0];
    if (chosen) result[family] = {
      remaining: chosen.own_percentage! / 100, known: true, stale: chosen.own_stale,
      resetTime: chosen.own_reset_time, observedAt: chosen.own_observed_at, source: chosen.quota_source,
    };
  }
  return result;
}

export function resolveQuotaStaleSeconds(quotaRefreshMinutes?: number | null): number {
  const mins = typeof quotaRefreshMinutes === 'number' && Number.isFinite(quotaRefreshMinutes) ? Math.floor(quotaRefreshMinutes) : 0;
  return mins > 15 ? mins * 60 + 120 : 900;
}

export function isGroupAllDisabled(group: NormalizedGroup): boolean {
  return group.buckets.length > 0 && group.buckets.every(bucket => bucket.disabled === true);
}

/**
 * 从一个或多个官方 QuotaSummaryGroup 中提取全部非禁用窗口（保留 5h / daily / weekly / unspecified 及 resetTime）。
 */
export function extractGroupWindows(
  groupOrGroups: NormalizedGroup | NormalizedGroup[],
  nowMs: number,
  staleAfterSeconds: number = 900,
): GroupWindowEntry[] {
  const threshold = Number.isFinite(staleAfterSeconds) && staleAfterSeconds > 0 ? staleAfterSeconds : 900;
  const groups = Array.isArray(groupOrGroups) ? groupOrGroups : [groupOrGroups];
  const activeBuckets = groups
    .flatMap(group => group.buckets)
    .filter(bucket => bucket.disabled !== true)
    .map(bucket => ({
      ...bucket,
      stale: bucket.stale
        || (bucket.observed_at !== null && nowMs / 1000 - bucket.observed_at > threshold)
        || (bucket.reset_time !== null && Date.parse(bucket.reset_time) <= nowMs),
    }));

  const collapseBucketPool = (candidates: typeof activeBuckets): WindowStatus => {
    const fresh = candidates.filter(bucket => !bucket.stale && bucket.remaining_fraction_known);
    const pool = fresh.length > 0 ? fresh : candidates.filter(bucket => bucket.remaining_fraction_known);
    if (pool.length === 0) {
      const any = candidates[0]!;
      return {
        remaining: null,
        known: false,
        stale: candidates.every(bucket => bucket.stale),
        resetTime: any.reset_time,
        observedAt: any.observed_at,
        source: any.source,
      };
    }
    const chosen = pool.reduce((left, right) => (left.remaining_fraction! <= right.remaining_fraction! ? left : right));
    return {
      remaining: chosen.remaining_fraction,
      known: true,
      stale: chosen.stale,
      resetTime: chosen.reset_time,
      observedAt: chosen.observed_at,
      source: chosen.source,
    };
  };

  const entries: GroupWindowEntry[] = [];
  for (const period of ['5h', 'daily', 'weekly'] as const) {
    const candidates = activeBuckets.filter(bucket => bucket.window === period);
    if (candidates.length === 0) continue;
    entries.push({ id: period, period, status: collapseBucketPool(candidates) });
  }

  const unspecByKey = new Map<string, typeof activeBuckets>();
  for (const bucket of activeBuckets) {
    if (bucket.window !== 'unspecified') continue;
    const key = bucket.bucket_id || 'model';
    const existing = unspecByKey.get(key);
    if (existing) existing.push(bucket);
    else unspecByKey.set(key, [bucket]);
  }
  for (const [key, candidates] of unspecByKey.entries()) {
    entries.push({ id: key, period: 'unspecified', status: collapseBucketPool(candidates) });
  }

  entries.sort((a, b) => windowRank(a.period) - windowRank(b.period) || a.id.localeCompare(b.id));
  return entries;
}

export function familyWindowsFromGroups(
  groups: NormalizedGroup[],
  nowMs: number,
  staleAfterSeconds: number = 900,
): FamilyWindows {
  const threshold = Number.isFinite(staleAfterSeconds) && staleAfterSeconds > 0 ? staleAfterSeconds : 900;
  const windows: FamilyWindows = {
    gemini: { fiveHour: null, weekly: null },
    claude: { fiveHour: null, weekly: null },
    argon: { fiveHour: null, weekly: null },
    carbon: { fiveHour: null, weekly: null },
  };
  for (const family of ['gemini', 'claude', 'argon', 'carbon'] as const) {
    for (const window of ['5h', 'daily', 'weekly'] as const) {
      const candidates = groups
        .filter(group => group.family === family)
        .flatMap(group => group.buckets.filter(bucket => bucket.disabled !== true && bucket.window === window))
        .map(bucket => ({ ...bucket, stale: bucket.stale ||
          (bucket.observed_at !== null && nowMs / 1000 - bucket.observed_at > threshold) ||
          (bucket.reset_time !== null && Date.parse(bucket.reset_time) <= nowMs) }));
      if (candidates.length === 0) continue;
      // 新鲜优先；同 window 多桶取更保守（remaining 更小）的已知值。
      const fresh = candidates.filter(bucket => !bucket.stale && bucket.remaining_fraction_known);
      const pool = fresh.length > 0 ? fresh : candidates.filter(bucket => bucket.remaining_fraction_known);
      const targetKey = window === '5h' ? 'fiveHour' : window === 'daily' ? 'daily' : 'weekly';
      if (pool.length === 0) {
        const any = candidates[0]!;
        windows[family][targetKey] = {
          remaining: null,
          known: false,
          stale: candidates.every(bucket => bucket.stale),
          resetTime: any.reset_time,
          observedAt: any.observed_at,
          source: any.source,
        };
        continue;
      }
      const chosen = pool.reduce((left, right) => (left.remaining_fraction! <= right.remaining_fraction! ? left : right));
      windows[family][targetKey] = {
        remaining: chosen.remaining_fraction,
        known: true,
        stale: chosen.stale,
        resetTime: chosen.reset_time,
        observedAt: chosen.observed_at,
        source: chosen.source,
      };
    }
  }
  return windows;
}

function mergeWindowStatus(left: WindowStatus | null, right: WindowStatus | null): WindowStatus | null {
  if (!left) return right;
  if (!right) return left;
  if (left.stale !== right.stale) return left.stale ? right : left;
  if (left.known && !right.known) return left;
  if (!left.known && right.known) return right;
  if (left.known && right.known) {
    return left.remaining !== null && right.remaining !== null && right.remaining < left.remaining ? right : left;
  }
  return left;
}

export function mergeWindowStatuses(...statuses: (WindowStatus | null)[]): WindowStatus | null {
  return statuses.reduce<WindowStatus | null>((acc, item) => mergeWindowStatus(acc, item), null);
}

/** 把 family 窗口写入模型：effective = min(own known fresh, family 已知 fresh 窗口)；legacy 字段=effective。 */
export function applyFamilyWindows(models: NormalizedModel[], windows: FamilyWindows): NormalizedModel[] {
  return models.map(model => {
    const hasNonCoreExplicitBucket = Boolean(
      model.quota_bucket_name
      && classifyFamily({ groupName: model.quota_bucket_name, bucketId: model.quota_bucket_name }) === 'other'
    );
    const family = model.family === 'other' || hasNonCoreExplicitBucket ? null : model.family;
    const familyWindowSet = family ? windows[family] : null;
    const family5h = familyWindowSet ? familyWindowSet.fiveHour : null;
    const familyDaily = familyWindowSet?.daily ?? null;
    const familyWeekly = familyWindowSet ? familyWindowSet.weekly : null;
    const freshWindows = [family5h, familyDaily, familyWeekly].filter((status): status is WindowStatus => !!status && status.known && !status.stale);
    const usable: number[] = [];
    if (!model.disabled && model.own_percentage_known && !model.own_stale && model.own_percentage !== null) usable.push(model.own_percentage / 100);
    if (!model.disabled) for (const status of freshWindows) if (status.remaining !== null) usable.push(status.remaining);
    const effective = usable.length > 0 ? Math.min(...usable) : null;
    let limitingReset: string | null = null;
    let limitingBucket: string | undefined;
    if (effective !== null) {
      if (model.own_percentage_known && !model.own_stale && model.own_percentage !== null && Math.abs(model.own_percentage / 100 - effective) < 1e-9) {
        limitingReset = model.own_reset_time;
        limitingBucket = model.model_id;
      }
      const windowOrder: [WindowStatus | null, string][] = [[family5h, '5h'], [familyDaily, 'daily'], [familyWeekly, 'weekly']];
      for (const [status, name] of windowOrder) {
        if (status?.known && !status.stale && status.remaining !== null && Math.abs(status.remaining - effective) < 1e-9) {
          limitingReset = limitingReset ?? status.resetTime;
          const familyGroup = `${model.family}-${name}`;
          limitingBucket = limitingBucket ?? familyGroup;
        }
      }
    }
    return {
      ...model,
      family_5h: family5h,
      family_weekly: familyWeekly,
      effective_percentage: effective === null ? null : Math.round(effective * 100),
      effective_known: effective !== null,
      percentage: effective === null ? 0 : Math.round(effective * 100),
      percentage_known: effective !== null,
      reset_time: effective === null ? '' : (limitingReset ?? ''),
      quota_bucket_id: effective === null ? model.model_id : (limitingBucket ?? model.model_id),
    };
  });
}

/** 从规范化分组重新计算 legacy 字段（供 overview 使用）。 */
export function legacyFromFamilyWindows(familyWindows: FamilyWindows, nowMs: number = Date.now()): {
  geminiFiveHourRemaining: number | null;
  geminiWeeklyRemaining: number | null;
  geminiFiveHourResetCountdown: string;
  geminiWeeklyResetCountdown: string;
  claudeFiveHourRemaining: number | null;
  claudeWeeklyRemaining: number | null;
  claudeFiveHourResetCountdown: string;
  claudeWeeklyResetCountdown: string;
  argonWeeklyRemaining: number | null;
  argonWeeklyResetCountdown: string;
  carbonWeeklyRemaining: number | null;
  carbonWeeklyResetCountdown: string;
} {
  const pct = (status: WindowStatus | null | undefined) => status?.known && !status.stale ? Math.round(status.remaining! * 100) : null;
  const countdown = (status: WindowStatus | null | undefined, nowMs: number) => (status?.known && !status.stale ? formatCountdown(status.resetTime, nowMs) : '');
  return {
    geminiFiveHourRemaining: pct(familyWindows.gemini.fiveHour),
    geminiWeeklyRemaining: pct(familyWindows.gemini.weekly),
    geminiFiveHourResetCountdown: countdown(familyWindows.gemini.fiveHour, nowMs),
    geminiWeeklyResetCountdown: countdown(familyWindows.gemini.weekly, nowMs),
    claudeFiveHourRemaining: pct(familyWindows.claude.fiveHour),
    claudeWeeklyRemaining: pct(familyWindows.claude.weekly),
    claudeFiveHourResetCountdown: countdown(familyWindows.claude.fiveHour, nowMs),
    claudeWeeklyResetCountdown: countdown(familyWindows.claude.weekly, nowMs),
    argonWeeklyRemaining: pct(familyWindows.argon.weekly),
    argonWeeklyResetCountdown: countdown(familyWindows.argon.weekly, nowMs),
    carbonWeeklyRemaining: pct(familyWindows.carbon?.weekly),
    carbonWeeklyResetCountdown: countdown(familyWindows.carbon?.weekly, nowMs),
  };
}
