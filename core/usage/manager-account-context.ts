/**
 * UsageStatsManager — 已知账号列表、账号观测时间线与当前账号上下文追踪。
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


export function setKnownAccounts(this: UsageStatsManager, accounts: Array<{ id: string; email: string; name?: string | null }>): void {
    this.knownAccounts = Array.isArray(accounts) ? accounts.filter(a => a && (a.id || a.email)) : [];
  }


export function ensureObservationTimelineLoaded(this: UsageStatsManager): void {
    if (this.observationsLoaded) return;
    this.observationsLoaded = true;
    try {
      const raw = JSON.parse(readFileSync(this.observationsPath, 'utf8'));
      if (raw && raw.version === 1 && Array.isArray(raw.entries)) {
        const valid = raw.entries.filter((e: any) => e && typeof e.at === 'number' && Number.isFinite(e.at));
        if (valid.length > 0) {
          this.observationTimeline = valid
            .concat(this.observationTimeline)
            .sort((a: any, b: any) => a.at - b.at)
            .slice(-500);
        }
      }
    } catch {}
  }


export async function loadObservationTimeline(this: UsageStatsManager): Promise<void> {
    this.ensureObservationTimelineLoaded();
  }


export function saveObservationTimeline(this: UsageStatsManager): void {
    if (this.observationTimeline.length === 0) return;
    const payload = { version: 1, entries: this.observationTimeline.slice(-500) };
    void atomicJson(this.observationsPath, payload, undefined, { durability: 'relaxed' }).catch(() => {});
  }


export function lookupObservedContext(this: UsageStatsManager, timestampSec: number): { id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null {
    if (timestampSec <= 0) return null;
    this.ensureObservationTimelineLoaded();
    if (this.currentAccountContext && timestampSec >= this.accountContextObservedAtSec) {
      return {
        id: this.currentAccountContext.id,
        email: this.currentAccountContext.email,
        account_type: this.currentAccountContext.account_type ?? 'unknown',
      };
    }
    let matched: { at: number; id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null = null;
    for (const entry of this.observationTimeline) {
      if (entry.at <= timestampSec) matched = entry;
      else break;
    }
    if (matched && (matched.id || matched.email)) {
      return { id: matched.id, email: matched.email, account_type: matched.account_type };
    }
    return null;
  }


export function setCurrentAccountContext(this: UsageStatsManager, ctx?: { id?: string; email?: string; account_type?: 'consumer' | 'enterprise_vertex' | 'unknown' }): void {
    this.ensureObservationTimelineLoaded();
    const prevEmail = (this.currentAccountContext?.email || '').trim().toLowerCase();
    const nextEmail = (ctx?.email || '').trim().toLowerCase();
    const prevId = this.currentAccountContext?.id || '';
    const nextId = ctx?.id || '';
    const nextType = ctx?.account_type || 'unknown';
    const sameUser = nextEmail
      ? prevEmail === nextEmail
      : (prevId === nextId && prevEmail === '');
    if (!sameUser) {
      const nowSec = Math.floor(Date.now() / 1000);
      this.accountContextObservedAtSec = nowSec;
      const last = this.observationTimeline[this.observationTimeline.length - 1];
      const nextEntry = ctx
        ? { at: nowSec, id: ctx.id, email: ctx.email, account_type: nextType }
        : { at: nowSec, account_type: 'unknown' as const };
      const isSameAsLast =
        last &&
        (last.email || '').toLowerCase() === (nextEntry.email || '').toLowerCase() &&
        (last.id || '') === (nextEntry.id || '');
      if (!isSameAsLast) {
        const needsSort = Boolean(last && nowSec < last.at);
        this.observationTimeline.push(nextEntry);
        if (needsSort) {
          this.observationTimeline.sort((a, b) => a.at - b.at);
        }
        if (this.observationTimeline.length > 500) {
          this.observationTimeline = this.observationTimeline.slice(-500);
        }
        this.saveObservationTimeline();
      }
    } else if (ctx) {
      const last = this.observationTimeline[this.observationTimeline.length - 1];
      if (
        last &&
        ((nextEmail && (last.email || '').trim().toLowerCase() === nextEmail) ||
          (!nextEmail && nextId && (last.id || '') === nextId))
      ) {
        let enriched = false;
        if (!last.id && nextId) {
          last.id = nextId;
          enriched = true;
        }
        if (!last.email && ctx.email) {
          last.email = ctx.email;
          enriched = true;
        }
        if (nextType !== 'unknown' && (!last.account_type || last.account_type === 'unknown')) {
          last.account_type = nextType;
          enriched = true;
        }
        if (enriched) {
          this.saveObservationTimeline();
        }
      }
    }
    this.currentAccountContext = ctx
      ? { id: ctx.id, email: ctx.email, account_type: nextType }
      : undefined;
  }


