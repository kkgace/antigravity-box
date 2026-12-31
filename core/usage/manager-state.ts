/**
 * UsageStatsManager — 共享状态基类（全部实例字段 + 构造函数）。
 *
 * 拆分自原 `core/usage.ts`（按职责拆分，详见 core/usage.ts 顶部门面说明）。
 * 所有 manager-*.ts mixin 模块通过 `this: UsageStatsManager`（最终类型，经声明合并后包含
 * 本基类的全部字段 + 全部 mixin 方法）访问这里声明的字段；字段故意不加 private/public 修饰符
 * 之外的限制（本质仍是模块内部实现细节，仅因 mixin 拆分需要跨文件可见）。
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

export const MAX_CUSTOM_SUMMARY_CACHE_ENTRIES = 8;

export class UsageManagerStateBase {
  rateLocksPath: string;
  rateLocks: Record<string, { usd: number; price: ApiPricing }> = Object.create(null);
  rateLocksLoaded = false;
  rateLocksLoading?: Promise<void>;
  rateLocksDirty = false;
  rateLocksFullSyncNeeded = false;
  dirtyRateLockKeys = new Set<string>();
  pendingRemovedLockKeys = new Set<string>();
  rateLocksUnavailable = false;
  rateLocksFileFatal = false;
  priceRefMap = new Map<string, ApiPricing>();
  geminiDir: string;
  dataDirectoryNames: readonly UsageDataDirectoryName[];
  pricingCachePath: string;
  lastDiscoveredDatabaseCount = 0;
  inFlightByKey = new Map<string, { promise: Promise<TokenUsageSummary>; forced: boolean }>();
  pendingForcedByKey = new Map<string, Promise<TokenUsageSummary>>();
  scanInFlight?: { promise: Promise<void>; forced: boolean };
  pricingMutation?: Promise<unknown>;
  pricingRevalueApplying?: Promise<void>;
  ledgerSaveQueue: Promise<unknown> = Promise.resolve();
  quotaSnapshotDedupCache = new Map<string, {
    minRemainingPct: number;
    latestRemainingPct: number;
    subscriptionTier: string;
    accountId: string;
    lastPersistedAtMs: number;
  }>();
  /** R2-P2-01: Committed-only baseline for quota snapshot dedup; failure rollback restores from here, never from an uncommitted in-flight entry. */
  committedQuotaSnapshotCache = new Map<string, {
    minRemainingPct: number;
    latestRemainingPct: number;
    subscriptionTier: string;
    accountId: string;
    lastPersistedAtMs: number;
  }>();
  discoveryErrors: NonNullable<TokenUsageSummary['database_diagnostics']> = [];
  periodKey = '';
  pricingWarnings:string[]=[];
  snapshots = new Map<string,{events:GenerationEvent[];prices:Record<string,ApiPricing>;rawPricing:Record<string,ApiPricingEntry>;summary:TokenUsageSummary;expires:number; pins:number; ledger?:LedgerSnapshot}>();
  scanAbort?: AbortController;
  fileCache = new Map<string, FileCacheEntry>();
  totalCachedEvents = 0;
  lastScanMappingEpoch = getModelMappingEpoch();
  archivedLedgerFlushedStamp = '';
  rateLocksRevision = 0;

  persistCachePath?: string;
  persistLoaded = false;
  fileCacheDirty = false;
  persistSaveChain: Promise<void> = Promise.resolve();
  observationsPath: string;
  observationsLoaded = false;
  observationTimeline: Array<{ at: number; id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' }> = [];
  ledger: UsageLedger;
  usageLedgerLoaded = false;
  usageLedgerLoading?: Promise<void>;
  usageLedgerDirty = false;
  usageLedgerEvents = new Map<string, LedgerEvent>();
  legacyKeyIndex = new Map<string, Set<string>>();
  pendingLedgerEvents = new Map<string, LedgerEvent>();
  committedLocalSourceReceipts = new Map<string, LocalSourceReceipt>();
  pendingLocalSourceReceipts = new Map<string, LocalSourceReceipt>();
  loadedLedgerFileIdentity: string | null = null;
  loadedLedgerInstanceId: string | null = null;
  loadedLedgerMaxSeq = 0;
  loadedLedgerRateRevision = 0;
  loadedLedgerEventsCount = 0;
  pendingForkedClonePurges = new Map<string, Set<number>>();
  largeLedger = false;
  largeLedgerBaselinePresent = false;
  ledgerUnavailable = false;
  ledgerCorrupt = false;
  archivedUnavailable = false;
  storageWarnings = new Set<string>();
  cachedSummariesByAccount = new Map<string, { data: TokenUsageSummary; expiresAt: number }>();
  lastAggregationKeysByAccount = new Map<string, string>();
  customSummaryKeysOrder: string[] = [];
  lastLargeLedgerScanAtMs = 0;
  lastLargeLedgerScanMeta: {
    dbPathsCount: number;
    archivedDbCount: number;
    generationsScanned: number;
    skippedLargeRecords: number;
    failedDatabasesCount: number;
    diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
    liveFiles: string[];
    lastDiscoveredDatabaseCount: number;
  } | null = null;
  lastSmallScanCache: {
    scannedAtMs: number;
    allEvents: GenerationEvent[];
    liveEventsCount: number;
    dbPaths: string[];
    archivedDbCount: number;
    lastDiscoveredDatabaseCount: number;
    cachedDatabasesCount: number;
    generationsScanned: number;
    skippedLargeRecords: number;
    failedDatabasesCount: number;
    diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
    allCacheHits: boolean;
    archivedStampParts: string[];
    remoteSyncRevision: number;
    mappingEpoch: number;
    eventsDigest: string;
    rateLocksRevision: number;
    pricingRevision: string;
  } | null = null;
  readonly memoryCursorKey = randomBytes(32);
  knownAccounts: Array<{ id: string; email: string; name?: string | null }> = [];
  remoteSyncRevision = 0;
  onlineRemoteEnvironments: KnownEnvironmentContext[] = [];
  onlineRemoteEnvSig = '[]';
  syncReceiptsCache?: Record<string, SyncReceipt>;
  syncReceiptsEpoch = 0;
  currentAccountContext?: { id?: string; email?: string; account_type?: 'consumer' | 'enterprise_vertex' | 'unknown' };
  accountContextObservedAtSec = Math.floor(Date.now() / 1000);
  archivedEventsPath: string;
  archivedEventsLoaded = false;
  archivedEventsLoading?: Promise<void>;
  archivedByDb = new Map<
    string,
    {
      archivedAt: string;
      generationsScanned: number;
      skippedLargeRecords: number;
      events: GenerationEvent[];
    }
  >();
  remotePricingCachePath: string;
  pricingSyncStatePath: string;
  remotePricingUrl: string;
  fallbackPricingUrls: string[];
  customRemoteUrlConfigured: boolean;
  autoRemotePricingSync: boolean;
  lastRemoteSyncAt = 0;
  lastSyncSuccess = false;
  lastCheckAt = 0;
  lastCheckSuccess = false;
  nextAutoSyncAt = 0;
  syncStateLoaded = false;
  syncStatePromise?: Promise<void>;
  pricingSyncInFlight?: Promise<{ synced: boolean; unchanged?: boolean; error?: string; count?: number; sourceUrl?: string; version?: string; updatedAt?: string; healedCount?: number }>;
  lastSyncError: string | null = null;
  lastSyncedSourceUrl = '';
  lastSyncedVersion = '';
  lastSyncedUpdatedAt = '';
  lastSyncedEtag = '';
  lastSyncedSha256 = '';
  pricingRevisionSeq = 0;
  unchangedHealChecked = false;
  onPricingUpdatedHook?: (info: { version?: string; healedCount?: number }) => void;
  activeOfficialModels: string[] | null = null;
  activeUnpricedOfficialModels: string[] | null = null;

  lastBillingPricingTable: Record<string, ApiPricingEntry> | null = null;

  discoveredStats = new Map<string, DiscoveredDbStat>();


  constructor(options?: { geminiDir?: string; stateDir?: string; remotePricingUrl?: string; fallbackPricingUrls?: string[]; dataDirectoryName?: UsageDataDirectoryName }) {
    const defaultGeminiDir = join(homedir(), '.gemini');
    const defaultStateDir = defaultGravityBoxStateDir();
    this.geminiDir = options?.geminiDir ?? defaultGeminiDir;
    if (options?.dataDirectoryName && !USAGE_DATA_DIRECTORY_NAMES.includes(options.dataDirectoryName)) throw new Error(bt('usage.err.official_only'));
    this.dataDirectoryNames = options?.dataDirectoryName ? [options.dataDirectoryName] : USAGE_DATA_DIRECTORY_NAMES;
    const stateDir = options?.stateDir ?? (options?.geminiDir && !pathsEqual(options.geminiDir, defaultGeminiDir) ? join(options.geminiDir, '.gravitybox_state') : defaultStateDir);
    this.observationsPath = join(stateDir, 'usage-account-observations.json');
    this.ledger = new UsageLedger(stateDir);
    this.rateLocksPath = join(stateDir, 'usage-rate-locks.json');
    this.archivedEventsPath = join(stateDir, 'usage-archived-events.json');
    this.pricingCachePath = join(stateDir, 'api_pricing.json');
    this.remotePricingCachePath = join(stateDir, 'remote_pricing.json');
    this.pricingSyncStatePath = join(stateDir, 'pricing-sync-status.json');
    const envRemotePricingUrl = process.env.GRAVITYBOX_PRICING_FEED_URL?.trim() || undefined;
    this.remotePricingUrl = options?.remotePricingUrl ?? envRemotePricingUrl ?? DEFAULT_PRICING_FEED_URLS[0]!;
    this.customRemoteUrlConfigured = Boolean(options?.remotePricingUrl || envRemotePricingUrl);
    this.fallbackPricingUrls = options?.fallbackPricingUrls ?? DEFAULT_PRICING_FEED_URLS;
    this.autoRemotePricingSync = false;
    if (pathsEqual(this.geminiDir, defaultGeminiDir) && pathsEqual(stateDir, defaultStateDir)) {
      const cacheTag = options?.dataDirectoryName ?? 'antigravity';
      this.persistCachePath = join(defaultGravityBoxCacheDir(), `usage-db-cache-${cacheTag}-v3.json`);
    }
  }

}
