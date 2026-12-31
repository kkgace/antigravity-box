/**
 * UsageStatsManager — 活跃会话捕获、缓存失效、关闭清理与清理前归档。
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
   * 账号切换前置固化：并发扫描近期活跃会话库并在结束后一次性固化到 UsageLedger。
   */
export async function captureCurrentActiveSessions(this: UsageStatsManager, accountContext?: { id?: string; email?: string }): Promise<{ captured: number }> {
    if (accountContext) {
      this.setCurrentAccountContext(accountContext);
    }
    await this.loadPersistentFileCache();
    await this.loadUsageLedger();
    const dbPaths = await this.discoverDatabaseFiles();
    const nowMs = Date.now();
    const activePaths = dbPaths.filter(p => {
      const st = this.discoveredStats.get(p);
      if (!st || !this.fileCache.has(p)) return true;
      return nowMs - Math.max(st.mtimeMs, st.walMtimeMs) <= 30 * 60_000;
    });
    let captured = 0;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(8, activePaths.length) }, async () => {
      while (cursor < activePaths.length) {
        const p = activePaths[cursor++]!;
        const res = await this.scanDatabaseEvents(p, true).catch(() => null);
        if (res) {
          this.recordExcludedForkedClones(p, res.excludedForkedGenIndices);
          if (res.events.length > 0) {
            captured += res.events.length;
          }
        }
      }
    }));
    await this.purgePendingForkedClones();
    if (this.usageLedgerDirty) {
      await this.saveUsageLedger();
    }
    if (this.largeLedger) {
      this.clearLedgerEventsMap();
    }
    this.invalidateCache();
    return { captured };
  }


export function invalidateCache(this: UsageStatsManager): void {
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.discoveredStats.clear();
  }


  /**
   * Evict in-memory fileCache entries containing unresolved placeholder/orchestrator models so
   * newly observed IDE or remote model mappings re-resolve historical sessions without restarting.
   */
export function invalidateUnresolvedModelCache(this: UsageStatsManager): number {
    let invalidated = 0;
    for (const [dbPath, entry] of [...this.fileCache.entries()]) {
      const hasStaleModel = entry.events.some(
        (ev) => hasUnresolvedModelName(ev.model) || resolveDatabaseModelFullName(ev.model, null) !== ev.model
      );
      if (!hasStaleModel) continue;
      this.fileCache.delete(dbPath);
      this.totalCachedEvents = Math.max(0, this.totalCachedEvents - entry.events.length);
      invalidated++;
    }
    if (invalidated > 0) {
      this.fileCacheDirty = true;
      this.clearSummaryCache();
      this.invalidateScanBaselines();
    }
    return invalidated;
  }


  /** Drain in-flight ledger/cache persistence queues and close the SQLite ledger worker on shutdown. */
export async function shutdown(this: UsageStatsManager, timeoutMs = 3000): Promise<void> {
    const waitMs = Math.max(0, Math.floor(timeoutMs));
    this.cancelRead();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled([
          this.ledgerSaveQueue.catch(() => {}),
          this.persistSaveChain.catch(() => {}),
          this.pricingMutation ? this.pricingMutation.catch(() => {}) : Promise.resolve(),
        ]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    await this.ledger.close(Math.min(2000, waitMs)).catch(() => {});
  }


  /**
   * 在存储维护将非活跃 Subagent / 孤儿会话 .db 移入废纸篓前，
   * 先将其中的 Token 生成事件与锁定费率固化至 GravityBox 本地归档账本，确保历史账单零丢失。
   */
export async function archiveDatabasesBeforeClear(this: UsageStatsManager, dbPaths: string[]): Promise<{ archivedCount: number; eventCount: number }> {
    if (!Array.isArray(dbPaths) || dbPaths.length === 0) {
      return { archivedCount: 0, eventCount: 0 };
    }
    await this.loadArchivedEvents();
    await this.loadPersistentFileCache();
    await this.loadUsageLedger();
    await this.loadRateLocks();
    if (this.archivedUnavailable || this.ledgerUnavailable || this.rateLocksUnavailable) throw Error(bt('usage.err.clear_aborted_ledger_unreadable'));
    const rawPricing = await this.getBillingPricingTable();

    let archivedCount = 0;
    let eventCount = 0;
    for (const dbPath of dbPaths) {
      if (typeof dbPath !== 'string' || !dbPath.endsWith('.db')) continue;
      const st = await lstat(dbPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      const res = await this.scanDatabaseEvents(dbPath, true);
      this.recordExcludedForkedClones(dbPath, res.excludedForkedGenIndices);
      if (res.hasError || res.usedCached || res.skippedLargeRecords > 0) {
        throw new Error(bt('usage.err.archive_db_failed', { name: basename(dbPath), error: res.error || bt('usage.err.cannot_read') }));
      }
      for (const ev of res.events) {
        const price = this.resolvePricing(rawPricing, ev.model, ev.timestamp_seconds);
        if (!this.largeLedger) this.lockedCost(ev, price);
      }
      const { key } = this.normalizeArchivedDbKey(dbPath);
      this.archivedByDb.set(key, {
        archivedAt: new Date().toISOString(),
        generationsScanned: res.generationsScanned,
        skippedLargeRecords: res.skippedLargeRecords,
        events: res.events,
      });
      archivedCount++;
      eventCount += res.events.length;
    }

    if (archivedCount > 0) {
      if (this.rateLocksDirty) {
        await this.saveRateLocks();
        this.rateLocksDirty = false;
      }
      await this.purgePendingForkedClones();
      await this.saveUsageLedger(rawPricing);
      if (this.largeLedger) await this.ledger.aggregate({ prices: rawPricing, environments: this.onlineRemoteEnvironments, remoteSyncRevision: this.remoteSyncRevision, accounts: this.knownAccounts, now: Math.floor(Date.now() / 1000) });
      if (this.ledgerUnavailable) throw Error(bt('usage.err.archive_not_persisted'));
      await this.savePersistentFileCache();
      await atomicJson(this.archivedEventsPath, {
        version: 1,
        updatedAt: new Date().toISOString(),
        databases: Object.fromEntries(this.archivedByDb.entries()),
      });
      const persisted = JSON.parse(await readFile(this.archivedEventsPath, 'utf8'));
      if (JSON.stringify(persisted.databases) !== JSON.stringify(Object.fromEntries(this.archivedByDb))) throw Error(bt('usage.err.archive_verify_failed'));
      this.invalidateCache();
    }
    return { archivedCount, eventCount };
  }


