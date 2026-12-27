/**
 * AntigravityBox — 后台编排服务（Electron 主进程）。
 * 对应上游 src/main.ts 中的服务端协调逻辑：接入 core 核心管理器，
 * 向 IPC 路由暴露账号、配额、用量、配额等效估算、代理与维护能力。
 * 凭证绝不跨 IPC 边界传向渲染进程。
 */
import { lstat } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import { homedir } from 'node:os';
import { sanitizeError } from '../core/files.js';
import { appendQuotaSnapshot, readQuotaHistory, type QuotaBurnRateEstimate } from '../core/quota-history.js';
import {
  applicationTarget,
  detectInstalledChannels,
  probeBundleCapabilities,
  type ApplicationTarget,
} from '../core/application-target.js';
import { AccountsManager, getGoogleClientId, getGoogleClientSecret, type Account } from '../core/accounts.js';
import { AccountSwitchService } from '../core/account-switch.js';
import {
  AccountSwitchFlowOrchestrator,
  type AccountSwitchFlowResult,
  type AccountSwitchFlowStatus,
} from '../core/account-switch-flow.js';
import { probeAgyCliTargets } from '../core/agy-cli-sync.js';
import { computeStandbyCooldownEstimate } from '../core/account-policy.js';
import { UsageStatsManager } from '../core/usage.js';
import { CacheMaintenance } from '../core/maintenance.js';
import {
  createBackupArchive,
  previewBackupRestore,
  restoreBackupArchive,
  type BackupCreateOptions,
  type BackupScope,
  type RestoreConflictStrategy,
} from '../core/backup-migration.js';
import { GoogleAccountLogin } from '../core/account-oauth.js';
import {
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
  projectAccountForIpcNormalized,
  projectInsightsReport,
  projectProjectAttributionReport,
  projectQuotaContract,
  projectUsagePeriodSummary,
  projectUsageSessionDiagnostics,
} from '../core/ipc-projections.js';
import {
  buildProjectAttributionReport,
  formatProjectAttributionCsv,
  formatProjectAttributionMarkdown,
  type ProjectAttributionReport,
} from '../core/project-attribution.js';
import {
  DEFAULT_SUBSCRIPTION_MONTHLY_USD,
  InsightsReportCache,
  computeInsightsStorageFingerprint,
  loadRawQuotaHistoryPoints,
  normalizeInsightsPeriod,
  normalizeSubscriptionMonthlyUsd,
  type InsightsReport,
} from '../core/insights.js';
import { computeActivePricingWindowSignature } from '../core/pricing.js';
import {
  diagnoseUsageSessions,
  type SessionSortBy,
  type TagFilter,
  type UsageSessionDiagnosticsReport,
} from '../core/usage-diagnostics.js';
import {
  buildQuotaCycleOptions,
  evaluateQuotaPoolEquivalence,
  type EquivalenceModelInput,
  type QuotaContractProjection,
  type QuotaPoolEstimate,
  type UsageQuotaCycleOption,
} from '../core/quota-equivalence.js';
import { parseCustomTimeRange } from '../core/usage-speed.js';
import {
  ALLOWED_WEBHOOK_PRESETS,
  DEFAULT_AGENT_NOTIFIER_CONFIG,
  buildSanitizedWebhookMeta,
  extractWebhookHost,
  protectWebhookUrlForStorage,
  redactWebhookUrl,
  sendSanitizedWebhook,
  unprotectWebhookUrlFromStorage,
  validateWebhookTemplate,
  validateWebhookUrl,
  type WebhookPreset,
} from '../core/agent-notifier.js';
type CustomDateRange = ReturnType<typeof parseCustomTimeRange>;
import {
  getRuntimeProxyConfig,
  loadProxyConfigFromStateDir,
  loadProxyConfigFromStateDirAsync,
  protectProxyManualUrlForStorage,
  proxyUrlHasCredentials,
  redactProxyUrl,
  resolveEffectiveProxy,
  setRuntimeProxyConfig,
} from '../core/proxy.js';
import { bt } from '../core/i18n.js';
import { OWN_REPO_SLUG } from '../core/repo-config.js';
import { cacheDir, defaultGeminiDir, stateDir as platformStateDir } from '../windows/paths.js';
import type { CredentialProtector } from '../windows/dpapi.js';
import { inspectProcessProxies } from '../windows/processes.js';
import type { LaunchOptions } from '../windows/lifecycle.js';
import type { RemoteSessionState } from '../core/controller.js';
import type { HudDomProbeHealthReport } from '../core/hud/types.js';
import {
  writeStatuslineSnapshot,
  type StatuslineSnapshotInput,
} from '../core/statusline-snapshot.js';
import {
  DEFAULT_LOCAL_MCP_PORT,
  DEFAULT_PROMPT_PICKER_SHORTCUT,
  getConfigStore,
  type ConfigStore,
} from './config-store.js';
import {
  LOCAL_MCP_BIND_HOST,
  LOCAL_MCP_READONLY_TOOL_NAMES,
  LocalMcpHttpServer,
  buildMaskedMcpClientConfigSnippet,
  buildMcpClientConfigSnippet,
  generateLocalMcpToken,
  inspectGlobalMcpConfigInstallation,
  installToGlobalMcpConfig,
  maskLocalMcpToken,
  protectLocalMcpTokenForStorage,
  removeFromGlobalMcpConfig,
  unprotectLocalMcpTokenFromStorage,
  validateLocalMcpPort,
  type LocalMcpAllowedWorkspaceSummary,
  type LocalMcpServerStatus,
  type QuotaAndUsageSnapshotInput,
} from '../core/local-mcp-server.js';
import { CONTEXT_SAVER_TOOL_NAMES } from '../core/mcp-context-saver-tools.js';
import { redactWindowsPaths } from './security.js';
import { PromptLibrary } from '../core/prompt-library.js';
import {
  buildSanitizedDoctorReport,
  createDebugShortcut,
  runEnvironmentDoctor,
  type DebugShortcutTarget,
  type DoctorReport,
} from '../core/doctor.js';
import { disposeResidentPsWorker } from '../windows/ps-worker.js';
import {
  exportConversationsFromDir,
  type ConversationExportOptions,
  type ConversationExportResult,
} from '../core/conversation-export.js';
import {
  ConversationSearchIndex,
  type ConversationSearchQuery,
  type ConversationSearchResponse,
} from '../core/conversation-search.js';
import {
  makeOpaqueId,
  resolveAuthorizedCustomizationOpenTarget,
  rollbackLastMcpConfigChange,
  scanCustomizations as runCustomizationsScan,
  updateMcpServerConfig,
  validateWorkspaceDirectory,
  type CustomizationsScanReport,
  type DiscoveredWorkspace,
  type InternalWhitelistEntry,
  type InternalWorkspaceRecord,
  type RollbackMcpConfigResult,
  type UpdateMcpServerResult,
} from '../core/customizations.js';
import { normalizePathForCompare } from '../core/platform/paths.js';

function formatResetTime(resetTime: number | string | null | undefined): string {
  if (!resetTime) return '';
  if (typeof resetTime === 'string') {
    const ms = Date.parse(resetTime);
    if (!Number.isNaN(ms)) {
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    return resetTime;
  }
  const tsMs = resetTime < 1e11 ? resetTime * 1000 : Number(resetTime);
  const date = new Date(tsMs);
  return !Number.isNaN(date.getTime())
    ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    : String(resetTime);
}

export function sanitizeErrorMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  const redacted = sanitizeError(msg);
  return redactWindowsPaths(redacted, bt('common.path_token')).slice(0, 200);
}

export interface BackendOptions {
  stateDir?: string;
  geminiDir?: string;
  appPath?: string;
  profile?: string;
  configStore?: ConfigStore;
  credentialProtector?: CredentialProtector;
}

export interface UsageQueryOptions {
  force?: boolean;
  accountId?: string;
  environmentId?: string;
  period?: string;
  customRange?: CustomDateRange;
  startDate?: unknown;
  endDate?: unknown;
  startSec?: unknown;
  endExclusiveSec?: unknown;
  cycleWindow?: unknown;
  cycleFamily?: unknown;
  cycleResetTime?: unknown;
  query?: string;
  offset?: number;
  limit?: number;
  snapshotId?: string;
  pinSnapshot?: boolean;
  cursor?: string;
  sortBy?: SessionSortBy;
  tagFilter?: TagFilter;
}

export class Backend {
  readonly stateDir: string;
  readonly geminiDir: string;
  readonly configStore: ConfigStore;
  target: ApplicationTarget;
  channel: 'stable' = 'stable';
  accountsManager: AccountsManager;
  usageManager: UsageStatsManager;
  switchService: AccountSwitchService;
  switchFlow: AccountSwitchFlowOrchestrator;
  maintenance: CacheMaintenance;
  oauthLogin: GoogleAccountLogin;
  readonly conversationSearchIndex: ConversationSearchIndex;
  readonly insightsCache = new InsightsReportCache();
  readonly promptLibrary: PromptLibrary;
  readonly localMcpServer: LocalMcpHttpServer;
  private readonly credentialProtector?: CredentialProtector;
  private probeCache: { at: number; value: Awaited<ReturnType<AccountsManager['probeLiveLanguageServer']>> } | null = null;
  private identityProbeCache: { at: number; value: Awaited<ReturnType<AccountsManager['probeLiveLanguageServer']>> } | null = null;
  private startedAt = Date.now();
  private cachedAppVersion: string | null = null;
  private cachedRefreshIntervalMinutes = 0;
  private cachedWebhookUrlPlain = '';
  private cachedLocalMcpTokenPlain = '';
  private cachedLocalMcpEnabled = false;
  private cachedLocalMcpPort = DEFAULT_LOCAL_MCP_PORT;
  private cachedLocalMcpContextSaverEnabled = false;
  private cachedLocalMcpAllowedWorkspaces: string[] = [];
  private cachedPrivacyMaskEnabled = false;
  private localMcpWorkspaceRegistry = new Map<string, string>();
  private preferencesInitPromise: Promise<void>;
  private proxyInitPromise: Promise<void>;
  private customizationsWhitelist = new Map<string, InternalWhitelistEntry>();
  private customizationsWorkspaces = new Map<string, InternalWorkspaceRecord>();
  private webhookInitPromise: Promise<void>;
  private lastDoctorReport: DoctorReport | null = null;
  private localMcpInitPromise: Promise<void>;
  private statuslineSnapshotCache: StatuslineSnapshotInput = {};
  private statuslineWriteChain: Promise<void> = Promise.resolve();
  private lastStatuslineSnapshotError: string | null = null;

  /** 由 Electron 壳层注入的回调函数：实时更新统计或 HUD 刷新。 */
  onRuntimePreferencesChanged: (() => void) | null = null;
  onSwitchFlowProgress: ((status: AccountSwitchFlowStatus) => void) | null = null;
  remoteSessionsProvider: (() => RemoteSessionState[]) | null = null;

  /** 探测到的 Antigravity 安装版本号（单次懒加载，未安装返回空字符串）。 */
  get appVersion(): string {
    if (this.cachedAppVersion === null) {
      try { this.cachedAppVersion = probeBundleCapabilities(this.target.appPath)?.version ?? ''; }
      catch { this.cachedAppVersion = ''; }
    }
    return this.cachedAppVersion;
  }

  constructor(options: BackendOptions = {}) {
    this.stateDir = options.stateDir ?? platformStateDir();
    this.geminiDir = options.geminiDir ?? process.env.ANTIGRAVITYBOX_GEMINI_DIR ?? defaultGeminiDir();
    this.configStore = options.configStore ?? getConfigStore(this.stateDir);
    this.credentialProtector = options.credentialProtector;
    this.target = applicationTarget('stable', homedir(), {
      appPath: options.appPath,
      profile: options.profile,
    });
    // 冷启动同步加载本地偏好与无加密代理基线，消除早期缓存竞态；含 DPAPI 凭据的代理配置随后异步解密就绪
    const initialPrefs = this.configStore.readRuntimePreferencesSync();
    this.cachedRefreshIntervalMinutes = Number.isFinite(initialPrefs.quotaRefreshIntervalMinutes)
      ? Math.max(0, Number(initialPrefs.quotaRefreshIntervalMinutes))
      : 0;
    loadProxyConfigFromStateDir(this.stateDir);
    this.proxyInitPromise = loadProxyConfigFromStateDirAsync(this.stateDir, {
      protector: this.credentialProtector,
    }).then(() => undefined, () => undefined);
    this.webhookInitPromise = (async () => {
      try {
        const stored = typeof initialPrefs.webhookUrl === 'string' ? initialPrefs.webhookUrl.trim() : '';
        if (!stored) {
          this.cachedWebhookUrlPlain = '';
          return;
        }
        const plain = await unprotectWebhookUrlFromStorage(stored, {
          protector: this.credentialProtector,
        });
        const checked = validateWebhookUrl(plain);
        this.cachedWebhookUrlPlain = checked.ok && checked.normalizedUrl ? checked.normalizedUrl : '';
      } catch {
        this.cachedWebhookUrlPlain = '';
      }
    })();
    this.cachedLocalMcpEnabled = initialPrefs.localMcpEnabled === true;
    this.cachedLocalMcpPort = typeof initialPrefs.localMcpPort === 'number'
      ? initialPrefs.localMcpPort
      : DEFAULT_LOCAL_MCP_PORT;
    this.cachedLocalMcpContextSaverEnabled = initialPrefs.localMcpContextSaverEnabled === true;
    this.cachedLocalMcpAllowedWorkspaces = Array.isArray(initialPrefs.localMcpAllowedWorkspaces)
      ? [...initialPrefs.localMcpAllowedWorkspaces]
      : [];
    this.cachedPrivacyMaskEnabled = initialPrefs.privacyMaskEnabled === true;
    this.localMcpInitPromise = (async () => {
      try {
        const stored = typeof initialPrefs.localMcpToken === 'string' ? initialPrefs.localMcpToken.trim() : '';
        if (!stored) {
          this.cachedLocalMcpTokenPlain = '';
          return;
        }
        const plain = await unprotectLocalMcpTokenFromStorage(stored, {
          protector: this.credentialProtector,
        });
        this.cachedLocalMcpTokenPlain = plain.length >= 16 ? plain : '';
      } catch {
        this.cachedLocalMcpTokenPlain = '';
      }
    })();

    this.accountsManager = new AccountsManager(this.stateDir, { target: this.target });
    this.promptLibrary = new PromptLibrary(this.stateDir);
    this.usageManager = new UsageStatsManager({
      stateDir: this.stateDir,
      geminiDir: this.geminiDir,
      dataDirectoryName: this.target.dataDirectoryName,
    });
    const initialPricePrefs = this.configStore.readPricingPreferencesSync();
    if (initialPricePrefs) {
      this.usageManager.setAutoRemotePricingSync(initialPricePrefs.enabled === true);
    }
    this.switchService = new AccountSwitchService(this.accountsManager, {
      stateDir: this.stateDir,
      profile: this.target.profile,
      target: this.target,
      geminiDir: this.geminiDir,
    });
    this.switchFlow = new AccountSwitchFlowOrchestrator(
      {
        appPath: this.target.appPath,
        stateDir: this.stateDir,
        geminiDir: this.geminiDir,
        onProgress: (flowStatus) => {
          this.onSwitchFlowProgress?.(flowStatus);
        },
      },
      {
        switchAccount: (id, target, opts) => this.switchService.switchAccount(id, target ?? 'all', opts),
        getAccount: (id) => this.accountsManager.getAccount(id),
        getRecoveryInfo: () => this.switchService.recoveryInfo(),
        buildLaunchOptions: () => this.buildLaunchProxyOptions(),
        invalidateCaches: () => {
          this.invalidateProbeCache();
          this.usageManager.invalidateCache();
        },
      },
    );
    this.maintenance = new CacheMaintenance(
      this.target.profile,
      undefined,
      undefined,
      {
        stateDir: this.stateDir,
        geminiDir: this.geminiDir,
        appPath: this.target.appPath,
        fallbackTrashDir: join(cacheDir(), 'maintenance-trash'),
        archiveDatabases: (dbPaths) => this.usageManager.archiveDatabasesBeforeClear(dbPaths),
        onMutated: () => {
          this.usageManager.invalidateCache();
          this.insightsCache.invalidate();
        },
      },
    );
    this.oauthLogin = new GoogleAccountLogin((token, signal) => this.accountsManager.addAccountFromOAuth(token, signal));
    this.conversationSearchIndex = new ConversationSearchIndex(join(this.stateDir, 'conversation-search-fts.sqlite'));
    this.localMcpServer = new LocalMcpHttpServer({
      conversationsDir: () => this.getConversationsDir(),
      searchIndex: this.conversationSearchIndex,
      getQuotaAndUsageSnapshot: ({ range, insightsPeriod }) =>
        this.buildZeroPiiQuotaAndUsageSnapshot({ range, insightsPeriod }),
      getContextSaverConfig: () => ({
        enabled: this.cachedLocalMcpContextSaverEnabled,
        allowedWorkspaces: [...this.cachedLocalMcpAllowedWorkspaces],
      }),
    });

    // 将实测配额观察回写进配额周期快照库（供等效估算与周期基准参考）
    this.accountsManager.setOnLiveQuotaObserved((event) => {
      void (async () => {
        const idx = await this.accountsManager.loadIndex().catch(() => null);
        const matched = !event.accountId && event.accountEmail && idx
          ? idx.accounts.find(a => a.email.toLowerCase() === event.accountEmail!.toLowerCase())?.id ?? null
          : event.accountId;
        await this.usageManager.recordQuotaCycleObservation({
          accountId: matched ?? null,
          accountEmail: event.accountEmail ?? null,
          subscriptionTier: event.subscriptionTier ?? null,
          environmentKind: event.environmentKind,
          environmentId: event.environmentId ?? (event.environmentKind === 'ssh' ? 'ssh' : 'local'),
          quota: event.quota,
          nowMs: event.nowMs,
          staleAfterSeconds: this.accountsManager.getConfiguredQuotaStaleSeconds(),
        });
      })().catch(() => {});
    });

    // 经共享配置队列二次校准偏好缓存（外部调用可通过 ensurePreferencesReady 安全等待）
    this.preferencesInitPromise = this.syncPreferencesCache().catch(() => {});
  }

  private async syncPreferencesCache(): Promise<void> {
    const prefs = await this.configStore.readRuntimePreferences();
    this.cachedRefreshIntervalMinutes = Number.isFinite(prefs.quotaRefreshIntervalMinutes)
      ? Math.max(0, Number(prefs.quotaRefreshIntervalMinutes))
      : 0;
    this.cachedPrivacyMaskEnabled = prefs.privacyMaskEnabled === true;
    this.cachedLocalMcpContextSaverEnabled = prefs.localMcpContextSaverEnabled === true;
    this.cachedLocalMcpAllowedWorkspaces = Array.isArray(prefs.localMcpAllowedWorkspaces)
      ? [...prefs.localMcpAllowedWorkspaces]
      : [];
    const pricePrefs = await this.configStore.readPricingPreferences();
    if (pricePrefs) {
      this.usageManager.setAutoRemotePricingSync(pricePrefs.enabled === true);
    }
  }

  getPrivacyMaskEnabledSync(): boolean {
    return this.cachedPrivacyMaskEnabled;
  }

  private async ensurePreferencesReady(): Promise<void> {
    await this.preferencesInitPromise;
  }

  private async ensureProxyReady(): Promise<void> {
    await this.proxyInitPromise;
  }

  /** 清空短周期 probe 缓存（手动刷新配额后调用，确保列表立即可见最新值）。 */
  invalidateProbeCache(): void {
    this.probeCache = null;
    this.identityProbeCache = null;
    this.accountsManager.invalidateRuntimeCaches();
  }

  /**
   * 探测实时 language_server（带短 TTL 缓存）：
   * 当 identityOnly === true（手动刷新模式下仅查状态时）绝不请求配额 RPC。
   */
  async probeLiveCached(force = false, options: { identityOnly?: boolean } = {}) {
    const now = Date.now();
    const identityOnly = options.identityOnly === true;
    if (identityOnly) {
      if (!force && this.probeCache && now - this.probeCache.at < 4500) return this.probeCache.value;
      if (!force && this.identityProbeCache && now - this.identityProbeCache.at < 4500) {
        return this.identityProbeCache.value;
      }
      const value = await this.accountsManager
        .probeLiveLanguageServer(globalThis.fetch, { forceRefresh: force, identityOnly: true })
        .catch(() => null);
      this.identityProbeCache = { at: now, value };
      return value;
    }
    if (!force && this.probeCache && now - this.probeCache.at < 4500) return this.probeCache.value;
    const value = await this.accountsManager
      .probeLiveLanguageServer(globalThis.fetch, { forceRefresh: force, identityOnly: false })
      .catch(() => null);
    this.probeCache = { at: now, value };
    this.identityProbeCache = { at: now, value };
    return value;
  }

  private getEffectiveProbeIdentityOnly(explicitForce = false): boolean {
    if (explicitForce) return false;
    return this.cachedRefreshIntervalMinutes === 0;
  }

  async syncAccountContextToUsage(options: { forceProbe?: boolean } = {}) {
    try {
      await this.ensurePreferencesReady();
      const identityOnly = this.getEffectiveProbeIdentityOnly(options.forceProbe);
      const live = await this.probeLiveCached(false, { identityOnly }).catch(() => null);
      const listRes = await this.accountsManager.listAccounts({ liveEmailHint: live?.email ?? null }).catch(() => null);
      if (listRes?.accounts) {
        this.usageManager.setKnownAccounts(listRes.accounts.map(a => ({ id: a.id, email: a.email, name: a.name ?? null })));
      }
      const observedEmail = typeof live?.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(live.email) ? live.email : null;
      if (observedEmail) {
        const matched = listRes?.accounts.find(account => account.email.toLowerCase() === observedEmail.toLowerCase());
        this.usageManager.setCurrentAccountContext({ id: matched?.id ?? observedEmail, email: observedEmail });
      } else {
        this.usageManager.setCurrentAccountContext(undefined);
      }
    } catch { /* 用量归因尽最大努力，不阻塞主路径 */ }
  }

  private collectRemoteSessions(): RemoteSessionState[] {
    try {
      return this.remoteSessionsProvider?.() ?? [];
    } catch {
      return [];
    }
  }

  async accountList(options: { forceLive?: boolean } = {}) {
    await this.ensurePreferencesReady();
    const index = await this.accountsManager.loadIndex();
    const listNowMs = Date.now();
    const identityOnly = this.getEffectiveProbeIdentityOnly(options.forceLive);
    const live = await this.probeLiveCached(Boolean(options.forceLive), { identityOnly }).catch(() => null);
    const detectedEmail = live?.email ?? await this.accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null);
    let effectiveActiveId = index.current_account_id;
    if (detectedEmail) {
      const matched = index.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase());
      effectiveActiveId = matched?.id ?? null;
    }

    const remoteSessions = this.collectRemoteSessions();
    const accountsWithQuota = await Promise.all(index.accounts.map(async (summary): Promise<Record<string, unknown> & { id: string }> => {
      let saved;
      try { saved = await this.accountsManager.getAccount(summary.id); }
      catch {
        return {
          id: summary.id,
          email: summary.email,
          name: summary.name,
          disabled: true,
          validation_blocked: true,
          quota: null,
          quota_refresh_error: bt('main.account_unreadable'),
          credentialReadiness: { state: 'needs_authorization', message: bt('main.account_check_files') },
        };
      }
      if (!saved) {
        return {
          id: summary.id,
          email: summary.email,
          name: summary.name,
          disabled: true,
          quota: null,
          quota_refresh_error: bt('main.account_missing'),
          credentialReadiness: { state: 'needs_authorization', message: bt('main.account_check_files') },
        };
      }
      const isLiveMatched = live?.email?.toLowerCase() === summary.email.toLowerCase() && live.quota;
      const mergedQuota = isLiveMatched
        ? mergeLiveQuotaWithSaved(saved.quota, live.quota, listNowMs)
        : saved.quota;
      const activeRemoteEnvIds = remoteSessions
        .filter(s => s.state === 'connected' && s.email?.toLowerCase() === summary.email.toLowerCase())
        .map(s => s.environmentId);

      const acc: Account = { ...saved, quota: mergedQuota };
      const isCurrent = summary.id === effectiveActiveId;
      const projected = projectAccountForIpcNormalized(acc, this.accountsManager, {
        nowMs: listNowMs,
        isActive: isCurrent,
        activeRemoteEnvIds,
        includeOverviewFields: true,
        formatResetTime,
        revisionWithReadiness: true,
      });
      const standbyCooldown = computeStandbyCooldownEstimate(acc, {
        isActive: isCurrent,
        nowMs: listNowMs,
      });
      return { id: acc.id, ...(projected ?? {}), standbyCooldown };
    }));

    accountsWithQuota.sort((a, b) => {
      const aActive = a.id === effectiveActiveId ? 1 : 0;
      const bActive = b.id === effectiveActiveId ? 1 : 0;
      return bActive - aActive;
    });
    const recovery = await this.switchService.recoveryInfo().catch(() => ({ available: true, pending: true, status: 'unreadable' }));
    return {
      activeId: effectiveActiveId,
      currentAccountId: effectiveActiveId,
      identityState: live?.email ? 'verified' : 'configured',
      accounts: accountsWithQuota,
      targetIde: index.current_target_ide,
      recovery,
      remoteSessions,
    };
  }

  async status() {
    let activeAccountEmail = '';
    let activeFiveHourQuota: number | null = null;
    let activeWeeklyQuota: number | null = null;
    let activeResetTimeSec: number | null = null;
    let activeSubscriptionTier = 'FREE';
    let liveAccountEmail: string | null = null;
    let accountsRevision = '';
    try {
      await this.ensurePreferencesReady();
      const identityOnly = this.getEffectiveProbeIdentityOnly(false);
      const liveLs = await this.probeLiveCached(false, { identityOnly });
      const listRes = await this.accountsManager.listAccounts({ liveEmailHint: liveLs?.email ?? null });
      accountsRevision = listRes.revision;
      this.usageManager.setKnownAccounts(listRes.accounts.map(a => ({ id: a.id, email: a.email, name: a.name ?? null })));
      const detectedEmail = liveLs?.email ?? await this.accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null);
      if (detectedEmail) {
        liveAccountEmail = liveLs?.email ?? null;
        const matchedSummary = listRes.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase());
        if (liveLs?.email) {
          this.usageManager.setCurrentAccountContext({ id: matchedSummary?.id ?? liveLs.email, email: liveLs.email });
        }
        const matchedSaved = matchedSummary ? await this.accountsManager.getAccount(matchedSummary.id) : null;
        if (matchedSaved) {
          activeAccountEmail = matchedSaved.email;
          const liveQuotaForMatched = liveLs?.email?.toLowerCase() === detectedEmail.toLowerCase() ? liveLs.quota : null;
          const mergedQuota = mergeLiveQuotaWithSaved(matchedSaved.quota, liveQuotaForMatched);
          const q = this.accountsManager.getAccountQuotaOverview({ ...matchedSaved, quota: mergedQuota });
          activeFiveHourQuota = q.fiveHourRemaining;
          activeWeeklyQuota = q.weeklyRemaining;
          activeResetTimeSec = q.resetTime;
          activeSubscriptionTier = normalizeSubscriptionTier(q.subscriptionTier);
        } else if (liveLs?.email) {
          activeAccountEmail = liveLs.email;
          const q = this.accountsManager.getAccountQuotaOverview({ quota: liveLs.quota });
          activeFiveHourQuota = q.fiveHourRemaining;
          activeWeeklyQuota = q.weeklyRemaining;
          activeResetTimeSec = q.resetTime;
          activeSubscriptionTier = normalizeSubscriptionTier(
            (liveLs.tier && !/starter|free/i.test(liveLs.tier))
              ? liveLs.tier
              : (q.subscriptionTier !== 'FREE' ? q.subscriptionTier : bt('quota.tier.pending')),
          );
        }
      } else if (listRes.active_account) {
        activeAccountEmail = listRes.active_account.email;
        const q = this.accountsManager.getAccountQuotaOverview(listRes.active_account);
        activeFiveHourQuota = q.fiveHourRemaining;
        activeWeeklyQuota = q.weeklyRemaining;
        activeResetTimeSec = q.resetTime;
        activeSubscriptionTier = normalizeSubscriptionTier(q.subscriptionTier);
      }
      if (activeFiveHourQuota !== null || activeWeeklyQuota !== null || activeResetTimeSec !== null) {
        this.updateStatuslineSnapshot(
          this.extractStatuslineQuotaPatch({
            fiveHourRemaining: activeFiveHourQuota,
            weeklyRemaining: activeWeeklyQuota,
            resetTime: activeResetTimeSec,
          }),
        );
      }
    } catch { /* 状态查询失败时返回降级状态，绝不抛错 */ }

    const installState = detectInstalledChannels(this.channel);
    const bundleCaps = (() => {
      try {
        return probeBundleCapabilities(this.target.appPath);
      } catch {
        return null;
      }
    })();
    const remoteSessions = this.collectRemoteSessions();
    return {
      status: {
        schema: 1,
        mode: 'ready',
        message: '',
        appVersion: bundleCaps?.version ?? '',
        appArchitecture: bundleCaps?.architecture ?? 'wcv-hub',
        legacyPatchDetected: false,
        startedAt: this.startedAt,
        oauthClientConfigured: Boolean(getGoogleClientId() && getGoogleClientSecret()),
        applicationChannel: this.channel,
        applicationLabel: this.target.label,
        accountSwitchSupported: this.target.supportsAccountSwitch,
        bothApplicationsInstalled: installState.bothInstalled,
        availableChannels: installState.channels,
        appPath: this.target.appPath,
        profile: this.target.profile,
        geminiDir: this.geminiDir,
        stateDir: this.stateDir,
        activeAccountEmail,
        activeFiveHourQuota,
        activeSubscriptionTier,
        liveAccountEmail,
        accountsRevision,
        remoteSessions,
        hudEnabled: false,
        hudSupported: true,
      },
    };
  }

  private resolveCustomRangeInput(opts: UsageQueryOptions): CustomDateRange | undefined {
    if (opts.customRange) return opts.customRange;
    if (opts.period !== 'custom') return undefined;
    const hasDates = opts.startDate !== undefined || opts.endDate !== undefined
      || opts.startSec !== undefined || opts.endExclusiveSec !== undefined;
    if (!hasDates) return undefined;
    return parseCustomTimeRange({
      startDate: opts.startDate,
      endDate: opts.endDate,
      startSec: opts.startSec,
      endExclusiveSec: opts.endExclusiveSec,
      cycleWindow: opts.cycleWindow,
      cycleFamily: opts.cycleFamily,
      cycleResetTime: opts.cycleResetTime,
    });
  }

  /**
   * 用量统计汇总：同时兼容旧版 positional 参数 `(force, accountId)` 与新版对象参数。
   * 返回结构与上游 `projectUsagePeriodSummary(..., { includeAllPeriods: true })` 兼容。
   */
  async usageSummary(forceOrOpts: boolean | UsageQueryOptions = false, legacyAccountId?: string) {
    const opts: UsageQueryOptions = typeof forceOrOpts === 'object' && forceOrOpts !== null
      ? forceOrOpts
      : { force: forceOrOpts, accountId: legacyAccountId };
    const force = Boolean(opts.force);
    const period = opts.period ?? 'today';
    const customRange = this.resolveCustomRangeInput(opts);
    await this.syncAccountContextToUsage({ forceProbe: force });
    const summary = await this.usageManager.getUsageSummary(
      force,
      opts.accountId,
      opts.environmentId,
      customRange,
    );
    const projected = projectUsagePeriodSummary(summary, period, {
      includeAllPeriods: (!opts.accountId || opts.accountId === 'all') && (!opts.environmentId || opts.environmentId === 'all'),
    }) as Record<string, unknown>;
    const todayProjected = period === 'today'
      ? projected
      : ((projected.periods as Record<string, unknown> | undefined)?.today as Record<string, unknown> | undefined)
        ?? (projectUsagePeriodSummary(summary, 'today') as Record<string, unknown>);
    if (!opts.accountId || opts.accountId === 'all') {
      const usagePatch = this.extractStatuslineUsagePatch(todayProjected);
      if (Object.keys(usagePatch).length > 0) {
        this.updateStatuslineSnapshot(usagePatch);
      }
    }
    // 兼容既有 renderer：若未带 periods（过滤了账号或环境时）仍附带 today/7d/30d/all 映射
    if (!projected.periods) {
      return {
        ...projected,
        selected: projected,
        periods: {
          today: projectUsagePeriodSummary(summary, 'today'),
          '7d': projectUsagePeriodSummary(summary, '7d'),
          '30d': projectUsagePeriodSummary(summary, '30d'),
          all: projectUsagePeriodSummary(summary, 'all'),
        },
      };
    }
    return { ...projected, selected: projected };
  }

  /** 请求明细分页查询：兼容旧版 5 参数与新版对象参数。 */
  async usageEvents(
    periodOrOpts: string | UsageQueryOptions = 'all',
    query = '',
    offset = 0,
    limit = 200,
    accountId?: string,
  ) {
    const opts: UsageQueryOptions = typeof periodOrOpts === 'object' && periodOrOpts !== null
      ? periodOrOpts
      : { period: periodOrOpts, query, offset, limit, accountId };
    const period = ['today', '7d', '30d', 'all', 'custom'].includes(String(opts.period)) ? String(opts.period) : 'all';
    const customRange = this.resolveCustomRangeInput({ ...opts, period });
    await this.syncAccountContextToUsage({ forceProbe: Boolean(opts.force) });
    return this.usageManager.getUsageEvents(
      period,
      String(opts.query ?? ''),
      Number(opts.offset ?? 0),
      Math.min(1000, Math.max(1, Number(opts.limit ?? 200))),
      opts.snapshotId,
      opts.pinSnapshot === true,
      Boolean(opts.force),
      opts.accountId,
      opts.environmentId,
      customRange,
      opts.cursor,
    );
  }

  /** 会话级用量体检与高耗元凶诊断（Prompt Cache 击穿、上下文压缩追踪、三类高耗元凶打标；纯只读脱敏）。 */
  async usageSessionDiagnostics(
    opts: UsageQueryOptions = {},
  ): Promise<UsageSessionDiagnosticsReport> {
    const period = ['today', '7d', '30d', 'all', 'custom'].includes(String(opts.period)) ? String(opts.period) : 'all';
    const customRange = this.resolveCustomRangeInput({ ...opts, period });
    await this.syncAccountContextToUsage({ forceProbe: Boolean(opts.force) });
    // 确保本地会话库已完成增量同步入账（未强制刷新时复用缓存，轻量不阻塞）
    await this.usageManager.getUsageSummary(
      Boolean(opts.force),
      opts.accountId,
      opts.environmentId,
      customRange,
    ).catch(() => null);
    const [events, prices, accountListResult] = await Promise.all([
      this.usageManager.loadLedgerEvents(),
      this.usageManager.getBillingPricingTable(),
      this.accountsManager.listAccounts().catch(() => ({ accounts: [] as Array<{ id: string; email?: string | null }> })),
    ]);
    const accountSummaries = Array.isArray(accountListResult?.accounts) ? accountListResult.accounts : [];
    const report = diagnoseUsageSessions(events, {
      period,
      customRange,
      accountId: opts.accountId,
      environmentId: opts.environmentId,
      query: typeof opts.query === 'string' ? opts.query : '',
      sortBy: opts.sortBy,
      tagFilter: opts.tagFilter,
      limit: typeof opts.limit === 'number' ? opts.limit : 200,
      prices,
      knownAccounts: accountSummaries.map((a) => ({ id: a.id, email: a.email ?? undefined })),
    });
    return projectUsageSessionDiagnostics(report);
  }

  /** P2-3: 按项目 / 工作区 / SSH 宿主的成本归因与周配额续航规划器（严格联动隐私脱敏模式）。 */
  async usageProjectAttribution(options: {
    period?: unknown;
    mergeWorktrees?: boolean;
    sortBy?: unknown;
    accountId?: string;
    environmentId?: string;
    force?: boolean;
    privacyMasked?: boolean;
    projectWeeklyShareAlertPct?: number;
    projectWeeklyUsdAlert?: number;
    nowSec?: number;
  } = {}): Promise<{ report: ProjectAttributionReport }> {
    await this.ensurePreferencesReady();
    const configured = await this.configStore.readRuntimePreferences().catch(() => ({} as {
      privacyMaskEnabled?: boolean;
      projectWeeklyShareAlertPct?: number;
      projectWeeklyUsdAlert?: number;
    }));
    const effectivePrivacyMasked = configured.privacyMaskEnabled === true || options.privacyMasked === true;
    const shareAlertPct = typeof options.projectWeeklyShareAlertPct === 'number' && Number.isFinite(options.projectWeeklyShareAlertPct)
      ? Math.max(0, Math.min(100, Math.round(options.projectWeeklyShareAlertPct)))
      : (typeof configured.projectWeeklyShareAlertPct === 'number' && Number.isFinite(configured.projectWeeklyShareAlertPct)
          ? Math.max(0, Math.min(100, Math.round(configured.projectWeeklyShareAlertPct)))
          : 0);
    const usdAlert = typeof options.projectWeeklyUsdAlert === 'number' && Number.isFinite(options.projectWeeklyUsdAlert)
      ? Math.max(0, Math.round(options.projectWeeklyUsdAlert * 100) / 100)
      : (typeof configured.projectWeeklyUsdAlert === 'number' && Number.isFinite(configured.projectWeeklyUsdAlert)
          ? Math.max(0, Math.round(configured.projectWeeklyUsdAlert * 100) / 100)
          : 0);

    if (options.force === true) {
      await this.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
      await this.usageManager.getUsageSummary(true, options.accountId, options.environmentId).catch(() => null);
    }

    const nowMs = typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
      ? Math.floor(options.nowSec) * 1000
      : Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    const [events, prices, listData, quotaHist] = await Promise.all([
      this.usageManager.loadLedgerEvents(),
      this.usageManager.getBillingPricingTable(),
      this.accountList({ forceLive: false }).catch(() => ({ accounts: [] as Array<Record<string, unknown>>, activeId: null as string | null })),
      readQuotaHistory(this.stateDir, 168).catch(() => ({ points: [], emails: [], burnRates: {} })),
    ]);

    const accounts = Array.isArray(listData?.accounts) ? (listData.accounts as Array<Record<string, unknown>>) : [];
    const targetId = options.accountId && options.accountId !== 'all' && options.accountId !== 'unattributed'
      ? options.accountId
      : (listData?.activeId ?? (accounts[0]?.id as string | undefined) ?? null);
    const targetAcc = accounts.find((a) => a.id === targetId) ?? null;
    const activeAccountEmail = typeof targetAcc?.email === 'string' ? targetAcc.email : null;

    let currentWeeklyRemainingPct: number | null = null;
    let weeklyResetTime: string | null = null;
    let impliedFullWeeklyUsd: number | null = null;

    if (targetAcc) {
      const contract = (targetAcc.quota_contract ?? targetAcc) as QuotaContractProjection | null;
      const cycleOptions = buildQuotaCycleOptions(contract, targetId, 'zh-Hans', nowMs, { separateFamilies: false });
      const weeklyCycles = cycleOptions.filter((c) => c.window === 'weekly' && c.remainingPct !== null);
      // 优先选择最紧张（剩余百分比最低）的周配额桶作为续航规划基准
      weeklyCycles.sort((a, b) => (a.remainingPct ?? 100) - (b.remainingPct ?? 100));
      const primaryWeekly = weeklyCycles[0] ?? cycleOptions.find((c) => c.window === 'weekly') ?? null;
      if (primaryWeekly) {
        currentWeeklyRemainingPct = primaryWeekly.remainingPct;
        weeklyResetTime = primaryWeekly.resetTimeIso;
        if (primaryWeekly.isAvailable && primaryWeekly.startSec && primaryWeekly.endExclusiveSec && primaryWeekly.endExclusiveSec > primaryWeekly.startSec) {
          try {
            const customRange = parseCustomTimeRange({
              startSec: primaryWeekly.startSec,
              endExclusiveSec: primaryWeekly.endExclusiveSec,
              cycleWindow: primaryWeekly.window,
              cycleFamily: primaryWeekly.familyKey,
              cycleResetTime: primaryWeekly.resetTimeIso ?? undefined,
            });
            const summary = await this.usageManager.getUsageSummary(
              false,
              targetId ?? undefined,
              options.environmentId,
              customRange,
            );
            const projected = projectUsagePeriodSummary(summary, 'custom') as {
              models?: EquivalenceModelInput[];
              by_model?: EquivalenceModelInput[];
            };
            const models = (projected.models ?? projected.by_model ?? []) as EquivalenceModelInput[];
            const est = evaluateQuotaPoolEquivalence(primaryWeekly, models, Boolean(summary.has_error));
            if (typeof est.impliedFullUsd === 'number' && Number.isFinite(est.impliedFullUsd) && est.impliedFullUsd > 0) {
              impliedFullWeeklyUsd = est.impliedFullUsd;
            }
          } catch {
            // 等效估算不可用时平滑退回 quota-history 或周期速率
          }
        }
      }
      // 兜底：从 quotaGroups 提取周窗口
      if (currentWeeklyRemainingPct === null && Array.isArray(targetAcc.quotaGroups)) {
        for (const g of targetAcc.quotaGroups as Array<{ windows?: Array<{ period?: string; remaining?: number; resetTime?: string | null }> }>) {
          const w = g.windows?.find((win) => win.period === 'weekly' && typeof win.remaining === 'number' && Number.isFinite(win.remaining));
          if (w && typeof w.remaining === 'number') {
            const pct = Math.round(w.remaining * 1000) / 10;
            if (currentWeeklyRemainingPct === null || pct < currentWeeklyRemainingPct) {
              currentWeeklyRemainingPct = pct;
              weeklyResetTime = typeof w.resetTime === 'string' && w.resetTime.trim() ? w.resetTime.trim() : weeklyResetTime;
            }
          }
        }
      }
    }

    const report = buildProjectAttributionReport(events, {
      period: options.period,
      mergeWorktrees: options.mergeWorktrees !== false,
      sortBy: options.sortBy,
      accountId: options.accountId,
      environmentId: options.environmentId,
      knownAccounts: accounts.map((a) => ({ id: String(a.id ?? ''), email: typeof a.email === 'string' ? a.email : null })),
      prices,
      quotaHistoryPoints: quotaHist.points,
      activeAccountEmail,
      currentWeeklyRemainingPct,
      weeklyResetTime,
      impliedFullWeeklyUsd,
      projectWeeklyShareAlertPct: shareAlertPct,
      projectWeeklyUsdAlert: usdAlert,
      privacyMasked: effectivePrivacyMasked,
      nowSec,
    });
    return {
      report: projectProjectAttributionReport(report, { privacyMasked: effectivePrivacyMasked }),
    };
  }

  /** P2-3: 生成项目 / 环境成本归因 CSV 或 Markdown 导出内容（严格遵循隐私脱敏开关）。 */
  async exportProjectAttributionReport(options: {
    format?: unknown;
    period?: unknown;
    mergeWorktrees?: boolean;
    sortBy?: unknown;
    accountId?: string;
    environmentId?: string;
    locale?: string;
    privacyMasked?: boolean;
  } = {}): Promise<{
    format: 'csv' | 'markdown';
    content: string;
    suggestedFileName: string;
    projectCount: number;
    hostCount: number;
    privacyMasked: boolean;
  }> {
    const format: 'csv' | 'markdown' = options.format === 'markdown' || options.format === 'md' ? 'markdown' : 'csv';
    const { report } = await this.usageProjectAttribution({
      period: options.period,
      mergeWorktrees: options.mergeWorktrees !== false,
      sortBy: options.sortBy,
      accountId: options.accountId,
      environmentId: options.environmentId,
      privacyMasked: options.privacyMasked,
    });
    const locale = options.locale === 'en' ? 'en' : 'zh-Hans';
    const content = format === 'markdown'
      ? formatProjectAttributionMarkdown(report, { locale, privacyMasked: report.privacyMasked })
      : formatProjectAttributionCsv(report, { locale, privacyMasked: report.privacyMasked });
    const dateStamp = new Date().toISOString().slice(0, 10);
    const ext = format === 'markdown' ? 'md' : 'csv';
    const suggestedFileName = `antigravity-project-cost-${report.period}-${dateStamp}.${ext}`;
    return {
      format,
      content,
      suggestedFileName,
      projectCount: report.projects.length,
      hostCount: report.hosts.length,
      privacyMasked: report.privacyMasked,
    };
  }

  /** P1-3: 个人使用洞察聚合（四大 Bento 维度 + Zero-PII 投影 + 账本指纹内存缓存）。 */
  async insightsReport(options: {
    period?: unknown;
    subscriptionMonthlyUsd?: unknown;
    force?: boolean;
    nowSec?: number;
  } = {}): Promise<InsightsReport> {
    await this.ensurePreferencesReady();
    const period = normalizeInsightsPeriod(options.period);
    const configured = await this.configStore.readRuntimePreferences().catch(() => ({} as { insightsSubscriptionMonthlyUsd?: number }));
    const rawSub =
      options.subscriptionMonthlyUsd !== undefined && options.subscriptionMonthlyUsd !== null && options.subscriptionMonthlyUsd !== ''
        ? options.subscriptionMonthlyUsd
        : (typeof configured.insightsSubscriptionMonthlyUsd === 'number'
            ? configured.insightsSubscriptionMonthlyUsd
            : DEFAULT_SUBSCRIPTION_MONTHLY_USD);
    const subscriptionMonthlyUsd = normalizeSubscriptionMonthlyUsd(rawSub);
    const nowSec = typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
      ? Math.floor(options.nowSec)
      : Math.floor(Date.now() / 1000);

    if (options.force === true) {
      await this.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
      await this.usageManager.getUsageSummary(true).catch(() => null);
    }

    const prices = await this.usageManager.getBillingPricingTable();
    const pricingSignature = computeActivePricingWindowSignature(prices, nowSec);

    const report = await this.insightsCache.getOrCompute({
      period,
      subscriptionMonthlyUsd,
      nowSec,
      force: options.force === true,
      getFingerprint: () => computeInsightsStorageFingerprint(this.stateDir, { pricingSignature }),
      loadInputs: async (boundsStartSec) => {
        const [events, quotaHistoryPoints] = await Promise.all([
          this.usageManager.loadLedgerEvents(),
          loadRawQuotaHistoryPoints(this.stateDir, boundsStartSec),
        ]);
        return { events, prices, quotaHistoryPoints };
      },
    });
    return projectInsightsReport(report);
  }

  /** 官方额度等效估算：针对指定（或当前活动）账号计算各模型池 5h / 周满额等效用量。 */
  async quotaEquivalence(options: {
    accountId?: string;
    environmentId?: string;
    separateFamilies?: boolean;
    force?: boolean;
  } = {}): Promise<{
    accountId: string | null;
    accountEmail: string | null;
    subscriptionTier: string | null;
    generatedAt: number;
    options: UsageQuotaCycleOption[];
    estimates: QuotaPoolEstimate[];
  }> {
    const nowMs = Date.now();
    const listData = await this.accountList({ forceLive: Boolean(options.force) });
    const accounts = listData.accounts as Array<Record<string, unknown>>;
    const targetId = options.accountId && options.accountId !== 'all'
      ? options.accountId
      : (listData.activeId ?? (accounts[0]?.id as string | undefined) ?? null);
    const targetAcc = accounts.find(a => a.id === targetId) ?? null;

    if (!targetAcc) {
      return {
        accountId: null,
        accountEmail: null,
        subscriptionTier: null,
        generatedAt: nowMs,
        options: [],
        estimates: [],
      };
    }

    const contract = (targetAcc.quota_contract ?? targetAcc) as QuotaContractProjection | null;
    const cycleOptions = buildQuotaCycleOptions(
      contract,
      targetId,
      'zh-Hans',
      nowMs,
      { separateFamilies: options.separateFamilies !== false },
    );

    const estimates: QuotaPoolEstimate[] = [];
    for (const cycle of cycleOptions) {
      if (cycle.isAvailable && cycle.startSec && cycle.endExclusiveSec && cycle.endExclusiveSec > cycle.startSec) {
        try {
          const customRange = parseCustomTimeRange({
            startSec: cycle.startSec,
            endExclusiveSec: cycle.endExclusiveSec,
            cycleWindow: cycle.window,
            cycleFamily: cycle.familyKey,
            cycleResetTime: cycle.resetTimeIso ?? undefined,
          });
          const summary = await this.usageManager.getUsageSummary(
            Boolean(options.force),
            targetId ?? undefined,
            options.environmentId,
            customRange,
          );
          const projected = projectUsagePeriodSummary(summary, 'custom') as {
            models?: EquivalenceModelInput[];
            by_model?: EquivalenceModelInput[];
          };
          const models = (projected.models ?? projected.by_model ?? []) as EquivalenceModelInput[];
          estimates.push(evaluateQuotaPoolEquivalence(cycle, models, Boolean(summary.has_error)));
        } catch {
          estimates.push(evaluateQuotaPoolEquivalence(cycle, [], true));
        }
      } else {
        estimates.push(evaluateQuotaPoolEquivalence(cycle, [], false, !cycle.isAvailable));
      }
    }

    return {
      accountId: targetId,
      accountEmail: typeof targetAcc.email === 'string' ? targetAcc.email : null,
      subscriptionTier: typeof targetAcc.subscription_tier === 'string' ? targetAcc.subscription_tier : null,
      generatedAt: nowMs,
      options: cycleOptions,
      estimates,
    };
  }

  /** 导入指定 JSON 文件路径中的账号集合（自动去重并校验凭据）。 */
  async importAccountsFromJson(rawPaths: unknown) {
    const res = await this.accountsManager.importAccountsFromJson(rawPaths);
    await this.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
    return res;
  }

  /** 预扫描本地已知第三方客户端目录下的账号备份（dryRun）。 */
  async scanLocalAccounts(customPaths?: unknown) {
    return this.accountsManager.importAccountsFromLocalScan(homedir(), {
      customPaths,
      dryRun: true,
    });
  }

  /** 从本地已知第三方客户端目录导入账号（自动跳过已存在且一致的条目）。 */
  async importScannedAccounts(customPaths?: unknown) {
    const res = await this.accountsManager.importAccountsFromLocalScan(homedir(), {
      customPaths,
      dryRun: false,
    });
    if (res.imported + res.updated > 0) {
      await this.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
    }
    return res;
  }

  /** 选择性或全量导出账号备份 JSON（强制 require confirmed === true）。 */
  async exportAccountsBackup(targetPath: string, confirmed: boolean, accountIds?: string[]) {
    return this.accountsManager.exportAccountsBackup(targetPath, confirmed, accountIds);
  }

  async pricingTable() {
    const table = await this.usageManager.getActivePricingTable();
    return { count: Object.keys(table).length, table };
  }

  async pricingSyncStatus() {
    return this.usageManager.getPricingSyncStatus();
  }

  async pricingSyncNow() {
    const res = await this.usageManager.syncRemotePricing(undefined, true);
    this.insightsCache.invalidate();
    return res;
  }

  /** 读取当前网络代理配置及实际生效 URL（已对口令脱敏）。 */
  async getProxy(forceRefreshSystem = false) {
    await this.ensureProxyReady();
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem });
    return {
      mode: resolved.mode,
      manualUrl: redactProxyUrl(resolved.manualUrl) ?? '',
      effectiveUrl: redactProxyUrl(resolved.effectiveUrl),
      source: resolved.source,
    };
  }

  /** 更新网络代理模式并持久化至 config.json（含凭据 URL 自动 DPAPI 加密，写盘失败回滚内存态并上抛错误）。 */
  async setProxy(mode: unknown, manualUrl?: unknown) {
    await this.ensureProxyReady();
    const previous = getRuntimeProxyConfig();
    const manualInput =
      typeof manualUrl === 'string' &&
      previous.manualUrl &&
      proxyUrlHasCredentials(previous.manualUrl) &&
      manualUrl.trim() === redactProxyUrl(previous.manualUrl)
        ? undefined
        : manualUrl;

    const next = setRuntimeProxyConfig({
      mode,
      ...(manualInput !== undefined ? { manualUrl: manualInput } : {}),
    });

    try {
      const persistedManualUrl = await protectProxyManualUrlForStorage(next.manualUrl, {
        protector: this.credentialProtector,
      });
      await this.configStore.updateConfigJson({
        antigravityProxyMode: next.mode,
        antigravityProxyManualUrl: persistedManualUrl,
      });
    } catch (error) {
      try {
        setRuntimeProxyConfig({ mode: previous.mode, manualUrl: previous.manualUrl });
      } catch { /* 恢复旧内存态失败不覆盖原始落盘异常 */ }
      throw error;
    }

    this.usageManager.resetRemotePricingFailureCooldown();
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem: true });
    return {
      mode: resolved.mode,
      manualUrl: redactProxyUrl(resolved.manualUrl) ?? '',
      effectiveUrl: redactProxyUrl(resolved.effectiveUrl),
      source: resolved.source,
    };
  }

  /** 检查正在运行的 Antigravity 主进程与 language_server 实际承载的代理参数，并与当前设置比对。 */
  async inspectRunningProxy() {
    await this.ensureProxyReady();
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem: true });
    const processes = await inspectProcessProxies([this.target.appPath]).catch(() => []);
    const targetUrl = resolved.mode === 'off' ? null : (resolved.httpsUrl ?? resolved.httpUrl ?? null);
    let anyNeedsRelaunch = false;
    const summary = processes.map((proc) => {
      const activeEnvProxy = proc.cliProxyServer ?? proc.httpsProxy ?? proc.httpProxy ?? null;
      const envUnknown = !proc.envReadable && !proc.cliProxyServer;
      const mismatch = !envUnknown && ((activeEnvProxy ?? null) !== (targetUrl ?? null));
      if (mismatch) anyNeedsRelaunch = true;
      return {
        pid: proc.pid,
        kind: proc.kind,
        envReadable: proc.envReadable,
        activeProxy: redactProxyUrl(activeEnvProxy),
        cliProxyServer: redactProxyUrl(proc.cliProxyServer),
        allProxy: redactProxyUrl(proc.allProxy),
        mismatch,
      };
    });
    return {
      configuredMode: resolved.mode,
      configuredEffectiveUrl: redactProxyUrl(targetUrl),
      processes: summary,
      needsRelaunch: anyNeedsRelaunch,
    };
  }

  /** 构造用于启动/重启 Antigravity 的代理环境变量和 CLI 参数。 */
  async buildLaunchProxyOptions(): Promise<LaunchOptions> {
    await this.ensureProxyReady();
    const cfg = getRuntimeProxyConfig();
    if (cfg.mode === 'off') {
      return {
        clearProxyAll: true,
        extraEnv: {
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          http_proxy: '',
          https_proxy: '',
        },
      };
    }
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem: true });
    const proxyUrl = resolved.httpsUrl ?? resolved.httpUrl;
    if (!proxyUrl) {
      return { clearProxyAll: true };
    }
    return {
      clearProxyAll: true,
      extraArgs: [`--proxy-server=${proxyUrl}`],
      extraEnv: {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        NODE_USE_ENV_PROXY: '1',
      },
    };
  }

  /** 仅供主进程内部提醒编排读取明文 Webhook URL，严禁直接经 IPC 透出到渲染层。 */
  async getWebhookPlainUrl(): Promise<string> {
    await this.ensurePreferencesReady();
    await this.webhookInitPromise;
    return this.cachedWebhookUrlPlain;
  }

  async config() {
    await this.ensurePreferencesReady();
    await this.webhookInitPromise;
    const configured = await this.configStore.readRuntimePreferences();
    const autoSwitch = await this.accountsManager.getAutoSwitchConfig().catch(() => null);
    const pricePrefs = await this.configStore.readPricingPreferences();
    const proxy = await this.getProxy().catch(() => ({ mode: 'off', manualUrl: '', effectiveUrl: null, source: 'off' }));
    const autoLaunch = typeof configured.autoLaunchAntigravity === 'boolean'
      ? configured.autoLaunchAntigravity
      : configured.followAntigravity === true;
    const refreshMins = Number.isFinite(configured.quotaRefreshIntervalMinutes)
      ? Math.max(0, Number(configured.quotaRefreshIntervalMinutes))
      : 0;
    this.cachedRefreshIntervalMinutes = refreshMins;
    const webhookPreset: WebhookPreset =
      typeof configured.webhookPreset === 'string' && ALLOWED_WEBHOOK_PRESETS.has(configured.webhookPreset as WebhookPreset)
        ? (configured.webhookPreset as WebhookPreset)
        : DEFAULT_AGENT_NOTIFIER_CONFIG.webhookPreset;
    const webhookConfigured = Boolean(this.cachedWebhookUrlPlain);
    return {
      language: configured.language ?? 'system',
      hudEnabled: configured.hudEnabled ?? true,
      skinEnhance: configured.skinEnhance === true,
      bootSplash: configured.bootSplash !== false,
      quotaRefreshIntervalMinutes: refreshMins,
      autoLaunchAntigravity: autoLaunch,
      followAntigravity: configured.followAntigravity === true,
      privacyMaskEnabled: configured.privacyMaskEnabled === true,
      updateAutoCheck: configured.updateAutoCheck === true,
      // C-02: 更新源锁定为官方白名单仓库，忽略本地配置文件中任何篡改的第三方仓库。
      updateRepo: OWN_REPO_SLUG,
      themeMode: configured.themeMode === 'light' || configured.themeMode === 'dark' ? configured.themeMode : 'system',
      notificationsEnabled: configured.notificationsEnabled !== false,
      quotaResetNotifyEnabled: configured.quotaResetNotifyEnabled !== false,
      dailyBudgetUsd: Number.isFinite(configured.dailyBudgetUsd) && Number(configured.dailyBudgetUsd) > 0
        ? Math.round(Number(configured.dailyBudgetUsd) * 100) / 100
        : 0,
      projectWeeklyShareAlertPct: typeof configured.projectWeeklyShareAlertPct === 'number' && Number.isFinite(configured.projectWeeklyShareAlertPct) && configured.projectWeeklyShareAlertPct > 0
        ? Math.max(1, Math.min(100, Math.round(configured.projectWeeklyShareAlertPct)))
        : 0,
      projectWeeklyUsdAlert: typeof configured.projectWeeklyUsdAlert === 'number' && Number.isFinite(configured.projectWeeklyUsdAlert) && configured.projectWeeklyUsdAlert > 0
        ? Math.min(100_000, Math.round(configured.projectWeeklyUsdAlert * 100) / 100)
        : 0,
      insightsSubscriptionMonthlyUsd: typeof configured.insightsSubscriptionMonthlyUsd === 'number' && Number.isFinite(configured.insightsSubscriptionMonthlyUsd)
        ? Math.max(0, Math.round(configured.insightsSubscriptionMonthlyUsd * 100) / 100)
        : DEFAULT_SUBSCRIPTION_MONTHLY_USD,
      hotkeyEnabled: configured.hotkeyEnabled !== false,
      promptPickerShortcut:
        typeof configured.promptPickerShortcut === 'string'
          ? configured.promptPickerShortcut
          : DEFAULT_PROMPT_PICKER_SHORTCUT,
      syncAgyCliOnSwitch: configured.syncAgyCliOnSwitch !== false,
      // P1-2: 焦点感知智能通知与可选 Webhook（Webhook 严格默认关闭，UI 仅返回脱敏 URL 与域名）
      agentNotifyEnabled: configured.agentNotifyEnabled !== false,
      notifySilentWhenFocused: configured.notifySilentWhenFocused !== false,
      agentNotifyLongTaskEnabled: configured.agentNotifyLongTaskEnabled !== false,
      agentNotifyLongTaskMinSec: Number.isFinite(configured.agentNotifyLongTaskMinSec)
        ? Math.max(5, Math.min(3600, Math.round(Number(configured.agentNotifyLongTaskMinSec))))
        : DEFAULT_AGENT_NOTIFIER_CONFIG.agentNotifyLongTaskMinSec,
      agentNotifyApprovalEnabled: configured.agentNotifyApprovalEnabled !== false,
      agentNotifyApprovalWaitSec: Number.isFinite(configured.agentNotifyApprovalWaitSec)
        ? Math.max(3, Math.min(600, Math.round(Number(configured.agentNotifyApprovalWaitSec))))
        : DEFAULT_AGENT_NOTIFIER_CONFIG.agentNotifyApprovalWaitSec,
      agentNotifyErrorEnabled: configured.agentNotifyErrorEnabled !== false,
      agentNotifySoundEnabled: configured.agentNotifySoundEnabled === true,
      webhookEnabled: configured.webhookEnabled === true && webhookConfigured,
      webhookPreset,
      webhookUrl: webhookConfigured ? redactWebhookUrl(this.cachedWebhookUrlPlain) : '',
      webhookHost: webhookConfigured ? extractWebhookHost(this.cachedWebhookUrlPlain) : '',
      webhookConfigured,
      webhookTemplate: typeof configured.webhookTemplate === 'string' ? configured.webhookTemplate : '',
      localMcpEnabled: configured.localMcpEnabled === true,
      localMcpPort: typeof configured.localMcpPort === 'number' ? configured.localMcpPort : DEFAULT_LOCAL_MCP_PORT,
      localMcpContextSaverEnabled: configured.localMcpContextSaverEnabled === true,
      localMcpAllowedWorkspacesCount: Array.isArray(configured.localMcpAllowedWorkspaces)
        ? configured.localMcpAllowedWorkspaces.length
        : 0,
      autoSwitch,
      autoRemotePricingSync: pricePrefs?.enabled === true,
      proxy,
      oauthClientConfigured: Boolean(getGoogleClientId() && getGoogleClientSecret()),
    };
  }

  /** 会影响 Electron 主进程定时器、主题或全局快捷键的偏好键列表。 */
  static readonly RUNTIME_PREF_KEYS = [
    'quotaRefreshIntervalMinutes',
    'followAntigravity',
    'autoLaunchAntigravity',
    'privacyMaskEnabled',
    'updateAutoCheck',
    'updateRepo',
    'themeMode',
    'notificationsEnabled',
    'quotaResetNotifyEnabled',
    'dailyBudgetUsd',
    'projectWeeklyShareAlertPct',
    'projectWeeklyUsdAlert',
    'hotkeyEnabled',
    'agentNotifyEnabled',
    'notifySilentWhenFocused',
    'agentNotifyLongTaskEnabled',
    'agentNotifyLongTaskMinSec',
    'agentNotifyApprovalEnabled',
    'agentNotifyApprovalWaitSec',
    'agentNotifyErrorEnabled',
    'agentNotifySoundEnabled',
    'webhookEnabled',
    'webhookPreset',
    'webhookUrl',
    'webhookTemplate',
    'promptPickerShortcut',
  ] as const;

  async savePreferences(patch: Record<string, unknown>) {
    await this.ensurePreferencesReady();
    await this.webhookInitPromise;
    await this.localMcpInitPromise;
    const normalizedPatch: Record<string, unknown> = { ...patch };
    // 安全边界：禁止通过通用偏好接口写入或覆写本地 MCP Bearer Token 或省额工具工作区白名单路径
    delete normalizedPatch.localMcpToken;
    delete normalizedPatch.localMcpAllowedWorkspaces;
    if (typeof normalizedPatch.privacyMaskEnabled === 'boolean') {
      this.cachedPrivacyMaskEnabled = normalizedPatch.privacyMaskEnabled;
    }

    if ('webhookTemplate' in normalizedPatch) {
      const tpl = typeof normalizedPatch.webhookTemplate === 'string' ? normalizedPatch.webhookTemplate : '';
      const tplCheck = validateWebhookTemplate(tpl);
      if (!tplCheck.ok) {
        throw new Error(tplCheck.error || 'Webhook JSON 模板格式无效');
      }
      normalizedPatch.webhookTemplate = tpl;
    }

    if ('webhookUrl' in normalizedPatch) {
      const rawUrl = typeof normalizedPatch.webhookUrl === 'string' ? normalizedPatch.webhookUrl.trim() : '';
      if (!rawUrl) {
        this.cachedWebhookUrlPlain = '';
        normalizedPatch.webhookUrl = '';
      } else if (this.cachedWebhookUrlPlain && rawUrl === redactWebhookUrl(this.cachedWebhookUrlPlain)) {
        // 渲染层回传脱敏展示串且未修改目标地址时，保留已落盘加密凭据
        delete normalizedPatch.webhookUrl;
      } else {
        const checked = validateWebhookUrl(rawUrl);
        if (!checked.ok || !checked.normalizedUrl) {
          throw new Error(checked.error || 'Webhook URL 校验未通过');
        }
        const protectedUrl = await protectWebhookUrlForStorage(checked.normalizedUrl, {
          protector: this.credentialProtector,
        });
        this.cachedWebhookUrlPlain = checked.normalizedUrl;
        normalizedPatch.webhookUrl = protectedUrl;
      }
    }

    if (normalizedPatch.webhookEnabled === true && !this.cachedWebhookUrlPlain) {
      throw new Error('请先填写合法的 HTTPS 或本机回环 Webhook URL');
    }
    if (!this.cachedWebhookUrlPlain && 'webhookUrl' in normalizedPatch) {
      normalizedPatch.webhookEnabled = false;
    }

    const next = await this.configStore.updateRuntimePreferences(normalizedPatch, {
      strictUpdateRepo: true,
    });
    if (typeof next.quotaRefreshIntervalMinutes === 'number' && Number.isFinite(next.quotaRefreshIntervalMinutes)) {
      this.cachedRefreshIntervalMinutes = Math.max(0, next.quotaRefreshIntervalMinutes);
    }
    if (typeof patch.autoRemotePricingSync === 'boolean') {
      this.usageManager.setAutoRemotePricingSync(patch.autoRemotePricingSync === true);
      await this.configStore.savePricingPreferences(patch.autoRemotePricingSync === true);
    }
    if (Backend.RUNTIME_PREF_KEYS.some(key => key in patch)) {
      this.onRuntimePreferencesChanged?.();
    }
    return this.config();
  }

  /** 发送严格脱敏样例载荷测试 Webhook 连通性（不依赖 webhookEnabled 开关，但仍强制 URL/SSRF 校验）。 */
  async testWebhookPush(override?: {
    url?: unknown;
    preset?: unknown;
    template?: unknown;
  }) {
    await this.ensurePreferencesReady();
    await this.proxyInitPromise;
    await this.webhookInitPromise;
    const configured = await this.configStore.readRuntimePreferences();

    let targetUrl = this.cachedWebhookUrlPlain;
    if (typeof override?.url === 'string') {
      const candidate = override.url.trim();
      if (candidate && (!this.cachedWebhookUrlPlain || candidate !== redactWebhookUrl(this.cachedWebhookUrlPlain))) {
        targetUrl = candidate;
      } else if (!candidate && !this.cachedWebhookUrlPlain) {
        targetUrl = '';
      }
    }
    const urlCheck = validateWebhookUrl(targetUrl);
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      throw new Error(urlCheck.error || 'Webhook URL 校验未通过');
    }

    const preset: WebhookPreset =
      typeof override?.preset === 'string' && ALLOWED_WEBHOOK_PRESETS.has(override.preset as WebhookPreset)
        ? (override.preset as WebhookPreset)
        : typeof configured.webhookPreset === 'string' && ALLOWED_WEBHOOK_PRESETS.has(configured.webhookPreset as WebhookPreset)
        ? (configured.webhookPreset as WebhookPreset)
        : 'custom';

    const template =
      typeof override?.template === 'string'
        ? override.template
        : (typeof configured.webhookTemplate === 'string' ? configured.webhookTemplate : '');

    const tplCheck = validateWebhookTemplate(template);
    if (!tplCheck.ok) {
      throw new Error(tplCheck.error || 'Webhook JSON 模板格式无效');
    }

    const sampleMeta = buildSanitizedWebhookMeta({
      event: 'test',
      project: 'Project #1',
      durationSec: 42,
      tokens: 12800,
    });
    const res = await sendSanitizedWebhook({
      url: urlCheck.normalizedUrl,
      preset,
      template,
      meta: sampleMeta,
    });
    return {
      delivered: res.ok,
      statusCode: res.status ?? null,
      host: res.host ?? '',
      durationMs: res.durationMs,
      error: res.error ?? null,
      payloadPreview: res.payloadPreview ?? null,
    };
  }

  /**
   * 智能切换推荐：复用核心层 selectBestAccount 算法，结合当前活动账号的实时配额。
   */
  async autoSwitchRecommend() {
    await this.ensurePreferencesReady();
    const identityOnly = this.getEffectiveProbeIdentityOnly(false);
    const live = await this.probeLiveCached(false, { identityOnly }).catch(() => null);
    const listRes = await this.accountsManager.listAccounts({ liveEmailHint: live?.email ?? null }).catch(() => null);
    const detectedEmail = live?.email ?? await this.accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null) ?? null;
    const currentSummary = detectedEmail ? listRes?.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase()) : null;
    const currentSaved = currentSummary ? await this.accountsManager.getAccount(currentSummary.id).catch(() => null) : null;
    const mergedQuota = currentSaved
      ? mergeLiveQuotaWithSaved(currentSaved.quota, live?.email?.toLowerCase() === currentSaved.email.toLowerCase() ? live.quota : null)
      : null;
    const result = await this.accountsManager.selectBestAccount(undefined, {
      currentId: currentSaved?.id ?? listRes?.active_account?.id,
      currentEmail: detectedEmail ?? currentSaved?.email,
      currentQuota: mergedQuota ?? undefined,
    });
    const cfg = await this.accountsManager.getAutoSwitchConfig().catch(() => null);
    const best = result.bestCandidate;
    const bestScore = result.bestCandidateScore ?? null;
    return {
      enabled: cfg?.enabled ?? false,
      shouldSwitch: result.shouldSwitch,
      reason: result.reason,
      currentEmail: result.currentAccount?.email ?? detectedEmail ?? '',
      currentRemaining: result.currentAccount ? this.accountsManager.getAccountRemaining(result.currentAccount, cfg?.monitored_model ?? 'all') : null,
      bestCandidate: best ? {
        id: best.id,
        email: best.email,
        name: best.name ?? null,
        remaining: this.accountsManager.getAccountRemaining(best, cfg?.monitored_model ?? 'all'),
        evaluationTier: bestScore?.evaluationTier ?? null,
        score: bestScore?.score ?? null,
        cooldown: bestScore?.cooldown ?? computeStandbyCooldownEstimate(best, { isActive: false }),
      } : null,
      soonestCoolingCandidate: result.soonestCoolingCandidate ?? null,
    };
  }

  /** 读取 agy CLI 联动同步开关与本机探测摘要（脱敏，不含任何凭据或本机绝对路径）。 */
  async getAgyCliSyncConfig(): Promise<{
    syncAgyCliOnSwitch: boolean;
    detected: boolean;
    safeTargetCount: number;
  }> {
    await this.ensurePreferencesReady();
    const prefs = await this.configStore.readRuntimePreferences();
    const probe = await probeAgyCliTargets({ geminiDir: this.geminiDir }).catch(() => ({
      detected: false,
      safeTargetCount: 0,
      targets: [],
    }));
    return {
      syncAgyCliOnSwitch: prefs.syncAgyCliOnSwitch !== false,
      detected: probe.detected,
      safeTargetCount: probe.safeTargetCount,
    };
  }

  /** 更新切号时是否联动同步 agy CLI 凭据的偏好开关。 */
  async setAgyCliSyncEnabled(enabled: boolean): Promise<{ syncAgyCliOnSwitch: boolean }> {
    const cfg = await this.savePreferences({ syncAgyCliOnSwitch: enabled === true });
    return { syncAgyCliOnSwitch: cfg.syncAgyCliOnSwitch !== false };
  }

  /** 读取当前一键切号重连编排状态快照。 */
  getSwitchFlowStatus(): AccountSwitchFlowStatus {
    return this.switchFlow.getStatus();
  }

  /** 执行一键「安全切换并重启」五阶段编排流（优雅退出 → 等待清退 → 事务切号 → 同步 agy CLI → 调试端口重启）。 */
  async switchAccountAndRestart(
    accountId: string,
    options?: {
      waitExitTimeoutMs?: number;
      syncAgyCli?: boolean;
      onBeforeLaunch?: () => Promise<void> | void;
      onLaunchFailed?: () => Promise<void> | void;
      onAfterRelaunch?: () => Promise<void> | void;
    },
  ): Promise<AccountSwitchFlowResult> {
    await this.ensurePreferencesReady();
    const prefs = await this.configStore.readRuntimePreferences();
    const syncAgyCli = typeof options?.syncAgyCli === 'boolean'
      ? options.syncAgyCli
      : prefs.syncAgyCliOnSwitch !== false;
    const result = await this.switchFlow.execute({
      targetAccountId: accountId,
      syncAgyCli,
      waitExitTimeoutMs: options?.waitExitTimeoutMs,
      onBeforeLaunch: options?.onBeforeLaunch,
      onLaunchFailed: options?.onLaunchFailed,
      onAfterRelaunch: options?.onAfterRelaunch,
    });
    if (result.switched) {
      this.invalidateProbeCache();
      await this.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
      this.usageManager.invalidateCache();
    }
    return result;
  }

  /** AntigravityBox 扩展 — 把所有已保存账号的当前配额余量落入本地历史（JSONL），供总览页 24h/7d 曲线使用。 */
  async recordQuotaSnapshot(): Promise<{ ok: boolean; accounts: number }> {
    const index = await this.accountsManager.loadIndex().catch(() => null);
    if (!index?.accounts?.length) return { ok: false, accounts: 0 };
    const accounts = await Promise.all(index.accounts.map(async (summary) => {
      const saved = await this.accountsManager.getAccount(summary.id).catch(() => null);
      if (!saved) return null;
      const overview = this.accountsManager.getAccountQuotaOverview(saved);
      return {
        id: saved.id,
        email: saved.email,
        fiveHour: overview.fiveHourRemaining,
        weekly: overview.weeklyRemaining,
      };
    }));
    const valid = accounts.filter((a): a is NonNullable<typeof a> => a !== null);
    const result = await appendQuotaSnapshot(this.stateDir, valid);
    if (result.ok) this.insightsCache.invalidate();
    const activeEntry = (index.current_account_id
      ? valid.find((a) => a.id === index.current_account_id)
      : null) ?? valid[0] ?? null;
    if (activeEntry) {
      const savedActive = await this.accountsManager.getAccount(activeEntry.id).catch(() => null);
      const ov = savedActive ? this.accountsManager.getAccountQuotaOverview(savedActive) : null;
      this.updateStatuslineSnapshot(
        this.extractStatuslineQuotaPatch({
          fiveHourRemaining: ov?.fiveHourRemaining ?? activeEntry.fiveHour,
          weeklyRemaining: ov?.weeklyRemaining ?? activeEntry.weekly,
          resetTime: ov?.resetTime ?? null,
        }),
      );
    }
    return { ok: result.ok, accounts: valid.length };
  }

  /** AntigravityBox 扩展 — 读取配额历史（hours: 24 或 168）。 */
  async quotaHistory(hours: number) {
    return readQuotaHistory(this.stateDir, hours);
  }

  /** AntigravityBox 扩展 — 会话库概览（只读；文件清单 + 账本聚合统计）。 */
  async conversationOverview() {
    const { conversations } = await this.usageManager.conversationOverview();
    return { conversations, geminiDir: this.geminiDir };
  }

  /** AntigravityBox 扩展 — 单会话库逐请求明细（指标脱敏）。 */
  async conversationEvents(file: string) {
    return this.usageManager.conversationEvents(file);
  }

  /** 返回当前通道对应的官方只读 conversations 目录。 */
  getConversationsDir(): string {
    return join(this.geminiDir, this.target.dataDirectoryName, 'conversations');
  }

  /** AntigravityBox 扩展 — 会话全文检索（派生 FTS5 增量索引，只读官方 .db）。 */
  async searchConversations(options: ConversationSearchQuery = {}): Promise<ConversationSearchResponse> {
    return this.conversationSearchIndex.search(options, this.getConversationsDir());
  }

  /** AntigravityBox 扩展 — 单会话/批量只读导出为 Markdown 或 JSON（含嵌套子代理与隐私脱敏）。 */
  async exportConversations(
    filesOrIds: readonly string[],
    options: Partial<ConversationExportOptions> = {},
  ): Promise<ConversationExportResult> {
    return exportConversationsFromDir(this.getConversationsDir(), filesOrIds, options);
  }

  async maintenanceScan(options?: { retentionDays?: number }) {
    return this.maintenance.scan(options);
  }

  /** 两段式清理：token 来自 120 秒内的 scan；Antigravity 未退出时核心层会安全拒绝。 */
  async maintenanceClear(token: unknown, selectedNames?: unknown) {
    return this.maintenance.clear(token, selectedNames, { keepLocalSnapshots: 1 });
  }

  /** 按快照原样恢复清理过的缓存（Antigravity 未退出时核心层会安全拒绝）。 */
  async maintenanceRestore(snapshotId: unknown) {
    return this.maintenance.restore(snapshotId);
  }

  /** P0-4: 创建会话与本地配置一致性快照备份（.zip，零凭据、SQLite VACUUM INTO 一致性导出）。 */
  async createBackupArchive(
    targetZipPath: string,
    options: Omit<BackupCreateOptions, 'targetZipPath' | 'geminiDir' | 'stateDir'>,
  ) {
    return createBackupArchive({
      ...options,
      targetZipPath,
      geminiDir: this.geminiDir,
      stateDir: this.stateDir,
      appVersion: options.appVersion ?? (this.appVersion || '0.4.0'),
    });
  }

  /** P0-4: 校验 .zip 完整性与逐文件 SHA-256，并生成导入差异预览。 */
  async previewBackupRestore(zipPath: string, options?: { selectedScopes?: BackupScope[] }) {
    return previewBackupRestore({
      zipPath,
      selectedScopes: options?.selectedScopes,
      geminiDir: this.geminiDir,
      stateDir: this.stateDir,
      appPath: this.target.appPath,
    });
  }

  /** P0-4: 按选定冲突策略执行安全恢复（涉及官方数据前强制检查 Antigravity 已退出，覆盖前入回收站快照）。 */
  async restoreBackupArchive(
    zipPath: string,
    options: {
      conflictStrategy: RestoreConflictStrategy;
      selectedScopes?: BackupScope[];
      expectedArchiveSha256?: string;
    },
  ) {
    return restoreBackupArchive({
      zipPath,
      conflictStrategy: options.conflictStrategy,
      selectedScopes: options.selectedScopes,
      expectedArchiveSha256: options.expectedArchiveSha256,
      geminiDir: this.geminiDir,
      stateDir: this.stateDir,
      appPath: this.target.appPath,
      fallbackTrashDir: join(cacheDir(), 'maintenance-trash'),
      onBeforeBoxLedgerOverwrite: async () => {
        const ledger = (this.usageManager as unknown as {
          ledger?: { recycleWorker?: (ms?: number) => Promise<void> };
        }).ledger;
        await ledger?.recycleWorker?.(1500).catch(() => {});
      },
      onAfterRestore: async () => {
        this.usageManager.invalidateCache();
        this.insightsCache.invalidate();
        await this.syncPreferencesCache().catch(() => {});
        this.onRuntimePreferencesChanged?.();
      },
    });
  }

  /** P1-1: 扫描全局与活跃/自定义工作区的 Rules / Skills / Agents / Hooks / MCP 静态体检报告。 */
  async scanCustomizations(options: { selectedWorkspaceId?: string | null } = {}): Promise<CustomizationsScanReport> {
    await this.ensurePreferencesReady();
    const prefs = await this.configStore.readRuntimePreferences();
    const res = await runCustomizationsScan({
      geminiDir: this.geminiDir,
      stateDir: this.stateDir,
      ledgerPath: join(this.stateDir, 'usage-ledger-v2.sqlite'),
      customWorkspaces: prefs.customWorkspaces ?? [],
      selectedWorkspaceId: options.selectedWorkspaceId ?? null,
    });
    this.customizationsWhitelist = res.whitelist;
    this.customizationsWorkspaces = res.workspaceRegistry;
    return res.report;
  }

  /** P0-1: 返回后端受信任工作区目录路径列表（供 Context X-Ray 只读估算静态上下文体积）。 */
  async getWorkspacePaths(workspaceId?: string | null): Promise<string[]> {
    await this.ensurePreferencesReady();
    if (workspaceId && this.customizationsWorkspaces.has(workspaceId)) {
      const rec = this.customizationsWorkspaces.get(workspaceId);
      return rec?.path ? [rec.path] : [];
    }
    const paths = new Set<string>();
    for (const rec of this.customizationsWorkspaces.values()) {
      if (rec?.path) paths.add(rec.path);
    }
    const prefs = await this.configStore.readRuntimePreferences();
    if (Array.isArray(prefs.customWorkspaces)) {
      for (const p of prefs.customWorkspaces) {
        if (typeof p === 'string' && p.trim()) paths.add(p.trim());
      }
    }
    return [...paths];
  }

  /** Wave 2 (P1-1 / P1-2): 返回主进程维护的受信任工作区列表（不透明 ID -> 路径，供安全护栏与插件治理域共用）。 */
  async listTrustedWorkspaces(): Promise<Array<{ id: string; label: string; path: string; source: 'ledger' | 'custom'; exists: boolean }>> {
    await this.ensurePreferencesReady();
    if (this.customizationsWorkspaces.size === 0) {
      await this.scanCustomizations().catch(() => null);
    }
    const items: Array<{ id: string; label: string; path: string; source: 'ledger' | 'custom'; exists: boolean }> = [];
    for (const rec of this.customizationsWorkspaces.values()) {
      const st = await lstat(rec.path).catch(() => null);
      items.push({
        id: rec.id,
        label: rec.label,
        path: rec.path,
        source: rec.source,
        exists: Boolean(st && !st.isSymbolicLink() && st.isDirectory()),
      });
    }
    return items;
  }

  /** P0-3: 从配额概览提取纯数值、零 PII 的状态栏快照片段。 */
  private extractStatuslineQuotaPatch(
    overview: { fiveHourRemaining?: number | null; weeklyRemaining?: number | null; resetTime?: number | null } | null | undefined,
  ): StatuslineSnapshotInput {
    if (!overview) return {};
    const patch: StatuslineSnapshotInput = {};
    if (typeof overview.fiveHourRemaining === 'number' && Number.isFinite(overview.fiveHourRemaining)) {
      patch.quota5hPct = overview.fiveHourRemaining;
    }
    if (typeof overview.weeklyRemaining === 'number' && Number.isFinite(overview.weeklyRemaining)) {
      patch.quota7dPct = overview.weeklyRemaining;
    }
    if (typeof overview.resetTime === 'number' && Number.isFinite(overview.resetTime) && overview.resetTime > 0) {
      patch.resetAtMs = overview.resetTime < 1e11 ? Math.round(overview.resetTime * 1000) : Math.round(overview.resetTime);
    }
    const warnings: string[] = [];
    if (typeof patch.quota5hPct === 'number' && patch.quota5hPct <= 15) {
      warnings.push('5h quota low');
    }
    if (typeof patch.quota7dPct === 'number' && patch.quota7dPct <= 15) {
      warnings.push('7d quota low');
    }
    patch.activeWarnings = warnings;
    return patch;
  }

  /** P0-3: 从今日用量汇总提取纯数值/短模型名、零 PII 的状态栏快照片段。 */
  private extractStatuslineUsagePatch(usageRaw: Record<string, unknown> | null | undefined): StatuslineSnapshotInput {
    if (!usageRaw || typeof usageRaw !== 'object') return {};
    const patch: StatuslineSnapshotInput = {};
    const summaryObj = (usageRaw.summary && typeof usageRaw.summary === 'object'
      ? usageRaw.summary
      : usageRaw) as Record<string, unknown>;
    const rawUsd = summaryObj.estimatedUsd ?? summaryObj.estimated_usd ?? usageRaw.estimatedUsd ?? usageRaw.estimated_usd;
    if (typeof rawUsd === 'number' && Number.isFinite(rawUsd) && rawUsd >= 0) {
      patch.todayCostUsd = rawUsd;
    }
    const models = Array.isArray(usageRaw.byModel)
      ? usageRaw.byModel
      : Array.isArray(usageRaw.by_model)
        ? usageRaw.by_model
        : Array.isArray(summaryObj.byModel)
          ? summaryObj.byModel
          : Array.isArray(summaryObj.by_model)
            ? summaryObj.by_model
            : [];
    if (models.length > 0 && models[0] && typeof models[0] === 'object') {
      const top = models[0] as Record<string, unknown>;
      const name = typeof top.model === 'string'
        ? top.model
        : typeof top.modelName === 'string'
          ? top.modelName
          : typeof top.name === 'string'
            ? top.name
            : '';
      if (name.trim()) {
        patch.modelShort = name.trim();
      }
    }
    return patch;
  }

  /**
   * P0-3: 非阻塞 best-effort 写入脱敏 `statusline-snapshot.json`（零邮箱/凭据/绝对路径）。
   * 写入失败仅记录降级状态，绝不抛出异常或阻塞主刷新流程。
   */
  updateStatuslineSnapshot(patch: StatuslineSnapshotInput): void {
    const merged: StatuslineSnapshotInput = {
      ...this.statuslineSnapshotCache,
      ...patch,
      updatedAtMs: Date.now(),
    };
    this.statuslineSnapshotCache = merged;
    this.statuslineWriteChain = this.statuslineWriteChain
      .then(async () => {
        await writeStatuslineSnapshot(merged, {
          stateDir: this.stateDir,
          durability: 'relaxed',
        });
        this.lastStatuslineSnapshotError = null;
      })
      .catch((err) => {
        this.lastStatuslineSnapshotError = sanitizeErrorMessage(err);
      });
  }

  getLastStatuslineSnapshotError(): string | null {
    return this.lastStatuslineSnapshotError;
  }

  /** P1-1: 添加经主进程原生目录对话框选定的自定义工作区（校验非符号链接目录并持久化于偏好）。 */
  async addCustomWorkspace(
    directoryPath: string,
  ): Promise<{ added: boolean; workspace: DiscoveredWorkspace | null; report: CustomizationsScanReport }> {
    await this.ensurePreferencesReady();
    const checked = await validateWorkspaceDirectory(directoryPath);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    const prefs = await this.configStore.readRuntimePreferences();
    const existing = Array.isArray(prefs.customWorkspaces) ? prefs.customWorkspaces : [];
    const targetKey = normalizePathForCompare(checked.realPath);
    const alreadyExists = existing.some((p) => normalizePathForCompare(p) === targetKey);
    if (!alreadyExists) {
      await this.configStore.updateRuntimePreferences({
        customWorkspaces: [...existing, checked.realPath],
      });
    }
    const report = await this.scanCustomizations();
    const ws = report.workspaces.find((w) => {
      const rec = this.customizationsWorkspaces.get(w.id);
      return rec && normalizePathForCompare(rec.path) === targetKey;
    }) ?? null;
    return { added: !alreadyExists, workspace: ws, report };
  }

  /** P1-1: 按不透明工作区 ID 移除用户手动添加的工作区。 */
  async removeCustomWorkspace(
    workspaceId: string,
  ): Promise<{ removed: boolean; report: CustomizationsScanReport }> {
    await this.ensurePreferencesReady();
    if (this.customizationsWorkspaces.size === 0) {
      await this.scanCustomizations();
    }
    const record = this.customizationsWorkspaces.get(workspaceId);
    if (!record || record.source !== 'custom') {
      const report = await this.scanCustomizations();
      return { removed: false, report };
    }
    const prefs = await this.configStore.readRuntimePreferences();
    const existing = Array.isArray(prefs.customWorkspaces) ? prefs.customWorkspaces : [];
    const targetKey = normalizePathForCompare(record.path);
    const next = existing.filter((p) => normalizePathForCompare(p) !== targetKey);
    const removed = next.length !== existing.length;
    if (removed) {
      await this.configStore.updateRuntimePreferences({ customWorkspaces: next });
    }
    const report = await this.scanCustomizations();
    return { removed, report };
  }

  /** P1-1: 轻量化稀疏安全写回 MCP server 的 disabled / disabledTools 并返回刷新后的体检报告。 */
  async updateMcpServer(options: {
    configId: string;
    serverName: string;
    disabled?: boolean;
    disabledTools?: string[];
  }): Promise<UpdateMcpServerResult & { report: CustomizationsScanReport }> {
    if (this.customizationsWhitelist.size === 0) {
      await this.scanCustomizations();
    }
    const updated = await updateMcpServerConfig({
      stateDir: this.stateDir,
      configId: options.configId,
      serverName: options.serverName,
      disabled: options.disabled,
      disabledTools: options.disabledTools,
      whitelist: this.customizationsWhitelist,
    });
    const report = await this.scanCustomizations();
    return { ...updated, report };
  }

  /** P1-1: 撤回最近一次 MCP 配置修改并刷新体检报告。 */
  async rollbackLastMcpConfig(
    options?: { configId?: string },
  ): Promise<RollbackMcpConfigResult & { report: CustomizationsScanReport }> {
    if (this.customizationsWhitelist.size === 0) {
      await this.scanCustomizations();
    }
    const rolled = await rollbackLastMcpConfigChange({
      stateDir: this.stateDir,
      configId: options?.configId,
      whitelist: this.customizationsWhitelist,
    });
    const report = await this.scanCustomizations();
    return { ...rolled, report };
  }

  /** P1-1: 校验并解析受白名单保护的配置项打开目标（严禁打开任意路径或可执行文件）。 */
  async resolveCustomizationOpenTarget(
    itemId: string,
    mode: 'editor' | 'reveal',
  ): Promise<{ ok: true; realPath: string; displayPath: string } | { ok: false; error: string }> {
    if (this.customizationsWhitelist.size === 0) {
      await this.scanCustomizations();
    }
    return resolveAuthorizedCustomizationOpenTarget(itemId, mode, this.customizationsWhitelist);
  }

  async dashboardSummary() {
    const errors: Record<string, string> = {};
    let accounts: unknown = null;
    let usage: unknown = null;
    try {
      const aggregate = await this.buildDashboardAggregate();
      accounts = aggregate.accounts;
      usage = aggregate.usage;
      if (aggregate.accountsError) errors.accounts = sanitizeErrorMessage(aggregate.accountsError);
      if (aggregate.usageError) errors.usage = sanitizeErrorMessage(aggregate.usageError);
    } catch (error) {
      errors.dashboard = sanitizeErrorMessage(error);
    }
    return {
      accounts,
      usage,
      accountsError: errors.accounts ?? null,
      usageError: errors.usage ?? null,
      remoteSessions: this.collectRemoteSessions(),
      generatedAt: new Date().toISOString(),
    };
  }

  private async buildDashboardAggregate() {
    await this.ensurePreferencesReady();
    const identityOnly = this.getEffectiveProbeIdentityOnly(false);
    const livePromise = this.probeLiveCached(false, { identityOnly }).catch(() => null);
    let accounts: unknown = null;
    let accountsError: unknown = null;
    let usage: unknown = null;
    let usageError: unknown = null;
    try {
      const live = await livePromise;
      const listRes = await this.accountsManager.listAccounts({ liveEmailHint: live?.email ?? null });
      const detectedEmail = live?.email ?? await this.accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null);
      const active = detectedEmail
        ? listRes.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase())
        : listRes.active_account;
      const activeSaved = active ? await this.accountsManager.getAccount(active.id).catch(() => null) : null;
      const liveQuotaForMatched = activeSaved && active && live?.email?.toLowerCase() === active.email?.toLowerCase() ? live.quota : null;
      const nowMs = Date.now();
      const acc = activeSaved
        ? { ...activeSaved, quota: mergeLiveQuotaWithSaved(activeSaved.quota, liveQuotaForMatched, nowMs) }
        : (live?.quota ? { id: 'live', email: live.email, quota: live.quota } : null);
      const remoteSessions = this.collectRemoteSessions();
      const activeRemoteEnvIds = acc?.email
        ? remoteSessions.filter(s => s.state === 'connected' && s.email?.toLowerCase() === acc.email.toLowerCase()).map(s => s.environmentId)
        : [];
      const overview = acc
        ? projectAccountForIpcNormalized(acc as Account, this.accountsManager, {
            nowMs,
            isActive: true,
            activeRemoteEnvIds,
            includeOverviewFields: true,
            formatResetTime,
            revisionWithReadiness: true,
          })
        : null;
      accounts = { active: overview, count: listRes.accounts.length };
      if (overview && typeof overview === 'object') {
        const ovRec = overview as Record<string, unknown>;
        this.updateStatuslineSnapshot(
          this.extractStatuslineQuotaPatch({
            fiveHourRemaining: typeof ovRec.fiveHourRemaining === 'number' ? ovRec.fiveHourRemaining : null,
            weeklyRemaining: typeof ovRec.weeklyRemaining === 'number' ? ovRec.weeklyRemaining : null,
            resetTime: typeof ovRec.reset_time === 'number' ? ovRec.reset_time : null,
          }),
        );
      }
    } catch (error) { accountsError = error; }
    try {
      await this.syncAccountContextToUsage({ forceProbe: false });
      const rawUsage = await this.usageManager.getUsageSummary();
      const projectedToday = projectUsagePeriodSummary(rawUsage, 'today', { includeAllPeriods: true }) as Record<string, unknown>;
      usage = {
        ...projectedToday,
        ...(rawUsage.today ? {} : {}),
      };
      const usagePatch = this.extractStatuslineUsagePatch(projectedToday);
      if (Object.keys(usagePatch).length > 0) {
        this.updateStatuslineSnapshot(usagePatch);
      }
    } catch (error) { usageError = error; }
    return { accounts, usage, accountsError, usageError };
  }

  /** P2-1 + P0-2: 运行 Windows 环境 7 项深度体检（含 HUD DOM 探针）并缓存最近报告。 */
  async runDoctor(options: {
    hudStatus?: Record<string, unknown> | null;
    hudDomProbeHealth?: HudDomProbeHealthReport | null;
  } = {}): Promise<DoctorReport> {
    await this.ensureProxyReady();
    const report = await runEnvironmentDoctor({
      appPath: this.target.appPath,
      profile: this.target.profile,
      stateDir: this.stateDir,
      hudStatus: options.hudStatus ?? null,
      hudDomProbeHealth: options.hudDomProbeHealth ?? null,
    });
    this.lastDoctorReport = report;
    return report;
  }

  /** P2-1 + P0-2: 生成 Zero-PII 脱敏诊断报告文本（优先复用刚体检的报告，否则即时执行体检）。 */
  async buildDoctorReport(options: {
    hudStatus?: Record<string, unknown> | null;
    hudDomProbeHealth?: HudDomProbeHealthReport | null;
    forceRefresh?: boolean;
  } = {}): Promise<{ report: DoctorReport; reportText: string }> {
    const report =
      !options.forceRefresh && this.lastDoctorReport
        ? this.lastDoctorReport
        : await this.runDoctor({
            hudStatus: options.hudStatus,
            hudDomProbeHealth: options.hudDomProbeHealth,
          });
    const reportText = buildSanitizedDoctorReport(report);
    return { report, reportText };
  }

  /** P2-1: 引导式在用户桌面或开始菜单创建独立的 Antigravity (Debug).lnk 快捷方式。 */
  async createDoctorDebugShortcut(target: DebugShortcutTarget) {
    return createDebugShortcut(target, {
      appPath: this.target.appPath,
    });
  }

  /** P2-2: 构建严格 Zero-PII 的配额与用量洞察快照（供本地只读 MCP `get_quota_and_usage_summary` 工具调用）。 */
  private async buildZeroPiiQuotaAndUsageSnapshot(options: {
    range: string;
    insightsPeriod: 'week' | 'month' | '90d' | 'year';
  }): Promise<QuotaAndUsageSnapshotInput> {
    const [acctListRes, historyRes, insights, todayUsageRes] = await Promise.all([
      this.accountList({ forceLive: false }).catch(() => null),
      this.quotaHistory(48).catch(() => ({
        points: [],
        emails: [] as string[],
        burnRates: {} as Record<string, { fiveHour: QuotaBurnRateEstimate | null; weekly: QuotaBurnRateEstimate | null }>,
      })),
      this.insightsReport({ period: options.insightsPeriod }),
      options.range === 'today'
        ? (this.usageSummary({ period: 'today' }).catch(() => null) as Promise<Record<string, any> | null>)
        : Promise.resolve(null),
    ]);

    const accounts = Array.isArray(acctListRes?.accounts)
      ? (acctListRes.accounts as Array<Record<string, unknown>>)
      : [];
    const active =
      accounts.find((a) => a.id === acctListRes?.activeId) ?? accounts[0] ?? null;
    const activeEmail = typeof active?.email === 'string' ? active.email : '';
    const activeBurn = activeEmail ? historyRes.burnRates[activeEmail] : undefined;

    const rawGroups = Array.isArray(active?.quotaGroups)
      ? (active.quotaGroups as Array<Record<string, unknown>>)
      : [];
    const groups = rawGroups.map((g) => ({
      displayName: typeof g.displayName === 'string' ? g.displayName : 'Quota Pool',
      family: typeof g.key === 'string' ? g.key : undefined,
      windows: Array.isArray(g.windows)
        ? (g.windows as Array<Record<string, unknown>>).map((w) => {
            const rem = typeof w.remaining === 'number' && Number.isFinite(w.remaining)
              ? (w.remaining <= 1 ? Math.round(w.remaining * 1000) / 10 : Math.round(w.remaining * 10) / 10)
              : null;
            return {
              period: typeof w.period === 'string' ? w.period : 'window',
              remainingPct: rem,
              resetCountdown: typeof w.resetCountdown === 'string' ? w.resetCountdown : '',
            };
          })
        : [],
    }));

    let todayUsage: QuotaAndUsageSnapshotInput['todayUsage'] = null;
    if (todayUsageRes) {
      const s = (todayUsageRes.summary ?? todayUsageRes.selected?.summary ?? null) as Record<string, unknown> | null;
      if (s) {
        todayUsage = {
          totalTokens: Number(s.totalTokens ?? s.total_tokens ?? 0) || 0,
          requestCount: Number(s.requestCount ?? s.request_count ?? 0) || 0,
          estimatedUsd: Number(s.estimatedUsd ?? s.estimated_usd ?? 0) || 0,
          cacheHitRatePct: Number(s.cacheHitRate ?? 0) || 0,
        };
      }
    }

    return {
      activeConfigured: Boolean(active),
      savedAccountsCount: accounts.length,
      subscriptionTier: typeof active?.subscription_tier === 'string' ? active.subscription_tier : 'UNKNOWN',
      quotaLastUpdated: typeof active?.quota_last_updated === 'number' && active.quota_last_updated > 0
        ? active.quota_last_updated
        : null,
      fiveHourRemainingPct: typeof active?.fiveHourRemaining === 'number' ? active.fiveHourRemaining : null,
      weeklyRemainingPct: typeof active?.weeklyRemaining === 'number' ? active.weeklyRemaining : null,
      resetCountdown: typeof active?.resetCountdown === 'string' ? active.resetCountdown : '',
      groups,
      burnRate: {
        fiveHour: activeBurn?.fiveHour ?? null,
        weekly: activeBurn?.weekly ?? null,
      },
      ...(todayUsage ? { todayUsage } : {}),
      insights,
    };
  }

  /** 确保本地只读 MCP 随机高熵 Token 已初始化并通过 DPAPI 落盘保护（绝不打印日志）。 */
  private async ensureLocalMcpToken(): Promise<string> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    if (this.cachedLocalMcpTokenPlain && this.cachedLocalMcpTokenPlain.length >= 16) {
      return this.cachedLocalMcpTokenPlain;
    }
    const prefs = await this.configStore.readRuntimePreferences();
    if (typeof prefs.localMcpToken === 'string' && prefs.localMcpToken.trim()) {
      try {
        const decrypted = await unprotectLocalMcpTokenFromStorage(prefs.localMcpToken.trim(), {
          protector: this.credentialProtector,
        });
        if (decrypted.length >= 16) {
          this.cachedLocalMcpTokenPlain = decrypted;
          return decrypted;
        }
      } catch {
        /* 无法解封时自动重新生成高熵令牌 */
      }
    }
    const fresh = generateLocalMcpToken();
    const protectedToken = await protectLocalMcpTokenForStorage(fresh, {
      protector: this.credentialProtector,
    });
    await this.configStore.updateRuntimePreferences({ localMcpToken: protectedToken });
    this.cachedLocalMcpTokenPlain = fresh;
    return fresh;
  }

  /** 应用冷启动时若用户曾显式启用本地 MCP，则按持久化端口自动恢复监听（默认严格关闭）。 */
  async syncLocalMcpOnStartup(): Promise<LocalMcpServerStatus> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const prefs = await this.configStore.readRuntimePreferences();
    this.cachedLocalMcpEnabled = prefs.localMcpEnabled === true;
    this.cachedLocalMcpPort = typeof prefs.localMcpPort === 'number'
      ? prefs.localMcpPort
      : DEFAULT_LOCAL_MCP_PORT;
    if (this.cachedLocalMcpEnabled && !this.localMcpServer.isRunning) {
      try {
        const token = await this.ensureLocalMcpToken();
        await this.localMcpServer.start({ port: this.cachedLocalMcpPort, token });
      } catch {
        // 端口被占用时不阻断主应用启动，状态面板会展示错误信息
      }
    }
    return this.getLocalMcpStatus();
  }

  private async buildLocalMcpWorkspaceSummaries(
    rawPaths: readonly string[],
  ): Promise<LocalMcpAllowedWorkspaceSummary[]> {
    const nextRegistry = new Map<string, string>();
    const summaries: LocalMcpAllowedWorkspaceSummary[] = [];
    for (const dirPath of rawPaths) {
      const id = makeOpaqueId('mcpws', normalizePathForCompare(dirPath));
      if (nextRegistry.has(id)) continue;
      nextRegistry.set(id, dirPath);
      const st = await lstat(dirPath).catch(() => null);
      summaries.push({
        id,
        label: basename(dirPath) || dirPath,
        exists: Boolean(st && !st.isSymbolicLink() && st.isDirectory()),
      });
    }
    this.localMcpWorkspaceRegistry = nextRegistry;
    return summaries;
  }

  /** P2-2 + P2-1: 读取本地只读 MCP 服务状态（仅返回脱敏 Token 掩码与不透明工作区摘要，绝不暴露明文 Token 或本机绝对路径）。 */
  async getLocalMcpStatus(): Promise<LocalMcpServerStatus> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const prefs = await this.configStore.readRuntimePreferences();
    this.cachedLocalMcpEnabled = prefs.localMcpEnabled === true;
    this.cachedLocalMcpPort = typeof prefs.localMcpPort === 'number'
      ? prefs.localMcpPort
      : DEFAULT_LOCAL_MCP_PORT;
    this.cachedLocalMcpContextSaverEnabled = prefs.localMcpContextSaverEnabled === true;
    this.cachedLocalMcpAllowedWorkspaces = Array.isArray(prefs.localMcpAllowedWorkspaces)
      ? [...prefs.localMcpAllowedWorkspaces]
      : [];

    const activePort = this.localMcpServer.isRunning ? this.localMcpServer.port : this.cachedLocalMcpPort;
    const [globalCheck, workspaceSummaries] = await Promise.all([
      inspectGlobalMcpConfigInstallation({ geminiDir: this.geminiDir }).catch(() => ({
        installed: false,
        displayPath: '~/.gemini/config/mcp_config.json',
        configuredUrl: null,
      })),
      this.buildLocalMcpWorkspaceSummaries(this.cachedLocalMcpAllowedWorkspaces),
    ]);

    return {
      enabled: this.cachedLocalMcpEnabled,
      running: this.localMcpServer.isRunning,
      host: LOCAL_MCP_BIND_HOST,
      port: activePort,
      endpoint: `http://${LOCAL_MCP_BIND_HOST}:${activePort}/mcp`,
      tokenConfigured: Boolean(this.cachedLocalMcpTokenPlain),
      tokenMasked: maskLocalMcpToken(this.cachedLocalMcpTokenPlain),
      globalInstalled: globalCheck.installed,
      globalConfigDisplayPath: globalCheck.displayPath,
      tools: this.cachedLocalMcpContextSaverEnabled
        ? [...LOCAL_MCP_READONLY_TOOL_NAMES, ...CONTEXT_SAVER_TOOL_NAMES]
        : LOCAL_MCP_READONLY_TOOL_NAMES,
      contextSaverEnabled: this.cachedLocalMcpContextSaverEnabled,
      contextSaverAllowedWorkspaces: workspaceSummaries,
      contextSaverTools: CONTEXT_SAVER_TOOL_NAMES,
      lastError: this.localMcpServer.error,
    };
  }

  /** P2-1: 启停省额只读 MCP 工具集（严格默认关闭；变更对运行中的本地 MCP Server 即时生效）。 */
  async setLocalMcpContextSaverEnabled(enabled: boolean): Promise<LocalMcpServerStatus> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const nextEnabled = enabled === true;
    this.cachedLocalMcpContextSaverEnabled = nextEnabled;
    await this.configStore.updateRuntimePreferences({
      localMcpContextSaverEnabled: nextEnabled,
    });
    return this.getLocalMcpStatus();
  }

  /** P2-1: 通过主进程系统目录选择器添加省额只读 MCP 受控工作区白名单（拒绝 UNC、相对路径、磁盘根与不存在目录）。 */
  async addLocalMcpAllowedWorkspace(
    directoryPath: string,
  ): Promise<{ added: boolean; workspace: LocalMcpAllowedWorkspaceSummary | null; status: LocalMcpServerStatus }> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const checked = await validateWorkspaceDirectory(directoryPath);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    if (parse(checked.realPath).root === checked.realPath) {
      throw new Error('拒绝将磁盘根目录加入省额只读 MCP 白名单，请选择具体项目目录');
    }
    const prefs = await this.configStore.readRuntimePreferences();
    const existing = Array.isArray(prefs.localMcpAllowedWorkspaces) ? prefs.localMcpAllowedWorkspaces : [];
    const targetKey = normalizePathForCompare(checked.realPath);
    const alreadyExists = existing.some((p) => normalizePathForCompare(p) === targetKey);
    const next = alreadyExists ? existing : [...existing, checked.realPath];
    if (!alreadyExists) {
      await this.configStore.updateRuntimePreferences({
        localMcpAllowedWorkspaces: next,
      });
    }
    this.cachedLocalMcpAllowedWorkspaces = [...next];
    const status = await this.getLocalMcpStatus();
    const targetId = makeOpaqueId('mcpws', targetKey);
    const workspace = status.contextSaverAllowedWorkspaces?.find((w) => w.id === targetId) ?? null;
    return { added: !alreadyExists, workspace, status };
  }

  /** P2-1: 按不透明工作区 ID 移除省额只读 MCP 受控工作区白名单条目。 */
  async removeLocalMcpAllowedWorkspace(
    workspaceId: string,
  ): Promise<{ removed: boolean; status: LocalMcpServerStatus }> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const cleanId = String(workspaceId ?? '').trim();
    if (!cleanId) {
      throw new Error('缺少工作区标识');
    }
    const prefs = await this.configStore.readRuntimePreferences();
    const existing = Array.isArray(prefs.localMcpAllowedWorkspaces) ? prefs.localMcpAllowedWorkspaces : [];
    if (this.localMcpWorkspaceRegistry.size === 0 && existing.length > 0) {
      await this.buildLocalMcpWorkspaceSummaries(existing);
    }
    const targetPath = this.localMcpWorkspaceRegistry.get(cleanId);
    if (!targetPath) {
      return { removed: false, status: await this.getLocalMcpStatus() };
    }
    const targetKey = normalizePathForCompare(targetPath);
    const next = existing.filter((p) => normalizePathForCompare(p) !== targetKey);
    const removed = next.length !== existing.length;
    if (removed) {
      await this.configStore.updateRuntimePreferences({
        localMcpAllowedWorkspaces: next,
      });
    }
    this.cachedLocalMcpAllowedWorkspaces = [...next];
    return { removed, status: await this.getLocalMcpStatus() };
  }

  /** P2-2: 启停本地只读 MCP Server 或更新监听端口（严格仅绑定 127.0.0.1）。 */
  async setLocalMcpEnabled(enabled: boolean, portInput?: number): Promise<LocalMcpServerStatus> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const targetPort = portInput !== undefined
      ? validateLocalMcpPort(portInput)
      : this.cachedLocalMcpPort;

    if (!enabled) {
      await this.localMcpServer.stop();
      this.cachedLocalMcpEnabled = false;
      this.cachedLocalMcpPort = targetPort;
      await this.configStore.updateRuntimePreferences({
        localMcpEnabled: false,
        localMcpPort: targetPort,
      });
      return this.getLocalMcpStatus();
    }

    const token = await this.ensureLocalMcpToken();
    const prevPort = this.cachedLocalMcpPort;
    const wasRunning = this.localMcpServer.isRunning;
    try {
      await this.localMcpServer.start({ port: targetPort, token });
    } catch (err) {
      if (wasRunning && prevPort !== targetPort) {
        await this.localMcpServer.start({ port: prevPort, token }).catch(() => {});
      } else if (!wasRunning) {
        await this.configStore.updateRuntimePreferences({ localMcpEnabled: false }).catch(() => {});
      }
      throw err;
    }

    this.cachedLocalMcpEnabled = true;
    this.cachedLocalMcpPort = targetPort;
    await this.configStore.updateRuntimePreferences({
      localMcpEnabled: true,
      localMcpPort: targetPort,
    });
    return this.getLocalMcpStatus();
  }

  /** P2-2: 轮换随机高熵 Bearer Token（DPAPI 加密落盘并即时生效，绝不跨 IPC 暴露明文）。 */
  async rotateLocalMcpToken(): Promise<{ rotated: true; status: LocalMcpServerStatus }> {
    await this.ensurePreferencesReady();
    await this.localMcpInitPromise;
    const fresh = generateLocalMcpToken();
    const protectedToken = await protectLocalMcpTokenForStorage(fresh, {
      protector: this.credentialProtector,
    });
    await this.configStore.updateRuntimePreferences({ localMcpToken: protectedToken });
    this.cachedLocalMcpTokenPlain = fresh;
    if (this.localMcpServer.isRunning) {
      this.localMcpServer.setToken(fresh);
    }
    return { rotated: true, status: await this.getLocalMcpStatus() };
  }

  /** P2-2: 生成供主进程直接写入剪贴板的 MCP 客户端配置片段（明文 Token 不回传渲染进程）。 */
  async buildLocalMcpSnippetForClipboard(): Promise<{
    snippet: string;
    maskedSnippet: string;
    endpoint: string;
  }> {
    const token = await this.ensureLocalMcpToken();
    const port = this.localMcpServer.isRunning ? this.localMcpServer.port : this.cachedLocalMcpPort;
    return {
      snippet: buildMcpClientConfigSnippet({ port, token }),
      maskedSnippet: buildMaskedMcpClientConfigSnippet({ port, token }),
      endpoint: `http://${LOCAL_MCP_BIND_HOST}:${port}/mcp`,
    };
  }

  /** P2-2: 一键稀疏写入全局 mcp_config.json（保留全部其他 MCP 服务与未知字段，先写可撤回备份）。 */
  async installLocalMcpToGlobalConfig(): Promise<{
    installed: true;
    displayPath: string;
    snapshotId: string;
    status: LocalMcpServerStatus;
  }> {
    const token = await this.ensureLocalMcpToken();
    const port = this.localMcpServer.isRunning ? this.localMcpServer.port : this.cachedLocalMcpPort;
    const res = await installToGlobalMcpConfig({
      geminiDir: this.geminiDir,
      stateDir: this.stateDir,
      port,
      token,
    });
    return {
      installed: true,
      displayPath: res.displayPath,
      snapshotId: res.snapshotId,
      status: await this.getLocalMcpStatus(),
    };
  }

  /** P2-2: 一键从全局 mcp_config.json 稀疏移除 antigravity-box-readonly 条目。 */
  async removeLocalMcpFromGlobalConfig(): Promise<{
    removed: boolean;
    existed: boolean;
    displayPath: string;
    snapshotId: string | null;
    status: LocalMcpServerStatus;
  }> {
    const res = await removeFromGlobalMcpConfig({
      geminiDir: this.geminiDir,
      stateDir: this.stateDir,
    });
    return {
      removed: res.removed,
      existed: res.existed,
      displayPath: res.displayPath,
      snapshotId: res.snapshotId,
      status: await this.getLocalMcpStatus(),
    };
  }

  /** 应用退出前优雅关闭长驻账本、本地只读 MCP 服务、常驻 PowerShell Worker 与 OAuth 登录回调。 */
  async shutdown(): Promise<void> {
    await this.localMcpServer.stop().catch(() => {});
    this.conversationSearchIndex.close();
    await this.oauthLogin.close().catch(() => {});
    await this.usageManager.shutdown(3000).catch(() => {});
    await disposeResidentPsWorker(1500).catch(() => {});
  }
}
