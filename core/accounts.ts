/**
 * 账号池管理器（AccountsManager）兼容出口。
 *
 * 原 `core/accounts.ts` 单体文件 2332 行，单一巨石类 `AccountsManager` 承载约 57 个方法与全部
 * 23 个实例字段。按 gravitybox 的 mixin 拆分模式重构：
 *
 * - `core/accounts/manager-state.ts` — 全部字段 + 构造函数（`AccountsManagerStateBase` 基类）
 * - `core/accounts/manager-lifecycle.ts` — 观测钩子/互斥锁/运行时缓存失效/目标探测
 * - `core/accounts/manager-index.ts` — 账号索引文件加载/对账/重建/墓碑清理
 * - `core/accounts/manager-crud.ts` — 单账号读写/导入导出/添加删除重排序/当前账号切换
 * - `core/accounts/manager-policy.ts` — 自动切号策略配置/评分/最佳账号选择
 * - `core/accounts/manager-session.ts` — language_server 实时探测与会话 Token 抢救同步
 * - `core/accounts/manager-quota-refresh.ts` — 单账号配额刷新（三级端点容灾）与批量刷新
 * - `core/accounts/manager-listing.ts` — 当前登录邮箱探测与账号列表投影
 *
 * 各 mixin 模块方法以 `export function name(this: AccountsManager, ...)` 独立函数导出
 * （方法体逐字节从原文件迁移，未做任何逻辑改写），通过 TypeScript 官方文档记载的
 * "class + 同名 interface 声明合并" 模式合并进 `AccountsManager` 的公开类型，
 * 再用 `Object.assign(prototype, ...)` 挂到原型链完成运行时组装。
 *
 * 例外：`getAccountQuotaOverview`/`getConfiguredQuotaRefreshMinutes`/`getConfiguredQuotaStaleSeconds`/
 * `loadIndex`/`getAccount`/`refreshQuota`/`probeLiveLanguageServer`/`syncRemoteObservedQuota` 在
 * `background-schedulers.ts`/`remote-env-coordinator.ts` 中通过 `Pick<AccountsManager, ...>`
 * 结构化子集类型做依赖注入；`parseExplicitExpiryTimestamp` 是 `static` 方法，原委托调用同名的
 * 模块级导入函数且在 `upsertAccount` 内以 `AccountsManager.parseExplicitExpiryTimestamp(...)`
 * 静态方式调用。这些方法给 mixin 方法加显式 `this` 参数或提取为顶层函数都会破坏既有调用点，
 * 因此保留在本类定义体内作为原生方法，不做 mixin 抽取。
 *
 * `AutoRefreshCancelledError` 内部错误类同样保留在本文件（被 classbody 的 `refreshQuota` 与
 * mixin 模块 `manager-quota-refresh.ts` 的 `refreshAllQuotas` 共同使用，导出后二者都能访问）。
 *
 * 保持所有外部导入路径（`./accounts.js` / `../core/accounts.js`）与导出符号 100% 不变。
 */

import { applicationTarget, type ApplicationTarget } from './application-target.js';
import { bt } from './i18n.js';
import { resolveOutboundFetch } from './proxy.js';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { atomicJson, commitAccountAndIndex, recoverAccountCommit, commitFileSet, recoverFileSet, sanitizeError } from './files.js';
import { ReentrantMutex } from './mutex.js';
import {
  buildNoCandidatesReason,
  buildStandbyRecommendationReason,
  compareStandbyCandidateScores,
  computeStandbyCooldownEstimate,
  findSoonestCoolingStandby,
  scoreStandbyCandidate,
  validateAccountPolicy,
  type SoonestCoolingCandidate,
  type StandbyRecommendationScore,
} from './account-policy.js';
import { withProcessLease } from './process-lock.js';
import {
  ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS,
  ANTIGRAVITY_VSCDB_KEYS,
  decodeUserStatusEmail,
} from './upstream/state-vscdb-schema.js';
import {
  MockKeychainAdapter,
  SystemKeychainAdapter,
  WindowsCredentialManagerAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  encodeKeychainOauthPayload,
  syncAccountToKeychain,
  type KeychainAdapter,
  type KeychainPayloadEncoding,
} from './account-keychain.js';
import {
  defaultGravityBoxStateDir,
  pathsEqual,
  unlinkWithRetry,
} from './platform/index.js';
import {
  parseExplicitExpiryTimestamp,
  readLocalSessionCredentialsFromHost,
} from './account-session-reader.js';
import {
  importAccountsFromJsonWithHost,
  importAccountsFromLocalScanWithHost,
  exportAccountsBackupWithHost,
  type AccountBackupHost,
  type LocalAccountScanImportResult,
} from './account-backup.js';
import {
  CloudQuotaAuthorityError,
  clearLiveEndpointCache,
  cloudOriginFromCommand,
  cloudProviderContextFromCommand,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  localRpcFetch,
  mergeSubscriptionTier,
  probeLiveLanguageServerOnce,
  readAntigravityStateDb,
  validCachedCloudProviderContext,
  type CloudProviderContext,
} from './account-probe.js';
import {
  applyFamilyWindows,
  familyWindowsFromGroups,
  mergeGroupsWithPrevious,
  mergeModelsWithPrevious,
  normalizeStoredGroups,
  resolveQuotaStaleSeconds,
} from './quota.js';
import {
  CodedAccountError,
  MISSING_OAUTH_CLIENT_PATTERN,
  accountCredentialReadiness,
  accountErrorCode,
  buildAccountQuotaOverview,
  cleanAndLocalizeRefreshError,
  computeAccountRemaining,
  computeAccountRevision,
  computeStandbyRefreshStatus,
  endpointHost,
  endpointPriority,
  evaluateStandbyCandidate,
  familyLabel,
  formatResetCountdown,
  fuseQuotaData,
  generateDeviceProfile,
  groupToQuotaGroup,
  hasExpiredQuotaWindow,
  localizeStoredQuotaError,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
  pickNextReset,
  projectAccountForIpc,
  quotaSnapshotForRevision,
  refreshResetDescription,
  resolveEffectiveMonitoredModel,
  sanitizeJsonString,
  subscriptionTierRank,
  type Account,
  type AccountErrorCode,
  type AccountIndex,
  type AccountSummary,
  type AutoSwitchConfig,
  type AutoSwitchStrategy,
  type DeviceProfile,
  type LiveLanguageServerStatus,
  type ModelQuota,
  type QuotaBucket,
  type QuotaData,
  type QuotaGroup,
  type QuotaOverview,
  type QuotaOverviewWindowStatus,
  type QuotaRefreshState,
  type StandbyCandidateEvaluation,
  type StandbyRefreshMode,
  type StandbyRefreshStatus,
  type TokenData,
} from './account-quota.js';
import {
  getGoogleClientId,
  getGoogleClientSecret,
} from './account-cloud.js';

export {
  MockKeychainAdapter,
  SystemKeychainAdapter,
  WindowsCredentialManagerAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  encodeKeychainOauthPayload,
  syncAccountToKeychain,
  type KeychainAdapter,
  type KeychainPayloadEncoding,
  CloudQuotaAuthorityError,
  cloudOriginFromCommand,
  cloudProviderContextFromCommand,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  localRpcFetch,
  mergeSubscriptionTier,
  validCachedCloudProviderContext,
  type CloudProviderContext,
  accountCredentialReadiness,
  accountErrorCode,
  cleanAndLocalizeRefreshError,
  CodedAccountError,
  computeAccountRevision,
  computeStandbyRefreshStatus,
  endpointHost,
  endpointPriority,
  evaluateStandbyCandidate,
  familyLabel,
  formatResetCountdown,
  generateDeviceProfile,
  localizeStoredQuotaError,
  type AccountErrorCode,
  groupToQuotaGroup,
  hasExpiredQuotaWindow,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
  pickNextReset,
  projectAccountForIpc,
  quotaSnapshotForRevision,
  refreshResetDescription,
  resolveEffectiveMonitoredModel,
  resolveQuotaStaleSeconds,
  sanitizeJsonString,
  type Account,
  type AccountIndex,
  type AccountSummary,
  type AutoSwitchConfig,
  type AutoSwitchStrategy,
  type DeviceProfile,
  type LiveLanguageServerStatus,
  type ModelQuota,
  type QuotaBucket,
  type QuotaData,
  type QuotaGroup,
  type QuotaOverview,
  type QuotaOverviewWindowStatus,
  type QuotaRefreshState,
  type StandbyCandidateEvaluation,
  type StandbyRefreshMode,
  type StandbyRefreshStatus,
  type TokenData,
  getGoogleClientId,
  getGoogleClientSecret,
};
import { AccountsManagerStateBase } from './accounts/manager-state.js';
import {
  setOnLiveQuotaObserved,
  emitLiveQuotaObserved,
  withWriteLock,
  runExclusive,
  invalidateRuntimeCaches,
  readConfiguredQuotaRefreshSettings,
  setTarget,
  getTarget,
} from './accounts/manager-lifecycle.js';
import {
  loadTombstones,
  clearTombstones,
  init,
  reconcileIndex,
  saveIndex,
  rebuildIndex,
} from './accounts/manager-index.js';
import {
  peekAccountEntry,
  saveAccount,
  updateAccount,
  renameAccount,
  upsertAccount,
  createBackupHost,
  importAccountsFromJson,
  importAccountsFromLocalScan,
  importAccountsFromCockpit,
  exportAccountsBackup,
  addAccountWithRefreshToken,
  addAccountFromOAuth,
  deleteAccount,
  purgeLegacyRemovedSnapshots,
  reorderAccounts,
  setCurrentAccount,
} from './accounts/manager-crud.js';
import {
  fuseQuota,
  getAutoSwitchConfig,
  resolveValidatedPolicyConfig,
  setAutoSwitchConfig,
  recordAutoSwitchChoice,
  getAccountRemaining,
  subscriptionTierRankMethodImpl,
  selectBestAccount,
} from './accounts/manager-policy.js';
import {
  readLocalSessionCredentials,
  harvestActiveSessionTokenIfMatched,
  harvestTokenForAccountId,
  saveCurrentAccount,
} from './accounts/manager-session.js';
import {
  saveRefreshedAccount,
  refreshQuotaFromProvider,
  refreshAllQuotas,
} from './accounts/manager-quota-refresh.js';
import {
  detectCurrentAntigravityEmail,
  listAccounts,
} from './accounts/manager-listing.js';

export interface LiveQuotaObservedEvent {
  accountId?: string | null;
  accountEmail?: string | null;
  subscriptionTier?: string | null;
  environmentKind: 'local' | 'ssh';
  environmentId?: string | null;
  quota: QuotaData;
  nowMs?: number;
}

export class AutoRefreshCancelledError extends Error {
  constructor() {
    super('auto refresh cancelled');
    this.name = 'AutoRefreshCancelledError';
  }
}

export class AccountsManager extends AccountsManagerStateBase {

  public getConfiguredQuotaRefreshMinutes(): number {
    return this.readConfiguredQuotaRefreshSettings().refreshMinutes;
  }


  public getConfiguredQuotaStaleSeconds(): number {
    return this.readConfiguredQuotaRefreshSettings().staleSeconds;
  }


  async loadIndex(): Promise<AccountIndex> {
    await this.init();
    let hasCommitJournal = false;
    try {
      await lstat(`${this.indexPath}.commit.json`);
      hasCommitJournal = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (hasCommitJournal) {
      await this.withWriteLock(() => recoverAccountCommit(this.indexPath));
    }
    try {
      const st = await lstat(this.indexPath);
      if (this.indexCache && this.indexCache.mtimeMs === st.mtimeMs && this.indexCache.size === st.size) {
        return structuredClone(this.indexCache.index);
      }
      const raw = await readFile(this.indexPath);
      const sanitized = sanitizeJsonString(raw);
      if (sanitized.trim()) {
        const parsed = JSON.parse(sanitized);
        if (parsed && Array.isArray(parsed.accounts)) {
          const cleanAccounts = parsed.accounts.map((acc: AccountSummary) => ({
            ...acc,
            quota_refresh_error: acc.quota_refresh_error && /双周期|dual window/i.test(acc.quota_refresh_error) ? null : acc.quota_refresh_error,
            quota: acc.quota ? {
              ...acc.quota,
              subscription_tier: acc.quota.subscription_tier,
            } : acc.quota,
          }));
          const result: AccountIndex = {
            version: '2.0',
            accounts: cleanAccounts,
            current_account_id: parsed.current_account_id ?? null,
            current_target_ide: parsed.current_target_ide ?? null,
            current_ide_account_id: parsed.current_ide_account_id ?? null,
            current_vscode_account_id: parsed.current_vscode_account_id ?? null,
          };
          this.indexCache = { mtimeMs: st.mtimeMs, size: st.size, index: structuredClone(result) };
          return result;
        }
      }
    } catch {
      // Index missing or corrupted, attempt recovery
    }

    return await this.rebuildIndex();
  }


  async getAccount(id: string): Promise<Account | null> {
    const entry = await this.peekAccountEntry(id);
    if (!entry) return null;
    const clone = structuredClone(entry.account);
    this.accountFileDigests.set(clone, entry.digest);
    return clone;
  }


  /**
   * 从在线 SSH 会话只读探测结果安全回写本机已保存账号的配额展示快照与订阅等级：
   * 绝不触碰 token、备注、排序等字段；仅当远端配额模型非空且时间更新鲜（或存在陈旧报错需清除）时落盘。
   */
  async syncRemoteObservedQuota(
    accountId: string,
    remoteQuota: QuotaData | null | undefined,
    tier?: string | null,
    options?: { environmentId?: string | null },
  ): Promise<Account | null> {
    const id = String(accountId || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !remoteQuota || !Array.isArray(remoteQuota.models) || remoteQuota.models.length === 0) {
      return null;
    }
    await this.init();
    return this.withWriteLock(async () => {
      const diskAccount = await this.getAccount(id);
      if (!diskAccount) return null;
      const diskStamp = Number(diskAccount.quota?.last_updated ?? 0);
      const remoteStamp = Number(remoteQuota.last_updated ?? 0);
      const remoteProjectId = typeof remoteQuota.refresh_state?.projectId === 'string' ? remoteQuota.refresh_state.projectId.trim() : '';
      const diskProjectId = typeof diskAccount.token?.project_id === 'string' ? diskAccount.token.project_id.trim() : '';
      if (remoteProjectId && diskProjectId && remoteProjectId !== diskProjectId) {
        return diskAccount;
      }
      const hasDiskQuota = Boolean(
        diskAccount.quota && Array.isArray(diskAccount.quota.models) && diskAccount.quota.models.length > 0
      );
      if (hasDiskQuota && diskStamp > 0 && (!Number.isFinite(remoteStamp) || remoteStamp <= 0 || remoteStamp < diskStamp)) {
        return diskAccount;
      }
      const hasErrorToClear = Boolean(diskAccount.quota_refresh_error || diskAccount.quota_refresh_error_code);
      if (hasDiskQuota && remoteStamp > 0 && remoteStamp === diskStamp && !hasErrorToClear) {
        return diskAccount;
      }

      const oldQuota = diskAccount.quota;
      const remoteSummaryFailed = remoteQuota.refresh_state?.complete === false || (remoteQuota.quota_groups?.length ?? 0) === 0;
      const nextTier = mergeSubscriptionTier(
        typeof tier === 'string' && tier.trim() ? tier.trim() : remoteQuota.subscription_tier,
        oldQuota?.subscription_tier,
        { allowFreeDowngrade: !remoteSummaryFailed }
      );
      const nowMs = Date.now();
      const staleSeconds = this.getConfiguredQuotaStaleSeconds();
      const freshGroups = normalizeStoredGroups(remoteQuota.quota_groups, remoteQuota.last_updated, 'live');
      const prevGroups = normalizeStoredGroups(oldQuota?.quota_groups, oldQuota?.last_updated ?? remoteQuota.last_updated);
      const { groups, staleGroups } = mergeGroupsWithPrevious(freshGroups, prevGroups, nowMs);
      const { models, carriedCount } = mergeModelsWithPrevious(
        remoteQuota.models.map(model => normalizedModelFromStored(model, 'live')),
        (oldQuota?.models ?? []).map(model => normalizedModelFromStored(model))
      );
      const missingWindows = groups.flatMap(group =>
        group.buckets.filter(bucket => bucket.stale).map(bucket => ({ family: group.family, window: bucket.window }))
      );
      const baseRefreshState = remoteQuota.refresh_state ?? this.getAccountQuotaOverview({ quota: remoteQuota }).refreshState;
      const completeNow = Boolean(
        baseRefreshState.complete !== false &&
        staleGroups.length === 0 &&
        groups.length > 0 &&
        missingWindows.length === 0
      );
      const obsValues = [
        ...groups.map(g => g.observed_at),
        ...staleGroups.map(sg => sg.observed_at),
      ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      const effectiveLastUpdated =
        staleGroups.length > 0 && obsValues.length > 0
          ? Math.floor(Math.min(...obsValues))
          : freshGroups.length === 0 && typeof oldQuota?.last_updated === 'number' && oldQuota.last_updated > 0
            ? oldQuota.last_updated
            : remoteQuota.last_updated;
      const mergedQuota: QuotaData = {
        ...remoteQuota,
        last_updated: effectiveLastUpdated,
        ...(nextTier ? { subscription_tier: nextTier } : {}),
        models: applyFamilyWindows(models, familyWindowsFromGroups(groups, nowMs, staleSeconds)).map(modelQuotaFromNormalized),
        quota_groups: groups.map(groupToQuotaGroup),
        ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
        refresh_state: {
          ...baseRefreshState,
          complete: completeNow,
          missingWindows,
          carriedGroups: staleGroups.length,
          carriedModels: carriedCount,
        },
      };
      const toSave: Account = {
        ...diskAccount,
        quota: mergedQuota,
        quota_refresh_error: completeNow ? null : (diskAccount.quota_refresh_error ?? null),
        quota_refresh_error_code: completeNow ? null : (diskAccount.quota_refresh_error_code ?? null),
      };
      const accountPath = join(this.accountsDir, `${id}.json`);
      const index = await this.loadIndex();
      const summary: AccountSummary = {
        id: toSave.id,
        email: toSave.email,
        name: toSave.name,
        disabled: toSave.disabled,
        disabled_reason: toSave.disabled_reason,
        disabled_at: toSave.disabled_at,
        protected_models: toSave.protected_models ?? [],
        created_at: toSave.created_at,
        last_used: toSave.last_used,
        custom_label: toSave.custom_label,
        quota: toSave.quota,
        quota_refresh_error: toSave.quota_refresh_error,
        quota_refresh_error_code: toSave.quota_refresh_error_code,
        revision: computeAccountRevision(toSave),
        quota_last_updated: toSave.quota?.last_updated ?? 0,
      };
      const existingIdx = index.accounts.findIndex(a => a.id === id);
      if (existingIdx >= 0) {
        index.accounts[existingIdx] = summary;
      } else {
        index.accounts.unshift(summary);
      }
      await commitAccountAndIndex(accountPath, toSave, this.indexPath, index);
      this.indexCache = null;
      this.accountCache.delete(id);
      const nextDigest = createHash('sha256').update(await readFile(accountPath)).digest('hex');
      this.accountFileDigests.set(toSave, nextDigest);
      this.emitLiveQuotaObserved({
        accountId: toSave.id,
        accountEmail: toSave.email,
        subscriptionTier: toSave.quota?.subscription_tier ?? nextTier ?? null,
        environmentKind: 'ssh',
        environmentId: options?.environmentId ?? 'ssh',
        quota: mergedQuota,
        nowMs,
      });
      return toSave;
    });
  }


  static parseExplicitExpiryTimestamp(rawExpiryTs: unknown, rawExpiryIso: unknown): number | undefined {
    return parseExplicitExpiryTimestamp(rawExpiryTs, rawExpiryIso);
  }


  /**
   * 探测运行中的 Antigravity language_server 本地 RPC 端口与 CSRF Token (双接口免密联动)
   */
  async probeLiveLanguageServer(fetchImpl: typeof fetch = globalThis.fetch, options: { forceRefresh?: boolean; identityOnly?: boolean } = {}): Promise<LiveLanguageServerStatus | null> {
    if (process.env.GRAVITYBOX_PROBE_LS === 'false') return null;
    const now = Date.now();
    const forceRefresh = options.forceRefresh === true;
    const identityOnly = !forceRefresh && options.identityOnly === true;
    if (fetchImpl === globalThis.fetch && !forceRefresh) {
      if (this.liveProbeCache && now < this.liveProbeCache.expiresAt) {
        return this.liveProbeCache.status;
      }
      if (identityOnly && this.identityProbeCache && now < this.identityProbeCache.expiresAt) {
        return this.identityProbeCache.status;
      }
    }
    if (fetchImpl === globalThis.fetch) {
      const activeFlight = forceRefresh
        ? this.inFlightForceProbe
        : identityOnly
          ? (this.inFlightForceProbe ?? this.inFlightProbe ?? this.inFlightIdentityProbe)
          : (this.inFlightForceProbe ?? this.inFlightProbe);
      if (activeFlight) return await activeFlight;
    }

    const doProbe = () => (this.probeLiveOnceOverride ?? probeLiveLanguageServerOnce)(this.target, fetchImpl, { ...options, identityOnly }, {
      modelQuotaFromNormalized,
      groupToQuotaGroup,
    });

    if (fetchImpl !== globalThis.fetch) {
      return await doProbe();
    }

    const startEpoch = this.runtimeCacheEpoch;
    const startGen = ++this.liveProbeGeneration;
    const probePromise = doProbe();
    if (forceRefresh) this.inFlightForceProbe = probePromise;
    else if (identityOnly) this.inFlightIdentityProbe = probePromise;
    else this.inFlightProbe = probePromise;
    try {
      const res = await probePromise;
      if (this.runtimeCacheEpoch === startEpoch && (forceRefresh || startGen === this.liveProbeGeneration)) {
        const entry = res !== null ? { status: res, expiresAt: Date.now() + 30_000 } : null;
        if (identityOnly) {
          this.identityProbeCache = entry;
        } else {
          this.liveProbeCache = entry;
          this.identityProbeCache = entry;
          if (res?.quota && (res.quota.models?.length || res.quota.quota_groups?.length)) {
            this.emitLiveQuotaObserved({
              accountEmail: res.email ?? null,
              subscriptionTier: res.quota.subscription_tier ?? null,
              environmentKind: 'local',
              environmentId: 'local',
              quota: res.quota,
            });
          }
        }
      }
      return res;
    } finally {
      if (forceRefresh) {
        if (this.inFlightForceProbe === probePromise) this.inFlightForceProbe = null;
      } else if (identityOnly) {
        if (this.inFlightIdentityProbe === probePromise) this.inFlightIdentityProbe = null;
      } else if (this.inFlightProbe === probePromise) {
        this.inFlightProbe = null;
      }
    }
  }


  /**
   * 获取账号额度综合概览（包含 3 分组 5 桶详细百分比、相对倒计时、套餐与 13 模型明细）
   */
  getAccountQuotaOverview(
    account: Account | AccountSummary | { quota?: QuotaData | null },
    options?: { nowMs?: number; staleAfterSeconds?: number },
  ): QuotaOverview {
    return buildAccountQuotaOverview(account, {
      ...options,
      staleAfterSeconds: options?.staleAfterSeconds ?? this.getConfiguredQuotaStaleSeconds(),
    });
  }


  async refreshQuota(
    id?: string,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    options?: { signal?: AbortSignal; shouldContinue?: () => boolean }
  ): Promise<Account> {
    const checkContinue = () => {
      if (options?.shouldContinue && !options.shouldContinue()) {
        throw new AutoRefreshCancelledError();
      }
    };
    options?.signal?.throwIfAborted();
    checkContinue();
    const index = await this.loadIndex();
    options?.signal?.throwIfAborted();
    checkContinue();
    const targetId = id || index.current_account_id;
    if (!targetId) {
      throw new Error(bt('accounts.err.no_target_id'));
    }

    let inFlight = this.inFlightRefreshes.get(targetId);
    while (inFlight) {
      const currentInFlight = inFlight;
      checkContinue();
      try {
        const sig = options?.signal;
        if (!sig) return await currentInFlight.promise;
        return await new Promise<Account>((resolve, reject) => {
          const onAbort = () => reject(sig.reason instanceof Error ? sig.reason : new DOMException('Aborted', 'AbortError'));
          if (sig.aborted) {
            onAbort();
            return;
          }
          sig.addEventListener('abort', onAbort, { once: true });
          currentInFlight.promise.then(
            val => {
              sig.removeEventListener('abort', onAbort);
              resolve(val);
            },
            err => {
              sig.removeEventListener('abort', onAbort);
              reject(err);
            }
          );
        });
      } catch (error) {
        options?.signal?.throwIfAborted();
        checkContinue();
        const isCancelledError =
          error instanceof AutoRefreshCancelledError
          || (error instanceof Error && error.name === 'AbortError')
          || Boolean(currentInFlight.signal?.aborted)
          || Boolean(currentInFlight.shouldContinue && !currentInFlight.shouldContinue());
        if (currentInFlight.hasExternalCancellation && isCancelledError) {
          if (this.inFlightRefreshes.get(targetId) === currentInFlight) {
            this.inFlightRefreshes.delete(targetId);
          }
          inFlight = this.inFlightRefreshes.get(targetId);
          continue;
        }
        throw error;
      }
    }

    const refreshTracker: { expectedRefresh?: string } = {};
    const saveFencedErrorState = async (acc: Account) => {
      try {
        await this.saveRefreshedAccount(acc, refreshTracker.expectedRefresh);
      } catch (saveErr) {
        const saveCode = accountErrorCode(saveErr);
        if (saveCode !== 'credentials_updated' && saveCode !== 'removed_stop_refresh') {
          throw saveErr;
        }
      }
    };
    const job = (async () => {
      try {
        options?.signal?.throwIfAborted();
        checkContinue();
        const initialAccount = await this.getAccount(targetId);
        refreshTracker.expectedRefresh = initialAccount?.token?.refresh_token;
        options?.signal?.throwIfAborted();
        checkContinue();
        const account = await this.refreshQuotaFromProvider(
          targetId,
          fetchImpl,
          options?.signal,
          refreshTracker,
          options?.shouldContinue,
        );
        options?.signal?.throwIfAborted();
        return account;
      } catch (error) {
        // 取消是用户意图，不是网络故障：不得把取消写成 quota_refresh_error，也不得落盘任何中间 token/配额。
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new DOMException('Aborted', 'AbortError');
        }
        if (error instanceof AutoRefreshCancelledError) throw error;
        if (options?.shouldContinue && !options.shouldContinue()) throw error;
        const errCode = accountErrorCode(error);
        if (errCode === 'credentials_updated' || errCode === 'deleted_stop_refresh' || errCode === 'removed_stop_refresh') {
          throw error;
        }
        const account = await this.getAccount(targetId);
        if (account) {
          if (refreshTracker.expectedRefresh !== undefined && account.token.refresh_token !== refreshTracker.expectedRefresh) {
            throw error;
          }
          if(error instanceof CloudQuotaAuthorityError && account.quota?.source!=='live') {
            if(account.quota && ((account.quota.models?.length ?? 0) > 0 || (account.quota.quota_groups?.length ?? 0) > 0)) {
              const rejectedDir = join(this.stateDir, 'quota-rejected');
              await atomicJson(join(rejectedDir, `${account.id}-${Date.now()}.json`), {at:new Date().toISOString(),accountId:account.id,reason:error.message,quota:account.quota});
              try {
                const files = (await readdir(rejectedDir)).filter(f => f.endsWith('.json')).sort();
                if (files.length > 20) {
                  for (const old of files.slice(0, files.length - 20)) {
                    await unlink(join(rejectedDir, old)).catch(() => {});
                  }
                }
              } catch {}
            }
            account.quota={models:[],quota_groups:[],last_updated:0,is_forbidden:false,subscription_tier:account.quota?.subscription_tier,model_forwarding_rules:{},source:'cloud',quota_warnings:['UNVERIFIED_CLOUD_SCOPE: '+error.message]};
          }
          if (errCode === 'missing_oauth_client') {
            const isActiveLiveError =
              error instanceof Error && error.message === bt('account_cloud.err.missing_oauth_client_active_live');
            if (isActiveLiveError) {
              const rawMsg = error.message;
              account.quota_refresh_error = sanitizeError(rawMsg, [
                account.token?.access_token,
                account.token?.refresh_token,
                account.token?.id_token,
              ]);
              account.quota_refresh_error_code = errCode;
              await saveFencedErrorState(account);
            } else {
              const hadMissingOAuthErr =
                account.quota_refresh_error_code === 'missing_oauth_client'
                || (typeof account.quota_refresh_error === 'string'
                  && MISSING_OAUTH_CLIENT_PATTERN.test(account.quota_refresh_error.trim()));
              if (hadMissingOAuthErr) {
                account.quota_refresh_error = null;
                account.quota_refresh_error_code = null;
                await saveFencedErrorState(account);
              }
            }
            throw error;
          }
          const rawMsg = error instanceof Error ? error.message : bt('accounts.err.refresh_failed_retry');
          account.quota_refresh_error = sanitizeError(rawMsg, [
            account.token?.access_token,
            account.token?.refresh_token,
            account.token?.id_token,
          ]);
          account.quota_refresh_error_code = errCode;
          await saveFencedErrorState(account);
        }
        throw error;
      }
    })();

    const inFlightEntry = {
      promise: job,
      hasExternalCancellation: Boolean(options?.shouldContinue || options?.signal),
      signal: options?.signal,
      shouldContinue: options?.shouldContinue,
    };
    this.inFlightRefreshes.set(targetId, inFlightEntry);
    try {
      return await job;
    } finally {
      if (this.inFlightRefreshes.get(targetId) === inFlightEntry) {
        this.inFlightRefreshes.delete(targetId);
      }
    }
  }


}

export interface AccountsManager {
  setOnLiveQuotaObserved: typeof setOnLiveQuotaObserved;
  emitLiveQuotaObserved: typeof emitLiveQuotaObserved;
  withWriteLock: typeof withWriteLock;
  runExclusive: typeof runExclusive;
  invalidateRuntimeCaches: typeof invalidateRuntimeCaches;
  readConfiguredQuotaRefreshSettings: typeof readConfiguredQuotaRefreshSettings;
  setTarget: typeof setTarget;
  getTarget: typeof getTarget;
  loadTombstones: typeof loadTombstones;
  clearTombstones: typeof clearTombstones;
  init: typeof init;
  reconcileIndex: typeof reconcileIndex;
  saveIndex: typeof saveIndex;
  rebuildIndex: typeof rebuildIndex;
  peekAccountEntry: typeof peekAccountEntry;
  saveAccount: typeof saveAccount;
  updateAccount: typeof updateAccount;
  renameAccount: typeof renameAccount;
  upsertAccount: typeof upsertAccount;
  createBackupHost: typeof createBackupHost;
  importAccountsFromJson: typeof importAccountsFromJson;
  importAccountsFromLocalScan: typeof importAccountsFromLocalScan;
  importAccountsFromCockpit: typeof importAccountsFromCockpit;
  exportAccountsBackup: typeof exportAccountsBackup;
  addAccountWithRefreshToken: typeof addAccountWithRefreshToken;
  addAccountFromOAuth: typeof addAccountFromOAuth;
  deleteAccount: typeof deleteAccount;
  purgeLegacyRemovedSnapshots: typeof purgeLegacyRemovedSnapshots;
  reorderAccounts: typeof reorderAccounts;
  setCurrentAccount: typeof setCurrentAccount;
  fuseQuota: typeof fuseQuota;
  getAutoSwitchConfig: typeof getAutoSwitchConfig;
  resolveValidatedPolicyConfig: typeof resolveValidatedPolicyConfig;
  setAutoSwitchConfig: typeof setAutoSwitchConfig;
  recordAutoSwitchChoice: typeof recordAutoSwitchChoice;
  getAccountRemaining: typeof getAccountRemaining;
  subscriptionTierRank: typeof subscriptionTierRankMethodImpl;
  selectBestAccount: typeof selectBestAccount;
  readLocalSessionCredentials: typeof readLocalSessionCredentials;
  harvestActiveSessionTokenIfMatched: typeof harvestActiveSessionTokenIfMatched;
  harvestTokenForAccountId: typeof harvestTokenForAccountId;
  saveCurrentAccount: typeof saveCurrentAccount;
  saveRefreshedAccount: typeof saveRefreshedAccount;
  refreshQuotaFromProvider: typeof refreshQuotaFromProvider;
  refreshAllQuotas: typeof refreshAllQuotas;
  detectCurrentAntigravityEmail: typeof detectCurrentAntigravityEmail;
  listAccounts: typeof listAccounts;
}

Object.assign(AccountsManager.prototype, {
  setOnLiveQuotaObserved,
  emitLiveQuotaObserved,
  withWriteLock,
  runExclusive,
  invalidateRuntimeCaches,
  readConfiguredQuotaRefreshSettings,
  setTarget,
  getTarget,
  loadTombstones,
  clearTombstones,
  init,
  reconcileIndex,
  saveIndex,
  rebuildIndex,
  peekAccountEntry,
  saveAccount,
  updateAccount,
  renameAccount,
  upsertAccount,
  createBackupHost,
  importAccountsFromJson,
  importAccountsFromLocalScan,
  importAccountsFromCockpit,
  exportAccountsBackup,
  addAccountWithRefreshToken,
  addAccountFromOAuth,
  deleteAccount,
  purgeLegacyRemovedSnapshots,
  reorderAccounts,
  setCurrentAccount,
  fuseQuota,
  getAutoSwitchConfig,
  resolveValidatedPolicyConfig,
  setAutoSwitchConfig,
  recordAutoSwitchChoice,
  getAccountRemaining,
  subscriptionTierRank: subscriptionTierRankMethodImpl,
  selectBestAccount,
  readLocalSessionCredentials,
  harvestActiveSessionTokenIfMatched,
  harvestTokenForAccountId,
  saveCurrentAccount,
  saveRefreshedAccount,
  refreshQuotaFromProvider,
  refreshAllQuotas,
  detectCurrentAntigravityEmail,
  listAccounts,
});
