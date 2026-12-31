/**
 * UsageStatsManager — 定价表/远程同步/倒算历史价格（revalue）/rate-lock 生命周期管理。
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


export async function ledgerReview(this: UsageStatsManager): Promise<Record<string, unknown>> {
    try { return await this.ledger.review(); }
    catch { return { readOnly: true, unavailable: true, message: bt('usage.review.unavailable') }; }
  }


export function setAutoRemotePricingSync(this: UsageStatsManager, enabled: boolean) { this.autoRemotePricingSync = enabled; }

export function resetRemotePricingFailureCooldown(this: UsageStatsManager): boolean {
    if (!this.lastCheckSuccess && this.lastCheckAt > this.lastRemoteSyncAt && this.nextAutoSyncAt > 0) {
      this.nextAutoSyncAt = 0;
      return true;
    }
    return false;
  }

export function setOnPricingUpdated(this: UsageStatsManager, hook: ((info: { version?: string; healedCount?: number }) => void) | undefined) {
    this.onPricingUpdatedHook = hook;
  }


export function getPricingRevision(this: UsageStatsManager, nowSec = Math.floor(Date.now() / 1000)): string {
    const windowSig = computeActivePricingWindowSignature(
      this.lastBillingPricingTable ?? DEFAULT_API_PRICES,
      nowSec
    );
    return `${this.lastSyncedVersion || PRICING_METADATA.version}|${this.lastSyncedUpdatedAt || PRICING_METADATA.updatedAt}|${this.lastSyncedSha256}|${this.pricingRevisionSeq}|${windowSig}`;
  }

export async function hydratePricingCatalog(this: UsageStatsManager): Promise<void> {
    await this.ensureSyncStateLoaded();
    await this.getRawPricingCatalog();
  }


  /** 动态更新当前官方 Antigravity 包含模型列表（含可选未计价实时模型列表），用于价格基准展示过滤与状态计数。 */
export function setActiveOfficialModels(this: UsageStatsManager, 
    modelIds: Iterable<string> | null,
    unpricedModelIds?: Iterable<string> | null
  ): void {
    if (!modelIds) {
      this.activeOfficialModels = null;
      this.activeUnpricedOfficialModels = unpricedModelIds
        ? Array.from(new Set(Array.from(unpricedModelIds).map(id => String(id).trim()).filter(Boolean)))
        : null;
      return;
    }
    const list = Array.from(modelIds).map(id => String(id).trim()).filter(Boolean);
    const unpricedList = unpricedModelIds
      ? Array.from(new Set(Array.from(unpricedModelIds).map(id => String(id).trim()).filter(Boolean)))
      : null;
    if (list.length === 0 && (!unpricedList || unpricedList.length === 0)) {
      this.activeOfficialModels = null;
      this.activeUnpricedOfficialModels = null;
      return;
    }
    this.activeOfficialModels = list;
    this.activeUnpricedOfficialModels = unpricedList;
  }


export function cachedPriceRef(this: UsageStatsManager, price: ApiPricing): ApiPricing {
    const key = JSON.stringify(price);
    let ref = this.priceRefMap.get(key);
    if (!ref) {
      ref = Object.freeze(structuredClone(price));
      this.priceRefMap.set(key, ref);
    }
    return ref;
  }


export function isUnpricedRateLock(this: UsageStatsManager, value: { usd: number; price?: ApiPricing } | undefined): boolean {
    if (!value || !value.price) return true;
    return value.usd === 0 && isUnpricedZeroSentinel(value.price);
  }


export async function previewRevalueHistory(this: UsageStatsManager, mode: 'force_all' | 'unpriced_only' = 'force_all') {
    await this.getUsageSummary(true);
    const liveFiles = (await this.discoverDatabaseFiles()).map(path => basename(path));
    return this.ledger.revalue({ action: 'preview', mode, prices: await this.getBillingPricingTable(), accounts: [], liveFiles, now: Math.floor(Date.now() / 1000) });
  }


export async function mutateHistoricalPricing<T>(this: UsageStatsManager, operation: () => Promise<T>): Promise<T> {
    while (this.pricingMutation) await this.pricingMutation.catch(() => {});
    const pendingReads = [
      ...Array.from(this.inFlightByKey.values(), entry => entry.promise),
      ...(this.scanInFlight ? [this.scanInFlight.promise] : []),
    ];
    const pendingLocks = this.rateLocksLoading;
    const work = (async () => {
      if (pendingReads.length > 0) await Promise.allSettled(pendingReads);
      if (pendingLocks) await pendingLocks.catch(() => {});
      const prevSave = this.ledgerSaveQueue;
      let releaseApply!: () => void;
      const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
      this.ledgerSaveQueue = prevSave.catch(() => {}).then(() => applyGate);
      await prevSave.catch(() => {});
      try {
        this.pricingRevalueApplying = applyGate;
        return await operation();
      } finally {
        this.pricingRevalueApplying = undefined;
        releaseApply();
      }
    })();
    this.pricingMutation = work;
    try { return await work; }
    finally { if (this.pricingMutation === work) this.pricingMutation = undefined; }
  }


export async function revalueHistory(this: UsageStatsManager, confirmed = false, options?: { mode?: 'force_all' | 'unpriced_only'; previewId?: string }): Promise<{ before: number; after: number; message: string }> {
    if (!confirmed) throw Error(bt('usage.err.revalue_confirm'));
    if (!options?.previewId) throw Error(bt('usage.err.revalue_preview_required'));
    return this.mutateHistoricalPricing(async () => {
      const result = await this.ledger.revalue({ action: 'apply', confirmed, previewId: options.previewId,
        prices: await this.getBillingPricingTable(), accounts: [], now: Math.floor(Date.now() / 1000) });
      this.rateLocksLoaded = false;
      this.rateLocksFileFatal = false;
      this.rateLocksDirty = false;
      this.rateLocksFullSyncNeeded = false;
      this.dirtyRateLockKeys.clear();
      this.rateLocks = Object.create(null);
      this.rateLocksRevision++;
      this.pricingRevisionSeq++;
      this.pendingRemovedLockKeys.clear();
      this.clearSummaryCache(); this.invalidateScanBaselines(); this.snapshots.clear();
      this.loadedLedgerRateRevision = (await this.ledger.ledgerState().catch(() => null))?.rateRevision ?? this.loadedLedgerRateRevision;
      this.onPricingUpdatedHook?.({ version: this.lastSyncedVersion || PRICING_METADATA.version });
      return result;
    });
  }


export async function restoreRevalueHistory(this: UsageStatsManager, previewId: string, confirmed = false) {
    return this.mutateHistoricalPricing(async () => {
      const result = await this.ledger.revalue({ action: 'restore', previewId, confirmed, prices: await this.getBillingPricingTable(), accounts: [], now: Math.floor(Date.now() / 1000) });
      this.rateLocksLoaded = false; this.rateLocksFileFatal = false; this.rateLocksDirty = false; this.rateLocksFullSyncNeeded = false; this.dirtyRateLockKeys.clear(); this.rateLocks = Object.create(null); this.rateLocksRevision++; this.pricingRevisionSeq++; this.pendingRemovedLockKeys.clear();
      this.clearSummaryCache(); this.invalidateScanBaselines(); this.snapshots.clear();
      this.loadedLedgerRateRevision = (await this.ledger.ledgerState({ includeReceipts: false }).catch(() => null))?.rateRevision ?? this.loadedLedgerRateRevision;
      this.onPricingUpdatedHook?.({ version: this.lastSyncedVersion || PRICING_METADATA.version });
      return result;
    });
  }


export function loadRateLocks(this: UsageStatsManager): Promise<void> {
    if (this.rateLocksLoading) return this.rateLocksLoading;
    if (this.rateLocksLoaded) return Promise.resolve();
    const work = this.loadRateLocksOnce().finally(() => { if (this.rateLocksLoading === work) this.rateLocksLoading = undefined; });
    this.rateLocksLoading = work;
    return work;
  }


export async function loadRateLocksOnce(this: UsageStatsManager): Promise<void> {
    if (this.rateLocksLoaded) return;
    if (this.largeLedger || this.ledgerUnavailable || this.archivedUnavailable) {
      this.rateLocksLoaded = true;
      if (this.ledgerUnavailable || this.archivedUnavailable) this.rateLocksUnavailable = true;
      return;
    }
    let localFileFatal = false;
    try {
      const data = JSON.parse(await readFile(this.rateLocksPath, 'utf8'));
      if (data.version !== 1 || !data.entries || typeof data.entries !== 'object') throw Error(bt('usage.err.rate_ledger_invalid_format'));
      const profiles: ApiPricing[] = Array.isArray(data.profiles) ? data.profiles : [];
      const cachedProfiles = profiles.map(p => (p ? this.cachedPriceRef(p) : undefined));
      let hasLegacyInlinePrice = false;
      for (const [key, value] of Object.entries<any>(data.entries)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !Number.isFinite(value?.usd) || value.usd < 0) throw Error(bt('usage.err.rate_ledger_invalid_entry'));
        let price: ApiPricing | undefined = value.price ? this.cachedPriceRef(value.price) : undefined;
        if (!price && typeof value.p === 'number') {
          price = cachedProfiles[value.p];
        }
        if (!price) throw Error(bt('usage.err.rate_ledger_invalid_entry'));
        if (value.price) hasLegacyInlinePrice = true;
        this.rateLocks[key] = { usd: value.usd, price };
        this.pendingRemovedLockKeys.delete(key);
      }
      if (hasLegacyInlinePrice || !data.profiles) {
        this.rateLocksFullSyncNeeded = true;
        this.rateLocksDirty = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        localFileFatal = true;
        this.rateLocksLoaded = true;
        this.rateLocksUnavailable = true;
        this.rateLocksFileFatal = true;
        this.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_stop'));
      }
    }

    if (!localFileFatal) {
      try {
        const indexed = await this.ledger.locks();
        for (const [key, value] of Object.entries(indexed)) {
          this.rateLocks[key] = { usd: value.usd, price: this.cachedPriceRef(value.price) };
          this.pendingRemovedLockKeys.delete(key);
        }
        this.rateLocksUnavailable = false;
        this.rateLocksLoaded = true;
      } catch (error) {
        const msg = (error as Error)?.message ?? String(error);
        if (msg.includes('RATE_LOCKS_EXCEED_MEMORY_LIMIT')) {
          // rate_locks 超出 50,000 内存安全上限：自动切入大账本索引聚合模式，绝不截断写回销毁历史锁
          this.largeLedger = true;
          this.largeLedgerBaselinePresent = true;
          this.rateLocks = Object.create(null);
          this.pendingRemovedLockKeys.clear();
          this.dirtyRateLockKeys.clear();
          this.rateLocksFullSyncNeeded = false;
          this.rateLocksDirty = false;
          this.rateLocksUnavailable = false;
          this.rateLocksLoaded = true;
        } else {
          // 瞬时超时/工作线程退避失败：保持 rateLocksLoaded = false 允许下轮重试，并暂禁覆盖写盘防止删空历史锁
          this.rateLocksUnavailable = true;
        }
      }
    }
  }


export async function saveRateLocks(this: UsageStatsManager): Promise<void> {
    if (this.largeLedger) return;
    const profiles: ApiPricing[] = [];
    const profileMap = new Map<string, number>();
    const getProfileIndex = (price: ApiPricing): number => {
      const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
      const key = JSON.stringify(compactPrice);
      let idx = profileMap.get(key);
      if (idx === undefined) {
        idx = profiles.length;
        profileMap.set(key, idx);
        profiles.push(compactPrice);
      }
      return idx;
    };
    const slimEntries: Record<string, { usd: number; p: number }> = Object.create(null);
    for (const [key, val] of Object.entries(this.rateLocks)) {
      slimEntries[key] = { usd: val.usd, p: getProfileIndex(val.price) };
    }
    const payload = { version: 1, profiles, entries: slimEntries };
    const removeKeys = [...this.pendingRemovedLockKeys];
    let entriesToSend: Record<string, { usd: number; price: ApiPricing }>;
    const sentDirtyKeys = [...this.dirtyRateLockKeys];
    if (!this.rateLocksFullSyncNeeded && (sentDirtyKeys.length > 0 || removeKeys.length > 0)) {
      entriesToSend = Object.create(null);
      for (const k of sentDirtyKeys) {
        if (this.rateLocks[k]) entriesToSend[k] = this.rateLocks[k]!;
      }
    } else {
      entriesToSend = this.rateLocks;
    }
    await this.ledger.saveLocks(entriesToSend, removeKeys.length > 0 ? { removeKeys } : undefined);
    await atomicText(this.rateLocksPath, JSON.stringify(payload) + '\n');
    for (const key of removeKeys) {
      this.pendingRemovedLockKeys.delete(key);
    }
    for (const key of sentDirtyKeys) {
      this.dirtyRateLockKeys.delete(key);
    }
    this.rateLocksFullSyncNeeded = false;
    await this.syncLoadedLedgerWatermarks();
  }


export function lockedCost(this: UsageStatsManager, 
    event: GenerationEvent,
    priceOrGetter: ApiPricing | null | (() => ApiPricing | null)
  ): number | null {
    if (this.rateLocksUnavailable || this.ledgerUnavailable || this.archivedUnavailable || event.timestamp_seconds <= 0) return null;
    const cw = event.cache_write_tokens ?? 0;
    const existing = event.event_key ? this.rateLocks[event.event_key] ?? (event.legacy_event_key && this.usageLedgerEvents.get(event.legacy_event_key)?.timestamp_seconds === event.timestamp_seconds ? this.rateLocks[event.legacy_event_key] : undefined) : undefined;
    if (existing && !this.isUnpricedRateLock(existing)) {
      const effectiveExisting = resolveContextTierPricing(existing.price, event.input_tokens + event.cached_tokens + cw);
      const lockedMissingCw = cw > 0 && (!Number.isFinite(effectiveExisting.cacheWrite) || effectiveExisting.cacheWrite! < 0);
      if (!lockedMissingCw) {
        if (!event.source_id) return existing.usd;
        const usd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, existing.price, cw);
        if (!this.rateLocks[event.event_key!] || this.rateLocks[event.event_key!]!.usd !== usd) {
          this.rateLocks[event.event_key!] = { usd, price: existing.price };
          this.rateLocksRevision++;
          this.pendingRemovedLockKeys.delete(event.event_key!);
          this.dirtyRateLockKeys.add(event.event_key!);
          this.rateLocksDirty = true;
        }
        return usd;
      }
    }
    const price = typeof priceOrGetter === 'function' ? priceOrGetter() : priceOrGetter;
    const effectivePrice = price ? resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw) : null;
    if (
      !price ||
      isUnpricedZeroSentinel(price) ||
      !effectivePrice ||
      (cw > 0 && (!Number.isFinite(effectivePrice.cacheWrite) || effectivePrice.cacheWrite! < 0))
    ) return null;
    const usd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
    if (event.event_key) {
      const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
      this.rateLocks[event.event_key] = { usd, price: this.cachedPriceRef(compactPrice) };
      this.rateLocksRevision++;
      this.pendingRemovedLockKeys.delete(event.event_key);
      this.dirtyRateLockKeys.add(event.event_key);
      this.rateLocksDirty = true;
    }
    return usd;
  }


export function resolvePricing(this: UsageStatsManager, 
    pricingTable: Record<string, ApiPricingEntry>,
    modelName: string,
    timestampSeconds: number
  ): ApiPricing | null {
    return resolvePricingFromTable(pricingTable, modelName, timestampSeconds);
  }


export function calendarKey(this: UsageStatsManager) { const d=new Date();return formatLocalDate(d)+':'+d.getTimezoneOffset()+':'+Intl.DateTimeFormat().resolvedOptions().timeZone+':'+getActiveLocale(); }


export function withStickyPricingWarnings(this: UsageStatsManager, warnings: string[]): string[] {
    if (!this.rateLocksFileFatal) return warnings;
    const fatalWarn = bt('usage.warn.rate_ledger_unreadable_stop');
    return warnings.includes(fatalWarn) ? warnings : [...warnings, fatalWarn];
  }


export async function getRawPricingCatalog(this: UsageStatsManager): Promise<{ raw: Record<string, ApiPricingEntry>; publicKeys: Set<string> }> {
    const { merged, billingPrices, warnings, publicKeys } = await loadRawPricingTable(this.remotePricingCachePath, this.pricingCachePath);
    this.lastBillingPricingTable = billingPrices;
    this.pricingWarnings = this.withStickyPricingWarnings(warnings);
    return { raw: merged, publicKeys };
  }


export async function getRawPricingTable(this: UsageStatsManager): Promise<Record<string, ApiPricingEntry>> {
    const { raw } = await this.getRawPricingCatalog();
    return raw;
  }


export async function getBillingPricingTable(this: UsageStatsManager): Promise<Record<string, ApiPricingEntry>> {
    const { billingPrices, warnings } = await loadRawPricingTable(this.remotePricingCachePath, this.pricingCachePath);
    this.lastBillingPricingTable = billingPrices;
    this.pricingWarnings = this.withStickyPricingWarnings(warnings);
    return billingPrices;
  }


export function resolvePricingTableFromRawMethodImpl(this: UsageStatsManager, 
    raw: Record<string, ApiPricingEntry>,
    timestampSeconds = Math.floor(Date.now() / 1000),
    allowedKeys?: Set<string>
  ): Record<string, ApiPricing> {
    return resolvePricingTableFromRaw(raw, timestampSeconds, allowedKeys);
  }


export async function getPricingTable(this: UsageStatsManager, timestampSeconds = Math.floor(Date.now() / 1000)): Promise<Record<string, ApiPricing>> {
    const raw = await this.getRawPricingTable();
    return this.resolvePricingTableFromRaw(raw, timestampSeconds);
  }


export function canonicalActivePricingKeysMethodImpl(this: UsageStatsManager, modelIds?: Iterable<string> | null, extraKeys?: Iterable<string>): Set<string> {
    return canonicalActivePricingKeys(modelIds !== undefined && modelIds !== null ? modelIds : this.activeOfficialModels, extraKeys);
  }


  /**
   * 仅返回当前 Antigravity 官方包含模型对应的生效价格基准，不包含已下线历史模型；
   * 历史事件计价仍通过 getRawPricingTable() / rateLocks 独立保留，互不影响。
   */
export async function getActivePricingTable(this: UsageStatsManager, 
    timestampSeconds = Math.floor(Date.now() / 1000),
    activeModelIds?: Iterable<string> | null
  ): Promise<Record<string, ApiPricing>> {
    const raw = await this.getRawPricingTable();
    if (
      activeModelIds === undefined &&
      this.activeOfficialModels !== null &&
      this.activeOfficialModels.length === 0 &&
      (this.activeUnpricedOfficialModels?.length ?? 0) > 0
    ) {
      return Object.create(null);
    }
    return this.resolvePricingTableFromRaw(raw, timestampSeconds, this.canonicalActivePricingKeys(activeModelIds, Object.keys(raw)));
  }


export function pricingSyncStateSnapshot(this: UsageStatsManager): PricingSyncMutableState {
    return {
      lastRemoteSyncAt: this.lastRemoteSyncAt,
      lastSyncSuccess: this.lastSyncSuccess,
      lastCheckAt: this.lastCheckAt,
      lastCheckSuccess: this.lastCheckSuccess,
      nextAutoSyncAt: this.nextAutoSyncAt,
      lastSyncError: this.lastSyncError,
      lastSyncedSourceUrl: this.lastSyncedSourceUrl,
      lastSyncedVersion: this.lastSyncedVersion,
      lastSyncedUpdatedAt: this.lastSyncedUpdatedAt,
      lastSyncedEtag: this.lastSyncedEtag,
      lastSyncedSha256: this.lastSyncedSha256,
    };
  }


export function applyPricingSyncState(this: UsageStatsManager, next: PricingSyncMutableState): void {
    this.lastRemoteSyncAt = next.lastRemoteSyncAt;
    this.lastSyncSuccess = next.lastSyncSuccess;
    this.lastCheckAt = next.lastCheckAt;
    this.lastCheckSuccess = next.lastCheckSuccess;
    this.nextAutoSyncAt = next.nextAutoSyncAt;
    this.lastSyncError = next.lastSyncError;
    this.lastSyncedSourceUrl = next.lastSyncedSourceUrl;
    this.lastSyncedVersion = next.lastSyncedVersion;
    this.lastSyncedUpdatedAt = next.lastSyncedUpdatedAt ?? '';
    this.lastSyncedEtag = next.lastSyncedEtag ?? '';
    this.lastSyncedSha256 = next.lastSyncedSha256 ?? '';
  }


export async function ensureSyncStateLoaded(this: UsageStatsManager): Promise<void> {
    if (this.syncStateLoaded) return;
    if (!this.syncStatePromise) {
      this.syncStatePromise = (async () => {
        const snapshot = this.pricingSyncStateSnapshot();
        await loadPricingSyncState(this.remotePricingCachePath, this.pricingSyncStatePath, snapshot);
        this.applyPricingSyncState(snapshot);
        this.syncStateLoaded = true;
      })().finally(() => {
        this.syncStatePromise = undefined;
      });
    }
    await this.syncStatePromise;
  }


export async function getPricingSyncStatus(this: UsageStatsManager): Promise<{
    autoSyncEnabled: boolean;
    lastSyncAt: number;
    lastCheckAt: number;
    lastSyncSuccess: boolean;
    lastCheckSuccess: boolean;
    lastSyncError: string | null;
    feedVersion: string;
    sourceUrl: string;
    modelCount: number;
  }> {
    await this.ensureSyncStateLoaded();
    const raw = await this.getRawPricingTable();
    const hasOnlyUnpriced =
      this.activeOfficialModels !== null &&
      this.activeOfficialModels.length === 0 &&
      (this.activeUnpricedOfficialModels?.length ?? 0) > 0;
    const activeKeys = hasOnlyUnpriced
      ? new Set<string>()
      : this.canonicalActivePricingKeys(this.activeOfficialModels, Object.keys(raw));
    const activeTable = hasOnlyUnpriced
      ? Object.create(null)
      : this.resolvePricingTableFromRaw(raw, Math.floor(Date.now() / 1000), activeKeys);
    const unpricedCount = this.activeUnpricedOfficialModels !== null
      ? this.activeUnpricedOfficialModels.filter((k) => !Object.hasOwn(activeTable, k)).length
      : (this.activeOfficialModels !== null
          ? [...activeKeys].filter((k) => !Object.hasOwn(raw, k)).length
          : 0);
    return buildPricingSyncStatus({
      autoSyncEnabled: this.autoRemotePricingSync,
      state: this.pricingSyncStateSnapshot(),
      remotePricingUrl: this.remotePricingUrl,
      modelCount: Object.keys(activeTable).length + unpricedCount,
    });
  }


export async function savePricingTable(this: UsageStatsManager, table: Record<string, ApiPricing | ApiPricingInterval[]>): Promise<void> {
    await saveCustomPricingCache(this.pricingCachePath, table);
    this.clearSummaryCache();
    this.snapshots.clear();
    this.pricingRevisionSeq += 1;
    try {
      this.onPricingUpdatedHook?.({});
    } catch {}
  }


  /**
   * 自动智能补齐未计价历史记录（零按钮、用户无感）：
   * 仅针对历史账本中由于此前模型未定价而记录为 $0.00 或尚未落锁的条目，
   * 在获取到官方最新定价后，按真实发生物理时间戳匹配当时费率，
   * 自动补齐并锁定；已锁定且有正常费率的记录绝对不动。
   */
export async function autoHealUnpricedHistory(this: UsageStatsManager): Promise<number> {
    await this.loadUsageLedger();
    if (this.largeLedger) {
      if (this.ledgerUnavailable || this.archivedUnavailable || this.rateLocksUnavailable) return 0;
      if (this.usageLedgerDirty) await this.saveUsageLedger();
      const rawPricing = await this.getBillingPricingTable();
      const dbPaths = await this.discoverDatabaseFiles();
      const aggregated = await this.ledger.aggregate({
        prices: rawPricing,
        accountId: 'all',
        environmentId: 'all',
        environments: this.onlineRemoteEnvironments,
        remoteSyncRevision: this.remoteSyncRevision,
        accounts: this.knownAccounts,
        liveFiles: dbPaths.map(path => basename(path)),
        now: Math.floor(Date.now() / 1000),
      });
      const healed = (aggregated as typeof aggregated & { healed_unpriced_count?: number }).healed_unpriced_count ?? 0;
      this.clearSummaryCache();
      this.snapshots.clear();
      if (healed > 0) {
        await this.getUsageSummary(true);
      }
      return healed;
    }

    await this.loadRateLocks();
    if (this.rateLocksUnavailable) return 0;
    if (this.largeLedger) {
      if (this.ledgerUnavailable || this.archivedUnavailable) return 0;
      const dbPaths = await this.discoverDatabaseFiles();
      const aggregated = await this.ledger.aggregate({
        prices: await this.getBillingPricingTable(),
        accountId: 'all',
        environmentId: 'all',
        environments: this.onlineRemoteEnvironments,
        remoteSyncRevision: this.remoteSyncRevision,
        accounts: this.knownAccounts,
        liveFiles: dbPaths.map(path => basename(path)),
        now: Math.floor(Date.now() / 1000),
      });
      const healed = (aggregated as typeof aggregated & { healed_unpriced_count?: number }).healed_unpriced_count ?? 0;
      this.clearSummaryCache();
      this.snapshots.clear();
      if (healed > 0) {
        await this.getUsageSummary(true);
      }
      return healed;
    }
    const unpricedKeys: string[] = [];
    const beforeValidLockedKeys = new Set<string>();
    for (const [key, value] of Object.entries(this.rateLocks)) {
      const ledgerEv = this.usageLedgerEvents.get(key);
      const cw = ledgerEv?.cache_write_tokens ?? 0;
      const lockedMissingCw = Boolean(
        cw > 0 &&
        value?.price &&
        (() => {
          const eff = resolveContextTierPricing(value.price, (ledgerEv?.input_tokens ?? 0) + (ledgerEv?.cached_tokens ?? 0) + cw);
          return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
        })()
      );
      if (this.isUnpricedRateLock(value) || lockedMissingCw) {
        unpricedKeys.push(key);
      } else {
        beforeValidLockedKeys.add(key);
      }
    }
    for (const key of unpricedKeys) {
      delete this.rateLocks[key];
      this.pendingRemovedLockKeys.add(key);
    }
    if (unpricedKeys.length > 0) {
      this.rateLocksDirty = true;
    }
    this.clearSummaryCache();
    this.snapshots.clear();

    await this.getUsageSummary(true);
    let healedCount = 0;
    for (const [key, value] of Object.entries(this.rateLocks)) {
      if (!beforeValidLockedKeys.has(key) && !this.isUnpricedRateLock(value)) {
        healedCount++;
      }
    }
    return healedCount;
  }


