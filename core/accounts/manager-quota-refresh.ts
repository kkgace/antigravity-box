/**
 * AccountsManager — 单账号配额刷新（三级端点容灾）与批量刷新。
 *
 * 拆分自原 `core/accounts.ts`（按职责拆分，详见 core/accounts.ts 顶部门面说明）。
 * 本文件按 gravitybox 的 mixin 拆分模式：方法以 `this: AccountsManager` 显式类型的独立函数
 * 导出，在 `core/accounts.ts` 中通过 TypeScript 声明合并（interface 与 class 同名合并）+
 * `Object.assign(prototype, ...)` 组装回同一个类。
 */

import { applicationTarget, type ApplicationTarget } from '../application-target.js';
import { bt } from '../i18n.js';
import { resolveOutboundFetch } from '../proxy.js';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { atomicJson, commitAccountAndIndex, recoverAccountCommit, commitFileSet, recoverFileSet, sanitizeError } from '../files.js';
import { ReentrantMutex } from '../mutex.js';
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
} from '../account-policy.js';
import { withProcessLease } from '../process-lock.js';
import {
  ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS,
  ANTIGRAVITY_VSCDB_KEYS,
  decodeUserStatusEmail,
} from '../upstream/state-vscdb-schema.js';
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
} from '../account-keychain.js';
import {
  defaultGravityBoxStateDir,
  pathsEqual,
  unlinkWithRetry,
} from '../platform/index.js';
import {
  parseExplicitExpiryTimestamp,
  readLocalSessionCredentialsFromHost,
} from '../account-session-reader.js';
import {
  importAccountsFromJsonWithHost,
  importAccountsFromLocalScanWithHost,
  exportAccountsBackupWithHost,
  type AccountBackupHost,
  type LocalAccountScanImportResult,
} from '../account-backup.js';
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
} from '../account-probe.js';
import {
  applyFamilyWindows,
  familyWindowsFromGroups,
  mergeGroupsWithPrevious,
  mergeModelsWithPrevious,
  normalizeStoredGroups,
  resolveQuotaStaleSeconds,
} from '../quota.js';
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
} from '../account-quota.js';
import {
  getGoogleClientId,
  getGoogleClientSecret,
} from '../account-cloud.js';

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
import { AccountsManager, AutoRefreshCancelledError } from '../accounts.js';
import type { LiveQuotaObservedEvent } from '../accounts.js';



  /**
   * 刷新指定账号的 OAuth Token 与配额数据 (支持三级端点容灾与双窗口熔合)
   */
export async function saveRefreshedAccount(this: AccountsManager, account: Account, expectedRefresh = account.token.refresh_token, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const latest = await this.getAccount(account.id);
    if (!latest) throw new CodedAccountError('removed_stop_refresh', bt('accounts.err.removed_stop_refresh'));
    if (latest.token.refresh_token !== expectedRefresh) throw new CodedAccountError('credentials_updated', bt('accounts.err.credentials_updated'));
    // Refresh work runs in the background; keep remarks, order, flags and usage edited meanwhile.
    const toSave: Account = {
      ...latest,
      name: latest.name || account.name,
      token: account.token,
      quota: account.quota,
      quota_refresh_error: account.quota_refresh_error,
      quota_refresh_error_code: account.quota_refresh_error_code ?? null,
    };
    this.refreshSaveMeta.set(toSave, { expectedRefreshToken: expectedRefresh, isRefreshUpdate: true });
    signal?.throwIfAborted();
    await this.saveAccount(toSave, { expectedRefreshToken: expectedRefresh, isRefreshUpdate: true });
  }


export async function refreshQuotaFromProvider(this: AccountsManager, 
    id: string | undefined,
    fetchImpl: typeof globalThis.fetch,
    signal?: AbortSignal,
    refreshTracker?: { expectedRefresh?: string },
    shouldContinue?: () => boolean
  ): Promise<Account> {
    const checkContinue = () => {
      if (shouldContinue && !shouldContinue()) {
        throw new AutoRefreshCancelledError();
      }
    };
    signal?.throwIfAborted();
    checkContinue();
    const index = await this.loadIndex();
    signal?.throwIfAborted();
    checkContinue();
    const targetId = id || index.current_account_id;
    if (!targetId) throw new Error(bt('accounts.err.no_target_id'));
    const account = await this.getAccount(targetId);
    if (!account) throw new Error(bt('accounts.err.not_found_by_id', { id: targetId }));
    if (refreshTracker && refreshTracker.expectedRefresh === undefined) {
      refreshTracker.expectedRefresh = account.token?.refresh_token;
    }

    // 纯本地官方进程路径：仅读取当前运行中 Antigravity language_server（严格校验邮箱匹配，不回退云端私有接口）。
    signal?.throwIfAborted();
    checkContinue();
    const lsStatus = await this.probeLiveLanguageServer(fetchImpl, { forceRefresh: true });
    signal?.throwIfAborted();
    checkContinue();
    const liveSummaryFailed = lsStatus?.quota?.refresh_state?.endpointsAttempted?.includes('live:RetrieveUserQuotaSummary') === true
      && lsStatus.quota.refresh_state?.endpointsSucceeded?.includes('live:RetrieveUserQuotaSummary') !== true
      && (lsStatus.quota.quota_groups?.length ?? 0) === 0;
    const emailMatchedLive = Boolean(
      lsStatus && account.email && lsStatus.email &&
      lsStatus.email.trim().toLowerCase() === account.email.trim().toLowerCase() &&
      (lsStatus.quota.models?.length ?? 0) > 0
    );

    if (emailMatchedLive) {
      const fresh = lsStatus!.quota;
      const old = account.quota;
      const allowFreeDowngrade =
        lsStatus!.accountType !== 'enterprise_vertex'
        && !liveSummaryFailed
        && lsStatus!.quota.refresh_state?.complete === true;
      const resolvedTier = mergeSubscriptionTier(fresh.subscription_tier, old?.subscription_tier, {
        allowFreeDowngrade,
      });
      const freshWithTier: QuotaData = { ...fresh, subscription_tier: resolvedTier };
      const freshState = this.getAccountQuotaOverview({ quota: freshWithTier }).refreshState;
      const freshGroups = normalizeStoredGroups(fresh.quota_groups, fresh.last_updated, 'live');
      const { groups, staleGroups } = mergeGroupsWithPrevious(
        freshGroups,
        normalizeStoredGroups(old?.quota_groups, old?.last_updated ?? fresh.last_updated), Date.now());
      const { models, carriedCount } = mergeModelsWithPrevious(
        fresh.models.map(model => normalizedModelFromStored(model, 'live')),
        (old?.models ?? []).map(model => normalizedModelFromStored(model)));
      const missingWindows = groups.flatMap(group => group.buckets.filter(bucket => bucket.stale)
        .map(bucket => ({ family: group.family, window: bucket.window })));
      const staleSeconds = this.getConfiguredQuotaStaleSeconds();
      const obsValues = [
        ...groups.map(g => g.observed_at),
        ...staleGroups.map(sg => sg.observed_at),
      ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      const effectiveLastUpdated =
        staleGroups.length > 0 && obsValues.length > 0
          ? Math.floor(Math.min(...obsValues))
          : freshGroups.length === 0 && typeof old?.last_updated === 'number' && old.last_updated > 0
            ? old.last_updated
            : fresh.last_updated;
      account.quota = { ...freshWithTier, last_updated: effectiveLastUpdated, source: 'live',
        models: applyFamilyWindows(models, familyWindowsFromGroups(groups, Date.now(), staleSeconds)).map(modelQuotaFromNormalized),
        quota_groups: groups.map(groupToQuotaGroup),
        ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
        refresh_state: { ...freshState, complete: freshState.complete && staleGroups.length === 0,
          missingWindows, carriedGroups: staleGroups.length, carriedModels: carriedCount },
      };
      account.quota_refresh_error = null;
      account.quota_refresh_error_code = null;
      if (lsStatus!.name && !account.name) account.name = lsStatus!.name;
      const expectedRefresh = refreshTracker?.expectedRefresh ?? account.token.refresh_token;
      try {
        const harvested = await this.harvestActiveSessionTokenIfMatched(account.email);
        const currentExp = Number.isFinite(account.token?.expiry_timestamp) ? account.token.expiry_timestamp : 0;
        if (
          harvested
          && harvested.token.refresh_token
          && Number.isFinite(harvested.token.expiry_timestamp)
          && harvested.token.expiry_timestamp > currentExp + 60
        ) {
          account.token = {
            ...account.token,
            ...harvested.token,
            email: harvested.token.email || account.token.email || account.email,
            project_id: harvested.token.project_id ?? account.token.project_id ?? null,
            oauth_client_key: harvested.token.oauth_client_key ?? account.token.oauth_client_key ?? null,
            id_token: harvested.token.id_token ?? account.token.id_token ?? null,
          };
        }
      } catch {}
      signal?.throwIfAborted();
      checkContinue();
      await this.saveRefreshedAccount(account, expectedRefresh, signal);
      if (refreshTracker) refreshTracker.expectedRefresh = account.token.refresh_token;
      if (account.quota) {
        this.emitLiveQuotaObserved({
          accountId: account.id,
          accountEmail: account.email,
          subscriptionTier: account.quota.subscription_tier ?? resolvedTier ?? null,
          environmentKind: 'local',
          environmentId: 'local',
          quota: account.quota,
        });
      }
      return account;
    }

    if (!account.token?.refresh_token) {
      throw new CodedAccountError('missing_refresh_token', bt('account_cloud.err.missing_refresh_token'));
    }
    signal?.throwIfAborted();
    checkContinue();
    const desktopEmail = await this.detectCurrentAntigravityEmail({ liveEmailHint: lsStatus?.email ?? null }).catch(() => null);
    signal?.throwIfAborted();
    checkContinue();
    if (desktopEmail && account.email && desktopEmail.trim().toLowerCase() === account.email.trim().toLowerCase()) {
      throw new CodedAccountError('missing_oauth_client', bt('account_cloud.err.missing_oauth_client_active_live'));
    }
    throw new CodedAccountError('missing_oauth_client', bt('account_cloud.err.missing_oauth_client'));
  }


  /**
   * 刷新账号池当前在线（本机 live）账号配额，离线备用账号保留快照并在切换后自动更新
   */
export async function refreshAllQuotas(this: AccountsManager, 
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    options?: {
      signal?: AbortSignal;
      shouldContinue?: () => boolean;
      onAccountUpdated?: (account: Account, done: number, total: number) => void;
    }
  ): Promise<{ accounts: Account[]; failures: { id: string; message: string }[]; skippedStandby: number }> {
    const canContinue = () => !options?.shouldContinue || options.shouldContinue();
    options?.signal?.throwIfAborted();
    if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
    const index = await this.loadIndex();
    options?.signal?.throwIfAborted();
    if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
    const activeId = index.current_account_id;
    const enabledAccounts = index.accounts.filter(acc => !acc.disabled).sort((a, b) => {
      const aActive = a.id === activeId ? 1 : 0;
      const bActive = b.id === activeId ? 1 : 0;
      return bActive - aActive;
    });
    let liveEmailLower: string | null = null;
    if (enabledAccounts.length > 0) {
      if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
      const liveStatus = await this.probeLiveLanguageServer(fetchImpl, { forceRefresh: true }).catch(() => null);
      options?.signal?.throwIfAborted();
      if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
      liveEmailLower = liveStatus?.email?.trim().toLowerCase() ?? null;
    }
    const resultsByIndex: Array<Account | undefined> = new Array(enabledAccounts.length);
    const failures: { id: string; message: string }[] = [];
    let skippedStandby = 0;
    const concurrency = fetchImpl === globalThis.fetch ? Math.min(5, Math.max(1, enabledAccounts.length)) : 1;
    let cursor = 0;
    let completed = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < enabledAccounts.length) {
        options?.signal?.throwIfAborted();
        if (!canContinue()) break;
        const slot = cursor++;
        const accMeta = enabledAccounts[slot]!;
        const saved = await this.getAccount(accMeta.id);
        if (!canContinue()) break;
        if (saved) {
          const matchesLive = Boolean(liveEmailLower && saved.email?.trim().toLowerCase() === liveEmailLower);
          const isActiveByFallback = !liveEmailLower && accMeta.id === activeId;
          if (!matchesLive && !isActiveByFallback) {
            const hadMissingOAuthErr =
              saved.quota_refresh_error_code === 'missing_oauth_client'
              || (typeof saved.quota_refresh_error === 'string'
                && MISSING_OAUTH_CLIENT_PATTERN.test(saved.quota_refresh_error.trim()));
            if (hadMissingOAuthErr) {
              saved.quota_refresh_error = null;
              saved.quota_refresh_error_code = null;
              await this.saveRefreshedAccount(saved, saved.token.refresh_token, options?.signal).catch(() => {});
            }
            skippedStandby += 1;
            completed += 1;
            options?.onAccountUpdated?.(saved, completed, enabledAccounts.length);
            continue;
          }
        }
        if (!canContinue()) break;
        try {
          const updated = await this.refreshQuota(accMeta.id, fetchImpl, {
            signal: options?.signal,
            ...(options?.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
          });
          resultsByIndex[slot] = updated;
          completed += 1;
          options?.onAccountUpdated?.(updated, completed, enabledAccounts.length);
        } catch (error) {
          if (options?.signal?.aborted) throw error;
          if (error instanceof AutoRefreshCancelledError || !canContinue()) break;
          completed += 1;
          failures.push({ id: accMeta.id, message: error instanceof Error ? error.message : bt('accounts.err.refresh_failed') });
        }
      }
    }));
    options?.signal?.throwIfAborted();
    return { accounts: resultsByIndex.filter((a): a is Account => Boolean(a)), failures, skippedStandby };
  }


