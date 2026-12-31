/**
 * UsageStatsManager — 汇总缓存键管理与核心 getUsageSummary/collectUsage 聚合主流程。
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


export function getSummaryCacheKey(this: UsageStatsManager, accountId?: string, environmentId?: string, customRange?: CustomDateRange): string {
    const base = `${accountId || 'all'}|env:${environmentId || 'all'}`;
    return customRange ? `${base}|${formatCustomRangeCacheKey(customRange)}` : base;
  }


export function clearSummaryCache(this: UsageStatsManager): void {
    this.cachedSummariesByAccount.clear();
    this.lastAggregationKeysByAccount.clear();
    this.customSummaryKeysOrder = [];
  }


export function invalidateScanBaselines(this: UsageStatsManager, options?: { resetArchivedFlush?: boolean }): void {
    this.lastLargeLedgerScanAtMs = 0;
    this.lastLargeLedgerScanMeta = null;
    this.lastSmallScanCache = null;
    if (options?.resetArchivedFlush) {
      this.archivedLedgerFlushedStamp = '';
    }
  }


export function setSummaryCacheEntry(this: UsageStatsManager, 
    cacheKey: string,
    data: TokenUsageSummary,
    expiresAt: number,
    customRange?: CustomDateRange
  ): void {
    this.cachedSummariesByAccount.set(cacheKey, { data, expiresAt });
    if (customRange || cacheKey.includes('|custom:')) {
      this.customSummaryKeysOrder = this.customSummaryKeysOrder.filter(k => k !== cacheKey);
      this.customSummaryKeysOrder.push(cacheKey);
      while (this.customSummaryKeysOrder.length > MAX_CUSTOM_SUMMARY_CACHE_ENTRIES) {
        const evictedKey = this.customSummaryKeysOrder.shift();
        if (!evictedKey) break;
        const evicted = this.cachedSummariesByAccount.get(evictedKey);
        this.cachedSummariesByAccount.delete(evictedKey);
        this.lastAggregationKeysByAccount.delete(evictedKey);
        const snapId = evicted?.data.snapshot_id;
        if (snapId) {
          const snap = this.snapshots.get(snapId);
          if (snap && snap.pins === 0) {
            this.snapshots.delete(snapId);
          }
        }
      }
    }
  }


export function touchCustomSummaryCacheOrder(this: UsageStatsManager, cacheKey: string): void {
    if (!cacheKey.includes('|custom:')) return;
    this.customSummaryKeysOrder = this.customSummaryKeysOrder.filter(k => k !== cacheKey);
    this.customSummaryKeysOrder.push(cacheKey);
  }


export function buildLargeLedgerAggregationKey(this: UsageStatsManager, 
    revision: string,
    pricingWindowSig: string,
    rawPricing: Record<string, ApiPricingEntry>,
    accKey: string,
    envKey: string,
    skippedLargeRecords: number,
    customKey: string
  ): string {
    return JSON.stringify([
      revision,
      this.calendarKey(),
      pricingWindowSig,
      getCachedPricingTableDigest(rawPricing),
      accKey,
      envKey,
      this.knownAccounts,
      this.remoteSyncRevision,
      this.onlineRemoteEnvSig,
      skippedLargeRecords,
      customKey,
    ]);
  }

export async function getUsageSummary(this: UsageStatsManager, forceRefresh = false, accountId?: string, environmentId?: string, customRange?: CustomDateRange): Promise<TokenUsageSummary> {
    while (this.pricingMutation) await this.pricingMutation.catch(() => {});
    const accKey = accountId || 'all';
    const envKey = environmentId || 'all';
    const cacheKey = this.getSummaryCacheKey(accKey, envKey, customRange);
    const existing = this.inFlightByKey.get(cacheKey);
    if (existing) {
      if (!forceRefresh || existing.forced) return existing.promise;
      let pending = this.pendingForcedByKey.get(cacheKey);
      if (!pending) {
        pending = existing.promise
          .catch(() => {})
          .then(() => this.getUsageSummary(true, accountId, environmentId, customRange))
          .finally(() => {
            if (this.pendingForcedByKey.get(cacheKey) === pending) {
              this.pendingForcedByKey.delete(cacheKey);
            }
          });
        this.pendingForcedByKey.set(cacheKey, pending);
      }
      return pending;
    }
    const work = this.collectUsage(forceRefresh, accountId, environmentId, customRange);
    const entry = { promise: work, forced: forceRefresh };
    this.inFlightByKey.set(cacheKey, entry);
    try {
      return await work;
    } finally {
      if (this.inFlightByKey.get(cacheKey) === entry) {
        this.inFlightByKey.delete(cacheKey);
      }
    }
  }

export async function collectUsage(this: UsageStatsManager, forceRefresh: boolean, accountId?: string, environmentId?: string, customRange?: CustomDateRange): Promise<TokenUsageSummary> {
    const currentMappingEpoch = getModelMappingEpoch();
    if (currentMappingEpoch !== this.lastScanMappingEpoch) {
      this.lastScanMappingEpoch = currentMappingEpoch;
      this.invalidateUnresolvedModelCache();
      this.clearSummaryCache();
      this.invalidateScanBaselines();
    }
    const accKey = accountId || 'all';
    const envKey = environmentId || 'all';
    const customKey = customRange ? formatCustomRangeCacheKey(customRange) : '';
    const cacheKey = this.getSummaryCacheKey(accKey, envKey, customRange);
    const nowMs = Date.now();
    const cachedByAcc = this.cachedSummariesByAccount.get(cacheKey);
    if (
      !forceRefresh &&
      cachedByAcc &&
      nowMs < cachedByAcc.expiresAt &&
      this.periodKey === this.calendarKey() &&
      cachedByAcc.data.failed_databases_count === 0 &&
      (cachedByAcc.data.remote_sync_revision ?? 0) === this.remoteSyncRevision
    ) {
      this.touchCustomSummaryCacheOrder(cacheKey);
      return cachedByAcc.data;
    }

    await this.loadPersistentFileCache();
    if (forceRefresh && this.ledgerUnavailable && !this.ledgerCorrupt) {
      this.ledgerUnavailable = false;
      for (const warning of this.storageWarnings) {
        if (/用量总账未能保存|Failed to save usage ledger/i.test(warning)) {
          this.storageWarnings.delete(warning);
        }
      }
    }

    const canReuseLargeScan = (tsMs: number): boolean => Boolean(
      !forceRefresh &&
      this.largeLedger &&
      this.largeLedgerBaselinePresent &&
      !this.ledgerUnavailable &&
      this.lastLargeLedgerScanMeta &&
      this.lastLargeLedgerScanMeta.failedDatabasesCount === 0 &&
      this.lastLargeLedgerScanMeta.skippedLargeRecords === 0 &&
      (tsMs - this.lastLargeLedgerScanAtMs) < 30_000
    );
    const canReuseSmallScan = (tsMs: number): boolean => Boolean(
      !forceRefresh &&
      !this.largeLedger &&
      !this.ledgerUnavailable &&
      !this.usageLedgerDirty &&
      this.lastSmallScanCache &&
      this.lastSmallScanCache.failedDatabasesCount === 0 &&
      this.lastSmallScanCache.skippedLargeRecords === 0 &&
      this.lastSmallScanCache.remoteSyncRevision === this.remoteSyncRevision &&
      this.lastSmallScanCache.mappingEpoch === currentMappingEpoch &&
      this.periodKey === this.calendarKey() &&
      (tsMs - this.lastSmallScanCache.scannedAtMs) < 30_000
    );

    // 若已有并发扫盘在进行，且当前并非需要覆盖的非强制强制冲突，等待该单飞扫盘结束再复用结果
    while (this.scanInFlight && (!forceRefresh || this.scanInFlight.forced)) {
      await this.scanInFlight.promise.catch(() => {});
      if (canReuseLargeScan(Date.now()) || canReuseSmallScan(Date.now())) break;
    }
    if (this.scanInFlight && forceRefresh && !this.scanInFlight.forced) {
      await this.scanInFlight.promise.catch(() => {});
    }

    const postWaitNowMs = Date.now();
    const reuseRecentLargeScan = canReuseLargeScan(postWaitNowMs);
    const reuseRecentSmallScan = !reuseRecentLargeScan && canReuseSmallScan(postWaitNowMs);

    let allEvents: GenerationEvent[] = [];
    let dbPaths: string[] = [];
    let liveFileNames: string[] = [];
    let archivedDbCount = 0;
    let archivedStampParts: string[] = [];
    let archivedStamp = '';
    let shouldFlushArchivedToLargeLedger = false;
    let generationsScanned = 0;
    let skippedLargeRecords = 0;
    let failedDatabasesCount = 0;
    let cachedDatabasesCount = 0;
    let diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']> = [];
    let allCacheHits = false;
    let clearedMemoryDuringLargeScan = false;
    let reusedSmallScan = false;
    let liveEventsCount = 0;
    let precomputedEventsDigest: string | undefined;

    if (reuseRecentLargeScan) {
      const meta = this.lastLargeLedgerScanMeta!;
      liveFileNames = meta.liveFiles;
      archivedDbCount = meta.archivedDbCount;
      generationsScanned = meta.generationsScanned;
      skippedLargeRecords = meta.skippedLargeRecords;
      failedDatabasesCount = meta.failedDatabasesCount;
      diagnostics = meta.diagnostics;
      allCacheHits = true;
    } else if (reuseRecentSmallScan) {
      const snap = this.lastSmallScanCache!;
      allEvents = snap.allEvents;
      liveEventsCount = snap.liveEventsCount;
      dbPaths = snap.dbPaths;
      liveFileNames = snap.dbPaths.map(p => basename(p));
      archivedDbCount = snap.archivedDbCount;
      cachedDatabasesCount = snap.cachedDatabasesCount;
      generationsScanned = snap.generationsScanned;
      skippedLargeRecords = snap.skippedLargeRecords;
      failedDatabasesCount = snap.failedDatabasesCount;
      diagnostics = snap.diagnostics;
      allCacheHits = snap.allCacheHits;
      archivedStampParts = snap.archivedStampParts;
      if (snap.rateLocksRevision === this.rateLocksRevision && snap.pricingRevision === this.getPricingRevision()) {
        precomputedEventsDigest = snap.eventsDigest;
      }
      reusedSmallScan = true;
    } else {
      const abort = new AbortController();
      this.scanAbort = abort;
      const timer = setTimeout(() => abort.abort(new Error(bt('usage.err.read_timeout_budget'))), 30000);
      timer.unref();
      let releaseScan!: () => void;
      const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
      const scanEntry = { promise: scanGate, forced: forceRefresh };
      this.scanInFlight = scanEntry;
      try {
      const signal = abort.signal;
      if (forceRefresh || this.fileCache.size > 0 || this.largeLedger) {
        await this.refreshCommittedLocalSourceReceipts();
        await this.loadUsageLedger();
      }
      dbPaths = await this.discoverDatabaseFiles();
      liveFileNames = dbPaths.map(p => basename(p));
      failedDatabasesCount = this.discoveryErrors.length;
      diagnostics = [...this.discoveryErrors];
      const category = (message = '') => /取消|超过预算|整体预算|总账操作超时|bounded read budget|30-second total budget|cancel|timeout|aborted/i.test(message) ? bt('usage.diag.cancelled_or_budget') : /时间|timestamp/i.test(message) ? bt('usage.diag.incomplete_time') : /unable to open|permission|denied|not permitted/i.test(message) ? bt('usage.diag.cannot_open') : /no such table|no such column/i.test(message) ? bt('usage.diag.unsupported_schema') : /locked|busy/i.test(message) ? bt('usage.diag.db_busy') : /maxBuffer|stdout.*length|单批|batch budget|超出/i.test(message) ? bt('usage.diag.batch_budget') : /malformed|not a database/i.test(message) ? bt('usage.diag.corrupt_format') : bt('usage.diag.incomplete');

      let nextDatabase=0;
      allCacheHits = dbPaths.length > 0;
      let flushGate: Promise<void> = Promise.resolve();
      const runBatchFlush = (fn: () => Promise<void>): Promise<void> => {
        const next = flushGate.catch(() => {}).then(fn);
        flushGate = next;
        return next;
      };
      await Promise.all(Array.from({length:Math.min(8,dbPaths.length)},async()=>{
      while(nextDatabase<dbPaths.length) {
        if(signal.aborted){allCacheHits=false;break;}
        const p=dbPaths[nextDatabase++]!;
        // forceRefresh 绕过内存摘要 TTL 并重新读取目录与全部 .db/.db-wal 物理 stat；
        // 对物理指纹完全一致且无错误的历史静态库直接命中 fileCache，消除全盘冷重扫引发的 30s 超时。
        const cachedEntry = this.fileCache.get(p);
        const bypassFileCache = Boolean(
          cachedEntry && (
            !isFileCacheEntryReusable(cachedEntry) ||
            (forceRefresh && (cachedEntry.skippedLargeRecords ?? 0) > 0)
          )
        );
        const res = await this.scanDatabaseEvents(p, bypassFileCache, signal);
        this.recordExcludedForkedClones(p, res.excludedForkedGenIndices);
        if (!res.cacheHit) allCacheHits = false;
        const sourceCommitted = Boolean(
          res.sourceReceipt &&
          this.isLocalSourceFingerprintCommitted({
            sourceId: res.sourceReceipt.source_id,
            mtimeMs: res.sourceReceipt.mtime_ms,
            size: res.sourceReceipt.size,
            walMtimeMs: res.sourceReceipt.wal_mtime_ms,
            walSize: res.sourceReceipt.wal_size,
            projectionVersion: res.sourceReceipt.projection_version,
          })
        );
        if (this.largeLedger && !this.ledgerUnavailable) {
          if (!sourceCommitted) {
            for (const event of res.events) this.upsertLedger(event);
            if (!res.hasError && res.sourceReceipt) {
              this.pendingLocalSourceReceipts.set(res.sourceReceipt.source_id, res.sourceReceipt);
              this.usageLedgerDirty = true;
            }
          }
          if (this.pendingLedgerEvents.size >= 10_000) {
            await runBatchFlush(async () => {
              if (this.pendingLedgerEvents.size < 10_000 || this.ledgerUnavailable) return;
              await this.saveUsageLedger();
              if (!this.ledgerUnavailable) {
                this.clearLedgerEventsMap();
                clearedMemoryDuringLargeScan = true;
              }
            });
          }
        } else {
          for (const ev of res.events) allEvents.push(ev);
          if (!res.hasError && res.sourceReceipt && !sourceCommitted) {
            this.pendingLocalSourceReceipts.set(res.sourceReceipt.source_id, res.sourceReceipt);
            this.usageLedgerDirty = true;
          }
          if (allEvents.length > 50_000 && !this.ledgerUnavailable) {
            await runBatchFlush(async () => {
              if (allEvents.length <= 50_000 || this.ledgerUnavailable) return;
              await this.loadUsageLedger();
              if (!this.ledgerUnavailable) {
                this.largeLedger = true;
                const batch = allEvents.splice(0, allEvents.length);
                for (const event of batch) this.upsertLedger(event);
                await this.saveUsageLedger();
                if (this.ledgerUnavailable) {
                  for (const ev of batch) {
                    if (!ev.event_key || !this.pendingLedgerEvents.has(ev.event_key)) allEvents.push(ev);
                  }
                } else {
                  this.clearLedgerEventsMap();
                  clearedMemoryDuringLargeScan = true;
                }
              }
            });
          }
        }
        generationsScanned += res.generationsScanned;
        skippedLargeRecords += res.skippedLargeRecords;
        if (res.hasError) failedDatabasesCount++;
        if (res.usedCached) cachedDatabasesCount++;
        const cached = this.fileCache.get(p);
        diagnostics.push({ id: createHash('sha256').update(p).digest('hex').slice(0,10),
          state: res.hasError ? (res.events.length ? 'cached_or_partial' : 'failed') : 'read',
          category: res.hasError ? category(res.error) : bt('usage.diag.read'), lastSuccessAt: cached?.lastSuccessAt });
      }
      }));
      await flushGate.catch(() => {});
      if (this.ledgerUnavailable && this.pendingLedgerEvents.size > 0) {
        for (const ev of this.pendingLedgerEvents.values()) allEvents.push(ev);
      }

      for(const path of dbPaths.slice(nextDatabase)) {
        allCacheHits = false;
        const cached=this.fileCache.get(path);failedDatabasesCount++;
        if(cached){for (const ev of cached.events) allEvents.push(ev);cachedDatabasesCount++;generationsScanned+=cached.generationsScanned;skippedLargeRecords+=cached.skippedLargeRecords;}
        diagnostics.push({id:createHash('sha256').update(path).digest('hex').slice(0,10),state:cached?'cached_or_partial':'failed',category:bt('usage.diag.cancelled_or_budget'),lastSuccessAt:cached?.lastSuccessAt});
      }

      await this.loadArchivedEvents();
      await this.loadUsageLedger();
      await this.purgePendingForkedClones();

      if (this.archivedByDb.size > 0) {
        const allowedDirs = new Set<string>(this.dataDirectoryNames);
        const liveDbKeys = new Set(dbPaths.map(p => this.normalizeArchivedDbKey(p).key));
        const activeArchEntries: Array<[string, { archivedAt: string; generationsScanned: number; skippedLargeRecords: number; events: GenerationEvent[] }]> = [];
        for (const [archKey, archEntry] of this.archivedByDb.entries()) {
          const slashIdx = archKey.indexOf('/');
          const dirName = slashIdx > 0 ? archKey.slice(0, slashIdx) : 'antigravity';
          if (!allowedDirs.has(dirName) || liveDbKeys.has(archKey)) continue;
          archivedDbCount++;
          generationsScanned += archEntry.generationsScanned;
          skippedLargeRecords += archEntry.skippedLargeRecords;
          archivedStampParts.push(`${archKey}:${archEntry.events.length}:${archEntry.archivedAt}`);
          activeArchEntries.push([archKey, archEntry]);
        }
        archivedStamp = archivedStampParts.join(';');
        const skipLargeArchivedPush = Boolean(
          this.largeLedger &&
          !this.ledgerUnavailable &&
          this.largeLedgerBaselinePresent &&
          archivedStamp.length > 0 &&
          archivedStamp === this.archivedLedgerFlushedStamp
        );
        if (!skipLargeArchivedPush) {
          shouldFlushArchivedToLargeLedger = Boolean(this.largeLedger && !this.ledgerUnavailable && archivedStamp.length > 0);
          const seenEventKeys = new Set<string>();
          for (const ev of allEvents) {
            if (ev.event_key) seenEventKeys.add(ev.event_key);
          }
          for (const [, archEntry] of activeArchEntries) {
            for (const ev of archEntry.events) {
              if (ev.event_key) {
                if (seenEventKeys.has(ev.event_key)) continue;
                seenEventKeys.add(ev.event_key);
              }
              allEvents.push(ev);
            }
          }
        }
        if (dbPaths.length === 0 && archivedDbCount > 0 && failedDatabasesCount === 0) {
          allCacheHits = true;
        }
      }

      // 大账本模式下在释放 scanInFlight 前完成增量入库与基线快照更新，使并发筛选请求立刻复用本次扫描结果
      if (this.largeLedger && !this.ledgerUnavailable) {
        for (const event of allEvents) this.upsertLedger(event);
        await this.saveUsageLedger();
        if (!this.ledgerUnavailable) {
          this.largeLedgerBaselinePresent = true;
          this.compactFileCacheForLargeLedger();
          if (shouldFlushArchivedToLargeLedger && archivedStamp) {
            this.archivedLedgerFlushedStamp = archivedStamp;
          }
          this.lastLargeLedgerScanAtMs = Date.now();
          this.lastLargeLedgerScanMeta = {
            dbPathsCount: dbPaths.length,
            archivedDbCount,
            generationsScanned,
            skippedLargeRecords,
            failedDatabasesCount,
            diagnostics,
            liveFiles: liveFileNames,
            lastDiscoveredDatabaseCount: this.lastDiscoveredDatabaseCount || dbPaths.length,
          };
        }
        void this.savePersistentFileCache();
      }
      } finally {
        clearTimeout(timer);
        if (this.scanAbort === abort) this.scanAbort = undefined;
        if (this.scanInFlight === scanEntry) this.scanInFlight = undefined;
        releaseScan();
      }
    }
    if (this.autoRemotePricingSync && Date.now() >= this.nextAutoSyncAt) {
      void this.syncRemotePricing().catch(() => {});
    }
    const runLargeLedgerAggregate = async (): Promise<TokenUsageSummary | null> => {
      if (!reuseRecentLargeScan && !this.lastLargeLedgerScanMeta) {
        void this.savePersistentFileCache();
        for (const event of allEvents) this.upsertLedger(event);
        await this.saveUsageLedger();
        if (this.ledgerUnavailable) {
          const existingKeys = new Set(allEvents.map(ev => ev.event_key).filter(Boolean));
          for (const ev of this.pendingLedgerEvents.values()) {
            if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
          }
          return null;
        }
        if (shouldFlushArchivedToLargeLedger && archivedStamp) {
          this.archivedLedgerFlushedStamp = archivedStamp;
        }
        this.lastLargeLedgerScanAtMs = Date.now();
        this.lastLargeLedgerScanMeta = {
          dbPathsCount: dbPaths.length,
          archivedDbCount,
          generationsScanned,
          skippedLargeRecords,
          failedDatabasesCount,
          diagnostics,
          liveFiles: liveFileNames,
          lastDiscoveredDatabaseCount: this.lastDiscoveredDatabaseCount || dbPaths.length,
        };
      }
      if (this.ledgerUnavailable) {
        const existingKeys = new Set(allEvents.map(ev => ev.event_key).filter(Boolean));
        for (const ev of this.pendingLedgerEvents.values()) {
          if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
        }
        return null;
      }
      const rawPricing = await this.getBillingPricingTable();
      if (this.rateLocksUnavailable && !this.pricingWarnings.some(w => /费率账本|rate ledger/i.test(w))) this.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_no_reprice'));
      const revision = await this.ledger.version();
      const nowSecForLarge = Math.floor(Date.now() / 1000);
      const pricingWindowSig = computeActivePricingWindowSignature(rawPricing, nowSecForLarge);
      const aggregateKey = this.buildLargeLedgerAggregationKey(
        revision,
        pricingWindowSig,
        rawPricing,
        accKey,
        envKey,
        skippedLargeRecords,
        customKey
      );
      const prior = this.cachedSummariesByAccount.get(cacheKey)?.data;
      const existingSnapshot = prior?.snapshot_id ? this.snapshots.get(prior.snapshot_id) : undefined;
      const effectiveDbCount = reuseRecentLargeScan ? this.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
      const effectiveDiscoveredBase = reuseRecentLargeScan ? this.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount : (this.lastDiscoveredDatabaseCount || dbPaths.length);
      const totalScanned = effectiveDbCount + archivedDbCount;
      const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
      if (prior && existingSnapshot?.ledger && this.lastAggregationKeysByAccount.get(cacheKey) === aggregateKey && await this.ledger.renew(existingSnapshot.ledger)) {
        const reusedWarnings = [...this.pricingWarnings, ...this.storageWarnings];
        const availability = failedDatabasesCount > 0 || skippedLargeRecords > 0 || this.storageWarnings.size > 0 || prior.unknown_time_records || prior.historical_amount_receipts?.unmatchedCount ? 'partial' : 'complete';
        const hasReadError = this.ledgerCorrupt || this.archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || (prior.unknown_time_records ?? 0) > 0;
        const reused: TokenUsageSummary = { ...prior, availability, has_error: hasReadError, hasError: hasReadError,
          databases_scanned: totalScanned, databases_discovered: totalDiscovered,
          generations_scanned: generationsScanned, skipped_large_records: skippedLargeRecords,
          failed_databases_count: failedDatabasesCount, database_diagnostics: diagnostics, last_attempt_at: Math.floor(Date.now() / 1000),
          pricing_warnings: reusedWarnings, pricing_warning_codes: buildPricingWarningCodes(reusedWarnings) };
        existingSnapshot.expires = Date.now() + 600000;
        existingSnapshot.summary = reused;
        this.setSummaryCacheEntry(cacheKey, reused, Date.now() + (failedDatabasesCount > 0 ? 2000 : 30000), customRange);
        return reused;
      }
      const aggregated = await this.ledger.aggregate({
        prices: rawPricing,
        accountId,
        environmentId: envKey,
        environments: this.onlineRemoteEnvironments,
        remoteSyncRevision: this.remoteSyncRevision,
        accounts: this.knownAccounts,
        liveFiles: liveFileNames,
        now: Math.floor(Date.now() / 1000),
        ...(customRange ? { customRange } : {}),
      });
      const largeStorageWarnings = new Set(this.storageWarnings);
      if (aggregated.ledger_review_records) largeStorageWarnings.add(bt('usage.warn.ledger_review_needed'));
      const largeWarnings = [...this.pricingWarnings, ...largeStorageWarnings];
      const availability = failedDatabasesCount > 0 || skippedLargeRecords > 0 || largeStorageWarnings.size > 0 || aggregated.unknown_time_records || aggregated.historical_amount_receipts?.unmatchedCount ? 'partial' : 'complete';
      const hasReadError = this.ledgerCorrupt || this.archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || (aggregated.unknown_time_records ?? 0) > 0;
      const aggPublic: typeof aggregated & { healed_unpriced_count?: number } = { ...aggregated };
      delete aggPublic.healed_unpriced_count;
      const result: TokenUsageSummary = { ...aggPublic, availability, has_error: hasReadError, hasError: hasReadError,
        priced_models: aggregated.all_time.priced_models, unpriced_models: aggregated.all_time.unpriced_models,
        databases_scanned: totalScanned, databases_discovered: totalDiscovered,
        generations_scanned: generationsScanned, skipped_large_records: skippedLargeRecords, failed_databases_count: failedDatabasesCount,
        database_diagnostics: diagnostics, scan_scope_description: bt('usage.scope.indexed_ledger'),
        pricing_warnings: largeWarnings, pricing_warning_codes: buildPricingWarningCodes(largeWarnings) };
      const id = result.snapshot_id!;
      const previous = this.snapshots.get(id);
      if (previous) result.generated_at = previous.summary.generated_at;
      this.snapshots.set(id, { summary: result, ledger: aggregated.ledger_snapshot, events: [], prices: {}, rawPricing,
        expires: Date.now() + 600000, pins: previous?.pins ?? 0 });
      const ledgerVersion = JSON.stringify([aggregated.ledger_snapshot.revision, aggregated.ledger_snapshot.rateRevision]);
      const postPricingWindowSig = computeActivePricingWindowSignature(rawPricing, Math.floor(Date.now() / 1000));
      this.lastAggregationKeysByAccount.set(
        cacheKey,
        this.buildLargeLedgerAggregationKey(
          ledgerVersion,
          postPricingWindowSig,
          rawPricing,
          accKey,
          envKey,
          skippedLargeRecords,
          customKey
        )
      );
      await this.syncLoadedLedgerWatermarks();
      this.setSummaryCacheEntry(cacheKey, result, Date.now() + (failedDatabasesCount > 0 ? 2000 : 30000), customRange);
      this.periodKey = this.calendarKey();
      this.clearLedgerEventsMap();
      this.pruneSnapshots();
      return result;
    };
    if (this.largeLedger && !this.ledgerUnavailable) {
      const largeResult = await runLargeLedgerAggregate();
      if (largeResult) return largeResult;
    }

    if (!reusedSmallScan) {
      liveEventsCount = allEvents.length;

      for (const event of allEvents) this.upsertLedger(event);

      // 从追加型永久总账（UsageLedger）合并已离线/已归档或被官方清理的会话事件
      const seenEventKeys = new Set<string>();
      const seenDbLegacyKeys = new Set<string>();
      const uniqueLiveEvents: GenerationEvent[] = [];
      for (const ev of allEvents) {
        if (ev.event_key) {
          if (seenEventKeys.has(ev.event_key)) continue;
          seenEventKeys.add(ev.event_key);
        }
        if (ev.legacy_event_key) {
          const dbFile = 'db_file' in ev && typeof ev.db_file === 'string' ? ev.db_file : '';
          const legacySig = `${dbFile}:${ev.legacy_event_key}`;
          if (seenDbLegacyKeys.has(legacySig)) continue;
          seenDbLegacyKeys.add(legacySig);
        }
        uniqueLiveEvents.push(ev);
      }
      if (uniqueLiveEvents.length !== allEvents.length) {
        allEvents.splice(0, allEvents.length, ...uniqueLiveEvents);
      }
      const currentLegacyKeys = new Set(allEvents.map(event => event.legacy_event_key).filter(Boolean));
      for (const ledgerEv of this.usageLedgerEvents.values()) {
        if (ledgerEv.legacy_event_key) currentLegacyKeys.add(ledgerEv.legacy_event_key);
      }
      const liveSourceFiles = new Set(dbPaths.map(path => basename(path)));
      const representedFiles = new Set([...dbPaths.map(path => basename(path)), ...[...this.archivedByDb.keys()].map(path => basename(path))]);
      const mergedLedgerDbs = new Set<string>();
      for (const [evKey, ledgerEv] of this.usageLedgerEvents.entries()) {
        if (currentLegacyKeys.has(evKey)) continue;
        if (ledgerEv.legacy_event_key && seenDbLegacyKeys.has(`${ledgerEv.db_file ?? ''}:${ledgerEv.legacy_event_key}`)) continue;
        if (!ledgerEv.source_id && ledgerEv.db_file && liveSourceFiles.has(ledgerEv.db_file)) {
          this.storageWarnings.add(bt('usage.warn.ledger_missing_source_id'));
          continue;
        }
        if (!seenEventKeys.has(evKey)) {
          seenEventKeys.add(evKey);
          if (ledgerEv.legacy_event_key) seenDbLegacyKeys.add(`${ledgerEv.db_file ?? ''}:${ledgerEv.legacy_event_key}`);
          allEvents.push(ledgerEv);
          if (ledgerEv.db_file && !representedFiles.has(ledgerEv.db_file)) mergedLedgerDbs.add(ledgerEv.db_file);
        }
      }
      archivedDbCount += mergedLedgerDbs.size;
    }

    const existingAccCache = this.cachedSummariesByAccount.get(cacheKey);
    const calNowKey = this.calendarKey();
    const incompleteLargeFallback = clearedMemoryDuringLargeScan && this.ledgerUnavailable;
    if ((incompleteLargeFallback || ((allEvents.length === 0 || (dbPaths.length > 0 && cachedDatabasesCount === dbPaths.length)) && failedDatabasesCount > 0)) && existingAccCache?.data && this.periodKey === calNowKey) {
      if (existingAccCache.data.snapshot_id && this.snapshots.has(existingAccCache.data.snapshot_id)) {
        this.snapshots.get(existingAccCache.data.snapshot_id)!.expires = Date.now() + 600000;
      }
      const fallbackWarnings = [...new Set([...(existingAccCache.data.pricing_warnings ?? []), ...this.pricingWarnings, ...this.storageWarnings])];
      return {
        ...existingAccCache.data,
        failed_databases_count: failedDatabasesCount,
        has_error: true,
        hasError: true, availability: 'cached', database_diagnostics: diagnostics, last_attempt_at: Math.floor(Date.now()/1000),
        pricing_warnings: fallbackWarnings,
        pricing_warning_codes: buildPricingWarningCodes(fallbackWarnings),
      };
    }

    if (!reusedSmallScan) {
      void this.savePersistentFileCache();
      if (this.usageLedgerDirty) {
        await this.saveUsageLedger();
      }
    }
    const rawPricing = await this.getBillingPricingTable();
    await this.loadRateLocks();
    if (this.largeLedger && !this.ledgerUnavailable) {
      const largeResult = await runLargeLedgerAggregate();
      if (largeResult) return largeResult;
    }
    if (this.rateLocksUnavailable && !this.pricingWarnings.some(w => /费率账本|rate ledger/i.test(w))) this.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_no_reprice'));
    if (!this.syncReceiptsCache && !this.ledgerUnavailable) {
      await this.getSyncReceipts();
    }
    const receiptSyncTimes = new Map<string, number>();
    if (this.syncReceiptsCache) {
      for (const rec of Object.values(this.syncReceiptsCache)) {
        if (rec?.environment_id && Number(rec.committed_at) > 0) {
          const prevTs = receiptSyncTimes.get(rec.environment_id) ?? 0;
          if (rec.committed_at > prevTs) receiptSyncTimes.set(rec.environment_id, rec.committed_at);
        }
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const pricing = this.resolvePricingTableFromRaw(rawPricing, now);
    const pricingWindowSig = computeActivePricingWindowSignature(rawPricing, now);
    const calKey = this.calendarKey();
    const knownAccountsSig = this.knownAccounts.map(a => `${a.id}:${a.email || ''}:${a.name || ''}`).join(',');
    const aggKey = allCacheHits && failedDatabasesCount === 0
      ? `${cacheKey}|rev:${this.remoteSyncRevision}|envs:${this.onlineRemoteEnvSig}|accs:${knownAccountsSig}|${calKey}|pw:${pricingWindowSig}|${this.lastDiscoveredDatabaseCount}|${dbPaths.map(p => { const c = this.fileCache.get(p); return c ? `${p}:${c.mtimeMs}:${c.size}:${c.walMtimeMs}:${c.walSize}:${c.hasError ? 1 : 0}:${c.skippedLargeRecords}:${c.projectionVersion ?? 0}` : p; }).join(';')}|arch:${archivedStampParts.join(';')}|${JSON.stringify(rawPricing)}|${this.pricingWarnings.join(',')}`
      : '';
    const cachedByAccEntry = this.cachedSummariesByAccount.get(cacheKey);
    if (aggKey && aggKey === this.lastAggregationKeysByAccount.get(cacheKey) && cachedByAccEntry?.data && this.periodKey === calKey) {
      const reusedWarnings = [...this.pricingWarnings, ...this.storageWarnings];
      const reused: TokenUsageSummary = {
        ...cachedByAccEntry.data,
        database_diagnostics: diagnostics,
        last_attempt_at: now,
        pricing_warnings: reusedWarnings,
        pricing_warning_codes: buildPricingWarningCodes(reusedWarnings),
      };
      this.setSummaryCacheEntry(cacheKey, reused, Date.now() + 30_000, customRange);
      if (reused.snapshot_id && this.snapshots.has(reused.snapshot_id)) {
        this.snapshots.get(reused.snapshot_id)!.expires = Date.now() + 600000;
      }
      this.pruneSnapshots();
      return reused;
    }

    // 汇总可用的账号列表 (available_accounts)
    // 规则：首项恒为“全部账号”，后续依次排列所有真实登录/保存过的具体账号（以邮箱呈现），杜绝“个人账号”或“企业 Vertex AI”等虚构分类
    const accountMap = new Map<string, AvailableAccountUsageOption>();
    accountMap.set('all', { id: 'all', label: bt('usage.all_accounts'), type: 'all', total_tokens: 0, request_count: 0 });

    // 1. 先用 knownAccounts 预填充真实账号（保持用户在账号面板中看到的一致顺序）
    for (const acc of this.knownAccounts) {
      const key = acc.id || acc.email;
      if (!key) continue;
      if (!accountMap.has(key)) {
        accountMap.set(key, {
          id: key,
          label: acc.email || acc.name || key,
          email: acc.email,
          name: acc.name,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
      }
    }

    // 2. 若当前上下文账号不在 map 中，也追加
    if (this.currentAccountContext?.id || this.currentAccountContext?.email) {
      const curId = this.currentAccountContext.id || this.currentAccountContext.email!;
      const curEmail = this.currentAccountContext.email;
      let alreadyExists = false;
      for (const [k, opt] of accountMap.entries()) {
        if (k === 'all') continue;
        if (k === curId || (curEmail && opt.email && opt.email.toLowerCase() === curEmail.toLowerCase())) {
          alreadyExists = true;
          break;
        }
      }
      if (!alreadyExists) {
        accountMap.set(curId, {
          id: curId,
          label: curEmail || curId,
          email: curEmail,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
      }
    }

    // 3. 单遍统计各账号与全部账号的 token / request / 未归属量与凭据键集合
    const emailToAccountKey = new Map<string, string>();
    for (const [k, opt] of accountMap.entries()) {
      if (k !== 'all' && opt.email) {
        emailToAccountKey.set(opt.email.toLowerCase(), k);
      }
    }
    let unattributedRequests = 0;
    let unattributedTokens = 0;
    const knownReceiptKeys = new Set<string>();
    const allOpt = accountMap.get('all')!;
    for (const ev of allEvents) {
      if (ev.event_key) knownReceiptKeys.add(ev.event_key);
      if (ev.legacy_event_key) knownReceiptKeys.add(ev.legacy_event_key);
      allOpt.total_tokens = (allOpt.total_tokens ?? 0) + ev.total_tokens;
      allOpt.request_count = (allOpt.request_count ?? 0) + 1;

      if (!ev.account_id && !ev.account_email) {
        unattributedRequests++;
        unattributedTokens += ev.total_tokens;
        continue;
      }

      let targetKey: string | null = null;
      if (ev.account_id && accountMap.has(ev.account_id)) {
        targetKey = ev.account_id;
      } else if (ev.account_email) {
        targetKey = emailToAccountKey.get(ev.account_email.toLowerCase()) ?? null;
      }

      if (!targetKey) {
        // 未在保存列表中的历史有效账号，追加在末尾
        const newKey = ev.account_id || ev.account_email!;
        const label = ev.account_email || ev.account_id!;
        accountMap.set(newKey, {
          id: newKey,
          label,
          email: ev.account_email,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
        if (ev.account_email) {
          emailToAccountKey.set(ev.account_email.toLowerCase(), newKey);
        }
        targetKey = newKey;
      }

      const item = accountMap.get(targetKey)!;
      item.total_tokens = (item.total_tokens ?? 0) + ev.total_tokens;
      item.request_count = (item.request_count ?? 0) + 1;
    }

    if (!reusedSmallScan) {
      allEvents.sort((a, b) => {
        const diff = a.timestamp_seconds - b.timestamp_seconds;
        if (diff !== 0) return diff;
        const ak = a.event_key ?? '';
        const bk = b.event_key ?? '';
        return ak < bk ? -1 : ak > bk ? 1 : 0;
      });
    }

    // 账号下钻过滤
    let effectiveEvents = allEvents;
    if (accountId === 'unattributed') {
      effectiveEvents = allEvents.filter(ev => !ev.account_id && !ev.account_email);
    } else if (accountId && accountId !== 'all') {
      const targetOpt = accountMap.get(accountId) || this.knownAccounts.find(a => a.id === accountId || (a.email && a.email.toLowerCase() === accountId.toLowerCase()));
      const targetEmail = targetOpt?.email?.toLowerCase() || (accountId.includes('@') ? accountId.toLowerCase() : null);
      effectiveEvents = allEvents.filter(ev => {
        if (ev.account_id && ev.account_id === accountId) return true;
        if (targetEmail && ev.account_email && ev.account_email.toLowerCase() === targetEmail) return true;
        return false;
      });
    }

    const rateLocksRevBeforeReport = this.rateLocksRevision;
    const summary = buildUsageSummaryReport({
      allEvents,
      effectiveEvents,
      knownReceiptKeys,
      unattributedRequests,
      unattributedTokens,
      accountMap,
      accountId,
      accKey,
      environmentId: envKey,
      environments: this.onlineRemoteEnvironments,
      remoteSyncRevision: this.remoteSyncRevision,
      receiptSyncTimes,
      now,
      rawPricing,
      pricing,
      calKey,
      rateLocks: this.rateLocks,
      resolvePricing: (table, modelName, ts) => this.resolvePricing(table, modelName, ts),
      lockedCost: (ev, price) => this.lockedCost(ev, price),
      dbPathsCount: dbPaths.length,
      archivedDbCount,
      lastDiscoveredDatabaseCount: reusedSmallScan
        ? (this.lastSmallScanCache?.lastDiscoveredDatabaseCount ?? this.lastDiscoveredDatabaseCount)
        : this.lastDiscoveredDatabaseCount,
      cachedDatabasesCount,
      liveEventsCount,
      generationsScanned,
      skippedLargeRecords,
      failedDatabasesCount,
      diagnostics,
      ledgerCorrupt: this.ledgerCorrupt,
      archivedUnavailable: this.archivedUnavailable,
      storageWarnings: this.storageWarnings,
      pricingWarnings: this.pricingWarnings,
      ...(customRange ? { customRange } : {}),
      ...(precomputedEventsDigest && this.rateLocksRevision === rateLocksRevBeforeReport ? { precomputedEventsDigest } : {}),
    });


    if (incompleteLargeFallback) {
      summary.availability = 'unavailable';
      summary.has_error = true;
      summary.hasError = true;
    }

    if (this.rateLocksDirty && !incompleteLargeFallback) {
      // Commit before exposing a new summary: never report an unlocked historical amount.
      await this.saveRateLocks();
      this.rateLocksDirty = false;
    }
    this.periodKey=calKey;
    if (
      !incompleteLargeFallback &&
      !this.largeLedger &&
      !this.ledgerUnavailable &&
      failedDatabasesCount === 0 &&
      skippedLargeRecords === 0
    ) {
      if (
        !reusedSmallScan ||
        !this.lastSmallScanCache ||
        this.lastSmallScanCache.rateLocksRevision !== this.rateLocksRevision ||
        this.lastSmallScanCache.pricingRevision !== this.getPricingRevision()
      ) {
        const freshDigest = this.computeEventsDigest(allEvents);
        this.lastSmallScanCache = {
          scannedAtMs: reusedSmallScan && this.lastSmallScanCache ? this.lastSmallScanCache.scannedAtMs : Date.now(),
          allEvents,
          liveEventsCount,
          dbPaths,
          archivedDbCount,
          lastDiscoveredDatabaseCount: reusedSmallScan && this.lastSmallScanCache
            ? this.lastSmallScanCache.lastDiscoveredDatabaseCount
            : (this.lastDiscoveredDatabaseCount || dbPaths.length),
          cachedDatabasesCount,
          generationsScanned,
          skippedLargeRecords,
          failedDatabasesCount,
          diagnostics,
          allCacheHits,
          archivedStampParts,
          remoteSyncRevision: this.remoteSyncRevision,
          mappingEpoch: currentMappingEpoch,
          eventsDigest: freshDigest,
          rateLocksRevision: this.rateLocksRevision,
          pricingRevision: this.getPricingRevision(),
        };
      }
    }
    if (aggKey && !incompleteLargeFallback) {
      this.lastAggregationKeysByAccount.set(cacheKey, aggKey);
    }
    this.setSummaryCacheEntry(cacheKey, summary, Date.now() + ((failedDatabasesCount > 0 || incompleteLargeFallback) ? 2000 : 30000), customRange);
    if (!this.snapshots.has(summary.snapshot_id!)) {
      this.snapshots.set(summary.snapshot_id!, { events: allEvents, prices: pricing, rawPricing, summary, expires: Date.now()+600000, pins: 0 });
    } else {
      const existing = this.snapshots.get(summary.snapshot_id!)!;
      summary.generated_at = existing.summary.generated_at;
      existing.summary = summary;
      existing.events = allEvents;
      existing.prices = pricing;
      existing.rawPricing = rawPricing;
      existing.expires = Date.now()+600000;
    }
    this.pruneSnapshots();
    return summary;
  }


