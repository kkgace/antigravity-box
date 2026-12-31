/**
 * UsageStatsManager — 配额周期快照记录/查询与会话对话总览/明细查询。
 *
 * 拆分自原 `core/usage.ts`（按职责拆分，详见 core/usage.ts 顶部门面说明）。
 * 本文件按 gravitybox 的 mixin 拆分模式：方法以 `this: UsageStatsManager` 显式类型的独立函数
 * 导出，在 `core/usage.ts` 中通过 TypeScript 声明合并（interface 与 class 同名合并）+
 * `Object.assign(prototype, ...)` 组装回同一个类，所有跨组方法调用（`this.xxx()`）
 * 在声明合并后对整个合并接口可见，无需在每个 mixin 模块里单独声明依赖的其它组的方法签名。
 */

import { USAGE_DATA_DIRECTORY_NAMES, type UsageDataDirectoryName } from '../application-target.js';
import { lstat, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { atomicJson, atomicText } from '../files.js';
import { bt, getActiveLocale } from '../i18n.js';
import {
  defaultGravityBoxCacheDir,
  defaultGravityBoxStateDir,
  pathsEqual,
} from '../platform/index.js';
import { formatLocalDate, isUnpricedZeroSentinel, type LedgerSnapshot } from '../usage-aggregate.js';
import { UsageLedger, type LedgerEvent } from '../usage-ledger.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
import { formatCustomRangeCacheKey } from '../usage-speed.js';
import {
  DEFAULT_API_PRICES,
  DEFAULT_PRICING_FEED_URLS,
  PRICING_METADATA,
  calculateEstimatedUsd,
  canonicalActivePricingKeys,
  computeActivePricingWindowSignature,
  resolveContextTierPricing,
  resolvePricingFromTable,
  type ApiPricing,
  type ApiPricingEntry,
  type ApiPricingInterval,
} from '../pricing.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import {
  hasUnresolvedModelName,
  isFileCacheEntryReusable,
  ledgerEventsEqual,
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type AvailableEnvironmentUsageOption,
  type CustomDateRange,
  type DailyTokenUsage,
  type EnvironmentShareBreakdown,
  type FileCacheEntry,
  type GenerationEvent,
  type HourlyTokenUsage,
  type KnownEnvironmentContext,
  type LocalSourceReceipt,
  type ModelTokenUsage,
  type SyncReceipt,
  type TokenUsagePeriod,
  type TokenUsageSummary,
  type TokenUsageTotals,
} from '../usage-types.js';
import {
  buildPricingSyncStatus,
  executeRemotePricingSync,
  getCachedPricingTableDigest,
  loadPricingSyncState,
  loadRawPricingTable,
  resolvePricingTableFromRaw,
  saveCustomPricingCache,
  selectRemotePricingCandidateUrls,
  type PricingSyncMutableState,
} from '../usage-pricing.js';
import {
  discoverDatabaseFiles as discoverDatabaseFilesInDir,
  scanDatabaseEvents as scanDatabaseEventsWithContext,
  type DiscoveredDbStat,
  type UsageScanContext,
} from '../usage-scanner.js';
import { buildPricingWarningCodes, buildUsageSummaryReport } from '../usage-report.js';
import { computeUsageEventsDigest, queryInMemoryUsageEventsPage } from '../usage-events-query.js';
import {
  extractQuotaCycleSnapshots,
  type QuotaCycleObservationInput,
  type QuotaCycleSnapshotInput,
  type QuotaCycleSnapshotQueryOptions,
  type QuotaCycleSnapshotRow,
} from '../quota-cycle-snapshots.js';
import type { UsageStatsManager } from '../usage.js';
import { MAX_CUSTOM_SUMMARY_CACHE_ENTRIES } from './manager-state.js';


export async function getQuotaCycleSnapshots(this: UsageStatsManager, options?: QuotaCycleSnapshotQueryOptions): Promise<QuotaCycleSnapshotRow[]> {
    try {
      return await this.ledger.loadQuotaCycleSnapshots(options);
    } catch {
      return [];
    }
  }


  /**
   * AntigravityBox 扩展 — 列举所有发现的会话数据库及其聚合统计。
   * 只读；不含对话内容与完整路径（隐私语义与 getUsageEvents 一致，文件名仅作会话标识）。
   */
export async function conversationOverview(this: UsageStatsManager): Promise<{
    conversations: Array<{ file: string; sizeBytes: number; mtimeMs: number; requests: number; tokens: number; lastTs: number; models: number }>;
  }> {
    const paths = (await this.discoverDatabaseFiles()).filter(p => !/-shm$|-wal$/.test(p));
    const byDb = new Map<string, { requests: number; tokens: number; lastTs: number; models: Set<string> }>();
    try {
      const events = await this.ledger.load();
      for (const ev of events) {
        if (!ev.db_file || ev.db_file === 'recovered_session.db' || ev.db_file === 'recovered_enterprise_session.db') continue;
        const base = basename(ev.db_file);
        for (const key of [ev.db_file, base]) {
          const agg = byDb.get(key) ?? { requests: 0, tokens: 0, lastTs: 0, models: new Set<string>() };
          agg.requests += 1;
          agg.tokens += ev.total_tokens ?? 0;
          if ((ev.timestamp_seconds ?? 0) > agg.lastTs) agg.lastTs = ev.timestamp_seconds ?? 0;
          if (ev.model) agg.models.add(ev.model);
          byDb.set(key, agg);
        }
      }
    } catch { /* 账本不可用：文件清单照常，统计为零 */ }
    const list = await Promise.all(paths.map(async (p) => {
      const name = basename(p);
      const agg = byDb.get(name);
      let sizeBytes = 0;
      let mtimeMs = 0;
      try { const st = await lstat(p); sizeBytes = st.size; mtimeMs = st.mtimeMs; } catch { /* 文件刚被移走 */ }
      return {
        file: name,
        sizeBytes,
        mtimeMs,
        requests: agg?.requests ?? 0,
        tokens: agg?.tokens ?? 0,
        lastTs: agg?.lastTs ?? 0,
        models: agg?.models.size ?? 0,
      };
    }));
    list.sort((a, b) => Math.max(b.mtimeMs, b.lastTs * 1000) - Math.max(a.mtimeMs, a.lastTs * 1000));
    return { conversations: list };
  }


  /** 只读访问已落库账本事件（供独立诊断模块按会话体检复用，避免继续膨胀 usage.ts）。 */
export async function loadLedgerEvents(this: UsageStatsManager): Promise<LedgerEvent[]> {
    return this.ledger.load().catch(() => [] as LedgerEvent[]);
  }


  /** AntigravityBox 扩展 — 单会话库的逐请求明细（指标脱敏，不含路径与对话内容）。 */
export async function conversationEvents(this: UsageStatsManager, file: string): Promise<Array<LedgerEvent & { db_file?: string }>> {
    const clean = String(file ?? '').trim();
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
      throw new Error('invalid conversation file');
    }
    const events = await this.ledger.load().catch(() => [] as LedgerEvent[]);
    return events
      .filter(ev => {
        if (!ev.db_file || ev.db_file === 'recovered_session.db' || ev.db_file === 'recovered_enterprise_session.db') return false;
        return ev.db_file === clean || basename(ev.db_file) === clean;
      })
      .sort((a, b) => (a.timestamp_seconds ?? 0) - (b.timestamp_seconds ?? 0));
  }


