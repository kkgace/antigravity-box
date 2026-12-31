/**
 * UsageStatsManager — 数据库发现、单库事件扫描、用量请求行查询与扫描快照管理。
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


  /**
   * 发现全部会话数据库；修改时间仅决定读取顺序，默认不截断统计范围。
   */
export async function discoverDatabaseFiles(this: UsageStatsManager, maxFiles = Number.POSITIVE_INFINITY): Promise<string[]> {
    const res = await discoverDatabaseFilesInDir(this.geminiDir, this.dataDirectoryNames, this.discoveredStats, maxFiles);
    this.discoveryErrors = res.errors;
    this.lastDiscoveredDatabaseCount = res.discoveredCount;
    return res.paths;
  }


export function scanContext(this: UsageStatsManager): UsageScanContext {
    return {
      discoveredStats: this.discoveredStats,
      fileCache: this.fileCache,
      setFileCacheEntry: (dbPath, entry) => this.setFileCacheEntry(dbPath, entry),
      markFileCacheDirty: () => { this.fileCacheDirty = true; },
      lookupObservedContext: (ts) => this.lookupObservedContext(ts),
      loadUsageLedger: () => this.loadUsageLedger(),
      upsertLedger: (event) => this.upsertLedger(event),
      getLedgerEvent: (eventKey) => this.usageLedgerEvents.get(eventKey),
      allowLedgerFlushedCacheHit: (fp) => Boolean(
        this.largeLedger &&
        !this.ledgerUnavailable &&
        this.largeLedgerBaselinePresent &&
        this.isLocalSourceFingerprintCommitted(fp)
      ),
    };
  }


  /**
   * 解析单数据库中的 Token 生成事件（按文件 mtimeMs、size 与 WAL 变动增量缓存；遇并发读写或新建初始化库自动退避重试）
   */
export async function scanDatabaseEvents(this: UsageStatsManager, dbPath: string, bypassCache = false, signal?: AbortSignal): Promise<{
    events: GenerationEvent[];
    generationsScanned: number;
    skippedLargeRecords: number;
    excludedForkedGenIndices?: number[];
    sourceReceipt?: LocalSourceReceipt;
    hasError?: boolean;
    error?: string;
    usedCached?: boolean;
    cacheHit?: boolean;
  }> {
    const res = await scanDatabaseEventsWithContext(this.scanContext(), dbPath, bypassCache, signal);
    this.recordExcludedForkedClones(dbPath, res.excludedForkedGenIndices);
    return res;
  }


  /** Privacy-preserving request rows: metrics only, no database paths or conversation content. */
export async function getUsageEvents(this: UsageStatsManager, 
    period: string,
    query = '',
    offset = 0,
    limit = 200,
    snapshotId?: string,
    pin = false,
    force = false,
    accountId?: string,
    environmentId?: string,
    customRange?: CustomDateRange,
    cursor?: string
  ) {
    if (period === 'custom' && !snapshotId && !customRange) {
      throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
    }
    const inheritedCustomRange = period === 'custom' && !customRange && snapshotId
      ? (this.snapshots.get(snapshotId)?.ledger?.customRange ?? this.snapshots.get(snapshotId)?.summary.custom_range)
      : undefined;
    const resolvedCustomRange = period === 'custom' ? (customRange ?? inheritedCustomRange) : undefined;
    if (period === 'custom' && force && !resolvedCustomRange) {
      throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
    }
    const accKey = accountId || 'all';
    const envKey = environmentId || 'all';
    const cacheKey = this.getSummaryCacheKey(accKey, envKey, resolvedCustomRange);
    if (!snapshotId || force) await this.getUsageSummary(force, accountId, environmentId, resolvedCustomRange);
    let snapshot = (!force && snapshotId)
      ? this.snapshots.get(snapshotId)
      : this.snapshots.get(this.cachedSummariesByAccount.get(cacheKey)?.data.snapshot_id ?? '');
    if (!snapshotId && (!snapshot || snapshot.expires < Date.now())) {
      const refreshed = await this.getUsageSummary(true, accountId, environmentId, resolvedCustomRange);
      snapshot = this.snapshots.get(refreshed.snapshot_id ?? '');
    }
    if (!snapshot || snapshot.expires<Date.now()) throw Error(bt('usage.err.snapshot_expired'));
    if (pin) snapshot.pins++;
    if (snapshot.pins > 0) snapshot.expires = Date.now()+600000;
    const effectiveCustomRange = period === 'custom'
      ? (resolvedCustomRange ?? snapshot.ledger?.customRange ?? snapshot.summary.custom_range)
      : undefined;
    if (period === 'custom' && !effectiveCustomRange) {
      throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
    }
    if (snapshot.ledger) {
      const snapshotAccountId = snapshot.ledger.accountId ?? 'all';
      if (accountId && snapshotAccountId !== 'all' && accountId !== snapshotAccountId) {
        throw Error(bt('usage.err.snapshot_account_mismatch'));
      }
      const snapshotEnvId = snapshot.ledger.environmentId ?? 'all';
      if (environmentId && snapshotEnvId !== 'all' && environmentId !== snapshotEnvId) {
        throw Error(bt('usage.err.snapshot_account_mismatch'));
      }
      const effectiveAccountId = accountId || snapshotAccountId;
      const effectiveEnvironmentId = environmentId || snapshotEnvId;
      const targetEmail = this.knownAccounts.find(account => account.id === effectiveAccountId)?.email;
      const effectiveSnapshot = (effectiveAccountId === snapshotAccountId && effectiveEnvironmentId === snapshotEnvId)
        ? snapshot.ledger
        : { ...snapshot.ledger, accountId: effectiveAccountId, environmentId: effectiveEnvironmentId };
      const cleanCursor = typeof cursor === 'string' && cursor.trim().length > 0 ? cursor.trim() : undefined;
      const page = await this.ledger.events({
        snapshot: effectiveSnapshot,
        period,
        query: query.slice(0, 200),
        offset: Math.max(0, Math.floor(offset) || 0),
        limit: Math.min(500, Math.max(1, Math.floor(limit) || 200)),
        ...(cleanCursor ? { cursor: cleanCursor } : {}),
        targetEmail,
        environmentId: effectiveEnvironmentId,
        ...(effectiveCustomRange ? { customRange: effectiveCustomRange } : {}),
      });
      return { ...page, generated_at: snapshot.summary.generated_at, snapshot_id: snapshot.summary.snapshot_id, availability: snapshot.summary.availability, scope: snapshot.summary.scan_scope_description };
    }
    const page = queryInMemoryUsageEventsPage({
      snapshot: snapshot as any,
      period,
      query,
      offset,
      limit,
      accountId,
      environmentId,
      customRange: effectiveCustomRange,
      cursor,
      knownAccounts: this.knownAccounts,
      memoryCursorKey: this.memoryCursorKey,
      resolvePricing: (pricingSource, model, timestampSeconds) =>
        this.resolvePricing(pricingSource, model, timestampSeconds),
      resolveCost: (event, price) => this.lockedCost(event, price),
    });
    if (this.rateLocksDirty) {
      this.rateLocksDirty = false;
      await this.saveRateLocks().catch(() => {});
    }
    return page;
  }


export function releaseSnapshot(this: UsageStatsManager, id: string) {
    const snapshot = this.snapshots.get(id);
    if (snapshot) { snapshot.pins = Math.max(0, snapshot.pins - 1); snapshot.expires = Date.now()+600000; }
    this.pruneSnapshots();
  }

export function pruneSnapshots(this: UsageStatsManager) {
    const now = Date.now();
    const activeSummarySnapshotIds = new Set<string>();
    for (const entry of this.cachedSummariesByAccount.values()) {
      if (entry.expiresAt > now && entry.data.snapshot_id) {
        activeSummarySnapshotIds.add(entry.data.snapshot_id);
      }
    }
    const maxUnpinned = Math.max(16, MAX_CUSTOM_SUMMARY_CACHE_ENTRIES + 8);
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.expires < now) {
        this.snapshots.delete(id);
      } else if (snapshot.pins === 0 && !activeSummarySnapshotIds.has(id) && this.snapshots.size > maxUnpinned) {
        this.snapshots.delete(id);
      }
    }
  }


export function computeEventsDigest(this: UsageStatsManager, events: readonly GenerationEvent[]): string {
    return computeUsageEventsDigest(events, this.rateLocks);
  }


  /**
   * 收集并聚合全量 Token 统计与 API 账单报告（带 30 秒内存 TTL 缓存与扫描基线解耦复用）
   */
export function cancelRead(this: UsageStatsManager) { this.scanAbort?.abort(new Error(bt('usage.err.read_cancelled'))); return !!this.scanAbort; }


