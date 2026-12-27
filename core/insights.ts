/**
 * AntigravityBox — P1-3 个人使用洞察聚合引擎（Insights）与缓存。
 *
 * 设计约束：
 * 1. 纯本地单遍扫描（O(N)）+ 账本指纹内存缓存，零第三方运行时依赖；
 * 2. 严格 Zero-PII：输出 InsightsReport 不含任何邮箱、用户名、文件路径、工作区名或对话正文；
 * 3. 四大 Bento 维度：算力价值与回本杠杆、模型与思考档效率矩阵、90 天编码节律热力图 & 24h 分布、会话深度与 5h 配额画像。
 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LedgerEvent } from './usage-ledger.js';
import { resolveDatabaseModelFullName } from './usage-types.js';
import {
  extractThinkingEffort,
  formatThinkingEffortLabel,
  normalizeModelId,
  normalizeThinkingEffort,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
  type ThinkingEffortLevel,
} from './model-identity.js';
import {
  DEFAULT_API_PRICES,
  calculateCacheSavingsUsd,
  calculateEstimatedUsd,
  isTemporalPricingEntry,
  lookupPricingEntry,
  resolvePricingForTimestamp,
  type ApiPricing,
  type ApiPricingEntry,
} from './pricing.js';
import { WeightedSpeedTracker, roundOutputTps } from './usage-speed.js';
import { resolveModelCapacity } from './hud/model-catalog.js';
import { QUOTA_HISTORY_FILE, parseQuotaHistory, type QuotaHistoryPoint } from './quota-history.js';

export const INSIGHTS_PERIODS = ['week', 'month', '90d', 'year'] as const;
export type InsightsPeriod = (typeof INSIGHTS_PERIODS)[number];

export const DEFAULT_SUBSCRIPTION_MONTHLY_USD = 20;
export const HIGH_WATERMARK_RATIO_THRESHOLD = 0.75;
export const QUOTA_CAP_THRESHOLD_PCT = 1;
export const QUOTA_LOW_THRESHOLD_PCT = 20;
export const INSIGHTS_ESTIMATE_DISCLAIMER_ZH = '基于公开定价表估算，非官方实际账单';

export interface InsightsValueSummary {
  estimatedUsd: number;
  cacheSavingsUsd: number;
  cacheHitRatePct: number;
  totalTokens: number;
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  requestCount: number;
  subscriptionMonthlyUsd: number;
  periodSubscriptionUsd: number;
  leverageMultiple: number | null;
  netValueUsd: number | null;
  pricedRequests: number;
  unpricedRequests: number;
  disclaimerKey: 'insights.estimate_disclaimer';
  disclaimerText: string;
}

export interface InsightsModelEfficiencyRow {
  model: string;
  displayName: string;
  requestCount: number;
  totalTokens: number;
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  tokenSharePct: number;
  estimatedUsd: number;
  costSharePct: number;
  cacheSavingsUsd: number;
  cacheHitRatePct: number;
  avgOutputTps: number | null;
  speedSampleCount: number;
  avgTokensPerTurn: number;
  avgUsdPerTurn: number;
  priced: boolean;
}

export interface InsightsEffortBucket {
  effort: string;
  label: string;
  requestCount: number;
  requestSharePct: number;
  totalTokens: number;
  tokenSharePct: number;
  estimatedUsd: number;
  costSharePct: number;
  avgOutputTps: number | null;
}

export interface InsightsEfficiencyMatrix {
  overallAvgOutputTps: number | null;
  overallSpeedSampleCount: number;
  avgTokensPerTurn: number;
  avgUsdPerTurn: number;
  models: InsightsModelEfficiencyRow[];
  efforts: InsightsEffortBucket[];
}

export interface InsightsHeatmapDay {
  date: string; // YYYY-MM-DD (local timezone)
  weekday: number; // 0 (Sun) - 6 (Sat)
  requestCount: number;
  totalTokens: number;
  estimatedUsd: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface InsightsBusiestDay {
  date: string;
  requestCount: number;
  totalTokens: number;
  estimatedUsd: number;
}

export interface InsightsHourlyBucket {
  hour: number; // 0 - 23 (local timezone)
  requestCount: number;
  totalTokens: number;
  sharePct: number;
}

export interface InsightsPeakHour {
  hour: number;
  label: string;
  requestCount: number;
  totalTokens: number;
}

export interface InsightsCodingRhythm {
  heatmap90d: InsightsHeatmapDay[];
  longestStreakDays: number;
  currentStreakDays: number;
  activeDays90d: number;
  activeDaysInPeriod: number;
  busiestDay: InsightsBusiestDay | null;
  hourly24: InsightsHourlyBucket[];
  peakHour: InsightsPeakHour | null;
}

export interface InsightsSessionQuotaProfile {
  totalSessions: number;
  avgTurnsPerSession: number;
  maxTurnsInSession: number;
  avgTurnDurationSec: number | null;
  medianTurnDurationSec: number | null;
  durationSampleCount: number;
  highWatermarkTurns: number;
  highWatermarkTurnSharePct: number;
  highWatermarkThresholdPct: number;
  fiveHourCapHits: number;
  fiveHourLowWarnings: number;
  lowestFiveHourPct: number | null;
  quotaSampleCount: number;
  quotaLowThresholdPct: number;
  quotaCapThresholdPct: number;
}

export interface InsightsReport {
  schemaVersion: 1;
  zeroPii: true;
  period: InsightsPeriod;
  periodDays: number;
  rangeStartDate: string;
  rangeEndDate: string;
  generatedAt: number;
  cacheHit: boolean;
  value: InsightsValueSummary;
  efficiency: InsightsEfficiencyMatrix;
  rhythm: InsightsCodingRhythm;
  sessionQuota: InsightsSessionQuotaProfile;
}

export interface BuildInsightsOptions {
  period?: unknown;
  subscriptionMonthlyUsd?: unknown;
  prices?: Record<string, ApiPricingEntry>;
  quotaHistoryPoints?: readonly QuotaHistoryPoint[];
  nowSec?: number;
  cacheHit?: boolean;
}

const PERIOD_CONFIG: Record<InsightsPeriod, { days: number; monthsFactor: number }> = {
  week: { days: 7, monthsFactor: 7 / 30 },
  month: { days: 30, monthsFactor: 1 },
  '90d': { days: 90, monthsFactor: 3 },
  year: { days: 365, monthsFactor: 12 },
};

const EFFORT_SORT_ORDER: Record<string, number> = {
  max: 0,
  xhigh: 1,
  high: 2,
  medium: 3,
  low: 4,
  extra_low: 5,
  minimal: 6,
  thinking: 7,
  default: 8,
};

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const WINDOWS_PATH_RE = /[A-Za-z]:\\/;
const POSIX_HOME_PATH_RE = /\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes)\//i;

export function normalizeInsightsPeriod(raw: unknown): InsightsPeriod {
  if (raw === 'week' || raw === 'month' || raw === '90d' || raw === 'year') {
    return raw;
  }
  return 'month';
}

export function normalizeSubscriptionMonthlyUsd(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_SUBSCRIPTION_MONTHLY_USD;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(100_000, Math.round(n * 100) / 100);
}

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function roundTo(v: number, digits: number): number {
  if (!Number.isFinite(v)) return 0;
  const factor = 10 ** digits;
  const r = Math.round(v * factor) / factor;
  return Object.is(r, -0) ? 0 : r;
}

/** 严格 Zero-PII 字符串净化：绝不允许邮箱或本机文件路径经模型名透出。 */
export function sanitizeZeroPiiModelText(raw: unknown, fallback = 'unknown-model'): string {
  const text = typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
  if (!text) return fallback;
  if (
    EMAIL_RE.test(text) ||
    WINDOWS_PATH_RE.test(text) ||
    POSIX_HOME_PATH_RE.test(text) ||
    text.includes('\\') ||
    text.includes('://')
  ) {
    return fallback;
  }
  return text.slice(0, 80);
}

export function computeInsightsPeriodBounds(period: InsightsPeriod, nowSec = Math.floor(Date.now() / 1000)) {
  const cfg = PERIOD_CONFIG[period];
  const nowDate = new Date(nowSec * 1000);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0);
  const endExclusiveDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
  const periodStartDate = new Date(todayStart);
  periodStartDate.setDate(todayStart.getDate() - (cfg.days - 1));

  const heatmapStartDate = new Date(todayStart);
  heatmapStartDate.setDate(todayStart.getDate() - 89);

  return {
    period,
    days: cfg.days,
    monthsFactor: cfg.monthsFactor,
    startSec: Math.floor(periodStartDate.getTime() / 1000),
    endExclusiveSec: Math.floor(endExclusiveDate.getTime() / 1000),
    heatmapStartSec: Math.floor(heatmapStartDate.getTime() / 1000),
    rangeStartDate: formatLocalDate(periodStartDate),
    rangeEndDate: formatLocalDate(todayStart),
    todayStart,
    heatmapStartDate,
  };
}

function resolveCanonicalModelForInsights(rawModel: unknown): { canonicalKey: string; displayName: string } {
  const rawStr = typeof rawModel === 'string' ? rawModel.trim() : '';
  const safeRaw = sanitizeZeroPiiModelText(rawStr, 'unknown-model');
  if (safeRaw === 'unknown-model') {
    return { canonicalKey: 'unknown-model', displayName: 'Unknown Model' };
  }
  const resolved = resolveDatabaseModelFullName(safeRaw, undefined, undefined, { canonicalUnknown: true });
  const norm = normalizeModelId(resolved).replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
  const canonicalKey = sanitizeZeroPiiModelText(norm || resolved || safeRaw, 'unknown-model');
  const cap = resolveModelCapacity(canonicalKey);
  const displayName = sanitizeZeroPiiModelText(cap.displayName || canonicalKey, 'Unknown Model');
  return { canonicalKey, displayName };
}

function isUnpricedZeroPrice(price: ApiPricing | null | undefined): boolean {
  if (!price) return true;
  return price.input === 0 && price.output === 0 && price.cached === 0 && (price.cacheWrite ?? 0) === 0;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return roundTo(raw, 1);
}

function analyzeQuotaHistory(
  points: readonly QuotaHistoryPoint[] | undefined,
  startSec: number,
  endExclusiveSec: number,
): {
  fiveHourCapHits: number;
  fiveHourLowWarnings: number;
  lowestFiveHourPct: number | null;
  quotaSampleCount: number;
} {
  if (!Array.isArray(points) || points.length === 0) {
    return {
      fiveHourCapHits: 0,
      fiveHourLowWarnings: 0,
      lowestFiveHourPct: null,
      quotaSampleCount: 0,
    };
  }

  const inRange: QuotaHistoryPoint[] = [];
  for (const p of points) {
    if (!p || !Number.isFinite(p.ts)) continue;
    if (p.ts >= startSec && p.ts < endExclusiveSec) {
      inRange.push(p);
    }
  }
  if (inRange.length === 0) {
    return {
      fiveHourCapHits: 0,
      fiveHourLowWarnings: 0,
      lowestFiveHourPct: null,
      quotaSampleCount: 0,
    };
  }
  inRange.sort((a, b) => a.ts - b.ts);

  // 仅在内存临时按账号键追踪周期跃迁，绝不输出任何账号标识或邮箱。
  const perAcct = new Map<string, { inCap: boolean; inLow: boolean; lastTs: number; lastVal: number }>();
  let fiveHourCapHits = 0;
  let fiveHourLowWarnings = 0;
  let lowestFiveHourPct: number | null = null;
  let quotaSampleCount = 0;

  for (const p of inRange) {
    if (!Array.isArray(p.accounts)) continue;
    for (const acc of p.accounts) {
      if (!acc || typeof acc.fiveHour !== 'number' || !Number.isFinite(acc.fiveHour)) continue;
      const val = Math.max(0, Math.min(100, acc.fiveHour));
      quotaSampleCount += 1;
      if (lowestFiveHourPct === null || val < lowestFiveHourPct) {
        lowestFiveHourPct = roundTo(val, 1);
      }
      const key = (acc.id || acc.email || 'default').toLowerCase();
      let st = perAcct.get(key);
      if (!st) {
        st = { inCap: false, inLow: false, lastTs: p.ts, lastVal: val };
        perAcct.set(key, st);
      } else {
        // 检测到配额重置（余量显著抬升 >5% 或跨越 >5 小时新窗口）时重置周期触发态
        if (val - st.lastVal > 5 || p.ts - st.lastTs > 5 * 3600) {
          st.inCap = false;
          st.inLow = false;
        } else {
          if (val > QUOTA_CAP_THRESHOLD_PCT + 5) st.inCap = false;
          if (val > QUOTA_LOW_THRESHOLD_PCT + 5) st.inLow = false;
        }
        st.lastTs = p.ts;
        st.lastVal = val;
      }

      if (val <= QUOTA_LOW_THRESHOLD_PCT && !st.inLow) {
        fiveHourLowWarnings += 1;
        st.inLow = true;
      }
      if (val <= QUOTA_CAP_THRESHOLD_PCT && !st.inCap) {
        fiveHourCapHits += 1;
        st.inCap = true;
      }
    }
  }

  return {
    fiveHourCapHits,
    fiveHourLowWarnings,
    lowestFiveHourPct,
    quotaSampleCount,
  };
}

/**
 * 纯函数单遍聚合核心：输入只读账本事件 + 价格表 + 配额历史，输出严格 Zero-PII 的 InsightsReport。
 */
export function buildInsightsReport(
  events: readonly LedgerEvent[],
  options: BuildInsightsOptions = {},
): InsightsReport {
  const period = normalizeInsightsPeriod(options.period);
  const subscriptionMonthlyUsd = normalizeSubscriptionMonthlyUsd(options.subscriptionMonthlyUsd);
  const prices = options.prices ?? DEFAULT_API_PRICES;
  const nowSec = typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
    ? Math.floor(options.nowSec)
    : Math.floor(Date.now() / 1000);

  const bounds = computeInsightsPeriodBounds(period, nowSec);
  const periodSubscriptionUsd = subscriptionMonthlyUsd > 0
    ? roundTo(subscriptionMonthlyUsd * bounds.monthsFactor, 2)
    : 0;

  // 预建 90 天本地日历热力图槽位（索引 0 = 89 天前，索引 89 = 今天）
  const heatmapDays: InsightsHeatmapDay[] = new Array(90);
  const heatmapIndexByDate = new Map<string, number>();
  for (let i = 0; i < 90; i += 1) {
    const d = new Date(bounds.heatmapStartDate);
    d.setDate(bounds.heatmapStartDate.getDate() + i);
    const dateStr = formatLocalDate(d);
    heatmapDays[i] = {
      date: dateStr,
      weekday: d.getDay(),
      requestCount: 0,
      totalTokens: 0,
      estimatedUsd: 0,
      level: 0,
    };
    heatmapIndexByDate.set(dateStr, i);
  }

  // 24 小时活跃分桶（本地时区 0~23 时）
  const hourlyBuckets: InsightsHourlyBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    requestCount: 0,
    totalTokens: 0,
    sharePct: 0,
  }));

  // 单次调用内价格与上下文容量缓存，降低大账本重复解析开销
  const priceLookupCache = new Map<string, { entry: ApiPricingEntry; key: string; temporal: boolean } | null>();
  const resolvedPriceCache = new Map<string, ApiPricing | null>();
  const capacityCache = new Map<string, number>();
  const modelResolveCache = new Map<string, { canonicalKey: string; displayName: string }>();

  const resolvePriceCached = (rawModel: string, canonicalKey: string, ts: number): ApiPricing | null => {
    const lookupKey = rawModel || canonicalKey;
    let found = priceLookupCache.get(lookupKey);
    if (found === undefined) {
      const hit = lookupPricingEntry(prices, rawModel) ?? (canonicalKey !== rawModel ? lookupPricingEntry(prices, canonicalKey) : null);
      found = hit ? { entry: hit.entry, key: hit.key, temporal: isTemporalPricingEntry(hit.entry) } : null;
      priceLookupCache.set(lookupKey, found);
    }
    if (!found) return null;
    if (!found.temporal) {
      let resolved = resolvedPriceCache.get(found.key);
      if (resolved === undefined) {
        resolved = resolvePricingForTimestamp(found.entry, ts, found.key);
        resolvedPriceCache.set(found.key, resolved);
      }
      return resolved;
    }
    const utcDay = Math.floor(ts / 86_400);
    const cacheKey = `${found.key}@${utcDay}`;
    let resolved = resolvedPriceCache.get(cacheKey);
    if (resolved === undefined) {
      resolved = resolvePricingForTimestamp(found.entry, ts, found.key);
      resolvedPriceCache.set(cacheKey, resolved);
    }
    return resolved;
  };

  const resolveCapacityCached = (canonicalKey: string): number => {
    let cap = capacityCache.get(canonicalKey);
    if (cap === undefined) {
      cap = resolveModelCapacity(canonicalKey).capacityTokens;
      capacityCache.set(canonicalKey, cap);
    }
    return cap;
  };

  const resolveModelCached = (rawModel: string): { canonicalKey: string; displayName: string } => {
    let hit = modelResolveCache.get(rawModel);
    if (!hit) {
      hit = resolveCanonicalModelForInsights(rawModel);
      modelResolveCache.set(rawModel, hit);
    }
    return hit;
  };

  // 周期内累加器
  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  let totalCacheWrite = 0;
  let totalTokens = 0;
  let totalRequests = 0;
  let totalEstimatedUsd = 0;
  let totalCacheSavingsUsd = 0;
  let pricedRequests = 0;
  let unpricedRequests = 0;
  const overallSpeed = new WeightedSpeedTracker();

  type ModelAcc = {
    model: string;
    displayName: string;
    requestCount: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    estimatedUsd: number;
    cacheSavingsUsd: number;
    pricedCount: number;
    speed: WeightedSpeedTracker;
  };
  const modelMap = new Map<string, ModelAcc>();

  type EffortAcc = {
    effort: string;
    label: string;
    requestCount: number;
    totalTokens: number;
    estimatedUsd: number;
    speed: WeightedSpeedTracker;
  };
  const effortMap = new Map<string, EffortAcc>();

  // 会话深度与高水位累加器（sessionTurns 的 key 绝不输出）
  const sessionTurns = new Map<string, number>();
  const turnDurations: number[] = [];
  let turnDurationSum = 0;
  let highWatermarkTurns = 0;
  const activeDatesInPeriod = new Set<string>();

  const minScanSec = Math.min(bounds.startSec, bounds.heatmapStartSec);

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const ts = typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds)
      ? Math.floor(ev.timestamp_seconds)
      : 0;
    if (ts <= 0 || ts < minScanSec || ts >= bounds.endExclusiveSec) continue;

    const inPeriod = ts >= bounds.startSec && ts < bounds.endExclusiveSec;
    const inHeatmap = ts >= bounds.heatmapStartSec && ts < bounds.endExclusiveSec;
    if (!inPeriod && !inHeatmap) continue;

    const inp = nonNegInt(ev.input_tokens);
    const out = nonNegInt(ev.output_tokens);
    const cac = nonNegInt(ev.cached_tokens);
    const cw = nonNegInt(ev.cache_write_tokens);
    const tot = nonNegInt(ev.total_tokens) || (inp + out + cac + cw);
    const promptTokens = inp + cac + cw;

    const rawModel = typeof ev.model === 'string' ? ev.model.trim() : '';
    const { canonicalKey, displayName } = resolveModelCached(rawModel);

    // 计算事件等效 USD 与 Prompt Cache 净节省
    const price = resolvePriceCached(rawModel, canonicalKey, ts);
    let eventUsd = 0;
    let eventCacheSavings = 0;
    let eventPriced = false;
    if (price && !isUnpricedZeroPrice(price)) {
      eventPriced = true;
      try {
        eventUsd = calculateEstimatedUsd(inp, out, cac, price, cw);
      } catch {
        try {
          eventUsd = calculateEstimatedUsd(inp, out, cac, price, 0);
        } catch {
          eventUsd = 0;
        }
      }
      eventCacheSavings = calculateCacheSavingsUsd(cac, cw, price, ts, promptTokens);
    }

    const evDate = new Date(ts * 1000);
    const localDateKey = formatLocalDate(evDate);

    if (inHeatmap) {
      const idx = heatmapIndexByDate.get(localDateKey);
      if (idx !== undefined) {
        const cell = heatmapDays[idx]!;
        cell.requestCount += 1;
        cell.totalTokens += tot;
        cell.estimatedUsd += eventUsd;
      }
    }

    if (!inPeriod) continue;

    activeDatesInPeriod.add(localDateKey);
    totalRequests += 1;
    totalInput += inp;
    totalOutput += out;
    totalCached += cac;
    totalCacheWrite += cw;
    totalTokens += tot;
    totalEstimatedUsd += eventUsd;
    totalCacheSavingsUsd += eventCacheSavings;
    if (eventPriced) pricedRequests += 1;
    else unpricedRequests += 1;

    overallSpeed.add(ev);

    // 模型维度
    let mAcc = modelMap.get(canonicalKey);
    if (!mAcc) {
      mAcc = {
        model: canonicalKey,
        displayName,
        requestCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        cacheSavingsUsd: 0,
        pricedCount: 0,
        speed: new WeightedSpeedTracker(),
      };
      modelMap.set(canonicalKey, mAcc);
    }
    mAcc.requestCount += 1;
    mAcc.inputTokens += inp;
    mAcc.outputTokens += out;
    mAcc.cachedTokens += cac;
    mAcc.cacheWriteTokens += cw;
    mAcc.totalTokens += tot;
    mAcc.estimatedUsd += eventUsd;
    mAcc.cacheSavingsUsd += eventCacheSavings;
    if (eventPriced) mAcc.pricedCount += 1;
    mAcc.speed.add(ev);

    // 思考档位维度
    const effortLevel: ThinkingEffortLevel | undefined =
      normalizeThinkingEffort(ev.thinking_effort) ?? extractThinkingEffort(rawModel);
    const effortKey = effortLevel ?? 'default';
    let eAcc = effortMap.get(effortKey);
    if (!eAcc) {
      eAcc = {
        effort: effortKey,
        label: effortLevel ? (formatThinkingEffortLabel(effortLevel) ?? effortKey) : 'Default',
        requestCount: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        speed: new WeightedSpeedTracker(),
      };
      effortMap.set(effortKey, eAcc);
    }
    eAcc.requestCount += 1;
    eAcc.totalTokens += tot;
    eAcc.estimatedUsd += eventUsd;
    eAcc.speed.add(ev);

    // 24 小时分布
    const hr = evDate.getHours();
    const hb = hourlyBuckets[hr];
    if (hb) {
      hb.requestCount += 1;
      hb.totalTokens += tot;
    }

    // 会话深度（按 db_file / trajectory_id / source_id 仅在内存中计数）
    const sessionKey =
      (typeof ev.db_file === 'string' && ev.db_file.trim())
        ? `db:${ev.db_file.trim()}`
        : (typeof ev.trajectory_id === 'string' && ev.trajectory_id.trim())
          ? `tr:${ev.trajectory_id.trim()}`
          : (typeof ev.source_id === 'string' && ev.source_id.trim())
            ? `src:${ev.source_id.trim()}`
            : `day:${localDateKey}`;
    sessionTurns.set(sessionKey, (sessionTurns.get(sessionKey) ?? 0) + 1);

    // 单轮耗时统计
    const dur = ev.streaming_duration_seconds;
    if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0.1 && dur <= 3600) {
      turnDurations.push(dur);
      turnDurationSum += dur;
    }

    // 高水位上下文轮次（>= 75% 模型上下文上限）
    const capTokens = resolveCapacityCached(canonicalKey);
    if (capTokens > 0 && promptTokens >= capTokens * HIGH_WATERMARK_RATIO_THRESHOLD) {
      highWatermarkTurns += 1;
    }
  }

  // --- 1. 算力价值与回本杠杆 ---
  const roundedEstimatedUsd = roundTo(totalEstimatedUsd, 4);
  const roundedCacheSavingsUsd = roundTo(totalCacheSavingsUsd, 4);
  const cacheDenom = totalInput + totalCached + totalCacheWrite;
  const cacheHitRatePct = cacheDenom > 0 ? roundTo((totalCached / cacheDenom) * 100, 1) : 0;
  const leverageMultiple =
    periodSubscriptionUsd > 0
      ? roundTo(totalEstimatedUsd / periodSubscriptionUsd, 1)
      : null;
  const netValueUsd =
    periodSubscriptionUsd > 0
      ? roundTo(totalEstimatedUsd - periodSubscriptionUsd, 2)
      : null;

  // --- 2. 模型与思考档效率矩阵 ---
  const overallSpeedSummary = overallSpeed.summary();
  const models: InsightsModelEfficiencyRow[] = [...modelMap.values()]
    .map((m) => {
      const sp = m.speed.summary();
      const mCacheDenom = m.inputTokens + m.cachedTokens + m.cacheWriteTokens;
      return {
        model: m.model,
        displayName: m.displayName,
        requestCount: m.requestCount,
        totalTokens: m.totalTokens,
        inputTokens: m.inputTokens,
        cachedTokens: m.cachedTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        outputTokens: m.outputTokens,
        tokenSharePct: totalTokens > 0 ? roundTo((m.totalTokens / totalTokens) * 100, 1) : 0,
        estimatedUsd: roundTo(m.estimatedUsd, 4),
        costSharePct: totalEstimatedUsd > 0 ? roundTo((m.estimatedUsd / totalEstimatedUsd) * 100, 1) : 0,
        cacheSavingsUsd: roundTo(m.cacheSavingsUsd, 4),
        cacheHitRatePct: mCacheDenom > 0 ? roundTo((m.cachedTokens / mCacheDenom) * 100, 1) : 0,
        avgOutputTps: sp.avg_output_tps,
        speedSampleCount: sp.speed_sample_count,
        avgTokensPerTurn: m.requestCount > 0 ? Math.round(m.totalTokens / m.requestCount) : 0,
        avgUsdPerTurn: m.requestCount > 0 ? roundTo(m.estimatedUsd / m.requestCount, 4) : 0,
        priced: m.pricedCount > 0,
      };
    })
    .sort((a, b) =>
      b.estimatedUsd !== a.estimatedUsd
        ? b.estimatedUsd - a.estimatedUsd
        : b.totalTokens !== a.totalTokens
          ? b.totalTokens - a.totalTokens
          : b.requestCount - a.requestCount,
    );

  const efforts: InsightsEffortBucket[] = [...effortMap.values()]
    .map((e) => ({
      effort: e.effort,
      label: e.label,
      requestCount: e.requestCount,
      requestSharePct: totalRequests > 0 ? roundTo((e.requestCount / totalRequests) * 100, 1) : 0,
      totalTokens: e.totalTokens,
      tokenSharePct: totalTokens > 0 ? roundTo((e.totalTokens / totalTokens) * 100, 1) : 0,
      estimatedUsd: roundTo(e.estimatedUsd, 4),
      costSharePct: totalEstimatedUsd > 0 ? roundTo((e.estimatedUsd / totalEstimatedUsd) * 100, 1) : 0,
      avgOutputTps: e.speed.summary().avg_output_tps,
    }))
    .sort((a, b) =>
      b.requestCount !== a.requestCount
        ? b.requestCount - a.requestCount
        : (EFFORT_SORT_ORDER[a.effort] ?? 99) - (EFFORT_SORT_ORDER[b.effort] ?? 99),
    );

  // --- 3. 90 天热力图强度分级、Streak 与最忙一天 + 24h 高峰 ---
  let maxHeatMetric = 0;
  let activeDays90d = 0;
  let longestStreakDays = 0;
  let runningStreak = 0;
  let busiestDay: InsightsBusiestDay | null = null;

  for (let i = 0; i < heatmapDays.length; i += 1) {
    const day = heatmapDays[i]!;
    day.estimatedUsd = roundTo(day.estimatedUsd, 4);
    if (day.requestCount > 0) {
      activeDays90d += 1;
      runningStreak += 1;
      if (runningStreak > longestStreakDays) longestStreakDays = runningStreak;
      const metric = day.totalTokens > 0 ? day.totalTokens : day.requestCount;
      if (metric > maxHeatMetric) maxHeatMetric = metric;
      if (
        !busiestDay ||
        day.totalTokens > busiestDay.totalTokens ||
        (day.totalTokens === busiestDay.totalTokens && day.requestCount >= busiestDay.requestCount)
      ) {
        busiestDay = {
          date: day.date,
          requestCount: day.requestCount,
          totalTokens: day.totalTokens,
          estimatedUsd: day.estimatedUsd,
        };
      }
    } else {
      runningStreak = 0;
    }
  }

  // 当前连续活跃天数（从今天向前连续）
  let currentStreakDays = 0;
  for (let i = heatmapDays.length - 1; i >= 0; i -= 1) {
    if (heatmapDays[i]!.requestCount > 0) currentStreakDays += 1;
    else break;
  }

  if (maxHeatMetric > 0) {
    for (let i = 0; i < heatmapDays.length; i += 1) {
      const day = heatmapDays[i]!;
      if (day.requestCount <= 0) {
        day.level = 0;
      } else {
        const metric = day.totalTokens > 0 ? day.totalTokens : day.requestCount;
        const ratio = metric / maxHeatMetric;
        day.level = (Math.min(4, Math.max(1, Math.ceil(ratio * 4))) as 1 | 2 | 3 | 4);
      }
    }
  }

  let peakHour: InsightsPeakHour | null = null;
  for (const hb of hourlyBuckets) {
    hb.sharePct = totalRequests > 0 ? roundTo((hb.requestCount / totalRequests) * 100, 1) : 0;
    if (
      hb.requestCount > 0 &&
      (
        !peakHour ||
        hb.requestCount > peakHour.requestCount ||
        (hb.requestCount === peakHour.requestCount && hb.totalTokens > peakHour.totalTokens)
      )
    ) {
      const hStr = String(hb.hour).padStart(2, '0');
      const nextStr = String((hb.hour + 1) % 24).padStart(2, '0');
      peakHour = {
        hour: hb.hour,
        label: `${hStr}:00-${nextStr}:00`,
        requestCount: hb.requestCount,
        totalTokens: hb.totalTokens,
      };
    }
  }

  // --- 4. 会话深度与 5h 配额画像 ---
  const totalSessions = sessionTurns.size;
  let maxTurnsInSession = 0;
  for (const count of sessionTurns.values()) {
    if (count > maxTurnsInSession) maxTurnsInSession = count;
  }
  const avgTurnsPerSession = totalSessions > 0 ? roundTo(totalRequests / totalSessions, 1) : 0;
  const avgTurnDurationSec = turnDurations.length > 0 ? roundTo(turnDurationSum / turnDurations.length, 1) : null;
  const medianTurnDurationSec = computeMedian(turnDurations);
  const highWatermarkTurnSharePct = totalRequests > 0 ? roundTo((highWatermarkTurns / totalRequests) * 100, 1) : 0;

  const quotaProfile = analyzeQuotaHistory(options.quotaHistoryPoints, bounds.startSec, bounds.endExclusiveSec);

  return {
    schemaVersion: 1,
    zeroPii: true,
    period,
    periodDays: bounds.days,
    rangeStartDate: bounds.rangeStartDate,
    rangeEndDate: bounds.rangeEndDate,
    generatedAt: nowSec,
    cacheHit: options.cacheHit === true,
    value: {
      estimatedUsd: roundedEstimatedUsd,
      cacheSavingsUsd: roundedCacheSavingsUsd,
      cacheHitRatePct,
      totalTokens,
      inputTokens: totalInput,
      cachedTokens: totalCached,
      cacheWriteTokens: totalCacheWrite,
      outputTokens: totalOutput,
      requestCount: totalRequests,
      subscriptionMonthlyUsd,
      periodSubscriptionUsd,
      leverageMultiple,
      netValueUsd,
      pricedRequests,
      unpricedRequests,
      disclaimerKey: 'insights.estimate_disclaimer',
      disclaimerText: INSIGHTS_ESTIMATE_DISCLAIMER_ZH,
    },
    efficiency: {
      overallAvgOutputTps: overallSpeedSummary.avg_output_tps,
      overallSpeedSampleCount: overallSpeedSummary.speed_sample_count,
      avgTokensPerTurn: totalRequests > 0 ? Math.round(totalTokens / totalRequests) : 0,
      avgUsdPerTurn: totalRequests > 0 ? roundTo(totalEstimatedUsd / totalRequests, 4) : 0,
      models,
      efforts,
    },
    rhythm: {
      heatmap90d: heatmapDays,
      longestStreakDays,
      currentStreakDays,
      activeDays90d,
      activeDaysInPeriod: activeDatesInPeriod.size,
      busiestDay,
      hourly24: hourlyBuckets,
      peakHour,
    },
    sessionQuota: {
      totalSessions,
      avgTurnsPerSession,
      maxTurnsInSession,
      avgTurnDurationSec,
      medianTurnDurationSec,
      durationSampleCount: turnDurations.length,
      highWatermarkTurns,
      highWatermarkTurnSharePct,
      highWatermarkThresholdPct: Math.round(HIGH_WATERMARK_RATIO_THRESHOLD * 100),
      fiveHourCapHits: quotaProfile.fiveHourCapHits,
      fiveHourLowWarnings: quotaProfile.fiveHourLowWarnings,
      lowestFiveHourPct: quotaProfile.lowestFiveHourPct,
      quotaSampleCount: quotaProfile.quotaSampleCount,
      quotaLowThresholdPct: QUOTA_LOW_THRESHOLD_PCT,
      quotaCapThresholdPct: QUOTA_CAP_THRESHOLD_PCT,
    },
  };
}

/** 计算账本 SQLite (+WAL) 与配额历史 JSONL 的轻量磁盘指纹（stat 级别，不读大文件）。 */
export async function computeInsightsStorageFingerprint(
  stateDir: string,
  extra?: { maxSeq?: number; eventsCount?: number; rateRevision?: number; pricingSignature?: string },
): Promise<string> {
  const statTag = async (filePath: string): Promise<string> => {
    const st = await lstat(filePath).catch(() => null);
    if (!st) return '0:0';
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  };
  const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
  const [dbTag, walTag, qhTag] = await Promise.all([
    statTag(ledgerPath),
    statTag(`${ledgerPath}-wal`),
    statTag(join(stateDir, QUOTA_HISTORY_FILE)),
  ]);
  const extraTag = extra
    ? `|s=${extra.maxSeq ?? 0}|c=${extra.eventsCount ?? 0}|r=${extra.rateRevision ?? 0}|p=${extra.pricingSignature ?? ''}`
    : '';
  return `db=${dbTag}|wal=${walTag}|qh=${qhTag}${extraTag}`;
}

/** 读取指定时间范围的配额历史原始采样点（不抽稀，确保 5h 触顶/低额统计精确）。 */
export async function loadRawQuotaHistoryPoints(stateDir: string, sinceTs: number): Promise<QuotaHistoryPoint[]> {
  const raw = await readFile(join(stateDir, QUOTA_HISTORY_FILE), 'utf8').catch(() => '');
  if (!raw) return [];
  return parseQuotaHistory(raw, sinceTs);
}

interface InsightsCacheEntry {
  fingerprint: string;
  report: InsightsReport;
  cachedAtMs: number;
}

export interface InsightsCacheComputeInput {
  period: InsightsPeriod;
  subscriptionMonthlyUsd: number;
  nowSec?: number;
  force?: boolean;
  getFingerprint: () => Promise<string>;
  loadInputs: (boundsStartSec: number) => Promise<{
    events: readonly LedgerEvent[];
    prices?: Record<string, ApiPricingEntry>;
    quotaHistoryPoints?: readonly QuotaHistoryPoint[];
  }>;
}

const MAX_INSIGHTS_CACHE_ENTRIES = 16;

/**
 * 洞察报告内存缓存：按「账本指纹 + 定价窗口 + 本地日期 + 周期 + 订阅月费」复用聚合结果，
 * 账本或配额历史未变化时直接零扫描命中，更新后自动失效重算。
 */
export class InsightsReportCache {
  private readonly entries = new Map<string, InsightsCacheEntry>();
  private hitCount = 0;
  private missCount = 0;

  async getOrCompute(input: InsightsCacheComputeInput): Promise<InsightsReport> {
    const period = normalizeInsightsPeriod(input.period);
    const subUsd = normalizeSubscriptionMonthlyUsd(input.subscriptionMonthlyUsd);
    const nowSec = typeof input.nowSec === 'number' && Number.isFinite(input.nowSec) && input.nowSec > 0
      ? Math.floor(input.nowSec)
      : Math.floor(Date.now() / 1000);
    const bounds = computeInsightsPeriodBounds(period, nowSec);
    const cacheKey = `${period}|sub=${subUsd}`;
    const storageFp = await input.getFingerprint();
    const fullFp = `${storageFp}|day=${bounds.rangeEndDate}`;

    if (!input.force) {
      const existing = this.entries.get(cacheKey);
      if (existing && existing.fingerprint === fullFp) {
        this.hitCount += 1;
        return { ...existing.report, cacheHit: true };
      }
    }

    this.missCount += 1;
    const loaded = await input.loadInputs(bounds.startSec);
    const report = buildInsightsReport(loaded.events, {
      period,
      subscriptionMonthlyUsd: subUsd,
      prices: loaded.prices,
      quotaHistoryPoints: loaded.quotaHistoryPoints,
      nowSec,
      cacheHit: false,
    });

    // 若写入前已达上限，淘汰最久未更新条目
    if (this.entries.size >= MAX_INSIGHTS_CACHE_ENTRIES && !this.entries.has(cacheKey)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(cacheKey, {
      fingerprint: fullFp,
      report,
      cachedAtMs: Date.now(),
    });
    return report;
  }

  invalidate(): void {
    this.entries.clear();
  }

  stats(): { size: number; hits: number; misses: number } {
    return { size: this.entries.size, hits: this.hitCount, misses: this.missCount };
  }
}

export { roundOutputTps };
