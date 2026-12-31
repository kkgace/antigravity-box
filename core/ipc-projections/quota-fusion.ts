/**
 * IPC 投影 — 配额跨机/跨端点融合（实时与持久化配额合并、跨环境新鲜度融合）。
 *
 * 拆分自原 `core/ipc-projections.ts`（按职责拆分，详见 core/ipc-projections.ts 顶部门面说明）。
 */

import {
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  mergeSubscriptionTier,
  type QuotaBucket,
  type QuotaData,
  type QuotaGroup,
} from '../accounts.js';
import { classifyFamily, classifyWindow, normalizeResetTime } from '../quota.js';
import type { EnvironmentLifecycleState, EnvironmentQuotaFreshness } from '../usage-types.js';

function isFutureResetIso(resetTime: unknown, nowMs: number): boolean {
  const iso = normalizeResetTime(resetTime);
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > nowMs;
}

function isExpiredResetIso(resetTime: unknown, nowMs: number): boolean {
  const iso = normalizeResetTime(resetTime);
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= nowMs;
}

/**
 * 合并基准配额与最新观测配额（本地 LS 或在线 SSH），保留缺失分组与未过期窗口。
 */
export function mergeLiveQuotaWithSaved(
  savedQuota: QuotaData | null | undefined,
  liveQuota: QuotaData | null | undefined,
  nowMs: number = Date.now(),
): QuotaData | null | undefined {
  if (!liveQuota) return savedQuota;
  if (!savedQuota) return liveQuota;
  const savedGroups = savedQuota.quota_groups ?? [];
  const liveGroups = liveQuota.quota_groups ?? [];
  const hasLiveGroups = liveGroups.length > 0;
  const hasSavedGroups = savedGroups.length > 0;
  const hasKnownLiveModels = Array.isArray(liveQuota.models) && liveQuota.models.some(m => m?.percentage_known || m?.own_percentage_known);
  const hasSavedModels = Array.isArray(savedQuota.models) && savedQuota.models.length > 0;
  const liveComplete = liveQuota.refresh_state?.complete === true;
  const mergedStaleGroups = liveQuota.stale_groups?.length
    ? liveQuota.stale_groups
    : (hasLiveGroups && liveComplete ? undefined : savedQuota.stale_groups);

  let mergedGroups: QuotaGroup[];
  if (!hasLiveGroups) {
    mergedGroups = savedGroups;
  } else if (!hasSavedGroups) {
    mergedGroups = liveGroups;
  } else {
    const savedBucketsBySemantic = new Map<string, QuotaBucket>();
    for (const sg of savedGroups) {
      const fam = sg.family ?? classifyFamily({
        groupName: sg.display_name,
        description: sg.description,
        bucketId: sg.buckets?.[0]?.bucket_id,
      });
      for (const sb of sg.buckets ?? []) {
        if (sb.stale === true || sb.remaining_fraction_known === false) continue;
        const win = sb.window ?? classifyWindow(undefined, sb.bucket_id, sb.display_name);
        if (win === 'unspecified') continue;
        if (isFutureResetIso(sb.reset_time, nowMs)) {
          savedBucketsBySemantic.set(`${fam}:${win}`, sb);
        }
      }
    }
    mergedGroups = liveGroups.map(lg => {
      const fam = lg.family ?? classifyFamily({
        groupName: lg.display_name,
        description: lg.description,
        bucketId: lg.buckets?.[0]?.bucket_id,
      });
      const nextBuckets = (lg.buckets ?? []).map(lb => {
        const win = lb.window ?? classifyWindow(undefined, lb.bucket_id, lb.display_name);
        if (win !== 'unspecified' && isExpiredResetIso(lb.reset_time, nowMs)) {
          const fresherSaved = savedBucketsBySemantic.get(`${fam}:${win}`);
          if (fresherSaved) {
            return { ...fresherSaved };
          }
        }
        return lb;
      });
      return { ...lg, buckets: nextBuckets };
    });
  }

  const effectiveLastUpdated =
    !hasLiveGroups && hasSavedGroups && typeof savedQuota.last_updated === 'number' && savedQuota.last_updated > 0
      ? savedQuota.last_updated
      : liveQuota.last_updated;

  const merged: QuotaData = {
    ...savedQuota,
    ...liveQuota,
    last_updated: effectiveLastUpdated,
    quota_groups: mergedGroups,
    models: (hasLiveGroups || hasKnownLiveModels || !hasSavedModels) ? liveQuota.models : savedQuota.models,
    subscription_tier: mergeSubscriptionTier(liveQuota.subscription_tier, savedQuota.subscription_tier, {
      allowFreeDowngrade: (liveComplete && hasLiveGroups) || !savedQuota.subscription_tier,
    }),
  };
  if (mergedStaleGroups?.length) merged.stale_groups = mergedStaleGroups;
  else delete merged.stale_groups;
  return merged;
}

export function computeQuotaFreshness(params: {
  lifecycleState: EnvironmentLifecycleState;
  hasQuota: boolean;
  lastError?: string | null;
  lastQuotaObservedAtSec?: number | null;
  isStale?: boolean;
  staleAfterSeconds?: number;
  nowMs?: number;
}): EnvironmentQuotaFreshness {
  if (params.lifecycleState === 'auth_expired') return 'auth_expired';
  if (params.lifecycleState === 'offline_recent' || params.lifecycleState === 'historical_only') {
    return 'offline_snapshot';
  }
  if (params.lastError && String(params.lastError).trim()) {
    return 'error_fallback';
  }
  if (!params.hasQuota || !params.lastQuotaObservedAtSec || params.lastQuotaObservedAtSec <= 0) {
    return 'stale';
  }
  if (params.isStale === true) return 'stale';
  const staleAfter = Math.max(60, params.staleAfterSeconds ?? 900);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (nowSec - params.lastQuotaObservedAtSec > staleAfter) {
    return 'stale';
  }
  return 'fresh';
}

export interface RemoteQuotaCandidate {
  environmentId: string;
  email: string;
  lifecycleState: EnvironmentLifecycleState;
  quota?: QuotaData | null;
  observedAtMs?: number | null;
}

export interface FusedAccountQuotaResult {
  quota: QuotaData | null;
  quotaSourceEnvironmentId: string | null;
  activeRemoteEnvIds: string[];
  freshestObservedAtSec: number | null;
}

function isValidQuotaPayload(quota: QuotaData | null | undefined): quota is QuotaData {
  if (!quota || quota.is_forbidden) return false;
  return (Array.isArray(quota.quota_groups) && quota.quota_groups.length > 0) ||
    (Array.isArray(quota.models) && quota.models.length > 0);
}

/**
 * 同账号跨机配额新鲜度融合：
 * 按 observedAt 在本机保存/LS 配额与所有在线 SSH 节点间取最新鲜有效配额，不修改本地持久化账号。
 */
export function fuseAccountQuotaAcrossEnvironments(params: {
  email?: string | null;
  savedQuota?: QuotaData | null;
  liveLocalQuota?: QuotaData | null;
  remoteSessions?: ReadonlyArray<RemoteQuotaCandidate>;
  nowMs?: number;
}): FusedAccountQuotaResult {
  const nowMs = params.nowMs ?? Date.now();
  const emailLower = typeof params.email === 'string' ? params.email.trim().toLowerCase() : '';
  const activeRemoteEnvSet = new Set<string>();

  if (emailLower && Array.isArray(params.remoteSessions)) {
    for (const r of params.remoteSessions) {
      if (!r || !r.environmentId) continue;
      if (r.lifecycleState !== 'online') continue;
      if ((r.email || '').trim().toLowerCase() !== emailLower) continue;
      activeRemoteEnvSet.add(r.environmentId);
    }
  }
  const activeRemoteEnvIds = [...activeRemoteEnvSet].sort();

  const savedQuota = params.savedQuota ?? null;
  const liveLocalQuota = params.liveLocalQuota ?? null;
  const savedObservedMs = (savedQuota?.last_updated ?? 0) * 1000;
  const liveLocalUsable = Boolean(
    liveLocalQuota &&
    !liveLocalQuota.is_forbidden &&
    (
      isValidQuotaPayload(liveLocalQuota) ||
      Object.keys(liveLocalQuota as Record<string, unknown>).some(
        key => !['last_updated', 'is_forbidden', 'model_forwarding_rules', 'refresh_state'].includes(key),
      )
    ),
  );
  const localLiveObservedMs = liveLocalQuota && typeof liveLocalQuota.last_updated === 'number' && liveLocalQuota.last_updated > 0
    ? liveLocalQuota.last_updated * 1000
    : 0;

  let bestQuota: QuotaData | null = null;
  let bestObservedMs = 0;
  let bestSourceEnvId: string | null = null;

  if (liveLocalQuota && liveLocalUsable && (localLiveObservedMs === 0 || localLiveObservedMs >= savedObservedMs)) {
    bestQuota = mergeLiveQuotaWithSaved(savedQuota, liveLocalQuota, nowMs) ?? liveLocalQuota;
    bestObservedMs = localLiveObservedMs > 0 ? localLiveObservedMs : ((bestQuota?.last_updated ?? 0) * 1000);
    bestSourceEnvId = 'local';
  } else if (savedQuota) {
    bestQuota =
      liveLocalQuota
      && liveLocalUsable
      && savedQuota.source === 'cloud'
      && isFreeSubscriptionTier(savedQuota.subscription_tier)
      && isPaidSubscriptionTier(liveLocalQuota.subscription_tier)
        ? {
            ...savedQuota,
            subscription_tier: liveLocalQuota.subscription_tier,
          }
        : savedQuota;
    bestObservedMs = savedObservedMs;
    bestSourceEnvId = 'local';
  }

  if (emailLower && Array.isArray(params.remoteSessions)) {
    for (const r of params.remoteSessions) {
      if (!r || !r.environmentId || r.lifecycleState !== 'online') continue;
      if ((r.email || '').trim().toLowerCase() !== emailLower) continue;
      if (!isValidQuotaPayload(r.quota)) continue;
      const candidateObsMs = Math.max(r.observedAtMs ?? 0, (r.quota.last_updated ?? 0) * 1000);
      const isPreferOnlineOverPassiveSaved =
        !liveLocalUsable && bestSourceEnvId === 'local' && candidateObsMs >= bestObservedMs;
      if (candidateObsMs > bestObservedMs || isPreferOnlineOverPassiveSaved || !bestQuota) {
        const candidateLastUpdatedSec = candidateObsMs > 0
          ? Math.max(r.quota.last_updated ?? 0, Math.floor(candidateObsMs / 1000))
          : (r.quota.last_updated ?? 0);
        const normalizedCandidate: QuotaData = candidateLastUpdatedSec !== r.quota.last_updated
          ? { ...r.quota, last_updated: candidateLastUpdatedSec }
          : r.quota;
        bestQuota = mergeLiveQuotaWithSaved(bestQuota, normalizedCandidate, nowMs) ?? normalizedCandidate;
        bestObservedMs = candidateObsMs;
        bestSourceEnvId = r.environmentId;
      }
    }
  }

  const freshestObservedAtSec = bestObservedMs > 0
    ? Math.floor(bestObservedMs / 1000)
    : (bestQuota?.last_updated && bestQuota.last_updated > 0 ? bestQuota.last_updated : null);

  return {
    quota: bestQuota,
    quotaSourceEnvironmentId: bestSourceEnvId,
    activeRemoteEnvIds,
    freshestObservedAtSec,
  };
}
