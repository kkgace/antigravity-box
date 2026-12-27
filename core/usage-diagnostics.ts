import { basename } from 'node:path';
import type { LedgerEvent } from './usage-ledger.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type CustomDateRange,
  type GenerationEvent,
} from './usage-types.js';
import {
  extractThinkingEffort,
  normalizeModelId,
  normalizeThinkingEffort,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
  type ThinkingEffortLevel,
} from './model-identity.js';
import {
  DEFAULT_API_PRICES,
  calculateEstimatedUsd,
  resolveContextTierPricing,
  resolvePricingFromTable,
  type ApiPricing,
  type ApiPricingEntry,
} from './pricing.js';
import { compactUsd } from './metric-format.js';
import { resolveModelCapacity } from './hud/model-catalog.js';
import type { HudSessionDiagnostics } from './hud/types.js';

export const DEFAULT_CACHE_TTL_SECONDS = 300;
export const DEFAULT_CACHE_BUST_UNCACHED_THRESHOLD = 50_000;
export const DEFAULT_CACHE_BUST_HIT_RATE_THRESHOLD = 0.30;
export const DEFAULT_CACHE_BUST_MIN_CONSECUTIVE = 2;

export const DEFAULT_COMPACTION_MIN_PREV_CONTEXT = 60_000;
export const DEFAULT_COMPACTION_MIN_DROP_TOKENS = 30_000;
export const DEFAULT_COMPACTION_MIN_DROP_RATIO = 0.35;

export const DEFAULT_HIGH_WATERMARK_TOKENS = 150_000;
export const DEFAULT_HIGH_WATERMARK_RATIO = 0.75;

export const DEFAULT_EXTRA_HIGH_MIN_SHARE_PCT = 30;
export const DEFAULT_EXTRA_HIGH_MIN_USD = 0.5;
export const DEFAULT_EXTRA_HIGH_MIN_TOKENS = 100_000;

export type CulpritTag = 'cache_bust' | 'high_watermark' | 'extra_high_effort';
export type SessionSortBy = 'cost' | 'uncached_input' | 'share' | 'cache_bust' | 'peak_context' | 'recent';
export type TagFilter = 'all' | 'any_culprit' | CulpritTag;
export type NormalExpiryReason = 'ttl_expired' | 'model_switch';
export type TurnAnomalyKind = 'cache_bust' | 'compaction' | 'high_watermark' | 'extra_high_effort';

export type DiagnosticEventInput = LedgerEvent & {
  compaction_count?: number;
  is_compaction?: boolean;
  estimated_usd?: number | null;
};

export interface CacheDiagnosticsThresholds {
  cacheTtlSeconds?: number;
  cacheBustUncachedThreshold?: number;
  cacheBustHitRateThreshold?: number;
  cacheBustMinConsecutive?: number;
  compactionMinPrevContext?: number;
  compactionMinDropTokens?: number;
  compactionMinDropRatio?: number;
  highWatermarkTokens?: number;
  highWatermarkRatio?: number;
  extraHighMinSharePct?: number;
  extraHighMinUsd?: number;
  extraHighMinTokens?: number;
}

export interface TurnBehaviorInput {
  turnIndex: number;
  timestampSeconds: number;
  model: string;
  thinkingEffort?: ThinkingEffortLevel | null;
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  estimatedUsd?: number | null;
  price?: ApiPricing | null;
  explicitCompaction?: boolean;
  explicitCompactionCount?: number;
}

export interface CacheBustTurnDetail {
  turn_index: number;
  timestamp_seconds: number;
  model: string;
  thinking_effort: ThinkingEffortLevel | null;
  uncached_input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cache_hit_rate_pct: number;
  gap_seconds: number | null;
  estimated_usd: number | null;
  estimated_loss_usd: number;
  streak_index: number;
  streak_length: number;
}

export interface NormalExpiryTurnDetail {
  turn_index: number;
  timestamp_seconds: number;
  model: string;
  reason: NormalExpiryReason;
  gap_seconds: number | null;
  uncached_input_tokens: number;
  cache_hit_rate_pct: number;
}

export interface CompactionTurnDetail {
  turn_index: number;
  timestamp_seconds: number;
  model: string;
  prev_context_tokens: number;
  curr_context_tokens: number;
  drop_tokens: number;
  drop_ratio_pct: number;
  source: 'explicit' | 'context_drop';
}

export interface DiagnosticTurnAnomaly {
  kind: TurnAnomalyKind;
  turn_index: number;
  timestamp_seconds: number;
  model: string;
  thinking_effort: ThinkingEffortLevel | null;
  uncached_input_tokens: number;
  cached_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  cache_hit_rate_pct: number;
  gap_seconds: number | null;
  estimated_usd: number | null;
  estimated_loss_usd: number;
  detail: string;
}

export interface TurnBehaviorAnalysis {
  cacheBustDetected: boolean;
  cacheBustActive: boolean;
  cacheBustStreakCount: number;
  activeConsecutiveMissCount: number;
  cacheBustTurns: CacheBustTurnDetail[];
  cacheBustLossUsd: number;
  normalExpiryTurns: NormalExpiryTurnDetail[];
  compactionCount: number;
  lastCompactionAt: number | null;
  compactionEvents: CompactionTurnDetail[];
  peakContextTokens: number;
  peakContextRatio: number | null;
}

export interface SessionEffortBucket {
  effort: string;
  turns: number;
  total_tokens: number;
  estimated_usd: number;
  share_pct: number;
}

export interface SessionDiagnosticSummary {
  session_id: string;
  session_label: string;
  db_file: string | null;
  first_timestamp: number;
  last_timestamp: number;
  turn_count: number;
  total_tokens: number;
  uncached_input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cache_hit_rate_pct: number;
  estimated_usd: number;
  cache_savings_usd: number;
  cost_share_pct: number;
  token_share_pct: number;
  uncached_share_pct: number;
  peak_context_tokens: number;
  peak_context_ratio: number | null;
  models: string[];
  primary_model: string;
  effort_distribution: SessionEffortBucket[];
  extra_high_turns: number;
  extra_high_tokens: number;
  extra_high_usd: number;
  extra_high_share_pct: number;
  compaction_count: number;
  last_compaction_at: number | null;
  compaction_events: CompactionTurnDetail[];
  normal_expiry_count: number;
  cache_bust_count: number;
  cache_bust_streaks: number;
  cache_bust_active: boolean;
  cache_bust_loss_usd: number;
  cache_bust_turns: CacheBustTurnDetail[];
  anomaly_turns: DiagnosticTurnAnomaly[];
  culprit_tags: CulpritTag[];
  environment_kind: 'local' | 'ssh' | 'mixed';
  environment_label: string;
  account_email: string | null;
}

export interface UsageSessionDiagnosticsOverview {
  total_sessions: number;
  matched_sessions: number;
  culprit_sessions: number;
  cache_bust_sessions: number;
  high_watermark_sessions: number;
  extra_high_effort_sessions: number;
  total_turns: number;
  total_compactions: number;
  total_normal_expiries: number;
  total_cache_bust_turns: number;
  total_cache_bust_loss_usd: number;
  total_estimated_usd: number;
  total_uncached_input_tokens: number;
  total_tokens: number;
}

export interface UsageSessionDiagnosticsReport {
  period: string;
  generated_at: number;
  sort_by: SessionSortBy;
  tag_filter: TagFilter;
  query: string;
  thresholds: {
    cache_ttl_seconds: number;
    cache_bust_uncached_threshold: number;
    cache_bust_hit_rate_threshold: number;
    cache_bust_min_consecutive: number;
    high_watermark_tokens: number;
    high_watermark_ratio: number;
  };
  overview: UsageSessionDiagnosticsOverview;
  sessions: SessionDiagnosticSummary[];
}

export interface UsageSessionDiagnosticsOptions extends CacheDiagnosticsThresholds {
  period?: string;
  customRange?: CustomDateRange;
  accountId?: string;
  environmentId?: string;
  query?: string;
  tagFilter?: TagFilter;
  sortBy?: SessionSortBy;
  limit?: number;
  prices?: Record<string, ApiPricingEntry>;
  knownAccounts?: readonly { id: string; email?: string }[];
  nowSec?: number;
}

export interface HudStepDiagnosticInput {
  timestampSeconds?: number | null;
  model: string;
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  price?: ApiPricing | null;
}

export interface ComputeHudDiagnosticsInput extends CacheDiagnosticsThresholds {
  steps: readonly HudStepDiagnosticInput[];
  explicitCompactionCount?: number;
  explicitLastCompactionAt?: number | null;
  usedRatio?: number;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1e8) / 1e8;
}

function roundPct(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.round(ratio * 1000) / 10;
}

function safeNonNegInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/** 规范化模型比较键（去除思考档位后缀并小写），避免同模型切档位误判为切换模型。 */
export function normalizeDiagnosticModelKey(rawModel: string | null | undefined): string {
  const resolved = resolveDatabaseModelFullName(rawModel, null, null, { canonicalUnknown: true });
  const normalized = normalizeModelId(resolved).replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '').trim();
  return (normalized || resolved || 'unknown').toLowerCase();
}

export function sanitizeSessionFileName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = basename(trimmed.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..') return null;
  return base;
}

function resolveSessionIdentity(ev: DiagnosticEventInput): {
  key: string;
  sessionId: string;
  sessionLabel: string;
  dbFile: string | null;
} {
  const cleanFile = sanitizeSessionFileName(ev.db_file);
  const isSyntheticRecovered =
    cleanFile === 'recovered_session.db' || cleanFile === 'recovered_enterprise_session.db';
  if (cleanFile && !isSyntheticRecovered) {
    const id = cleanFile.replace(/\.db$/i, '');
    const shortLabel = id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
    return {
      key: `db:${cleanFile}`,
      sessionId: id,
      sessionLabel: shortLabel,
      dbFile: cleanFile,
    };
  }
  const traj = typeof ev.trajectory_id === 'string' ? ev.trajectory_id.trim() : '';
  if (traj) {
    const safeTraj = sanitizeSessionFileName(traj) ?? traj.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64);
    const shortLabel = safeTraj.length > 14 ? `${safeTraj.slice(0, 8)}…${safeTraj.slice(-4)}` : safeTraj;
    return {
      key: `traj:${safeTraj}`,
      sessionId: safeTraj,
      sessionLabel: shortLabel,
      dbFile: cleanFile,
    };
  }
  const src = typeof ev.source_id === 'string' ? ev.source_id.trim() : '';
  if (src) {
    const safeSrc = sanitizeSessionFileName(src) ?? src.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64);
    const shortLabel = safeSrc.length > 14 ? `${safeSrc.slice(0, 8)}…${safeSrc.slice(-4)}` : safeSrc;
    return {
      key: `src:${safeSrc}`,
      sessionId: safeSrc,
      sessionLabel: shortLabel,
      dbFile: cleanFile,
    };
  }
  if (cleanFile) {
    const id = cleanFile.replace(/\.db$/i, '');
    return {
      key: `db:${cleanFile}`,
      sessionId: id,
      sessionLabel: id,
      dbFile: cleanFile,
    };
  }
  return {
    key: 'unknown-session',
    sessionId: 'unknown-session',
    sessionLabel: 'unknown-session',
    dbFile: null,
  };
}

function estimateCacheBustTurnLossUsd(
  uncachedInputTokens: number,
  promptTokens: number,
  price: ApiPricing | null | undefined,
): number {
  if (!price || uncachedInputTokens <= 0) return 0;
  const effective = resolveContextTierPricing(price, promptTokens);
  const unitSaved = Math.max(0, effective.input - effective.cached);
  if (!Number.isFinite(unitSaved) || unitSaved <= 0) return 0;
  return roundUsd((uncachedInputTokens * unitSaved) / 1_000_000);
}

interface PendingMissTurn {
  turn: TurnBehaviorInput;
  promptTokens: number;
  cacheHitRate: number;
  gapSeconds: number | null;
  normalExpiryReason: NormalExpiryReason | null;
  hasWarmSameModelPredecessor: boolean;
}

/**
 * 逐轮分析单会话的缓存命中行为（正常过期 vs 异常缓存击穿）与上下文压缩特征。
 * 规则：
 * - 两轮间隔 > cacheTtlSeconds（默认 5 分钟）或刚切换模型时归类为正常缓存过期，重置击穿连击，绝不误报；
 * - 同模型在 TTL 内连续 >=2 轮出现 uncachedInput > 50_000 且 cacheHitRate < 30% 时标记为异常缓存击穿；
 * - 压缩追踪优先吸收显式压缩标记，并结合同模型上下文水位断崖式下降（prev >= 60K, drop >= 30K 且降幅 >= 35%）统计。
 */
export function analyzeTurnCacheBehavior(
  turns: readonly TurnBehaviorInput[],
  options: CacheDiagnosticsThresholds = {},
): TurnBehaviorAnalysis {
  const cacheTtlSeconds = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
  const uncachedThreshold = options.cacheBustUncachedThreshold ?? DEFAULT_CACHE_BUST_UNCACHED_THRESHOLD;
  const hitRateThreshold = options.cacheBustHitRateThreshold ?? DEFAULT_CACHE_BUST_HIT_RATE_THRESHOLD;
  const minConsecutive = Math.max(2, Math.floor(options.cacheBustMinConsecutive ?? DEFAULT_CACHE_BUST_MIN_CONSECUTIVE));
  const compMinPrev = options.compactionMinPrevContext ?? DEFAULT_COMPACTION_MIN_PREV_CONTEXT;
  const compMinDrop = options.compactionMinDropTokens ?? DEFAULT_COMPACTION_MIN_DROP_TOKENS;
  const compMinRatio = options.compactionMinDropRatio ?? DEFAULT_COMPACTION_MIN_DROP_RATIO;

  const cacheBustTurns: CacheBustTurnDetail[] = [];
  const normalExpiryTurns: NormalExpiryTurnDetail[] = [];
  const compactionEvents: CompactionTurnDetail[] = [];

  let cacheBustStreakCount = 0;
  let cacheBustLossUsd = 0;
  let peakContextTokens = 0;
  let peakContextRatio: number | null = null;
  let compactionCount = 0;
  let lastCompactionAt: number | null = null;

  let prevModelKey: string | null = null;
  let prevTimestamp: number | null = null;
  let currentStreak: PendingMissTurn[] = [];
  let cacheBustActive = false;

  // 按模型分别追踪上一轮上下文水位，防止 Orchestrator 规划/执行双模型交替造成压缩误判
  const lastPromptByModel = new Map<string, number>();

  const flushStreak = () => {
    if (currentStreak.length >= minConsecutive) {
      cacheBustStreakCount += 1;
      const streakLength = currentStreak.length;
      for (let idx = 0; idx < currentStreak.length; idx++) {
        const item = currentStreak[idx]!;
        // 若首轮属于正常 TTL 过期或切模型导致的重建，则归属 normalExpiryTurns，不重复计为异常击穿轮
        if (item.normalExpiryReason !== null) continue;
        const lossUsd = item.hasWarmSameModelPredecessor
          ? estimateCacheBustTurnLossUsd(item.turn.uncachedInputTokens, item.promptTokens, item.turn.price)
          : 0;
        cacheBustLossUsd = roundUsd(cacheBustLossUsd + lossUsd);
        cacheBustTurns.push({
          turn_index: item.turn.turnIndex,
          timestamp_seconds: item.turn.timestampSeconds,
          model: item.turn.model,
          thinking_effort: item.turn.thinkingEffort ?? null,
          uncached_input_tokens: item.turn.uncachedInputTokens,
          cached_tokens: item.turn.cachedTokens,
          cache_write_tokens: safeNonNegInt(item.turn.cacheWriteTokens),
          prompt_tokens: item.promptTokens,
          output_tokens: item.turn.outputTokens,
          cache_hit_rate: item.cacheHitRate,
          cache_hit_rate_pct: roundPct(item.cacheHitRate),
          gap_seconds: item.gapSeconds,
          estimated_usd: item.turn.estimatedUsd ?? null,
          estimated_loss_usd: lossUsd,
          streak_index: idx + 1,
          streak_length: streakLength,
        });
      }
      cacheBustActive = true;
    }
    currentStreak = [];
  };

  for (const turn of turns) {
    const uncachedInput = safeNonNegInt(turn.uncachedInputTokens);
    const cached = safeNonNegInt(turn.cachedTokens);
    const cacheWrite = safeNonNegInt(turn.cacheWriteTokens);
    const promptTokens = uncachedInput + cached + cacheWrite;
    const cacheHitRate = promptTokens > 0 ? cached / promptTokens : 0;
    const modelKey = normalizeDiagnosticModelKey(turn.model);

    if (promptTokens > peakContextTokens) {
      peakContextTokens = promptTokens;
    }
    if (promptTokens > 0) {
      const cap = resolveModelCapacity(turn.model);
      if (cap.capacityTokens > 0) {
        const ratio = promptTokens / cap.capacityTokens;
        if (peakContextRatio === null || ratio > peakContextRatio) {
          peakContextRatio = ratio;
        }
      }
    }

    // 1. 压缩检测：优先吸收显式压缩字段，其次基于同模型上下文断崖式回落推断
    const prevModelPrompt = lastPromptByModel.get(modelKey) ?? 0;
    const explicitCount = safeNonNegInt(turn.explicitCompactionCount);
    const hasExplicitCompaction = turn.explicitCompaction === true || explicitCount > 0;
    if (hasExplicitCompaction) {
      const added = Math.max(1, explicitCount);
      compactionCount += added;
      if (turn.timestampSeconds > 0 && (lastCompactionAt === null || turn.timestampSeconds > lastCompactionAt)) {
        lastCompactionAt = turn.timestampSeconds;
      }
      const dropTokens = prevModelPrompt > promptTokens ? prevModelPrompt - promptTokens : 0;
      const dropRatio = prevModelPrompt > 0 ? dropTokens / prevModelPrompt : 0;
      compactionEvents.push({
        turn_index: turn.turnIndex,
        timestamp_seconds: turn.timestampSeconds,
        model: turn.model,
        prev_context_tokens: prevModelPrompt,
        curr_context_tokens: promptTokens,
        drop_tokens: dropTokens,
        drop_ratio_pct: roundPct(dropRatio),
        source: 'explicit',
      });
    } else if (
      promptTokens > 0 &&
      prevModelPrompt >= compMinPrev &&
      prevModelPrompt - promptTokens >= compMinDrop &&
      (prevModelPrompt - promptTokens) / prevModelPrompt >= compMinRatio
    ) {
      const dropTokens = prevModelPrompt - promptTokens;
      const dropRatio = dropTokens / prevModelPrompt;
      compactionCount += 1;
      if (turn.timestampSeconds > 0 && (lastCompactionAt === null || turn.timestampSeconds > lastCompactionAt)) {
        lastCompactionAt = turn.timestampSeconds;
      }
      compactionEvents.push({
        turn_index: turn.turnIndex,
        timestamp_seconds: turn.timestampSeconds,
        model: turn.model,
        prev_context_tokens: prevModelPrompt,
        curr_context_tokens: promptTokens,
        drop_tokens: dropTokens,
        drop_ratio_pct: roundPct(dropRatio),
        source: 'context_drop',
      });
    }
    if (promptTokens > 0) {
      lastPromptByModel.set(modelKey, promptTokens);
    }

    // 2. 缓存击穿 vs 正常过期判定
    const hasPrev = prevModelKey !== null;
    const modelSwitched = hasPrev && modelKey !== prevModelKey;
    const bothTimestampsValid =
      prevTimestamp !== null && prevTimestamp > 0 && turn.timestampSeconds > 0;
    const gapSeconds = bothTimestampsValid
      ? Math.max(0, turn.timestampSeconds - prevTimestamp!)
      : null;
    const ttlExpired = gapSeconds !== null && gapSeconds > cacheTtlSeconds;
    const cannotProveWithinTtl = hasPrev && !bothTimestampsValid;

    const isLowCacheMiss =
      uncachedInput > uncachedThreshold && cacheHitRate < hitRateThreshold;

    if (!isLowCacheMiss) {
      flushStreak();
      // 仅当后续同模型轮次真实恢复高缓存命中（>=50% 且缓存读 >=10K）时解除活跃击穿告警
      if (cacheBustActive && cacheHitRate >= 0.5 && cached >= 10_000) {
        cacheBustActive = false;
      }
    } else if (!hasPrev) {
      // 会话首轮冷启动：开始计数（仅当后续同模型在 TTL 内也未命中时才构成连续击穿）
      currentStreak = [{
        turn,
        promptTokens,
        cacheHitRate,
        gapSeconds: null,
        normalExpiryReason: null,
        hasWarmSameModelPredecessor: false,
      }];
    } else if (modelSwitched || ttlExpired || cannotProveWithinTtl) {
      flushStreak();
      const reason: NormalExpiryReason | null = modelSwitched
        ? 'model_switch'
        : ttlExpired
          ? 'ttl_expired'
          : null;
      if (reason !== null) {
        normalExpiryTurns.push({
          turn_index: turn.turnIndex,
          timestamp_seconds: turn.timestampSeconds,
          model: turn.model,
          reason,
          gap_seconds: gapSeconds,
          uncached_input_tokens: uncachedInput,
          cache_hit_rate_pct: roundPct(cacheHitRate),
        });
      }
      if (cannotProveWithinTtl) {
        currentStreak = [];
      } else {
        // 本轮属于正常过期后的首次重建；若紧接着下一轮同模型在 TTL 内依旧击穿，则记为击穿
        currentStreak = [{
          turn,
          promptTokens,
          cacheHitRate,
          gapSeconds,
          normalExpiryReason: reason,
          hasWarmSameModelPredecessor: false,
        }];
      }
    } else {
      // 同模型且在 KV Cache TTL 窗口内再次高未缓存未命中
      currentStreak.push({
        turn,
        promptTokens,
        cacheHitRate,
        gapSeconds,
        normalExpiryReason: null,
        hasWarmSameModelPredecessor: true,
      });
    }

    prevModelKey = modelKey;
    prevTimestamp = turn.timestampSeconds;
  }

  const activeConsecutiveMissCount = currentStreak.length;
  flushStreak();

  return {
    cacheBustDetected: cacheBustStreakCount > 0,
    cacheBustActive: cacheBustStreakCount > 0 && cacheBustActive,
    cacheBustStreakCount,
    activeConsecutiveMissCount,
    cacheBustTurns,
    cacheBustLossUsd,
    normalExpiryTurns,
    compactionCount,
    lastCompactionAt,
    compactionEvents,
    peakContextTokens,
    peakContextRatio: peakContextRatio !== null ? Math.round(peakContextRatio * 10000) / 10000 : null,
  };
}

/**
 * 为 HUD 实时胶囊与悬停详情卡片投影会话诊断信号（压缩次数、异常缓存击穿预警与精简建议）。
 */
export function computeHudSessionDiagnostics(
  input: ComputeHudDiagnosticsInput,
): HudSessionDiagnostics {
  const turns: TurnBehaviorInput[] = [];
  for (let i = 0; i < input.steps.length; i++) {
    const st = input.steps[i]!;
    const uncached = safeNonNegInt(st.uncachedInputTokens);
    const cached = safeNonNegInt(st.cachedTokens);
    const write = safeNonNegInt(st.cacheWriteTokens);
    const out = safeNonNegInt(st.outputTokens);
    if (uncached + cached + write + out <= 0) continue;
    turns.push({
      turnIndex: turns.length + 1,
      timestampSeconds: typeof st.timestampSeconds === 'number' && Number.isFinite(st.timestampSeconds) && st.timestampSeconds > 0
        ? st.timestampSeconds
        : 0,
      model: st.model || 'unknown',
      uncachedInputTokens: uncached,
      cachedTokens: cached,
      cacheWriteTokens: write,
      outputTokens: out,
      price: st.price ?? null,
    });
  }

  const analysis = analyzeTurnCacheBehavior(turns, input);
  const explicitCompCount = safeNonNegInt(input.explicitCompactionCount);
  const compactionCount = Math.max(explicitCompCount, analysis.compactionCount);
  const lastCompactionAt =
    typeof input.explicitLastCompactionAt === 'number' && Number.isFinite(input.explicitLastCompactionAt) && input.explicitLastCompactionAt > 0
      ? Math.max(input.explicitLastCompactionAt, analysis.lastCompactionAt ?? 0)
      : analysis.lastCompactionAt;
  const usedRatio = typeof input.usedRatio === 'number' && Number.isFinite(input.usedRatio) ? input.usedRatio : 0;

  let alertLevel: HudSessionDiagnostics['alertLevel'] = 'none';
  let adviceCode: HudSessionDiagnostics['adviceCode'] = 'none';
  let adviceZh: string | undefined;
  let adviceEn: string | undefined;

  if (analysis.cacheBustActive) {
    alertLevel = 'danger';
    adviceCode = 'cache_bust_new_chat';
    adviceZh = '当前会话同模型连续缓存击穿，建议新开会话或精简上下文以止损';
    adviceEn = 'Consecutive prompt cache busts detected — consider starting a new chat or trimming context';
  } else if (usedRatio >= 0.85) {
    alertLevel = 'danger';
    adviceCode = 'high_context_new_chat';
    adviceZh = '上下文接近上限，建议新开会话以避免压缩失忆与缓存命中下降';
    adviceEn = 'Context near capacity — start a new chat to avoid compaction and cache drops';
  } else if (compactionCount >= 2 || usedRatio >= 0.7) {
    alertLevel = 'warn';
    adviceCode = 'compacted_trim_context';
    adviceZh = compactionCount >= 2
      ? `本会话已压缩 ${compactionCount} 次，建议适时新开会话或精简上下文`
      : '上下文水位偏高，建议适时精简上下文以保持高缓存命中率';
    adviceEn = compactionCount >= 2
      ? `Session compacted ${compactionCount} times — consider starting a new chat or trimming context`
      : 'High context usage — consider trimming context to preserve cache hit rate';
  }

  return {
    cacheBustActive: analysis.cacheBustActive,
    cacheBustCount: analysis.cacheBustTurns.length,
    consecutiveCacheMissCount: analysis.activeConsecutiveMissCount,
    cacheBustLossUsd: analysis.cacheBustLossUsd,
    ...(analysis.cacheBustLossUsd > 0 ? { cacheBustLossFormatted: compactUsd(analysis.cacheBustLossUsd) } : {}),
    normalExpiryCount: analysis.normalExpiryTurns.length,
    compactionCount,
    lastCompactionAt: lastCompactionAt ?? null,
    alertLevel,
    adviceCode,
    ...(adviceZh ? { adviceZh } : {}),
    ...(adviceEn ? { adviceEn } : {}),
  };
}

function resolvePeriodBounds(
  period: string,
  nowSec: number,
  customRange?: CustomDateRange,
): { cutoff: number; upper: number } {
  if (period === 'all') {
    return { cutoff: 0, upper: Number.POSITIVE_INFINITY };
  }
  if (period === 'custom' && customRange) {
    return { cutoff: customRange.startSec, upper: customRange.endExclusiveSec };
  }
  const start = new Date(nowSec * 1000);
  start.setHours(0, 0, 0, 0);
  if (period === '7d') start.setDate(start.getDate() - 6);
  else if (period === '30d') start.setDate(start.getDate() - 29);
  const end = new Date(nowSec * 1000);
  end.setHours(24, 0, 0, 0);
  return { cutoff: start.getTime() / 1000, upper: end.getTime() / 1000 };
}

function isExtraHighEffort(effort: ThinkingEffortLevel | null | undefined): boolean {
  return effort === 'xhigh' || effort === 'max';
}

function calculateEventCostAndSavings(
  ev: DiagnosticEventInput,
  resolvedModel: string,
  pricingTable: Record<string, ApiPricingEntry>,
): { price: ApiPricing | null; estimatedUsd: number | null; cacheSavingsUsd: number } {
  const priceTs =
    typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds) && ev.timestamp_seconds > 0
      ? ev.timestamp_seconds
      : Math.floor(Date.now() / 1000);
  const price = resolvePricingFromTable(pricingTable, resolvedModel, priceTs);
  const cw = safeNonNegInt(ev.cache_write_tokens);
  const promptTokens = safeNonNegInt(ev.input_tokens) + safeNonNegInt(ev.cached_tokens) + cw;

  let estimatedUsd: number | null =
    typeof ev.estimated_usd === 'number' && Number.isFinite(ev.estimated_usd) && ev.estimated_usd >= 0
      ? ev.estimated_usd
      : null;

  let cacheSavingsUsd = 0;
  if (price) {
    const effective = resolveContextTierPricing(price, promptTokens);
    if (estimatedUsd === null) {
      if (cw === 0 || (Number.isFinite(effective.cacheWrite) && effective.cacheWrite! >= 0)) {
        try {
          estimatedUsd = calculateEstimatedUsd(
            safeNonNegInt(ev.input_tokens),
            safeNonNegInt(ev.output_tokens),
            safeNonNegInt(ev.cached_tokens),
            effective,
            cw,
          );
        } catch {
          estimatedUsd = null;
        }
      }
    }
    const unitSaved = Math.max(0, effective.input - effective.cached);
    if (safeNonNegInt(ev.cached_tokens) > 0 && unitSaved > 0) {
      cacheSavingsUsd = (safeNonNegInt(ev.cached_tokens) * unitSaved) / 1_000_000;
    }
  }
  return {
    price,
    estimatedUsd: estimatedUsd !== null ? roundUsd(estimatedUsd) : null,
    cacheSavingsUsd: roundUsd(cacheSavingsUsd),
  };
}

/**
 * 基于 usage-ledger 事件流执行会话级高耗体检、三类元凶打标、周期占比计算与异常轮次下钻。
 */
export function diagnoseUsageSessions(
  events: readonly DiagnosticEventInput[],
  options: UsageSessionDiagnosticsOptions = {},
): UsageSessionDiagnosticsReport {
  const period = ['today', '7d', '30d', 'all', 'custom'].includes(String(options.period))
    ? String(options.period)
    : 'all';
  const nowSec = typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
    ? options.nowSec
    : Math.floor(Date.now() / 1000);
  const sortBy: SessionSortBy =
    options.sortBy && ['cost', 'uncached_input', 'share', 'cache_bust', 'peak_context', 'recent'].includes(options.sortBy)
      ? options.sortBy
      : 'cost';
  const tagFilter: TagFilter =
    options.tagFilter && ['all', 'any_culprit', 'cache_bust', 'high_watermark', 'extra_high_effort'].includes(options.tagFilter)
      ? options.tagFilter
      : 'all';
  const rawQuery = typeof options.query === 'string' ? options.query.trim() : '';
  const queryLower = rawQuery.toLowerCase();

  const pricingTable = options.prices ?? DEFAULT_API_PRICES;
  const highWatermarkTokens = options.highWatermarkTokens ?? DEFAULT_HIGH_WATERMARK_TOKENS;
  const highWatermarkRatio = options.highWatermarkRatio ?? DEFAULT_HIGH_WATERMARK_RATIO;
  const extraHighMinSharePct = options.extraHighMinSharePct ?? DEFAULT_EXTRA_HIGH_MIN_SHARE_PCT;
  const extraHighMinUsd = options.extraHighMinUsd ?? DEFAULT_EXTRA_HIGH_MIN_USD;
  const extraHighMinTokens = options.extraHighMinTokens ?? DEFAULT_EXTRA_HIGH_MIN_TOKENS;
  const { cutoff, upper } = resolvePeriodBounds(period, nowSec, options.customRange);

  const effectiveAccountId = options.accountId ?? 'all';
  const effectiveEnvironmentId = options.environmentId ?? 'all';
  const filterBySpecificAccount = Boolean(
    effectiveAccountId && effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed',
  );
  let targetEmail: string | null = null;
  if (filterBySpecificAccount) {
    const known = options.knownAccounts ?? [];
    const matched = known.find(
      (a) => a.id === effectiveAccountId || (a.email && a.email.toLowerCase() === effectiveAccountId.toLowerCase()),
    );
    targetEmail = matched?.email?.toLowerCase() || (effectiveAccountId.includes('@') ? effectiveAccountId.toLowerCase() : null);
  }
  const filterByEnv = Boolean(effectiveEnvironmentId && effectiveEnvironmentId !== 'all');

  // 1. 按周期、账号与环境过滤事件，并按会话归组
  const groups = new Map<string, {
    sessionId: string;
    sessionLabel: string;
    dbFile: string | null;
    events: DiagnosticEventInput[];
  }>();

  for (const ev of events) {
    if (!ev) continue;
    const ts = typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds) ? ev.timestamp_seconds : 0;
    if (period !== 'all') {
      if (period === 'custom' && ts <= 0) continue;
      if (ts < cutoff || ts >= upper) continue;
    }
    if (effectiveAccountId === 'unattributed') {
      if (ev.account_id || ev.account_email) continue;
    } else if (filterBySpecificAccount) {
      const idHit = Boolean(ev.account_id && ev.account_id === effectiveAccountId);
      const emailHit = Boolean(targetEmail && ev.account_email && ev.account_email.toLowerCase() === targetEmail);
      if (!idHit && !emailHit) continue;
    }
    if (filterByEnv && normalizeEventEnvironment(ev).id !== effectiveEnvironmentId) continue;

    const ident = resolveSessionIdentity(ev);
    let bucket = groups.get(ident.key);
    if (!bucket) {
      bucket = {
        sessionId: ident.sessionId,
        sessionLabel: ident.sessionLabel,
        dbFile: ident.dbFile,
        events: [],
      };
      groups.set(ident.key, bucket);
    }
    bucket.events.push(ev);
  }

  // 2. 逐会话聚合指标、判定三类高耗元凶与异常轮次
  const allSessions: SessionDiagnosticSummary[] = [];
  let totalPeriodUsd = 0;
  let totalPeriodTokens = 0;
  let totalPeriodUncached = 0;
  let totalTurns = 0;
  let totalCompactions = 0;
  let totalNormalExpiries = 0;
  let totalCacheBustTurns = 0;
  let totalCacheBustLossUsd = 0;
  let culpritSessions = 0;
  let cacheBustSessions = 0;
  let highWatermarkSessions = 0;
  let extraHighEffortSessions = 0;

  for (const group of groups.values()) {
    const sorted = [...group.events].sort((a, b) => {
      const tsDiff = (a.timestamp_seconds ?? 0) - (b.timestamp_seconds ?? 0);
      if (tsDiff !== 0) return tsDiff;
      return (a.generation_index ?? 0) - (b.generation_index ?? 0);
    });

    let firstTs = 0;
    let lastTs = 0;
    let totalTokens = 0;
    let uncachedInput = 0;
    let cachedTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let estimatedUsd = 0;
    let cacheSavingsUsd = 0;
    let extraHighTurns = 0;
    let extraHighTokens = 0;
    let extraHighUsd = 0;
    let accountEmail: string | null = null;

    const envKinds = new Set<'local' | 'ssh'>();
    const envLabels = new Set<string>();
    const modelCosts = new Map<string, { usd: number; tokens: number }>();
    const effortStats = new Map<string, { turns: number; tokens: number; usd: number }>();
    const turnInputs: TurnBehaviorInput[] = [];
    const extraHighAnomalyTurns: DiagnosticTurnAnomaly[] = [];
    const highWatermarkAnomalyTurns: DiagnosticTurnAnomaly[] = [];

    for (let idx = 0; idx < sorted.length; idx++) {
      const ev = sorted[idx]!;
      const ts = safeNonNegInt(ev.timestamp_seconds);
      if (ts > 0) {
        if (firstTs === 0 || ts < firstTs) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }
      if (!accountEmail && typeof ev.account_email === 'string' && ev.account_email.trim()) {
        accountEmail = ev.account_email.trim();
      }
      const env = normalizeEventEnvironment(ev);
      envKinds.add(env.kind);
      if (env.label) envLabels.add(env.label);

      const resolvedModel = resolveDatabaseModelFullName(ev.model, null, null, { canonicalUnknown: true });
      const effort =
        normalizeThinkingEffort(ev.thinking_effort) ??
        (ev.model ? extractThinkingEffort(ev.model) : undefined) ??
        null;

      const inp = safeNonNegInt(ev.input_tokens);
      const cac = safeNonNegInt(ev.cached_tokens);
      const cw = safeNonNegInt(ev.cache_write_tokens);
      const out = safeNonNegInt(ev.output_tokens);
      const tot = safeNonNegInt(ev.total_tokens) || (inp + cac + cw + out);
      const promptTokens = inp + cac + cw;
      const cacheHitRate = promptTokens > 0 ? cac / promptTokens : 0;

      const { price, estimatedUsd: evUsd, cacheSavingsUsd: evSaved } =
        calculateEventCostAndSavings(ev, resolvedModel, pricingTable);

      totalTokens += tot;
      uncachedInput += inp;
      cachedTokens += cac;
      cacheWriteTokens += cw;
      outputTokens += out;
      if (evUsd !== null) estimatedUsd += evUsd;
      cacheSavingsUsd += evSaved;

      const mStat = modelCosts.get(resolvedModel) ?? { usd: 0, tokens: 0 };
      mStat.usd += evUsd ?? 0;
      mStat.tokens += tot;
      modelCosts.set(resolvedModel, mStat);

      const effortKey = effort ?? 'default';
      const eStat = effortStats.get(effortKey) ?? { turns: 0, tokens: 0, usd: 0 };
      eStat.turns += 1;
      eStat.tokens += tot;
      eStat.usd += evUsd ?? 0;
      effortStats.set(effortKey, eStat);

      const turnIndex = idx + 1;
      if (isExtraHighEffort(effort)) {
        extraHighTurns += 1;
        extraHighTokens += tot;
        extraHighUsd += evUsd ?? 0;
        extraHighAnomalyTurns.push({
          kind: 'extra_high_effort',
          turn_index: turnIndex,
          timestamp_seconds: ts,
          model: resolvedModel,
          thinking_effort: effort,
          uncached_input_tokens: inp,
          cached_tokens: cac,
          prompt_tokens: promptTokens,
          output_tokens: out,
          cache_hit_rate_pct: roundPct(cacheHitRate),
          gap_seconds: null,
          estimated_usd: evUsd,
          estimated_loss_usd: 0,
          detail: `effort=${effort}`,
        });
      }

      const cap = resolveModelCapacity(resolvedModel);
      const ctxRatio = cap.capacityTokens > 0 ? promptTokens / cap.capacityTokens : 0;
      if (promptTokens >= highWatermarkTokens || ctxRatio >= highWatermarkRatio) {
        highWatermarkAnomalyTurns.push({
          kind: 'high_watermark',
          turn_index: turnIndex,
          timestamp_seconds: ts,
          model: resolvedModel,
          thinking_effort: effort,
          uncached_input_tokens: inp,
          cached_tokens: cac,
          prompt_tokens: promptTokens,
          output_tokens: out,
          cache_hit_rate_pct: roundPct(cacheHitRate),
          gap_seconds: null,
          estimated_usd: evUsd,
          estimated_loss_usd: 0,
          detail: `context=${promptTokens} (${Math.round(ctxRatio * 100)}%)`,
        });
      }

      turnInputs.push({
        turnIndex,
        timestampSeconds: ts,
        model: resolvedModel,
        thinkingEffort: effort,
        uncachedInputTokens: inp,
        cachedTokens: cac,
        cacheWriteTokens: cw,
        outputTokens: out,
        estimatedUsd: evUsd,
        price,
        explicitCompaction: ev.is_compaction === true,
        explicitCompactionCount: ev.compaction_count,
      });
    }

    const behavior = analyzeTurnCacheBehavior(turnInputs, options);
    estimatedUsd = roundUsd(estimatedUsd);
    cacheSavingsUsd = roundUsd(cacheSavingsUsd);
    extraHighUsd = roundUsd(extraHighUsd);

    const cacheBase = uncachedInput + cachedTokens + cacheWriteTokens;
    const cacheHitRate = cacheBase > 0 ? cachedTokens / cacheBase : 0;

    const sortedModels = [...modelCosts.entries()]
      .sort((a, b) => (b[1].usd - a[1].usd) || (b[1].tokens - a[1].tokens))
      .map(([name]) => name);

    const turnCount = sorted.length;
    const effortDistribution: SessionEffortBucket[] = [...effortStats.entries()]
      .map(([effort, st]) => ({
        effort,
        turns: st.turns,
        total_tokens: st.tokens,
        estimated_usd: roundUsd(st.usd),
        share_pct: turnCount > 0 ? roundPct(st.turns / turnCount) : 0,
      }))
      .sort((a, b) => (b.estimated_usd - a.estimated_usd) || (b.turns - a.turns));

    const extraHighSharePct = estimatedUsd > 0
      ? roundPct(extraHighUsd / estimatedUsd)
      : (turnCount > 0 ? roundPct(extraHighTurns / turnCount) : 0);

    // 三类高耗元凶自动打标
    const culpritTags: CulpritTag[] = [];
    if (behavior.cacheBustDetected) {
      culpritTags.push('cache_bust');
    }
    if (
      behavior.peakContextTokens >= highWatermarkTokens ||
      (behavior.peakContextRatio !== null && behavior.peakContextRatio >= highWatermarkRatio)
    ) {
      culpritTags.push('high_watermark');
    }
    if (
      extraHighTurns >= 1 &&
      (extraHighSharePct >= extraHighMinSharePct ||
        extraHighUsd >= extraHighMinUsd ||
        extraHighTokens >= extraHighMinTokens)
    ) {
      culpritTags.push('extra_high_effort');
    }

    // 合并下钻异常轮次（优先展示缓存击穿轮次、压缩轮次，再补高水位/Extra High 轮次）
    const anomalyTurns: DiagnosticTurnAnomaly[] = [];
    for (const bust of behavior.cacheBustTurns) {
      anomalyTurns.push({
        kind: 'cache_bust',
        turn_index: bust.turn_index,
        timestamp_seconds: bust.timestamp_seconds,
        model: bust.model,
        thinking_effort: bust.thinking_effort,
        uncached_input_tokens: bust.uncached_input_tokens,
        cached_tokens: bust.cached_tokens,
        prompt_tokens: bust.prompt_tokens,
        output_tokens: bust.output_tokens,
        cache_hit_rate_pct: bust.cache_hit_rate_pct,
        gap_seconds: bust.gap_seconds,
        estimated_usd: bust.estimated_usd,
        estimated_loss_usd: bust.estimated_loss_usd,
        detail: `streak ${bust.streak_index}/${bust.streak_length}`,
      });
    }
    for (const comp of behavior.compactionEvents) {
      anomalyTurns.push({
        kind: 'compaction',
        turn_index: comp.turn_index,
        timestamp_seconds: comp.timestamp_seconds,
        model: comp.model,
        thinking_effort: null,
        uncached_input_tokens: 0,
        cached_tokens: 0,
        prompt_tokens: comp.curr_context_tokens,
        output_tokens: 0,
        cache_hit_rate_pct: 0,
        gap_seconds: null,
        estimated_usd: null,
        estimated_loss_usd: 0,
        detail: `${comp.prev_context_tokens} -> ${comp.curr_context_tokens} (-${comp.drop_ratio_pct}%)`,
      });
    }
    if (culpritTags.includes('high_watermark')) {
      anomalyTurns.push(...highWatermarkAnomalyTurns.slice(-10));
    }
    if (culpritTags.includes('extra_high_effort')) {
      anomalyTurns.push(...extraHighAnomalyTurns.slice(-10));
    }
    anomalyTurns.sort((a, b) => (b.timestamp_seconds - a.timestamp_seconds) || (b.turn_index - a.turn_index));

    const environmentKind: 'local' | 'ssh' | 'mixed' =
      envKinds.size > 1 ? 'mixed' : envKinds.has('ssh') ? 'ssh' : 'local';

    allSessions.push({
      session_id: group.sessionId,
      session_label: group.sessionLabel,
      db_file: group.dbFile,
      first_timestamp: firstTs,
      last_timestamp: lastTs,
      turn_count: turnCount,
      total_tokens: totalTokens,
      uncached_input_tokens: uncachedInput,
      cached_tokens: cachedTokens,
      cache_write_tokens: cacheWriteTokens,
      output_tokens: outputTokens,
      cache_hit_rate: cacheHitRate,
      cache_hit_rate_pct: roundPct(cacheHitRate),
      estimated_usd: estimatedUsd,
      cache_savings_usd: cacheSavingsUsd,
      cost_share_pct: 0,
      token_share_pct: 0,
      uncached_share_pct: 0,
      peak_context_tokens: behavior.peakContextTokens,
      peak_context_ratio: behavior.peakContextRatio,
      models: sortedModels,
      primary_model: sortedModels[0] ?? '未知模型',
      effort_distribution: effortDistribution,
      extra_high_turns: extraHighTurns,
      extra_high_tokens: extraHighTokens,
      extra_high_usd: extraHighUsd,
      extra_high_share_pct: extraHighSharePct,
      compaction_count: behavior.compactionCount,
      last_compaction_at: behavior.lastCompactionAt,
      compaction_events: behavior.compactionEvents,
      normal_expiry_count: behavior.normalExpiryTurns.length,
      cache_bust_count: behavior.cacheBustTurns.length,
      cache_bust_streaks: behavior.cacheBustStreakCount,
      cache_bust_active: behavior.cacheBustActive,
      cache_bust_loss_usd: behavior.cacheBustLossUsd,
      cache_bust_turns: behavior.cacheBustTurns,
      anomaly_turns: anomalyTurns,
      culprit_tags: culpritTags,
      environment_kind: environmentKind,
      environment_label: [...envLabels].join(', '),
      account_email: accountEmail,
    });

    totalPeriodUsd += estimatedUsd;
    totalPeriodTokens += totalTokens;
    totalPeriodUncached += uncachedInput;
    totalTurns += turnCount;
    totalCompactions += behavior.compactionCount;
    totalNormalExpiries += behavior.normalExpiryTurns.length;
    totalCacheBustTurns += behavior.cacheBustTurns.length;
    totalCacheBustLossUsd += behavior.cacheBustLossUsd;
    if (culpritTags.length > 0) culpritSessions += 1;
    if (culpritTags.includes('cache_bust')) cacheBustSessions += 1;
    if (culpritTags.includes('high_watermark')) highWatermarkSessions += 1;
    if (culpritTags.includes('extra_high_effort')) extraHighEffortSessions += 1;
  }

  totalPeriodUsd = roundUsd(totalPeriodUsd);
  totalCacheBustLossUsd = roundUsd(totalCacheBustLossUsd);

  // 3. 回填占本周期总消耗比例
  for (const s of allSessions) {
    s.token_share_pct = totalPeriodTokens > 0 ? roundPct(s.total_tokens / totalPeriodTokens) : 0;
    s.uncached_share_pct = totalPeriodUncached > 0 ? roundPct(s.uncached_input_tokens / totalPeriodUncached) : 0;
    s.cost_share_pct = totalPeriodUsd > 0
      ? roundPct(s.estimated_usd / totalPeriodUsd)
      : s.token_share_pct;
  }

  // 4. 标签与关键词筛选
  let filtered = allSessions;
  if (tagFilter === 'any_culprit') {
    filtered = filtered.filter((s) => s.culprit_tags.length > 0);
  } else if (tagFilter !== 'all') {
    filtered = filtered.filter((s) => s.culprit_tags.includes(tagFilter));
  }
  if (queryLower) {
    filtered = filtered.filter((s) =>
      s.session_id.toLowerCase().includes(queryLower) ||
      s.session_label.toLowerCase().includes(queryLower) ||
      s.primary_model.toLowerCase().includes(queryLower) ||
      s.models.some((m) => m.toLowerCase().includes(queryLower)) ||
      s.culprit_tags.some((tag) => tag.includes(queryLower)),
    );
  }

  // 5. 排序
  filtered.sort((a, b) => {
    if (sortBy === 'uncached_input') {
      return (b.uncached_input_tokens - a.uncached_input_tokens) ||
        (b.estimated_usd - a.estimated_usd) ||
        (b.last_timestamp - a.last_timestamp);
    }
    if (sortBy === 'share') {
      return (b.cost_share_pct - a.cost_share_pct) ||
        (b.token_share_pct - a.token_share_pct) ||
        (b.estimated_usd - a.estimated_usd);
    }
    if (sortBy === 'cache_bust') {
      return (b.cache_bust_loss_usd - a.cache_bust_loss_usd) ||
        (b.cache_bust_count - a.cache_bust_count) ||
        (b.uncached_input_tokens - a.uncached_input_tokens);
    }
    if (sortBy === 'peak_context') {
      return (b.peak_context_tokens - a.peak_context_tokens) ||
        (b.compaction_count - a.compaction_count) ||
        (b.estimated_usd - a.estimated_usd);
    }
    if (sortBy === 'recent') {
      return (b.last_timestamp - a.last_timestamp) || (b.estimated_usd - a.estimated_usd);
    }
    // default: 'cost'
    return (b.estimated_usd - a.estimated_usd) ||
      (b.total_tokens - a.total_tokens) ||
      (b.last_timestamp - a.last_timestamp);
  });

  const safeLimit = typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
    ? Math.min(500, Math.floor(options.limit))
    : 200;
  const pagedSessions = filtered.slice(0, safeLimit);

  return {
    period,
    generated_at: nowSec,
    sort_by: sortBy,
    tag_filter: tagFilter,
    query: rawQuery,
    thresholds: {
      cache_ttl_seconds: options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS,
      cache_bust_uncached_threshold: options.cacheBustUncachedThreshold ?? DEFAULT_CACHE_BUST_UNCACHED_THRESHOLD,
      cache_bust_hit_rate_threshold: options.cacheBustHitRateThreshold ?? DEFAULT_CACHE_BUST_HIT_RATE_THRESHOLD,
      cache_bust_min_consecutive: Math.max(2, Math.floor(options.cacheBustMinConsecutive ?? DEFAULT_CACHE_BUST_MIN_CONSECUTIVE)),
      high_watermark_tokens: highWatermarkTokens,
      high_watermark_ratio: highWatermarkRatio,
    },
    overview: {
      total_sessions: allSessions.length,
      matched_sessions: filtered.length,
      culprit_sessions: culpritSessions,
      cache_bust_sessions: cacheBustSessions,
      high_watermark_sessions: highWatermarkSessions,
      extra_high_effort_sessions: extraHighEffortSessions,
      total_turns: totalTurns,
      total_compactions: totalCompactions,
      total_normal_expiries: totalNormalExpiries,
      total_cache_bust_turns: totalCacheBustTurns,
      total_cache_bust_loss_usd: totalCacheBustLossUsd,
      total_estimated_usd: totalPeriodUsd,
      total_uncached_input_tokens: totalPeriodUncached,
      total_tokens: totalPeriodTokens,
    },
    sessions: pagedSessions,
  };
}
