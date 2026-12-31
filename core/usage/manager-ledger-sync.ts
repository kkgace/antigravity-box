/**
 * UsageStatsManager — 账本加载/合并/落盘、rate-lock 内存同步、远程用量批量摄取与 forked-clone 清理。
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


export async function syncLoadedLedgerWatermarks(this: UsageStatsManager): Promise<void> {
    if (!this.usageLedgerLoaded || !this.loadedLedgerInstanceId) return;
    try {
      const state = await this.ledger.ledgerState({ includeReceipts: false });
      if (!state.exists || state.instanceId !== this.loadedLedgerInstanceId) return;
      if (
        state.maxSeq >= this.loadedLedgerMaxSeq &&
        state.rateRevision >= this.loadedLedgerRateRevision &&
        (this.largeLedger || state.eventsCount >= this.loadedLedgerEventsCount)
      ) {
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
      }
    } catch {
      // ignore transient watermark refresh failures
    }
  }


export function runSerializedLedgerSave<T>(this: UsageStatsManager, fn: () => Promise<T>): Promise<T> {
    const run = this.ledgerSaveQueue.catch(() => {}).then(async () => {
      while (this.pricingRevalueApplying) {
        await this.pricingRevalueApplying.catch(() => {});
      }
      return fn();
    });
    this.ledgerSaveQueue = run;
    return run;
  }


export function loadUsageLedger(this: UsageStatsManager): Promise<void> {
    if (this.usageLedgerLoading) return this.usageLedgerLoading;
    if (this.usageLedgerLoaded) return Promise.resolve();
    const work = this.loadUsageLedgerOnce().finally(() => { if (this.usageLedgerLoading === work) this.usageLedgerLoading = undefined; });
    this.usageLedgerLoading = work;
    return work;
  }


export async function loadUsageLedgerOnce(this: UsageStatsManager): Promise<void> {
    if (this.usageLedgerLoaded) return;
    if (!this.ledgerCorrupt) this.ledgerUnavailable = false;
    await this.loadObservationTimeline();
    try {
      const totalCount = await this.ledger.count();
      if (totalCount > 50_000) this.largeLedger = true;
      this.largeLedgerBaselinePresent = totalCount > 0;
      for (const event of this.largeLedger ? [] : await this.ledger.load()) {
        if (event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') {
          this.storageWarnings.add(bt('usage.warn.legacy_synthetic'));
          continue;
        }
        if (event.account_confidence === 'legacy') this.storageWarnings.add(bt('usage.warn.legacy_account_confidence'));
        const rawModel = event.model;
        const inferredEffort =
          normalizeThinkingEffort(event.thinking_effort) ??
          (rawModel ? extractThinkingEffort(rawModel) : undefined);
        if (inferredEffort) event.thinking_effort = inferredEffort;
        event.model = resolveDatabaseModelFullName(rawModel, null);
        this.setLedgerEventInMap(event.event_key!, event);
      }
      this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
      try {
        const state = await this.ledger.ledgerState();
        this.loadedLedgerInstanceId = state.instanceId;
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
        this.committedLocalSourceReceipts.clear();
        for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
          if (k && v) this.committedLocalSourceReceipts.set(k, v);
        }
      } catch {
        this.committedLocalSourceReceipts.clear();
      }
      this.usageLedgerLoaded = true;
    } catch (error) {
      const msg = (error as Error)?.message ?? String(error);
      const isTransient = /SQLITE_BUSY|timeout|timed out|超时|exited|退出/i.test(msg);
      this.ledgerUnavailable = true;
      if (isTransient) {
        // 瞬时超时/退出不标记永久损坏，允许下轮自动自愈重试
        this.usageLedgerLoaded = false;
      } else {
        this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
      try {
        const state = await this.ledger.ledgerState();
        this.loadedLedgerInstanceId = state.instanceId;
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
        this.committedLocalSourceReceipts.clear();
        for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
          if (k && v) this.committedLocalSourceReceipts.set(k, v);
        }
      } catch {
        this.committedLocalSourceReceipts.clear();
      }
      this.usageLedgerLoaded = true;
        this.ledgerCorrupt = true;
        this.storageWarnings.add(bt('usage.warn.ledger_unreadable'));
      }
    }
    await this.loadArchivedEvents();
    for (const [key, archive] of this.archivedByDb) {
      for (const event of archive.events) this.upsertLedger({ ...event, db_file: basename(key) });
    }
  }


export function setLedgerEventInMap(this: UsageStatsManager, key: string, event: LedgerEvent): void {
    const prev = this.usageLedgerEvents.get(key);
    if (prev?.legacy_event_key && prev.legacy_event_key !== event.legacy_event_key) {
      const oldSet = this.legacyKeyIndex.get(prev.legacy_event_key);
      if (oldSet) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.legacyKeyIndex.delete(prev.legacy_event_key);
      }
    }
    this.usageLedgerEvents.set(key, event);
    if (event.legacy_event_key) {
      let nextSet = this.legacyKeyIndex.get(event.legacy_event_key);
      if (!nextSet) {
        nextSet = new Set<string>();
        this.legacyKeyIndex.set(event.legacy_event_key, nextSet);
      }
      nextSet.add(key);
    }
  }


export function deleteLedgerEventFromMap(this: UsageStatsManager, key: string): void {
    const prev = this.usageLedgerEvents.get(key);
    if (prev?.legacy_event_key) {
      const oldSet = this.legacyKeyIndex.get(prev.legacy_event_key);
      if (oldSet) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.legacyKeyIndex.delete(prev.legacy_event_key);
      }
    }
    this.usageLedgerEvents.delete(key);
  }


export function clearLedgerEventsMap(this: UsageStatsManager): void {
    this.usageLedgerEvents.clear();
    this.legacyKeyIndex.clear();
  }


export function confidenceRank(this: UsageStatsManager, confidence?: GenerationEvent['account_confidence']): number {
    switch (confidence) {
      case 'observed':
        return 3;
      case 'inferred':
        return 2;
      case 'unknown':
        return 1;
      case 'legacy':
        return 0;
      default:
        return -1;
    }
  }


export function mergeLedgerEventRecord(this: UsageStatsManager, previous: LedgerEvent | undefined, incoming: LedgerEvent): LedgerEvent {
    const next: LedgerEvent = {
      ...previous,
      ...incoming,
      source_observed_at: Math.max(incoming.source_observed_at ?? 0, previous?.source_observed_at ?? 0) || incoming.source_observed_at,
      timestamp_seconds: incoming.timestamp_seconds || previous?.timestamp_seconds || 0,
      ingested_at: previous?.ingested_at ?? incoming.ingested_at ?? new Date().toISOString(),
    };
    if (previous) {
      const prevRank = this.confidenceRank(previous.account_confidence);
      const nextRank = this.confidenceRank(incoming.account_confidence);
      const prevHasIdentity = Boolean(previous.account_id || previous.account_email || previous.account_confidence);
      const nextHasIdentity = Boolean(incoming.account_id || incoming.account_email);
      if (
        (prevRank > nextRank && prevHasIdentity) ||
        (prevRank === nextRank && !nextHasIdentity && prevHasIdentity)
      ) {
        next.account_id = previous.account_id;
        next.account_email = previous.account_email;
        next.account_confidence = previous.account_confidence;
      }
      if (previous.account_type && previous.account_type !== 'unknown' && (!incoming.account_type || incoming.account_type === 'unknown')) {
        next.account_type = previous.account_type;
      }
      if (previous.environment_kind) {
        next.environment_kind = previous.environment_kind;
        if (previous.environment_id !== undefined) next.environment_id = previous.environment_id;
        if (previous.environment_label !== undefined) next.environment_label = previous.environment_label;
      }
      if (previous.trajectory_id) {
        next.trajectory_id = previous.trajectory_id;
      }
      if (!next.thinking_effort && previous.thinking_effort) {
        next.thinking_effort = previous.thinking_effort;
      } else if (next.thinking_effort === 'thinking' && previous.thinking_effort && previous.thinking_effort !== 'thinking') {
        next.thinking_effort = previous.thinking_effort;
      }
      if (next.streaming_duration_seconds === undefined && previous.streaming_duration_seconds !== undefined) {
        next.streaming_duration_seconds = previous.streaming_duration_seconds;
      }
      if (next.ttft_seconds === undefined && previous.ttft_seconds !== undefined) {
        next.ttft_seconds = previous.ttft_seconds;
      }
    }
    if (next.thinking_effort === undefined) delete next.thinking_effort;
    if (next.streaming_duration_seconds === undefined) delete next.streaming_duration_seconds;
    if (next.ttft_seconds === undefined) delete next.ttft_seconds;
    return next;
  }


export async function syncInMemoryRateLocks(this: UsageStatsManager): Promise<void> {
    if (!this.rateLocksLoaded || this.rateLocksUnavailable || this.largeLedger) return;
    try {
      const indexed = await this.ledger.locks();
      let changed = false;
      for (const [key, value] of Object.entries(indexed)) {
        if (this.pendingRemovedLockKeys.has(key)) continue;
        if (this.dirtyRateLockKeys.has(key)) continue;
        if (this.rateLocksFullSyncNeeded && this.rateLocks[key]) continue;
        const nextPrice = this.cachedPriceRef(value.price);
        const prev = this.rateLocks[key];
        if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
          this.rateLocks[key] = { usd: value.usd, price: nextPrice };
          changed = true;
        }
        this.pendingRemovedLockKeys.delete(key);
      }
      if (changed) this.rateLocksRevision++;
    } catch (error) {
      const msg = (error as Error)?.message ?? String(error);
      if (msg.includes('RATE_LOCKS_EXCEED_MEMORY_LIMIT')) {
        this.largeLedger = true;
        this.largeLedgerBaselinePresent = true;
        this.rateLocks = Object.create(null);
        this.pendingRemovedLockKeys.clear();
        this.dirtyRateLockKeys.clear();
        this.rateLocksFullSyncNeeded = false;
        this.rateLocksDirty = false;
      }
      // ignore transient sync error; next load will refresh
    }
  }


export function applyIncrementalWrittenLocks(this: UsageStatsManager, writtenLocks: Record<string, { usd: number; price: ApiPricing }>): void {
    let changed = false;
    for (const [key, value] of Object.entries(writtenLocks)) {
      if (this.pendingRemovedLockKeys.has(key)) continue;
      if (this.dirtyRateLockKeys.has(key)) continue;
      if (this.rateLocksFullSyncNeeded && this.rateLocks[key]) continue;
      const nextPrice = this.cachedPriceRef(value.price);
      const prev = this.rateLocks[key];
      if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
        this.rateLocks[key] = { usd: value.usd, price: nextPrice };
        changed = true;
      }
      this.pendingRemovedLockKeys.delete(key);
    }
    if (changed) this.rateLocksRevision++;
  }


export async function getSyncReceipts(this: UsageStatsManager, options?: { force?: boolean }): Promise<Record<string, SyncReceipt>> {
    if (!options?.force && this.syncReceiptsCache) {
      return { ...this.syncReceiptsCache };
    }
    const startEpoch = this.syncReceiptsEpoch;
    try {
      const receipts = await this.ledger.receipts();
      if (this.syncReceiptsEpoch === startEpoch) {
        this.syncReceiptsCache = receipts;
      }
      return { ...receipts };
    } catch {
      return this.syncReceiptsCache ? { ...this.syncReceiptsCache } : {};
    }
  }


export async function ingestRemoteUsageBatch(this: UsageStatsManager, 
    events: LedgerEvent[],
    receipts: SyncReceipt[] = [],
    options?: { billingPrices?: Record<string, ApiPricingEntry> }
  ): Promise<{ saved: number; locksWritten?: number; receiptsWritten?: number; revision: number }> {
    const incomingEvents = Array.isArray(events) ? events : [];
    const incomingReceipts = Array.isArray(receipts) ? receipts : [];
    if (incomingEvents.length === 0 && incomingReceipts.length === 0) {
      return { saved: 0, locksWritten: 0, receiptsWritten: 0, revision: this.remoteSyncRevision };
    }
    return this.runSerializedLedgerSave(async () => {
      await this.loadUsageLedger();
      if (this.ledgerCorrupt) {
        throw new Error(bt('usage.warn.ledger_unreadable'));
      }
      await this.loadRateLocks();
      const billingPrices = options?.billingPrices
        ?? (!this.rateLocksUnavailable ? await this.getBillingPricingTable() : undefined);

      const normalizedEvents: LedgerEvent[] = incomingEvents.map(raw => {
        const env = normalizeEventEnvironment({
          environment_kind: raw.environment_kind ?? 'ssh',
          environment_id: raw.environment_id,
          environment_label: raw.environment_label,
        });
        const rawModel = raw.model;
        const resolvedEffort =
          normalizeThinkingEffort(raw.thinking_effort) ??
          (typeof rawModel === 'string' && rawModel ? extractThinkingEffort(rawModel) : undefined);
        return {
          ...raw,
          model: resolveDatabaseModelFullName(rawModel, null, undefined, { canonicalUnknown: true }),
          ...(resolvedEffort ? { thinking_effort: resolvedEffort } : {}),
          environment_kind: raw.environment_kind ?? env.kind,
          environment_id: raw.environment_id ?? env.id,
          environment_label: raw.environment_label ?? env.label,
        };
      });

      const res = await this.ledger.save(normalizedEvents, {
        ...(billingPrices ? { billingPrices } : {}),
        ...(incomingReceipts.length > 0 ? { receipts: incomingReceipts } : {}),
      });
      if (!this.ledgerCorrupt) {
        this.ledgerUnavailable = false;
      }

      if (!this.largeLedger) {
        for (const ev of normalizedEvents) {
          const key = ev.event_key;
          if (!key) continue;
          const prev = this.usageLedgerEvents.get(key);
          if (prev && (prev.source_observed_at ?? 0) > (ev.source_observed_at ?? 0)) {
            const enriches =
              (prev.streaming_duration_seconds === undefined && ev.streaming_duration_seconds !== undefined) ||
              (prev.ttft_seconds === undefined && ev.ttft_seconds !== undefined) ||
              (!prev.thinking_effort && Boolean(ev.thinking_effort)) ||
              (prev.thinking_effort === 'thinking' && Boolean(ev.thinking_effort) && ev.thinking_effort !== 'thinking') ||
              (prev.timestamp_seconds <= 0 && ev.timestamp_seconds > 0) ||
              ev.total_tokens > prev.total_tokens;
            if (!enriches) continue;
            const enriched: LedgerEvent = ev.total_tokens > prev.total_tokens
              ? this.mergeLedgerEventRecord(prev, { ...ev, source_observed_at: prev.source_observed_at })
              : {
                  ...prev,
                  ...(prev.timestamp_seconds <= 0 && ev.timestamp_seconds > 0 ? { timestamp_seconds: ev.timestamp_seconds } : {}),
                  ...((!prev.thinking_effort && ev.thinking_effort) ||
                    (prev.thinking_effort === 'thinking' && ev.thinking_effort && ev.thinking_effort !== 'thinking')
                    ? { thinking_effort: ev.thinking_effort }
                    : {}),
                  ...(prev.streaming_duration_seconds === undefined && ev.streaming_duration_seconds !== undefined
                    ? { streaming_duration_seconds: ev.streaming_duration_seconds }
                    : {}),
                  ...(prev.ttft_seconds === undefined && ev.ttft_seconds !== undefined
                    ? { ttft_seconds: ev.ttft_seconds }
                    : {}),
                };
            this.setLedgerEventInMap(key, enriched);
            this.pendingLedgerEvents.delete(key);
            continue;
          }
          const merged = this.mergeLedgerEventRecord(prev, ev);
          this.setLedgerEventInMap(key, merged);
          this.pendingLedgerEvents.delete(key);
        }
        this.usageLedgerDirty = this.pendingLedgerEvents.size > 0;
        if (this.usageLedgerEvents.size > 50_000) {
          this.largeLedger = true;
          this.largeLedgerBaselinePresent = true;
          this.clearLedgerEventsMap();
        }
      }

      if (incomingReceipts.length > 0) {
        this.syncReceiptsEpoch++;
        if (this.syncReceiptsCache) {
          const nextReceipts = { ...this.syncReceiptsCache };
          for (const rec of incomingReceipts) {
            if (rec?.source_id) {
              nextReceipts[rec.source_id] = rec;
            }
          }
          this.syncReceiptsCache = nextReceipts;
        }
      }

      if ((res.locksWritten ?? 0) > 0 && this.rateLocksLoaded && !this.rateLocksUnavailable && !this.largeLedger) {
        if (res.writtenLocks) {
          this.applyIncrementalWrittenLocks(res.writtenLocks);
        } else {
          await this.syncInMemoryRateLocks();
        }
      }

      if ((res.saved ?? 0) > 0 || incomingEvents.length > 0) {
        this.remoteSyncRevision++;
        this.clearSummaryCache();
        this.lastSmallScanCache = null;
      }
      if (res.ledgerState && this.usageLedgerLoaded && this.loadedLedgerInstanceId && res.ledgerState.instanceId === this.loadedLedgerInstanceId) {
        if (
          res.ledgerState.maxSeq >= this.loadedLedgerMaxSeq &&
          res.ledgerState.rateRevision >= this.loadedLedgerRateRevision &&
          (this.largeLedger || res.ledgerState.eventsCount >= this.loadedLedgerEventsCount)
        ) {
          this.loadedLedgerMaxSeq = res.ledgerState.maxSeq;
          this.loadedLedgerRateRevision = res.ledgerState.rateRevision;
          this.loadedLedgerEventsCount = res.ledgerState.eventsCount;
        }
      } else {
        await this.syncLoadedLedgerWatermarks();
      }
      return { ...res, revision: this.remoteSyncRevision };
    });
  }


export function upsertLedger(this: UsageStatsManager, event: LedgerEvent): void {
    const key = event.event_key;
    if (!key || event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') return;
    const sameKeyPrev = this.usageLedgerEvents.get(key);
    let previous = sameKeyPrev;
    const migratedFromKeys: string[] = [];
    if (event.legacy_event_key) {
      const indexedKeys = this.legacyKeyIndex.get(event.legacy_event_key);
      const legacyCandidates: Array<[string, LedgerEvent]> = [];
      if (indexedKeys) {
        for (const oldKey of indexedKeys) {
          if (oldKey === key) continue;
          const candidate = this.usageLedgerEvents.get(oldKey);
          if (
            candidate &&
            candidate.legacy_event_key === event.legacy_event_key &&
            (!event.db_file || !candidate.db_file || candidate.db_file === event.db_file)
          ) {
            legacyCandidates.push([oldKey, candidate]);
          }
        }
      }
      legacyCandidates.sort((a, b) => (a[1].source_observed_at ?? 0) - (b[1].source_observed_at ?? 0));
      for (const [oldKey, candidate] of legacyCandidates) {
        migratedFromKeys.push(oldKey);
        this.deleteLedgerEventFromMap(oldKey);
        this.pendingLedgerEvents.delete(oldKey);
        if (this.rateLocks[oldKey] && !this.rateLocks[key]) {
          this.rateLocks[key] = this.rateLocks[oldKey]!;
          this.pendingRemovedLockKeys.delete(key);
          this.dirtyRateLockKeys.add(key);
          this.rateLocksDirty = true;
        }
        if (!previous) {
          previous = candidate;
        } else {
          if (this.confidenceRank(candidate.account_confidence) > this.confidenceRank(previous.account_confidence)) {
            previous = {
              ...previous,
              account_id: candidate.account_id,
              account_email: candidate.account_email,
              account_confidence: candidate.account_confidence,
              account_type: candidate.account_type ?? previous.account_type,
            };
          }
          if (!previous.timestamp_seconds && candidate.timestamp_seconds) {
            previous = { ...previous, timestamp_seconds: candidate.timestamp_seconds };
          }
          if (candidate.ingested_at && (!previous.ingested_at || candidate.ingested_at < previous.ingested_at)) {
            previous = { ...previous, ingested_at: candidate.ingested_at };
          }
          if ((candidate.source_observed_at ?? 0) > (previous.source_observed_at ?? 0)) {
            previous = { ...previous, source_observed_at: candidate.source_observed_at };
          }
          if (!previous.thinking_effort && candidate.thinking_effort) {
            previous = { ...previous, thinking_effort: candidate.thinking_effort };
          } else if (previous.thinking_effort === 'thinking' && candidate.thinking_effort && candidate.thinking_effort !== 'thinking') {
            previous = { ...previous, thinking_effort: candidate.thinking_effort };
          }
          if (previous.streaming_duration_seconds === undefined && candidate.streaming_duration_seconds !== undefined) {
            previous = { ...previous, streaming_duration_seconds: candidate.streaming_duration_seconds };
          }
          if (previous.ttft_seconds === undefined && candidate.ttft_seconds !== undefined) {
            previous = { ...previous, ttft_seconds: candidate.ttft_seconds };
          }
        }
      }
    }
    if (sameKeyPrev && (sameKeyPrev.source_observed_at ?? 0) > (event.source_observed_at ?? 0) && migratedFromKeys.length === 0) {
      const enriches =
        (sameKeyPrev.streaming_duration_seconds === undefined && event.streaming_duration_seconds !== undefined) ||
        (sameKeyPrev.ttft_seconds === undefined && event.ttft_seconds !== undefined) ||
        (!sameKeyPrev.thinking_effort && Boolean(event.thinking_effort)) ||
        (sameKeyPrev.thinking_effort === 'thinking' && Boolean(event.thinking_effort) && event.thinking_effort !== 'thinking') ||
        (sameKeyPrev.timestamp_seconds <= 0 && event.timestamp_seconds > 0) ||
        event.total_tokens > sameKeyPrev.total_tokens;
      if (!enriches) return;
      const next: LedgerEvent = event.total_tokens > sameKeyPrev.total_tokens
        ? this.mergeLedgerEventRecord(sameKeyPrev, { ...event, source_observed_at: sameKeyPrev.source_observed_at })
        : {
            ...sameKeyPrev,
            ...(sameKeyPrev.timestamp_seconds <= 0 && event.timestamp_seconds > 0 ? { timestamp_seconds: event.timestamp_seconds } : {}),
            ...((!sameKeyPrev.thinking_effort && event.thinking_effort) ||
              (sameKeyPrev.thinking_effort === 'thinking' && event.thinking_effort && event.thinking_effort !== 'thinking')
              ? { thinking_effort: event.thinking_effort }
              : {}),
            ...(sameKeyPrev.streaming_duration_seconds === undefined && event.streaming_duration_seconds !== undefined
              ? { streaming_duration_seconds: event.streaming_duration_seconds }
              : {}),
            ...(sameKeyPrev.ttft_seconds === undefined && event.ttft_seconds !== undefined
              ? { ttft_seconds: event.ttft_seconds }
              : {}),
          };
      if (ledgerEventsEqual(sameKeyPrev, next)) return;
      this.setLedgerEventInMap(key, next);
      if (this.usageLedgerEvents.size > 50_000) this.largeLedger = true;
      this.pendingLedgerEvents.set(key, next);
      this.usageLedgerDirty = true;
      return;
    }
    const next = this.mergeLedgerEventRecord(previous, event);
    if (sameKeyPrev && migratedFromKeys.length === 0 && ledgerEventsEqual(sameKeyPrev, next)) return;
    this.setLedgerEventInMap(key, next);
    if (this.usageLedgerEvents.size > 50_000) this.largeLedger = true;
    this.pendingLedgerEvents.set(key, next);
    this.usageLedgerDirty = true;
  }


export function recordExcludedForkedClones(this: UsageStatsManager, dbPath: string, excludedGenIndices?: number[]): void {
    if (!Array.isArray(excludedGenIndices) || excludedGenIndices.length === 0) return;
    const dbFile = basename(dbPath).trim();
    if (!dbFile) return;
    let set = this.pendingForkedClonePurges.get(dbFile);
    if (!set) {
      set = new Set<number>();
      this.pendingForkedClonePurges.set(dbFile, set);
    }
    for (const idx of excludedGenIndices) {
      if (typeof idx === 'number' && Number.isSafeInteger(idx) && idx >= 0) {
        set.add(idx);
      }
    }
    if (set.size === 0) {
      this.pendingForkedClonePurges.delete(dbFile);
    }
  }


export function removeForkedClonesFromMemory(this: UsageStatsManager, targets: ReadonlyArray<{ dbFile: string; excludedGenIndices: number[] }>): boolean {
    if (targets.length === 0) return false;
    const byDb = new Map<string, Set<number>>();
    for (const t of targets) {
      if (!t.dbFile || t.excludedGenIndices.length === 0) continue;
      let set = byDb.get(t.dbFile);
      if (!set) {
        set = new Set<number>();
        byDb.set(t.dbFile, set);
      }
      for (const idx of t.excludedGenIndices) {
        set.add(idx);
      }
    }
    if (byDb.size === 0) return false;

    let removedAny = false;
    const matchesTarget = (ev: LedgerEvent): boolean => {
      if (!ev.db_file || typeof ev.generation_index !== 'number' || !Number.isSafeInteger(ev.generation_index)) {
        return false;
      }
      const set = byDb.get(ev.db_file);
      return Boolean(set && set.has(ev.generation_index));
    };

    const keysToRemove: Array<{ key: string; legacyKey?: string }> = [];
    for (const [key, ev] of this.usageLedgerEvents.entries()) {
      if (matchesTarget(ev)) {
        keysToRemove.push({ key, legacyKey: ev.legacy_event_key });
      }
    }
    for (const [key, ev] of this.pendingLedgerEvents.entries()) {
      if (matchesTarget(ev)) {
        this.pendingLedgerEvents.delete(key);
        removedAny = true;
        if (ev.legacy_event_key) {
          const oldSet = this.legacyKeyIndex.get(ev.legacy_event_key);
          if (oldSet) {
            oldSet.delete(key);
            if (oldSet.size === 0) this.legacyKeyIndex.delete(ev.legacy_event_key);
          }
          delete this.rateLocks[ev.legacy_event_key];
          this.pendingRemovedLockKeys.add(ev.legacy_event_key);
        }
        delete this.rateLocks[key];
        this.pendingRemovedLockKeys.add(key);
      }
    }
    for (const { key, legacyKey } of keysToRemove) {
      this.deleteLedgerEventFromMap(key);
      this.pendingLedgerEvents.delete(key);
      delete this.rateLocks[key];
      this.pendingRemovedLockKeys.add(key);
      if (legacyKey) {
        delete this.rateLocks[legacyKey];
        this.pendingRemovedLockKeys.add(legacyKey);
      }
      removedAny = true;
    }
    if (removedAny) {
      this.usageLedgerDirty = this.pendingLedgerEvents.size > 0;
    }
    return removedAny;
  }


export async function purgePendingForkedClones(this: UsageStatsManager): Promise<void> {
    if (this.pendingForkedClonePurges.size === 0) return;
    if (this.ledgerUnavailable || this.archivedUnavailable || this.ledgerCorrupt) return;
    await this.runSerializedLedgerSave(async () => {
      if (this.pendingForkedClonePurges.size === 0) return;
      if (this.ledgerUnavailable || this.archivedUnavailable || this.ledgerCorrupt) return;
      const targets: Array<{ dbFile: string; excludedGenIndices: number[] }> = [];
      for (const [dbFile, indices] of this.pendingForkedClonePurges.entries()) {
        if (indices.size > 0) {
          targets.push({ dbFile, excludedGenIndices: [...indices] });
        }
      }
      if (targets.length === 0) {
        this.pendingForkedClonePurges.clear();
        return;
      }
      try {
        const removedFromMemory = this.removeForkedClonesFromMemory(targets);
        const res = await this.ledger.purgeForkedClones(targets);
        for (const target of targets) {
          const set = this.pendingForkedClonePurges.get(target.dbFile);
          if (!set) continue;
          for (const idx of target.excludedGenIndices) {
            set.delete(idx);
          }
          if (set.size === 0) {
            this.pendingForkedClonePurges.delete(target.dbFile);
          }
        }
        if (removedFromMemory || res.deleted > 0) {
          this.clearSummaryCache();
          this.invalidateScanBaselines();
          this.snapshots.clear();
        }
        try {
          const st = await this.ledger.ledgerState();
          if (st.instanceId) this.loadedLedgerInstanceId = st.instanceId;
          this.loadedLedgerMaxSeq = st.maxSeq;
          this.loadedLedgerRateRevision = st.rateRevision;
          this.loadedLedgerEventsCount = st.eventsCount;
        } catch {}
      } catch {
        this.storageWarnings.add(bt('usage.warn.ledger_save_failed'));
        this.ledgerUnavailable = true;
      }
    });
  }


export async function saveUsageLedger(this: UsageStatsManager, billingPricesOverride?: Record<string, ApiPricingEntry>): Promise<void> {
    if (!this.usageLedgerDirty && this.pendingLocalSourceReceipts.size === 0) return;
    if (this.ledgerUnavailable || this.archivedUnavailable) return;
    await this.runSerializedLedgerSave(async () => {
      if (!this.usageLedgerDirty && this.pendingLocalSourceReceipts.size === 0) return;
      if (this.ledgerUnavailable || this.archivedUnavailable) return;
      const pending = [...this.pendingLedgerEvents.values()];
      const pendingReceipts = [...this.pendingLocalSourceReceipts.values()];
      if (pending.length === 0 && pendingReceipts.length === 0) {
        this.usageLedgerDirty = false;
        return;
      }
      try {
        await this.loadRateLocks();
        const billingPrices = billingPricesOverride
          ?? (!this.rateLocksUnavailable ? await this.getBillingPricingTable() : undefined);
        const res = await this.ledger.save(
          pending,
          (billingPrices || pendingReceipts.length > 0)
            ? {
                ...(billingPrices ? { billingPrices } : {}),
                ...(pendingReceipts.length > 0 ? { localSourceReceipts: pendingReceipts } : {}),
              }
            : undefined
        );
        for (const event of pending) {
          if (this.pendingLedgerEvents.get(event.event_key!) === event) this.pendingLedgerEvents.delete(event.event_key!);
        }
        for (const rec of pendingReceipts) {
          if (this.pendingLocalSourceReceipts.get(rec.source_id) === rec) {
            this.pendingLocalSourceReceipts.delete(rec.source_id);
          }
          this.committedLocalSourceReceipts.set(rec.source_id, rec);
        }
        this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
        if (res.ledgerState) {
          if (res.ledgerState.instanceId) this.loadedLedgerInstanceId = res.ledgerState.instanceId;
          this.loadedLedgerMaxSeq = res.ledgerState.maxSeq;
          this.loadedLedgerRateRevision = res.ledgerState.rateRevision;
          this.loadedLedgerEventsCount = res.ledgerState.eventsCount;
        } else {
          try {
            const st = await this.ledger.ledgerState({ includeReceipts: false });
            if (st.instanceId) this.loadedLedgerInstanceId = st.instanceId;
            this.loadedLedgerMaxSeq = st.maxSeq;
            this.loadedLedgerRateRevision = st.rateRevision;
            this.loadedLedgerEventsCount = st.eventsCount;
          } catch {}
        }
        this.usageLedgerDirty = this.pendingLedgerEvents.size > 0 || this.pendingLocalSourceReceipts.size > 0;
        if ((res.locksWritten ?? 0) > 0 && this.rateLocksLoaded && !this.rateLocksUnavailable && !this.largeLedger) {
          if (res.writtenLocks) {
            this.applyIncrementalWrittenLocks(res.writtenLocks);
          } else {
            await this.syncInMemoryRateLocks();
          }
        }
      } catch {
        this.storageWarnings.add(bt('usage.warn.ledger_save_failed'));
        this.ledgerUnavailable = true;
      }
    });
  }


