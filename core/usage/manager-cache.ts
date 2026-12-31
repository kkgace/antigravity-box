/**
 * UsageStatsManager — 本地文件缓存、归档事件、本地来源指纹与账本文件身份核验。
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


export function setDataDirectoryName(this: UsageStatsManager, name?: UsageDataDirectoryName): void {
    if (name && !USAGE_DATA_DIRECTORY_NAMES.includes(name)) throw new Error(bt('usage.err.official_only'));
    const nextNames = name ? [name] : USAGE_DATA_DIRECTORY_NAMES;
    if (this.dataDirectoryNames.join(',') === nextNames.join(',')) return;
    this.cancelRead();
    this.dataDirectoryNames = nextNames;
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.discoveredStats.clear();
    const defaultGeminiDir = join(homedir(), '.gemini');
    const defaultStateDir = defaultGravityBoxStateDir();
    if (pathsEqual(this.geminiDir, defaultGeminiDir) && pathsEqual(this.pricingCachePath, join(defaultStateDir, 'api_pricing.json'))) {
      const cacheTag = name ?? 'antigravity';
      this.persistCachePath = join(defaultGravityBoxCacheDir(), `usage-db-cache-${cacheTag}-v3.json`);
      this.persistLoaded = false;
    }
  }


export function setFileCacheEntry(this: UsageStatsManager, dbPath: string, entry: FileCacheEntry): void {
    const existing = this.fileCache.get(dbPath);
    if (existing) {
      this.totalCachedEvents -= existing.events.length;
    } else if (this.fileCache.size >= 2000) {
      const oldestKey = this.fileCache.keys().next().value;
      if (oldestKey) {
        const evicted = this.fileCache.get(oldestKey);
        if (evicted) this.totalCachedEvents -= evicted.events.length;
        this.fileCache.delete(oldestKey);
      }
    }
    if (this.totalCachedEvents > 50_000) {
      const canCompactToFingerprint = Boolean(this.largeLedger && !this.ledgerUnavailable && this.largeLedgerBaselinePresent);
      for (const [key, value] of this.fileCache) {
        if (this.totalCachedEvents <= 50_000) break;
        if (key === dbPath || value.events.length === 0) continue;
        const resolvedSourceId = value.sourceId || value.events[0]?.source_id;
        const isCommitted = Boolean(
          resolvedSourceId &&
          this.isLocalSourceFingerprintCommitted({
            sourceId: resolvedSourceId,
            mtimeMs: value.mtimeMs,
            size: value.size,
            walMtimeMs: value.walMtimeMs,
            walSize: value.walSize,
            projectionVersion: value.projectionVersion ?? 0,
          })
        );
        if (canCompactToFingerprint && resolvedSourceId && isCommitted && isFileCacheEntryReusable(value)) {
          this.totalCachedEvents -= value.events.length;
          this.fileCache.set(key, {
            ...value,
            events: [],
            sourceId: resolvedSourceId,
            ledgerFlushed: true,
          });
          this.fileCacheDirty = true;
        } else {
          this.fileCache.delete(key);
          this.totalCachedEvents -= value.events.length;
        }
      }
    }
    this.fileCache.set(dbPath, entry);
    this.totalCachedEvents += entry.events.length;
  }


export function isLocalSourceFingerprintCommitted(this: UsageStatsManager, fp: {
    sourceId: string;
    mtimeMs: number;
    size: number;
    walMtimeMs: number;
    walSize: number;
    projectionVersion: number;
  }): boolean {
    if (!fp.sourceId || this.ledgerUnavailable) return false;
    const rec = this.committedLocalSourceReceipts.get(fp.sourceId);
    if (!rec) return false;
    return (
      rec.mtime_ms === fp.mtimeMs &&
      rec.size === fp.size &&
      rec.wal_mtime_ms === fp.walMtimeMs &&
      rec.wal_size === fp.walSize &&
      rec.projection_version === fp.projectionVersion
    );
  }


export async function readCurrentLedgerFileIdentity(this: UsageStatsManager): Promise<string | null> {
    try {
      const st = await lstat(this.ledger.path);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  }


export function resetInMemoryLedgerForExternalRestore(this: UsageStatsManager, fileIdentity: string | null): void {
    this.usageLedgerLoaded = false;
    this.largeLedger = false;
    this.largeLedgerBaselinePresent = false;
    this.clearLedgerEventsMap();
    this.pendingLedgerEvents.clear();
    this.pendingLocalSourceReceipts.clear();
    this.usageLedgerDirty = false;
    this.rateLocksLoaded = false;
    this.rateLocks = Object.create(null);
    this.pendingRemovedLockKeys.clear();
    this.dirtyRateLockKeys.clear();
    this.rateLocksFullSyncNeeded = false;
    this.rateLocksDirty = false;
    this.syncReceiptsCache = undefined;
    this.syncReceiptsEpoch++;
    this.snapshots.clear();
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.committedLocalSourceReceipts.clear();
    this.lastLargeLedgerScanMeta = null;
    this.lastSmallScanCache = null;
    this.loadedLedgerFileIdentity = fileIdentity;
    this.loadedLedgerInstanceId = null;
    this.loadedLedgerMaxSeq = 0;
    this.loadedLedgerRateRevision = 0;
    this.loadedLedgerEventsCount = 0;
  }


export async function refreshCommittedLocalSourceReceipts(this: UsageStatsManager): Promise<void> {
    const fileIdentity = await this.readCurrentLedgerFileIdentity();
    if (this.ledgerUnavailable) {
      this.committedLocalSourceReceipts.clear();
      return;
    }
    try {
      const state = await this.ledger.ledgerState();
      const identityChanged = Boolean(
        (this.loadedLedgerFileIdentity && fileIdentity !== this.loadedLedgerFileIdentity) ||
        (this.loadedLedgerInstanceId && state.instanceId !== this.loadedLedgerInstanceId)
      );
      const revisionRegressed = Boolean(
        this.usageLedgerLoaded &&
        (state.maxSeq < this.loadedLedgerMaxSeq ||
          state.rateRevision < this.loadedLedgerRateRevision ||
          (!this.largeLedger && state.eventsCount < this.loadedLedgerEventsCount))
      );
      if (identityChanged || revisionRegressed) {
        this.resetInMemoryLedgerForExternalRestore(fileIdentity);
        await this.ledger.recycleWorker(1000).catch(() => {});
      } else {
        this.loadedLedgerFileIdentity = fileIdentity;
        if (state.instanceId) this.loadedLedgerInstanceId = state.instanceId;
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
      }
      this.committedLocalSourceReceipts.clear();
      for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
        if (k && v) this.committedLocalSourceReceipts.set(k, v);
      }
    } catch {
      if (this.loadedLedgerFileIdentity && fileIdentity !== this.loadedLedgerFileIdentity) {
        this.resetInMemoryLedgerForExternalRestore(fileIdentity);
      }
      this.committedLocalSourceReceipts.clear();
    }
  }


  /** In largeLedger mode, once events and source receipts are durably persisted to SQLite, compact bulky event arrays into lightweight file fingerprints. */
export function compactFileCacheForLargeLedger(this: UsageStatsManager): void {
    if (!this.largeLedger || this.ledgerUnavailable || !this.largeLedgerBaselinePresent) return;
    let compacted = false;
    for (const [key, value] of this.fileCache.entries()) {
      if (value.ledgerFlushed || value.events.length === 0) continue;
      if (!isFileCacheEntryReusable(value)) continue;
      const resolvedSourceId = value.sourceId || value.events[0]?.source_id;
      if (!resolvedSourceId) continue;
      if (!this.isLocalSourceFingerprintCommitted({
        sourceId: resolvedSourceId,
        mtimeMs: value.mtimeMs,
        size: value.size,
        walMtimeMs: value.walMtimeMs,
        walSize: value.walSize,
        projectionVersion: value.projectionVersion ?? 0,
      })) {
        continue;
      }
      this.totalCachedEvents = Math.max(0, this.totalCachedEvents - value.events.length);
      this.fileCache.set(key, {
        ...value,
        events: [],
        sourceId: resolvedSourceId,
        ledgerFlushed: true,
      });
      compacted = true;
    }
    if (compacted) {
      this.fileCacheDirty = true;
    }
  }


export async function loadPersistentFileCache(this: UsageStatsManager): Promise<void> {
    if (this.persistLoaded || !this.persistCachePath) return;
    this.persistLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.persistCachePath, 'utf8'));
      if (raw && raw.version === 3 && typeof raw.entries === 'object' && raw.entries !== null) {
        for (const [k, v] of Object.entries(raw.entries as Record<string, any>)) {
          if (!v || typeof v.mtimeMs !== 'number' || typeof v.size !== 'number' || !Array.isArray(v.events) || !isFileCacheEntryReusable(v) || this.fileCache.has(k)) {
            continue;
          }
          const isValidFlushed = Boolean(v.ledgerFlushed === true && typeof v.sourceId === 'string' && v.sourceId.length > 0 && v.events.length === 0);
          const isValidFull = !v.ledgerFlushed && v.events.every((e: GenerationEvent) => typeof e.event_key === 'string' && !hasUnresolvedModelName(e.model));
          if (isValidFlushed || isValidFull) {
            this.setFileCacheEntry(k, {
              ...v,
              skippedLargeRecords: Number.isFinite(v.skippedLargeRecords) ? Number(v.skippedLargeRecords) : 0,
            });
          }
        }
      }
    } catch {}
  }


export function savePersistentFileCache(this: UsageStatsManager): Promise<void> {
    if (!this.persistCachePath || !this.fileCacheDirty) return this.persistSaveChain;
    this.fileCacheDirty = false;
    const entries: Record<string, any> = {};
    for (const [k, v] of this.fileCache.entries()) {
      if (isFileCacheEntryReusable(v) && !v.events.some(e => hasUnresolvedModelName(e.model))) entries[k] = v;
    }
    const targetPath = this.persistCachePath;
    this.persistSaveChain = this.persistSaveChain
      .catch(() => {})
      .then(() => atomicJson(targetPath, { version: 3, entries }, undefined, { durability: 'relaxed' }))
      .catch(() => {
        this.fileCacheDirty = true;
      });
    return this.persistSaveChain;
  }


export function normalizeArchivedDbKey(this: UsageStatsManager, dbPath: string): { key: string; dirName: string } {
    const normalized = dbPath.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    const base = basename(normalized);
    // 选取路径中最靠近文件名的合法目录段，避免外层目录偶然同名导致误归类
    let matchedDir: UsageDataDirectoryName | null = null;
    let matchedIdx = -1;
    for (const allowed of USAGE_DATA_DIRECTORY_NAMES) {
      const idx = parts.lastIndexOf(allowed);
      if (idx > matchedIdx) {
        matchedIdx = idx;
        matchedDir = allowed;
      }
    }
    if (matchedDir) {
      return { key: `${matchedDir}/${base}`, dirName: matchedDir };
    }
    return { key: `antigravity/${base}`, dirName: 'antigravity' };
  }


export function loadArchivedEvents(this: UsageStatsManager): Promise<void> {
    if (this.archivedEventsLoading) return this.archivedEventsLoading;
    if (this.archivedEventsLoaded) return Promise.resolve();
    const work = this.loadArchivedEventsOnce().finally(() => { if (this.archivedEventsLoading === work) this.archivedEventsLoading = undefined; });
    this.archivedEventsLoading = work;
    return work;
  }


export async function loadArchivedEventsOnce(this: UsageStatsManager): Promise<void> {
    if (this.archivedEventsLoaded) return;
    this.archivedEventsLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.archivedEventsPath, 'utf8'));
      if (!raw || raw.version !== 1 || typeof raw.databases !== 'object' || raw.databases === null) throw Error(bt('usage.err.archive_invalid_format'));
      for (const [key, entry] of Object.entries<any>(raw.databases)) {
        if (!entry || !Array.isArray(entry.events)) throw Error(bt('usage.err.archive_invalid_events'));
        const validEvents = entry.events.filter((e: any): e is GenerationEvent =>
          Boolean(
            e &&
            typeof e.model === 'string' &&
            Number.isFinite(e.input_tokens) &&
            Number.isFinite(e.output_tokens) &&
            Number.isFinite(e.cached_tokens) &&
            Number.isFinite(e.total_tokens) &&
            Number.isFinite(e.timestamp_seconds)
          )
        );
        if (validEvents.length !== entry.events.length) throw Error(bt('usage.err.archive_corrupt_event'));
        for (const e of validEvents) {
          const rawModel = e.model;
          const inferredEffort =
            normalizeThinkingEffort(e.thinking_effort) ??
            (rawModel ? extractThinkingEffort(rawModel) : undefined);
          if (inferredEffort) e.thinking_effort = inferredEffort;
          e.model = resolveDatabaseModelFullName(rawModel, null);
        }
        this.archivedByDb.set(key, {
          archivedAt: typeof entry.archivedAt === 'string' ? entry.archivedAt : new Date(0).toISOString(),
          generationsScanned: Number.isFinite(entry.generationsScanned) ? Number(entry.generationsScanned) : validEvents.length,
          skippedLargeRecords: Number.isFinite(entry.skippedLargeRecords) ? Number(entry.skippedLargeRecords) : 0,
          events: validEvents,
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.archivedUnavailable = true;
        this.storageWarnings.add(bt('usage.warn.archive_unreadable'));
      }
    }
  }


