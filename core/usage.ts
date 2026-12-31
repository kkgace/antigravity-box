/**
 * 用量统计管理器（UsageStatsManager）兼容出口。
 *
 * 原 `core/usage.ts` 单体文件 3528 行，单一巨石类 `UsageStatsManager` 承载约 100 个方法与全部
 * 实例字段，彼此通过 `this.xxx` 深度耦合。按 gravitybox 的 mixin 拆分模式重构：
 *
 * - `core/usage/manager-state.ts` — 全部字段 + 构造函数（`UsageManagerStateBase` 基类）
 * - `core/usage/manager-pricing.ts` — 定价表/远程同步/历史倒算/rate-lock 生命周期
 * - `core/usage/manager-cache.ts` — 本地文件缓存/归档事件/来源指纹核验
 * - `core/usage/manager-account-context.ts` — 已知账号/观测时间线/当前账号上下文
 * - `core/usage/manager-ledger-sync.ts` — 账本加载合并落盘/远程批量摄取/forked-clone 清理
 * - `core/usage/manager-lifecycle.ts` — 活跃会话捕获/缓存失效/关闭清理
 * - `core/usage/manager-scan.ts` — 数据库发现/单库扫描/用量请求行查询
 * - `core/usage/manager-summary.ts` — 汇总缓存键管理 + 核心 `getUsageSummary`/`collectUsage` 聚合主流程
 * - `core/usage/manager-quota-reports.ts` — 配额周期快照查询 + 会话对话总览/明细查询
 *
 * 各 mixin 模块中的方法均以 `export function name(this: UsageStatsManager, ...)` 独立函数导出
 * （方法体逐字节从原文件迁移，未做任何逻辑改写），本文件通过 TypeScript 官方文档记载的
 * "class + 同名 interface 声明合并" 模式，把这些函数的调用签名合并进 `UsageStatsManager` 的
 * 公开类型；再用 `Object.assign(prototype, ...)` 把函数真正挂到原型链上完成运行时组装。
 * 这保证了任意 mixin 模块内对其它组方法的 `this.xxx()` 调用，在声明合并后对整个类类型始终可见，
 * 不需要为每个 mixin 手工声明它依赖哪些其它组的方法签名。
 *
 * 例外：`isAutoRemotePricingSyncEnabled`、`getLastPricingCheckAt`、`isAutoPricingSyncDue`、
 * `syncRemotePricing`、`getRemoteSyncRevision`、`setOnlineRemoteEnvironments`、
 * `recordQuotaCycleObservation` 这 7 个方法在 `background-schedulers.ts` / `remote-env-coordinator.ts`
 * 中通过 `Pick<UsageStatsManager, ...>` 结构化子集类型做依赖注入；给 mixin 方法加显式
 * `this: UsageStatsManager` 参数后，这类更窄的结构化子集不再能赋值给该显式 `this` 类型
 * （TS 要求调用处的 `this` 可赋值给声明的 `this`，子集类型天然不满足），因此这 7 个方法改为
 * 保留在本类定义体内的原生实例方法（隐式多态 `this`，与原始代码完全一致），不做 mixin 抽取。
 *
 * `resolvePricingTableFromRaw` 与 `canonicalActivePricingKeys` 两个方法原本委托调用同名的
 * 模块级辅助函数（方法体内裸调用 `resolvePricingTableFromRaw(...)` 实际指向从
 * `./usage-pricing.js`/`./pricing.js` 导入的模块函数，而非递归调用自身，这在原 class 内因
 * `this.foo()` 与裸 `foo()` 是不同引用而成立）。拆分后若仍以相同名字声明为顶层函数会与同文件内的
 * import 产生命名冲突（变为真递归），故方法体保持不变、仅将导出的函数标识符重命名为
 * `*MethodImpl` 后缀，对外暴露的类方法名（`this.resolvePricingTableFromRaw(...)` 调用处）不受影响。
 *
 * 保持所有外部导入路径（`./usage.js` / `../core/usage.js`）与导出符号 100% 不变。
 */

import { USAGE_DATA_DIRECTORY_NAMES, type UsageDataDirectoryName } from './application-target.js';
import { lstat, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { atomicJson, atomicText } from './files.js';
import { bt, getActiveLocale } from './i18n.js';
import {
  defaultGravityBoxCacheDir,
  defaultGravityBoxStateDir,
  pathsEqual,
} from './platform/index.js';
import { formatLocalDate, isUnpricedZeroSentinel, type LedgerSnapshot } from './usage-aggregate.js';
import { UsageLedger, type LedgerEvent } from './usage-ledger.js';
import { extractThinkingEffort, normalizeThinkingEffort } from './model-identity.js';
import { formatCustomRangeCacheKey } from './usage-speed.js';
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
} from './pricing.js';
import { getModelMappingEpoch } from './model-catalog.js';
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
} from './usage-types.js';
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
} from './usage-pricing.js';
import {
  discoverDatabaseFiles as discoverDatabaseFilesInDir,
  scanDatabaseEvents as scanDatabaseEventsWithContext,
  type DiscoveredDbStat,
  type UsageScanContext,
} from './usage-scanner.js';
import { buildPricingWarningCodes, buildUsageSummaryReport } from './usage-report.js';
import { computeUsageEventsDigest, queryInMemoryUsageEventsPage } from './usage-events-query.js';
import {
  extractQuotaCycleSnapshots,
  type QuotaCycleObservationInput,
  type QuotaCycleSnapshotInput,
  type QuotaCycleSnapshotQueryOptions,
  type QuotaCycleSnapshotRow,
} from './quota-cycle-snapshots.js';
import { UsageManagerStateBase, MAX_CUSTOM_SUMMARY_CACHE_ENTRIES } from './usage/manager-state.js';
import {
  ledgerReview,
  setAutoRemotePricingSync,
  setOnPricingUpdated,
  getPricingRevision,
  hydratePricingCatalog,
  setActiveOfficialModels,
  cachedPriceRef,
  isUnpricedRateLock,
  previewRevalueHistory,
  mutateHistoricalPricing,
  revalueHistory,
  restoreRevalueHistory,
  loadRateLocks,
  loadRateLocksOnce,
  saveRateLocks,
  lockedCost,
  withStickyPricingWarnings,
  getRawPricingCatalog,
  getRawPricingTable,
  getBillingPricingTable,
  resolvePricingTableFromRawMethodImpl,
  getPricingTable,
  canonicalActivePricingKeysMethodImpl,
  getActivePricingTable,
  pricingSyncStateSnapshot,
  applyPricingSyncState,
  ensureSyncStateLoaded,
  getPricingSyncStatus,
  savePricingTable,
  autoHealUnpricedHistory,
  resolvePricing,
  calendarKey,
  resetRemotePricingFailureCooldown,
} from './usage/manager-pricing.js';
import {
  setFileCacheEntry,
  isLocalSourceFingerprintCommitted,
  readCurrentLedgerFileIdentity,
  resetInMemoryLedgerForExternalRestore,
  refreshCommittedLocalSourceReceipts,
  compactFileCacheForLargeLedger,
  loadPersistentFileCache,
  savePersistentFileCache,
  normalizeArchivedDbKey,
  loadArchivedEvents,
  loadArchivedEventsOnce,
  setDataDirectoryName,
} from './usage/manager-cache.js';
import {
  setKnownAccounts,
  ensureObservationTimelineLoaded,
  loadObservationTimeline,
  saveObservationTimeline,
  lookupObservedContext,
  setCurrentAccountContext,
} from './usage/manager-account-context.js';
import {
  syncLoadedLedgerWatermarks,
  runSerializedLedgerSave,
  loadUsageLedger,
  loadUsageLedgerOnce,
  setLedgerEventInMap,
  deleteLedgerEventFromMap,
  clearLedgerEventsMap,
  confidenceRank,
  mergeLedgerEventRecord,
  syncInMemoryRateLocks,
  applyIncrementalWrittenLocks,
  getSyncReceipts,
  ingestRemoteUsageBatch,
  upsertLedger,
  recordExcludedForkedClones,
  removeForkedClonesFromMemory,
  purgePendingForkedClones,
  saveUsageLedger,
} from './usage/manager-ledger-sync.js';
import {
  captureCurrentActiveSessions,
  invalidateCache,
  invalidateUnresolvedModelCache,
  shutdown,
  archiveDatabasesBeforeClear,
} from './usage/manager-lifecycle.js';
import {
  discoverDatabaseFiles,
  scanContext,
  scanDatabaseEvents,
  getUsageEvents,
  releaseSnapshot,
  pruneSnapshots,
  computeEventsDigest,
  cancelRead,
} from './usage/manager-scan.js';
import {
  getSummaryCacheKey,
  clearSummaryCache,
  invalidateScanBaselines,
  setSummaryCacheEntry,
  touchCustomSummaryCacheOrder,
  buildLargeLedgerAggregationKey,
  getUsageSummary,
  collectUsage,
} from './usage/manager-summary.js';
import {
  getQuotaCycleSnapshots,
  conversationOverview,
  loadLedgerEvents,
  conversationEvents,
} from './usage/manager-quota-reports.js';

export { MAX_CUSTOM_SUMMARY_CACHE_ENTRIES };

export {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type AvailableEnvironmentUsageOption,
  type CustomDateRange,
  type DailyTokenUsage,
  type EnvironmentShareBreakdown,
  type GenerationEvent,
  type HourlyTokenUsage,
  type KnownEnvironmentContext,
  type ModelTokenUsage,
  type SyncReceipt,
  type TokenUsagePeriod,
  type TokenUsageSummary,
  type TokenUsageTotals,
};

export class UsageStatsManager extends UsageManagerStateBase {
  isAutoRemotePricingSyncEnabled(): boolean { return this.autoRemotePricingSync; }

  async isAutoPricingSyncDue(now = Date.now()): Promise<boolean> {
    await this.ensureSyncStateLoaded();
    return now >= this.nextAutoSyncAt;
  }

  getLastPricingCheckAt(): number { return Math.max(this.lastCheckAt, this.lastRemoteSyncAt); }


  getRemoteSyncRevision(): number {
    return this.remoteSyncRevision;
  }


  setOnlineRemoteEnvironments(
    envs: ReadonlyArray<
      KnownEnvironmentContext | {
        environmentId?: string;
        id?: string;
        hostLabel?: string;
        host_label?: string;
        label?: string;
        kind?: 'local' | 'ssh';
        online?: boolean;
        lastSyncedAt?: number;
        last_synced_at?: number;
      }
    >
  ): void {
    const dedup = new Map<string, KnownEnvironmentContext>();
    if (Array.isArray(envs)) {
      for (const item of envs) {
        if (!item) continue;
        const id = String((item as KnownEnvironmentContext).id ?? (item as { environmentId?: string }).environmentId ?? '').trim();
        if (!id) continue;
        const kind: 'local' | 'ssh' = item.kind === 'local' || id === 'local' ? 'local' : 'ssh';
        const hostLabel = String(
          item.host_label ?? (item as { hostLabel?: string }).hostLabel ?? item.label ?? id
        ).trim();
        const label = String(item.label ?? hostLabel ?? id).trim();
        const rawSynced = item.last_synced_at ?? (item as { lastSyncedAt?: number }).lastSyncedAt;
        const lastSyncedAt = typeof rawSynced === 'number' && Number.isFinite(rawSynced) && rawSynced > 0
          ? rawSynced
          : undefined;
        dedup.set(id, {
          id,
          kind,
          ...(hostLabel ? { host_label: hostLabel } : {}),
          ...(label ? { label } : {}),
          online: item.online !== false,
          ...(lastSyncedAt !== undefined ? { last_synced_at: lastSyncedAt } : {}),
        });
      }
    }
    const nextList = [...dedup.values()].sort((a, b) => a.id.localeCompare(b.id));
    const nextSig = JSON.stringify(nextList);
    this.onlineRemoteEnvironments = nextList;
    if (nextSig !== this.onlineRemoteEnvSig) {
      this.onlineRemoteEnvSig = nextSig;
      this.clearSummaryCache();
    }
  }


  async syncRemotePricing(feedUrl?: string, force = false): Promise<{ synced: boolean; unchanged?: boolean; error?: string; count?: number; sourceUrl?: string; version?: string; updatedAt?: string; healedCount?: number }> {
    if (this.pricingSyncInFlight) {
      if (!force && !feedUrl) {
        return this.pricingSyncInFlight;
      }
      await this.pricingSyncInFlight.catch(() => {});
    }
    const run = (async () => {
      await this.ensureSyncStateLoaded();
      const candidateUrls = selectRemotePricingCandidateUrls({
        feedUrl,
        customRemoteUrlConfigured: this.customRemoteUrlConfigured,
        remotePricingUrl: this.remotePricingUrl,
        fallbackPricingUrls: this.fallbackPricingUrls,
      });
      const now = Date.now();
      if (!force && now < this.nextAutoSyncAt) {
        return { synced: false, error: bt('usage.err.sync_rate_limited') };
      }
      const snapshot = this.pricingSyncStateSnapshot();
      const result = await executeRemotePricingSync({
        candidateUrls,
        remotePricingCachePath: this.remotePricingCachePath,
        pricingSyncStatePath: this.pricingSyncStatePath,
        state: snapshot,
        now,
        force,
        allowLoopback: this.customRemoteUrlConfigured,
      });
      this.applyPricingSyncState(snapshot);
      this.syncStateLoaded = true;
      if (!result.synced) {
        return result;
      }
      if (result.unchanged) {
        let healedCount = 0;
        if (force || !this.unchangedHealChecked) {
          this.unchangedHealChecked = true;
          try {
            healedCount = await this.autoHealUnpricedHistory();
          } catch {}
          if (healedCount > 0) {
            this.clearSummaryCache();
            this.snapshots.clear();
            this.pricingRevisionSeq += 1;
            try {
              this.onPricingUpdatedHook?.({ version: result.version, healedCount });
            } catch {}
          }
        }
        return { ...result, healedCount };
      }
      this.unchangedHealChecked = true;
      this.clearSummaryCache();
      this.snapshots.clear();
      let healedCount = 0;
      try {
        healedCount = await this.autoHealUnpricedHistory();
      } catch {}
      this.pricingRevisionSeq += 1;
      try {
        this.onPricingUpdatedHook?.({ version: result.version, healedCount });
      } catch {}
      return { ...result, healedCount };
    })();
    this.pricingSyncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pricingSyncInFlight === run) {
        this.pricingSyncInFlight = undefined;
      }
    }
  }


  /**
   * 静默记录单次实时配额周期快照至本地 SQLite (`quota_cycle_snapshots`)。
   * 仅被动消费已有新鲜 live 配额观测，带内存去重节流且异常静默隔离，绝不影响主流程。
   */
  async recordQuotaCycleObservation(
    input: QuotaCycleObservationInput,
  ): Promise<{ recorded: number; skipped: number }> {
    if (this.ledgerCorrupt) return { recorded: 0, skipped: 0 };
    let candidates: QuotaCycleSnapshotInput[];
    try {
      candidates = extractQuotaCycleSnapshots(input);
    } catch {
      return { recorded: 0, skipped: 0 };
    }
    if (candidates.length === 0) return { recorded: 0, skipped: 0 };

    const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
      ? input.nowMs
      : Date.now();
    const HEARTBEAT_MS = 10 * 60_000;
    const toPersist: QuotaCycleSnapshotInput[] = [];
    type DedupEntry = {
      minRemainingPct: number;
      latestRemainingPct: number;
      subscriptionTier: string;
      accountId: string;
      lastPersistedAtMs: number;
    };
    const appliedEntries: Array<[string, DedupEntry, number]> = [];

    for (const item of candidates) {
      const prev = this.quotaSnapshotDedupCache.get(item.snapshot_key);
      const shouldPersist = !prev
        || item.remaining_pct < prev.minRemainingPct - 0.005
        || Math.abs(item.remaining_pct - prev.latestRemainingPct) >= 0.01
        || (item.subscription_tier !== '' && item.subscription_tier !== prev.subscriptionTier)
        || (item.account_id !== '' && item.account_id !== prev.accountId)
        || (nowMs - prev.lastPersistedAtMs >= HEARTBEAT_MS);
      if (!shouldPersist) continue;

      const nextEntry: DedupEntry = {
        minRemainingPct: prev ? Math.min(prev.minRemainingPct, item.remaining_pct) : item.remaining_pct,
        latestRemainingPct: item.remaining_pct,
        subscriptionTier: item.subscription_tier || prev?.subscriptionTier || '',
        accountId: item.account_id || prev?.accountId || '',
        lastPersistedAtMs: nowMs,
      };
      appliedEntries.push([item.snapshot_key, nextEntry, item.remaining_pct]);
      this.quotaSnapshotDedupCache.set(item.snapshot_key, nextEntry);
      toPersist.push(item);
    }

    if (this.quotaSnapshotDedupCache.size > 2000) {
      let toDelete = this.quotaSnapshotDedupCache.size - 1000;
      for (const key of this.quotaSnapshotDedupCache.keys()) {
        this.quotaSnapshotDedupCache.delete(key);
        if (--toDelete <= 0) break;
      }
    }

    const skipped = candidates.length - toPersist.length;
    if (toPersist.length === 0) return { recorded: 0, skipped };

    const runWrite = async () => {
      const res = await this.ledger.recordQuotaCycleSnapshots(toPersist);
      return res.recorded;
    };
    const queued = this.ledgerSaveQueue.catch(() => {}).then(runWrite);
    this.ledgerSaveQueue = queued.catch(() => {});
    try {
      const recorded = await queued;
      for (const [key, entry, rawRemainingPct] of appliedEntries) {
        const committedPrev = this.committedQuotaSnapshotCache.get(key);
        // R3-P2-01: Derive committed minRemainingPct strictly from committedPrev and this batch's
        // raw observation so an earlier failed optimistic write can never pollute the committed cache.
        const committedNext: DedupEntry = {
          minRemainingPct: committedPrev ? Math.min(committedPrev.minRemainingPct, rawRemainingPct) : rawRemainingPct,
          latestRemainingPct: rawRemainingPct,
          subscriptionTier: entry.subscriptionTier || committedPrev?.subscriptionTier || '',
          accountId: entry.accountId || committedPrev?.accountId || '',
          lastPersistedAtMs: entry.lastPersistedAtMs,
        };
        this.committedQuotaSnapshotCache.set(key, committedNext);
        if (this.quotaSnapshotDedupCache.get(key) === entry) {
          this.quotaSnapshotDedupCache.set(key, committedNext);
        }
      }
      if (this.committedQuotaSnapshotCache.size > 2000) {
        let toDelete = this.committedQuotaSnapshotCache.size - 1000;
        for (const key of this.committedQuotaSnapshotCache.keys()) {
          this.committedQuotaSnapshotCache.delete(key);
          if (--toDelete <= 0) break;
        }
      }
      return { recorded, skipped };
    } catch {
      for (const [key, nextEntry] of appliedEntries) {
        if (this.quotaSnapshotDedupCache.get(key) !== nextEntry) continue;
        const committed = this.committedQuotaSnapshotCache.get(key);
        if (committed) this.quotaSnapshotDedupCache.set(key, committed);
        else this.quotaSnapshotDedupCache.delete(key);
      }
      return { recorded: 0, skipped };
    }
  }


}

export interface UsageStatsManager {
  ledgerReview: typeof ledgerReview;
  setAutoRemotePricingSync: typeof setAutoRemotePricingSync;
  setOnPricingUpdated: typeof setOnPricingUpdated;
  getPricingRevision: typeof getPricingRevision;
  hydratePricingCatalog: typeof hydratePricingCatalog;
  setActiveOfficialModels: typeof setActiveOfficialModels;
  cachedPriceRef: typeof cachedPriceRef;
  isUnpricedRateLock: typeof isUnpricedRateLock;
  previewRevalueHistory: typeof previewRevalueHistory;
  mutateHistoricalPricing: typeof mutateHistoricalPricing;
  revalueHistory: typeof revalueHistory;
  restoreRevalueHistory: typeof restoreRevalueHistory;
  loadRateLocks: typeof loadRateLocks;
  loadRateLocksOnce: typeof loadRateLocksOnce;
  saveRateLocks: typeof saveRateLocks;
  lockedCost: typeof lockedCost;
  withStickyPricingWarnings: typeof withStickyPricingWarnings;
  getRawPricingCatalog: typeof getRawPricingCatalog;
  getRawPricingTable: typeof getRawPricingTable;
  getBillingPricingTable: typeof getBillingPricingTable;
  resolvePricingTableFromRaw: typeof resolvePricingTableFromRawMethodImpl;
  getPricingTable: typeof getPricingTable;
  canonicalActivePricingKeys: typeof canonicalActivePricingKeysMethodImpl;
  getActivePricingTable: typeof getActivePricingTable;
  pricingSyncStateSnapshot: typeof pricingSyncStateSnapshot;
  applyPricingSyncState: typeof applyPricingSyncState;
  ensureSyncStateLoaded: typeof ensureSyncStateLoaded;
  getPricingSyncStatus: typeof getPricingSyncStatus;
  savePricingTable: typeof savePricingTable;
  autoHealUnpricedHistory: typeof autoHealUnpricedHistory;
  resolvePricing: typeof resolvePricing;
  calendarKey: typeof calendarKey;
  resetRemotePricingFailureCooldown: typeof resetRemotePricingFailureCooldown;
  setFileCacheEntry: typeof setFileCacheEntry;
  isLocalSourceFingerprintCommitted: typeof isLocalSourceFingerprintCommitted;
  readCurrentLedgerFileIdentity: typeof readCurrentLedgerFileIdentity;
  resetInMemoryLedgerForExternalRestore: typeof resetInMemoryLedgerForExternalRestore;
  refreshCommittedLocalSourceReceipts: typeof refreshCommittedLocalSourceReceipts;
  compactFileCacheForLargeLedger: typeof compactFileCacheForLargeLedger;
  loadPersistentFileCache: typeof loadPersistentFileCache;
  savePersistentFileCache: typeof savePersistentFileCache;
  normalizeArchivedDbKey: typeof normalizeArchivedDbKey;
  loadArchivedEvents: typeof loadArchivedEvents;
  loadArchivedEventsOnce: typeof loadArchivedEventsOnce;
  setDataDirectoryName: typeof setDataDirectoryName;
  setKnownAccounts: typeof setKnownAccounts;
  ensureObservationTimelineLoaded: typeof ensureObservationTimelineLoaded;
  loadObservationTimeline: typeof loadObservationTimeline;
  saveObservationTimeline: typeof saveObservationTimeline;
  lookupObservedContext: typeof lookupObservedContext;
  setCurrentAccountContext: typeof setCurrentAccountContext;
  syncLoadedLedgerWatermarks: typeof syncLoadedLedgerWatermarks;
  runSerializedLedgerSave: typeof runSerializedLedgerSave;
  loadUsageLedger: typeof loadUsageLedger;
  loadUsageLedgerOnce: typeof loadUsageLedgerOnce;
  setLedgerEventInMap: typeof setLedgerEventInMap;
  deleteLedgerEventFromMap: typeof deleteLedgerEventFromMap;
  clearLedgerEventsMap: typeof clearLedgerEventsMap;
  confidenceRank: typeof confidenceRank;
  mergeLedgerEventRecord: typeof mergeLedgerEventRecord;
  syncInMemoryRateLocks: typeof syncInMemoryRateLocks;
  applyIncrementalWrittenLocks: typeof applyIncrementalWrittenLocks;
  getSyncReceipts: typeof getSyncReceipts;
  ingestRemoteUsageBatch: typeof ingestRemoteUsageBatch;
  upsertLedger: typeof upsertLedger;
  recordExcludedForkedClones: typeof recordExcludedForkedClones;
  removeForkedClonesFromMemory: typeof removeForkedClonesFromMemory;
  purgePendingForkedClones: typeof purgePendingForkedClones;
  saveUsageLedger: typeof saveUsageLedger;
  captureCurrentActiveSessions: typeof captureCurrentActiveSessions;
  invalidateCache: typeof invalidateCache;
  invalidateUnresolvedModelCache: typeof invalidateUnresolvedModelCache;
  shutdown: typeof shutdown;
  archiveDatabasesBeforeClear: typeof archiveDatabasesBeforeClear;
  discoverDatabaseFiles: typeof discoverDatabaseFiles;
  scanContext: typeof scanContext;
  scanDatabaseEvents: typeof scanDatabaseEvents;
  getUsageEvents: typeof getUsageEvents;
  releaseSnapshot: typeof releaseSnapshot;
  pruneSnapshots: typeof pruneSnapshots;
  computeEventsDigest: typeof computeEventsDigest;
  cancelRead: typeof cancelRead;
  getSummaryCacheKey: typeof getSummaryCacheKey;
  clearSummaryCache: typeof clearSummaryCache;
  invalidateScanBaselines: typeof invalidateScanBaselines;
  setSummaryCacheEntry: typeof setSummaryCacheEntry;
  touchCustomSummaryCacheOrder: typeof touchCustomSummaryCacheOrder;
  buildLargeLedgerAggregationKey: typeof buildLargeLedgerAggregationKey;
  getUsageSummary: typeof getUsageSummary;
  collectUsage: typeof collectUsage;
  getQuotaCycleSnapshots: typeof getQuotaCycleSnapshots;
  conversationOverview: typeof conversationOverview;
  loadLedgerEvents: typeof loadLedgerEvents;
  conversationEvents: typeof conversationEvents;
}

Object.assign(UsageStatsManager.prototype, {
  ledgerReview,
  setAutoRemotePricingSync,
  setOnPricingUpdated,
  getPricingRevision,
  hydratePricingCatalog,
  setActiveOfficialModels,
  cachedPriceRef,
  isUnpricedRateLock,
  previewRevalueHistory,
  mutateHistoricalPricing,
  revalueHistory,
  restoreRevalueHistory,
  loadRateLocks,
  loadRateLocksOnce,
  saveRateLocks,
  lockedCost,
  withStickyPricingWarnings,
  getRawPricingCatalog,
  getRawPricingTable,
  getBillingPricingTable,
  resolvePricingTableFromRaw: resolvePricingTableFromRawMethodImpl,
  getPricingTable,
  canonicalActivePricingKeys: canonicalActivePricingKeysMethodImpl,
  getActivePricingTable,
  pricingSyncStateSnapshot,
  applyPricingSyncState,
  ensureSyncStateLoaded,
  getPricingSyncStatus,
  savePricingTable,
  autoHealUnpricedHistory,
  resolvePricing,
  calendarKey,
  resetRemotePricingFailureCooldown,
  setFileCacheEntry,
  isLocalSourceFingerprintCommitted,
  readCurrentLedgerFileIdentity,
  resetInMemoryLedgerForExternalRestore,
  refreshCommittedLocalSourceReceipts,
  compactFileCacheForLargeLedger,
  loadPersistentFileCache,
  savePersistentFileCache,
  normalizeArchivedDbKey,
  loadArchivedEvents,
  loadArchivedEventsOnce,
  setDataDirectoryName,
  setKnownAccounts,
  ensureObservationTimelineLoaded,
  loadObservationTimeline,
  saveObservationTimeline,
  lookupObservedContext,
  setCurrentAccountContext,
  syncLoadedLedgerWatermarks,
  runSerializedLedgerSave,
  loadUsageLedger,
  loadUsageLedgerOnce,
  setLedgerEventInMap,
  deleteLedgerEventFromMap,
  clearLedgerEventsMap,
  confidenceRank,
  mergeLedgerEventRecord,
  syncInMemoryRateLocks,
  applyIncrementalWrittenLocks,
  getSyncReceipts,
  ingestRemoteUsageBatch,
  upsertLedger,
  recordExcludedForkedClones,
  removeForkedClonesFromMemory,
  purgePendingForkedClones,
  saveUsageLedger,
  captureCurrentActiveSessions,
  invalidateCache,
  invalidateUnresolvedModelCache,
  shutdown,
  archiveDatabasesBeforeClear,
  discoverDatabaseFiles,
  scanContext,
  scanDatabaseEvents,
  getUsageEvents,
  releaseSnapshot,
  pruneSnapshots,
  computeEventsDigest,
  cancelRead,
  getSummaryCacheKey,
  clearSummaryCache,
  invalidateScanBaselines,
  setSummaryCacheEntry,
  touchCustomSummaryCacheOrder,
  buildLargeLedgerAggregationKey,
  getUsageSummary,
  collectUsage,
  getQuotaCycleSnapshots,
  conversationOverview,
  loadLedgerEvents,
  conversationEvents,
});
