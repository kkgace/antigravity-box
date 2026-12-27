import { bt, getActiveLocale } from './i18n.js';
import { classifyFamily, normalizeResetTime } from './quota.js';
import type { Account, AccountSummary, QuotaData } from './account-quota.js';

export interface ValidatedPolicyPatch {
  enabled?: boolean;
  strategy?: 'priority' | 'round_robin';
  monitored_model?: string;
  candidate_account_ids?: string[];
  last_switched_id?: string | null;
  reserve_percentage?: number;
  reservePercentage?: number;
  candidate_min_percentage?: number;
  candidateMinPercentage?: number;
}

export type StandbyCooldownState = 'active' | 'expected_reset' | 'cooling' | 'unknown';

export interface StandbyCooldownEstimate {
  state: StandbyCooldownState;
  /** 至少一个历史 resetTime 已过期（预计已重置 / 冷却已过）。 */
  expectedReset: boolean;
  /** 上次采样时该窗口处于低额/受限状态（<50%），如今已过重置时间，预计已恢复满额。 */
  recoveredFromDepletion: boolean;
  /** 最早的未来重置时间（ISO 8601）。 */
  nextResetAt: string | null;
  /** 距离最早未来重置时间的预计剩余冷却毫秒数；无冷却时为 null。 */
  remainingCooldownMs: number | null;
  /** 可读剩余冷却倒计时（如 "2h 15m" / "38m" / "<1m"），无冷却时为空字符串。 */
  cooldownCountdown: string;
  /** 已过重置时间的模型家族列表。 */
  elapsedFamilies: string[];
  /** 最早的已过期重置时间戳（ms）。 */
  earliestElapsedResetMs: number | null;
  /** 面向 UI 展示的简短中文/英文状态文案。 */
  summaryLabel: string;
}

export interface StandbyRecommendationScore {
  accountId: string;
  tierRank: number;
  evaluationTier: 'fresh' | 'snapshot' | 'cooldown_elapsed';
  effectiveRemaining: number;
  score: number;
  earliestResetMs: number | null;
  cooldown: StandbyCooldownEstimate;
}

export interface SoonestCoolingCandidate {
  id: string;
  email: string;
  name: string | null;
  nextResetAt: string;
  remainingCooldownMs: number;
  cooldownCountdown: string;
}

/** Validate dynamic IPC/config input before it can reach the recommendation engine. */
export function validateAccountPolicy(value: unknown): asserts value is ValidatedPolicyPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error(bt('policy.err.invalid_format'));
  const data = value as Record<string, unknown>;
  if (data.enabled !== undefined && typeof data.enabled !== 'boolean')
    throw Error(bt('policy.err.enabled_boolean'));
  if (data.strategy !== undefined && (typeof data.strategy !== 'string' || !['priority', 'round_robin'].includes(data.strategy)))
    throw Error(bt('policy.err.invalid_strategy'));
  if (data.monitored_model !== undefined && (typeof data.monitored_model !== 'string' || !data.monitored_model.trim() || data.monitored_model.length > 120 || /[\x00-\x1f]/.test(data.monitored_model)))
    throw Error(bt('policy.err.invalid_model'));
  if (data.candidate_account_ids !== undefined && (!Array.isArray(data.candidate_account_ids) || data.candidate_account_ids.length > 200 || data.candidate_account_ids.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(id)) || new Set(data.candidate_account_ids).size !== data.candidate_account_ids.length))
    throw Error(bt('policy.err.invalid_candidates'));
  if (data.last_switched_id !== undefined && data.last_switched_id !== null && (typeof data.last_switched_id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(data.last_switched_id)))
    throw Error(bt('policy.err.invalid_cursor'));
  for (const key of ['reserve_percentage', 'reservePercentage', 'candidate_min_percentage', 'candidateMinPercentage']) {
    if (data[key] !== undefined && (typeof data[key] !== 'number' || !Number.isFinite(data[key])))
      throw Error(bt('policy.err.invalid_threshold'));
  }
}

/** 将剩余冷却毫秒数格式化为紧凑倒计时字符串（支持 d / h / m / <1m）。 */
export function formatCooldownDuration(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '';
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes <= 1 && remainingMs < 60_000) return '<1m';
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function parseResetMs(raw: unknown): { iso: string; ms: number } | null {
  const iso = normalizeResetTime(raw);
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return { iso, ms };
}

function normalizeFractionValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value > 1) return Math.max(0, Math.min(1, value / 100));
  return Math.max(0, Math.min(1, value));
}

/**
 * 结合备用账号历史 resetTime 估算当前冷却/重置状态：
 * - 区分「预计已重置（冷却已过）」与「预计剩余冷却倒计时」；
 * - 标注是否由上次采样时的受限/低额状态恢复。
 */
export function computeStandbyCooldownEstimate(
  account: Account | AccountSummary | { quota?: QuotaData | null } | null | undefined,
  options?: { isActive?: boolean; nowMs?: number; locale?: string },
): StandbyCooldownEstimate {
  const nowMs = options?.nowMs ?? Date.now();
  const locale = options?.locale ?? getActiveLocale();
  const isEn = locale === 'en';

  if (options?.isActive) {
    return {
      state: 'active',
      expectedReset: false,
      recoveredFromDepletion: false,
      nextResetAt: null,
      remainingCooldownMs: null,
      cooldownCountdown: '',
      elapsedFamilies: [],
      earliestElapsedResetMs: null,
      summaryLabel: isEn ? 'Active' : '当前活跃',
    };
  }

  const quota = account?.quota;
  if (!quota) {
    return {
      state: 'unknown',
      expectedReset: false,
      recoveredFromDepletion: false,
      nextResetAt: null,
      remainingCooldownMs: null,
      cooldownCountdown: '',
      elapsedFamilies: [],
      earliestElapsedResetMs: null,
      summaryLabel: '',
    };
  }

  const elapsedFamilies = new Set<string>();
  let earliestElapsedResetMs: number | null = null;
  let recoveredFromDepletion = false;
  let earliestFutureMs: number | null = null;
  let nextResetAt: string | null = null;
  let hasUnexpiredDepletedWindow = false;

  const inspectSample = (family: string, resetRaw: unknown, remainingFraction: number | null) => {
    const parsed = parseResetMs(resetRaw);
    if (!parsed) return;
    if (parsed.ms <= nowMs) {
      elapsedFamilies.add(family);
      if (earliestElapsedResetMs === null || parsed.ms < earliestElapsedResetMs) {
        earliestElapsedResetMs = parsed.ms;
      }
      if (remainingFraction !== null && remainingFraction < 0.5) {
        recoveredFromDepletion = true;
      }
    } else {
      if (earliestFutureMs === null || parsed.ms < earliestFutureMs) {
        earliestFutureMs = parsed.ms;
        nextResetAt = parsed.iso;
      }
      if (remainingFraction !== null && remainingFraction <= 0) {
        hasUnexpiredDepletedWindow = true;
      }
    }
  };

  if (Array.isArray(quota.quota_groups)) {
    for (const group of quota.quota_groups) {
      if (!group || !Array.isArray(group.buckets)) continue;
      const family = group.family ?? classifyFamily({
        groupName: group.display_name,
        description: group.description,
        bucketId: group.buckets[0]?.bucket_id,
      });
      for (const bucket of group.buckets) {
        if (!bucket || bucket.disabled === true || bucket.remaining_fraction_known === false) continue;
        inspectSample(family, bucket.reset_time, normalizeFractionValue(bucket.remaining_fraction));
      }
    }
  }

  if (Array.isArray(quota.models)) {
    for (const model of quota.models) {
      if (!model || model.disabled === true) continue;
      const family = model.family ?? classifyFamily({
        modelId: model.model_id ?? model.name,
        displayName: model.display_name,
      });
      if (model.family_5h?.known && model.family_5h.resetTime) {
        inspectSample(family, model.family_5h.resetTime, normalizeFractionValue(model.family_5h.remaining));
      }
      if (model.family_weekly?.known && model.family_weekly.resetTime) {
        inspectSample(family, model.family_weekly.resetTime, normalizeFractionValue(model.family_weekly.remaining));
      }
      const ownReset = model.own_reset_time ?? model.reset_time;
      if (ownReset) {
        const ownFrac = model.own_percentage_known
          ? normalizeFractionValue(model.own_percentage)
          : (model.percentage_known ? normalizeFractionValue(model.percentage) : null);
        inspectSample(family, ownReset, ownFrac);
      }
    }
  }

  const remainingCooldownMs = earliestFutureMs !== null ? Math.max(0, earliestFutureMs - nowMs) : null;
  const cooldownCountdown = remainingCooldownMs !== null ? formatCooldownDuration(remainingCooldownMs) : '';
  const expectedReset = elapsedFamilies.size > 0 && !hasUnexpiredDepletedWindow;

  if (expectedReset) {
    const summaryLabel = recoveredFromDepletion
      ? (isEn ? 'Expected reset (cooldown elapsed)' : '预计已重置（冷却已过）')
      : (isEn ? 'Expected reset' : '预计已重置');
    return {
      state: 'expected_reset',
      expectedReset: true,
      recoveredFromDepletion,
      nextResetAt,
      remainingCooldownMs,
      cooldownCountdown,
      elapsedFamilies: Array.from(elapsedFamilies),
      earliestElapsedResetMs,
      summaryLabel,
    };
  }

  if (remainingCooldownMs !== null && remainingCooldownMs > 0) {
    return {
      state: 'cooling',
      expectedReset: false,
      recoveredFromDepletion: false,
      nextResetAt,
      remainingCooldownMs,
      cooldownCountdown,
      elapsedFamilies: Array.from(elapsedFamilies),
      earliestElapsedResetMs,
      summaryLabel: isEn ? `Resets in ~${cooldownCountdown}` : `预计 ${cooldownCountdown} 后重置`,
    };
  }

  return {
    state: 'unknown',
    expectedReset: false,
    recoveredFromDepletion: false,
    nextResetAt: null,
    remainingCooldownMs: null,
    cooldownCountdown: '',
    elapsedFamilies: [],
    earliestElapsedResetMs: null,
    summaryLabel: '',
  };
}

/**
 * 综合套餐等级、采样新鲜度、历史余量与 resetTime 冷却恢复状态计算备用号推荐评分：
 * - 高阶订阅（ULTRA > PRO > 待确认 > FREE）绝对优先；
 * - 同等级下：实时有效余量 (fresh) 优先；已过重置时间（预计恢复满额）的候选高于低余量陈旧快照；
 * - 同为已过重置时间时，越早过冷却窗口（恢复把握更高）得分越高。
 */
export function scoreStandbyCandidate(input: {
  accountId: string;
  tierRank: number;
  evaluationTier: 'fresh' | 'snapshot' | 'cooldown_elapsed';
  remaining: number | null;
  earliestResetMs: number | null;
  cooldown: StandbyCooldownEstimate;
  nowMs?: number;
}): StandbyRecommendationScore {
  const nowMs = input.nowMs ?? Date.now();
  const tierBase = input.tierRank * 1000;

  if (input.evaluationTier === 'fresh') {
    const rem = Math.max(0, Math.min(100, Math.round(input.remaining ?? 0)));
    return {
      accountId: input.accountId,
      tierRank: input.tierRank,
      evaluationTier: 'fresh',
      effectiveRemaining: rem,
      score: tierBase + 600 + rem,
      earliestResetMs: null,
      cooldown: input.cooldown,
    };
  }

  if (input.evaluationTier === 'cooldown_elapsed') {
    const elapsedMs = input.earliestResetMs !== null ? Math.max(0, nowMs - input.earliestResetMs) : 0;
    // 越早超过重置时间，额外给予至多 +10 的置信微调（同时在同分比较时也按 earliestResetMs 升序）
    const elapsedBonus = Math.min(10, Math.floor(elapsedMs / (30 * 60_000)));
    const recoveryBonus = input.cooldown.recoveredFromDepletion ? 3 : 0;
    return {
      accountId: input.accountId,
      tierRank: input.tierRank,
      evaluationTier: 'cooldown_elapsed',
      effectiveRemaining: 100,
      score: tierBase + 485 + recoveryBonus + elapsedBonus,
      earliestResetMs: input.earliestResetMs,
      cooldown: input.cooldown,
    };
  }

  // snapshot（仍在冷却窗口内，未过 resetTime）
  const snapRem = Math.max(0, Math.min(100, Math.round(input.remaining ?? 0)));
  // 若接近重置（例如 30 分钟内即将重置），给予轻微加分（最多 +5）
  const soonBonus =
    input.cooldown.remainingCooldownMs !== null && input.cooldown.remainingCooldownMs > 0 && input.cooldown.remainingCooldownMs <= 30 * 60_000
      ? 5
      : 0;
  return {
    accountId: input.accountId,
    tierRank: input.tierRank,
    evaluationTier: 'snapshot',
    effectiveRemaining: snapRem,
    score: tierBase + 400 + snapRem + soonBonus,
    earliestResetMs: null,
    cooldown: input.cooldown,
  };
}

/** 候选评分降序比较器（高分优先，同分按套餐等级、余量、最早重置时间确定性排序）。 */
export function compareStandbyCandidateScores(
  a: StandbyRecommendationScore,
  b: StandbyRecommendationScore,
): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.tierRank !== a.tierRank) return b.tierRank - a.tierRank;
  if (a.evaluationTier === 'cooldown_elapsed' && b.evaluationTier === 'cooldown_elapsed') {
    return (a.earliestResetMs ?? Number.MAX_SAFE_INTEGER) - (b.earliestResetMs ?? Number.MAX_SAFE_INTEGER);
  }
  return b.effectiveRemaining - a.effectiveRemaining;
}

/** 当所有备用账号均处于冷却/低额状态时，找出预计最快完成重置的备用账号，供提示文案使用。 */
export function findSoonestCoolingStandby(
  candidates: Array<Pick<Account, 'id' | 'email' | 'name' | 'disabled' | 'validation_blocked' | 'quota'>>,
  nowMs: number = Date.now(),
): SoonestCoolingCandidate | null {
  let best: SoonestCoolingCandidate | null = null;
  for (const acc of candidates) {
    if (!acc || acc.disabled || acc.validation_blocked || acc.quota?.is_forbidden) continue;
    const est = computeStandbyCooldownEstimate(acc, { isActive: false, nowMs });
    if (est.nextResetAt && est.remainingCooldownMs !== null && est.remainingCooldownMs > 0) {
      if (!best || est.remainingCooldownMs < best.remainingCooldownMs) {
        best = {
          id: acc.id,
          email: acc.email,
          name: acc.name ?? null,
          nextResetAt: est.nextResetAt,
          remainingCooldownMs: est.remainingCooldownMs,
          cooldownCountdown: est.cooldownCountdown,
        };
      }
    }
  }
  return best;
}

/** 构造带冷却/预计已重置信息的推荐原因文案。 */
export function buildStandbyRecommendationReason(params: {
  effectiveShouldSwitch: boolean;
  isLow: boolean;
  isDowngradeToFree: boolean;
  currentRem: number | null;
  bestDisplay: string;
  bestScore: StandbyRecommendationScore;
  locale?: string;
}): string {
  const {
    effectiveShouldSwitch,
    isLow,
    isDowngradeToFree,
    currentRem,
    bestDisplay,
    bestScore,
  } = params;
  const isEn = (params.locale ?? getActiveLocale()) === 'en';

  if (!effectiveShouldSwitch) {
    if (isLow && isDowngradeToFree) return bt('accounts.recommend.only_free');
    if (currentRem === null) return bt('accounts.recommend.unknown');
    return bt('accounts.recommend.sufficient', { currentRem });
  }

  if (bestScore.evaluationTier === 'cooldown_elapsed') {
    if (bestScore.cooldown.recoveredFromDepletion) {
      return isEn
        ? `Current quota is low (${currentRem}% left). Switch to ${bestDisplay} (previously depleted, reset time passed — expected refreshed).`
        : `当前账号额度偏低（剩 ${currentRem}%），建议切到 ${bestDisplay}（上次受限窗口已过重置时间，预计已重置恢复）`;
    }
    return bt('accounts.recommend.should_switch_reset', { currentRem, bestDisplay });
  }

  if (bestScore.evaluationTier === 'snapshot') {
    const cd = bestScore.cooldown.cooldownCountdown;
    if (cd) {
      return isEn
        ? `Current quota is low (${currentRem}% left). Switch to ${bestDisplay} (last recorded ${bestScore.effectiveRemaining}% left, resets in ~${cd}).`
        : `当前账号额度偏低（剩 ${currentRem}%），建议切到 ${bestDisplay}（上次记录剩 ${bestScore.effectiveRemaining}%，预计 ${cd} 后重置）`;
    }
    return bt('accounts.recommend.should_switch_snapshot', {
      currentRem,
      bestDisplay,
      bestRem: bestScore.effectiveRemaining,
    });
  }

  return bt('accounts.recommend.should_switch', {
    currentRem,
    bestDisplay,
    bestRem: bestScore.effectiveRemaining,
  });
}

/** 无可用候选时构造含“最快重置备用号倒计时”的友好提示文案。 */
export function buildNoCandidatesReason(
  soonest: SoonestCoolingCandidate | null,
  locale: string = getActiveLocale(),
): string {
  if (!soonest || !soonest.cooldownCountdown) {
    return bt('accounts.recommend.no_candidates');
  }
  const display = soonest.name ? `${soonest.name} (${soonest.email})` : soonest.email;
  if (locale === 'en') {
    return `No standby accounts with sufficient quota right now; soonest expected reset: ${display} (in ~${soonest.cooldownCountdown}).`;
  }
  return `备选池暂无高额可用账号；预计最快重置：${display}（约 ${soonest.cooldownCountdown} 后重置）`;
}
