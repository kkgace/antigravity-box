/**
 * KV-Cache 5 分钟 TTL 活跃倒计时状态机（纯只读观测，零外部依赖）。
 *
 * 状态分级：
 * - `idle`     : 尚无已完结模型步时间戳或当前无可用缓存锚点
 * - `hot`      : 剩余时间 > coolingRemainingSeconds（绿，缓存活跃）
 * - `cooling`  : 剩余时间 <= coolingRemainingSeconds 且 > expiringRemainingSeconds（黄，默认 <= 60s）
 * - `expiring` : 剩余时间 <= expiringRemainingSeconds 且 > 0（红，默认 <= 15s）
 * - `expired`  : 剩余时间 <= 0（灰，KV-Cache 已超出 TTL 窗口）
 */

export const DEFAULT_KV_CACHE_TTL_SECONDS = 300;
export const DEFAULT_KV_CACHE_COOLING_SECONDS = 60;
export const DEFAULT_KV_CACHE_EXPIRING_SECONDS = 15;

/** 有效 Unix 纪元秒下界（2000-01-01T00:00:00Z），避免将单测相对小整数时间戳误当成 1970 年纪元。 */
const MIN_UNIX_EPOCH_SECONDS = 946_684_800;

export type HudCacheTtlPhase = 'idle' | 'hot' | 'cooling' | 'expiring' | 'expired';

export interface CacheTtlOptions {
  /** KV-Cache 总 TTL 时长（秒），默认 300s (5 分钟) */
  ttlSeconds?: number;
  /** 进入 cooling（黄）阶段的剩余秒数阈值，默认 60s */
  coolingRemainingSeconds?: number;
  /** 进入 expiring（红）阶段的剩余秒数阈值，默认 15s */
  expiringRemainingSeconds?: number;
}

export interface HudCacheTtlState {
  phase: HudCacheTtlPhase;
  /** 上一轮完结时间戳（毫秒），无锚点时为 null */
  lastCompletedAtMs: number | null;
  /** 预计到期时间戳（毫秒），无锚点时为 null */
  expiresAtMs: number | null;
  /** 总 TTL（秒） */
  ttlSeconds: number;
  /** 预警阈值（秒） */
  coolingRemainingSeconds: number;
  expiringRemainingSeconds: number;
  /** 已流逝秒数（非负） */
  elapsedSeconds: number;
  /** 剩余有效秒数（0 ~ ttlSeconds） */
  remainingSeconds: number;
  /** 剩余比例（0.0 ~ 1.0） */
  remainingRatio: number;
  /** 剩余百分比（0 ~ 100，保留 1 位小数） */
  remainingPct: number;
  /** 胶囊紧凑格式化（如 "4:32"、"0:45"、"0:12"、"0:00" 或 "—"） */
  formattedCompact: string;
  /** 详情卡中文展示（如 "剩余 4分32秒"、"已过期"、"—"） */
  formattedZh: string;
  /** 详情卡英文展示（如 "4m32s left"、"Expired"、"—"） */
  formattedEn: string;
}

export interface CacheTtlStepLike {
  step_type?: number;
  stepType?: number;
  status?: number;
  hasUsage?: boolean;
  t_end?: number | null;
  endTimeSeconds?: number | null;
  finishedGeneratingSeconds?: number | null;
  completedAtSeconds?: number | null;
  t_start?: number | null;
  startTimeSeconds?: number | null;
  generation?: {
    startedAtSeconds?: number;
    timeToFirstTokenSeconds?: number;
    streamingDurationSeconds?: number;
  };
}

export function normalizeCacheTtlOptions(options?: CacheTtlOptions): {
  ttlSeconds: number;
  coolingRemainingSeconds: number;
  expiringRemainingSeconds: number;
} {
  const rawTtl = Number(options?.ttlSeconds);
  const ttlSeconds =
    Number.isFinite(rawTtl) && rawTtl > 0
      ? Math.max(1, Math.round(rawTtl))
      : DEFAULT_KV_CACHE_TTL_SECONDS;

  const rawCooling = Number(options?.coolingRemainingSeconds);
  const coolingCandidate =
    Number.isFinite(rawCooling) && rawCooling >= 0
      ? Math.round(rawCooling)
      : DEFAULT_KV_CACHE_COOLING_SECONDS;
  const coolingRemainingSeconds = Math.min(ttlSeconds, Math.max(0, coolingCandidate));

  const rawExpiring = Number(options?.expiringRemainingSeconds);
  const expiringCandidate =
    Number.isFinite(rawExpiring) && rawExpiring >= 0
      ? Math.round(rawExpiring)
      : DEFAULT_KV_CACHE_EXPIRING_SECONDS;
  const expiringRemainingSeconds = Math.min(coolingRemainingSeconds, Math.max(0, expiringCandidate));

  return { ttlSeconds, coolingRemainingSeconds, expiringRemainingSeconds };
}

export function formatCacheTtlCompact(remainingSeconds: number, phase: HudCacheTtlPhase): string {
  if (phase === 'idle') return '—';
  if (phase === 'expired' || !Number.isFinite(remainingSeconds) || remainingSeconds <= 0) {
    return '0:00';
  }
  const ceilSec = Math.max(1, Math.ceil(remainingSeconds));
  const mins = Math.floor(ceilSec / 60);
  const secs = ceilSec % 60;
  return `${mins}:${secs < 10 ? `0${secs}` : String(secs)}`;
}

function formatRemainingReadable(remainingSeconds: number, lang: 'zh' | 'en'): string {
  const ceilSec = Math.max(1, Math.ceil(remainingSeconds));
  const mins = Math.floor(ceilSec / 60);
  const secs = ceilSec % 60;
  if (lang === 'zh') {
    if (mins > 0 && secs > 0) return `剩余 ${mins}分${secs}秒`;
    if (mins > 0) return `剩余 ${mins}分`;
    return `剩余 ${secs}秒`;
  }
  if (mins > 0 && secs > 0) return `${mins}m${secs}s left`;
  if (mins > 0) return `${mins}m left`;
  return `${secs}s left`;
}

/**
 * 纯函数计算指定时刻的 KV-Cache TTL 状态快照。
 */
export function computeCacheTtlState(
  lastCompletedAtMs: number | null | undefined,
  nowMs: number = Date.now(),
  options?: CacheTtlOptions,
): HudCacheTtlState {
  const { ttlSeconds, coolingRemainingSeconds, expiringRemainingSeconds } =
    normalizeCacheTtlOptions(options);

  const validAnchor =
    typeof lastCompletedAtMs === 'number' &&
    Number.isFinite(lastCompletedAtMs) &&
    lastCompletedAtMs > 0;
  const safeNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();

  if (!validAnchor) {
    return {
      phase: 'idle',
      lastCompletedAtMs: null,
      expiresAtMs: null,
      ttlSeconds,
      coolingRemainingSeconds,
      expiringRemainingSeconds,
      elapsedSeconds: 0,
      remainingSeconds: 0,
      remainingRatio: 0,
      remainingPct: 0,
      formattedCompact: '—',
      formattedZh: '—',
      formattedEn: '—',
    };
  }

  const anchorMs = Math.round(lastCompletedAtMs);
  const expiresAtMs = anchorMs + ttlSeconds * 1000;
  // 墙钟略微回拨时将已过时间夹紧至 0，避免倒计时溢出超过 ttlSeconds
  const elapsedSeconds = Math.max(0, (safeNowMs - anchorMs) / 1000);
  const remainingSeconds = Math.max(0, ttlSeconds - elapsedSeconds);
  const remainingRatio = ttlSeconds > 0 ? Math.max(0, Math.min(1, remainingSeconds / ttlSeconds)) : 0;
  const remainingPct = Math.round(remainingRatio * 1000) / 10;

  let phase: HudCacheTtlPhase;
  if (remainingSeconds <= 0) {
    phase = 'expired';
  } else if (remainingSeconds <= expiringRemainingSeconds) {
    phase = 'expiring';
  } else if (remainingSeconds <= coolingRemainingSeconds) {
    phase = 'cooling';
  } else {
    phase = 'hot';
  }

  const formattedCompact = formatCacheTtlCompact(remainingSeconds, phase);
  const formattedZh =
    phase === 'expired' ? '已过期' : formatRemainingReadable(remainingSeconds, 'zh');
  const formattedEn =
    phase === 'expired' ? 'Expired' : formatRemainingReadable(remainingSeconds, 'en');

  return {
    phase,
    lastCompletedAtMs: anchorMs,
    expiresAtMs,
    ttlSeconds,
    coolingRemainingSeconds,
    expiringRemainingSeconds: expiringRemainingSeconds,
    elapsedSeconds: Math.round(elapsedSeconds * 100) / 100,
    remainingSeconds: Math.round(remainingSeconds * 100) / 100,
    remainingRatio: Math.round(remainingRatio * 10000) / 10000,
    remainingPct,
    formattedCompact,
    formattedZh,
    formattedEn,
  };
}

function normalizeStepTimestampToMs(
  ts: number | null | undefined,
  allowRelativeTimestamps: boolean,
): number | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  // 已为毫秒级 Unix 纪元
  if (ts >= MIN_UNIX_EPOCH_SECONDS * 1000) return Math.round(ts);
  // 秒级 Unix 纪元
  if (ts >= MIN_UNIX_EPOCH_SECONDS) return Math.round(ts * 1000);
  if (allowRelativeTimestamps) return Math.round(ts * 1000);
  return null;
}

/**
 * 从前景会话步骤序列中提取最近一次已完结模型步（stepType === 15）的完成时间戳（毫秒）。
 */
export function extractLastModelCompletedAtMs(
  steps: ReadonlyArray<CacheTtlStepLike>,
  options?: { allowRelativeTimestamps?: boolean },
): number | null {
  const allowRelative = options?.allowRelativeTimestamps === true;
  let latestMs: number | null = null;

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step) continue;
    const stepType = step.step_type ?? step.stepType ?? 0;
    if (stepType !== 15) continue;
    const rawStatus = step.status ?? 3;
    const completed =
      rawStatus === 3 ||
      (rawStatus === 5 &&
        (step.generation !== undefined ||
          step.finishedGeneratingSeconds != null ||
          step.completedAtSeconds != null ||
          step.t_end != null));
    if (!completed) continue;

    let candidateTs: number | null =
      step.finishedGeneratingSeconds ??
      step.t_end ??
      step.endTimeSeconds ??
      step.completedAtSeconds ??
      null;

    if (
      candidateTs === null &&
      typeof step.generation?.startedAtSeconds === 'number' &&
      Number.isFinite(step.generation.startedAtSeconds) &&
      step.generation.startedAtSeconds > 0
    ) {
      const ttft =
        typeof step.generation.timeToFirstTokenSeconds === 'number' &&
        Number.isFinite(step.generation.timeToFirstTokenSeconds) &&
        step.generation.timeToFirstTokenSeconds >= 0
          ? step.generation.timeToFirstTokenSeconds
          : 0;
      const stream =
        typeof step.generation.streamingDurationSeconds === 'number' &&
        Number.isFinite(step.generation.streamingDurationSeconds) &&
        step.generation.streamingDurationSeconds >= 0
          ? step.generation.streamingDurationSeconds
          : 0;
      candidateTs = step.generation.startedAtSeconds + ttft + stream;
    }

    const ms = normalizeStepTimestampToMs(candidateTs, allowRelative);
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  }

  return latestMs;
}

/**
 * 有状态的 KV-Cache 5 分钟 TTL 追踪器：支持模型切换自动清零与连续轮次刷新。
 */
export class CacheTtlTracker {
  private readonly options: {
    ttlSeconds: number;
    coolingRemainingSeconds: number;
    expiringRemainingSeconds: number;
  };
  private lastCompletedAtMs: number | null = null;
  private activeModelKey: string | null = null;

  constructor(options?: CacheTtlOptions) {
    this.options = normalizeCacheTtlOptions(options);
  }

  public recordCompletion(completedAtMs: number, modelKey?: string | null): HudCacheTtlState {
    if (typeof completedAtMs !== 'number' || !Number.isFinite(completedAtMs) || completedAtMs <= 0) {
      return this.snapshot();
    }
    const normalizedModel =
      typeof modelKey === 'string' && modelKey.trim() ? modelKey.trim().toLowerCase() : null;
    if (normalizedModel && this.activeModelKey && normalizedModel !== this.activeModelKey) {
      this.lastCompletedAtMs = Math.round(completedAtMs);
      this.activeModelKey = normalizedModel;
    } else {
      if (normalizedModel) this.activeModelKey = normalizedModel;
      const nextMs = Math.round(completedAtMs);
      if (this.lastCompletedAtMs === null || nextMs >= this.lastCompletedAtMs) {
        this.lastCompletedAtMs = nextMs;
      }
    }
    return this.snapshot(completedAtMs);
  }

  public onModelSwitch(nextModelKey: string | null | undefined): void {
    const normalized =
      typeof nextModelKey === 'string' && nextModelKey.trim()
        ? nextModelKey.trim().toLowerCase()
        : null;
    if (!normalized) return;
    if (this.activeModelKey && this.activeModelKey !== normalized) {
      this.lastCompletedAtMs = null;
    }
    this.activeModelKey = normalized;
  }

  public reset(): void {
    this.lastCompletedAtMs = null;
    this.activeModelKey = null;
  }

  public snapshot(nowMs: number = Date.now()): HudCacheTtlState {
    return computeCacheTtlState(this.lastCompletedAtMs, nowMs, this.options);
  }
}
