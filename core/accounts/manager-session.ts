/**
 * AccountsManager — 本机 language_server 实时探测与会话 Token 抢救同步。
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
import { AccountsManager } from '../accounts.js';
import type { LiveQuotaObservedEvent } from '../accounts.js';



export async function readLocalSessionCredentials(this: AccountsManager, options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
    expectedEmail?: string;
    strictSandboxGuard?: boolean;
  }): Promise<{ token: TokenData | null; email: string | null }> {
    return readLocalSessionCredentialsFromHost(
      { stateDir: this.stateDir, target: this.target },
      options
    );
  }


  /**
   * 只读采集本机当前活跃会话凭据（仅当邮箱严格匹配 expectedEmail 且 refresh_token 非空时返回）。
   */
export async function harvestActiveSessionTokenIfMatched(this: AccountsManager, 
    expectedEmail: string,
    options?: {
      keychain?: KeychainAdapter;
      homeDir?: string;
      appSupportDir?: string;
      profileDir?: string;
    },
  ): Promise<{ token: TokenData; email: string } | null> {
    const expected = expectedEmail?.trim().toLowerCase();
    if (!expected) return null;
    const { token, email } = await this.readLocalSessionCredentials({
      ...options,
      expectedEmail,
      strictSandboxGuard: true,
    });
    if (!token || !token.refresh_token) return null;
    const resolvedEmail = (email || token.email || '').trim();
    if (!resolvedEmail || resolvedEmail.toLowerCase() !== expected) return null;
    return {
      token: token.email ? token : { ...token, email: resolvedEmail },
      email: resolvedEmail,
    };
  }


  /**
   * 仅当采集到的本机活跃会话邮箱严格匹配且 expiry_timestamp 比已存记录更新超过 60 秒时，更新账号凭据。
   */
export async function harvestTokenForAccountId(this: AccountsManager, 
    id: string,
    options?: {
      keychain?: KeychainAdapter;
      homeDir?: string;
      appSupportDir?: string;
      profileDir?: string;
    },
  ): Promise<Account | null> {
    const account = await this.getAccount(id);
    if (!account || !account.email) return null;
    const harvested = await this.harvestActiveSessionTokenIfMatched(account.email, options);
    if (!harvested || !harvested.token.refresh_token) return null;
    const currentExp = Number.isFinite(account.token?.expiry_timestamp) ? account.token.expiry_timestamp : 0;
    if (!Number.isFinite(harvested.token.expiry_timestamp) || harvested.token.expiry_timestamp <= currentExp + 60) {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const hasUsableAccess = Boolean(
      harvested.token.access_token
      && harvested.token.access_token !== 'pending_refresh'
      && harvested.token.expiry_timestamp > nowSec + 300,
    );
    await this.init();
    return this.withWriteLock(async () => {
      const current = await this.getAccount(id);
      if (!current || !current.email) return null;
      if (current.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return null;
      const latestExp = Number.isFinite(current.token?.expiry_timestamp) ? current.token.expiry_timestamp : 0;
      if (harvested.token.expiry_timestamp <= latestExp + 60) return null;
      current.token = {
        ...current.token,
        ...harvested.token,
        email: harvested.token.email || current.token.email || current.email,
        project_id: harvested.token.project_id ?? current.token.project_id ?? null,
        oauth_client_key: harvested.token.oauth_client_key ?? current.token.oauth_client_key ?? null,
        id_token: harvested.token.id_token ?? current.token.id_token ?? null,
      };
      const curHadMissing =
        current.quota_refresh_error_code === 'missing_oauth_client'
        || (typeof current.quota_refresh_error === 'string' && MISSING_OAUTH_CLIENT_PATTERN.test(current.quota_refresh_error.trim()));
      if (curHadMissing && hasUsableAccess) {
        current.quota_refresh_error = null;
        current.quota_refresh_error_code = null;
      }
      await this.saveAccount(current);
      return (await this.getAccount(current.id)) ?? current;
    });
  }


  /**
   * 提取当前系统/IDE真实登录态并存入账号池
   */
export async function saveCurrentAccount(this: AccountsManager, options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
  }): Promise<Account> {
    const homeDir = options?.homeDir ?? homedir();
    const isSandboxHome = homeDir !== homedir();
    let { token: extractedToken, email: extractedEmail } = await this.readLocalSessionCredentials(options);
    let extractedName: string | null = null;
    let liveQuota: QuotaData | null = null;

    // A live identity may enrich the same account, or provide the email for the active local session when state.vscdb is absent.
    if (!isSandboxHome && (extractedEmail || extractedToken)) {
      const lsStatus = await this.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true });
      if (lsStatus?.email && (!extractedEmail || lsStatus.email.trim().toLowerCase() === extractedEmail.trim().toLowerCase())) {
        extractedEmail = extractedEmail || lsStatus.email;
        extractedName = lsStatus.name || null;
        liveQuota = { ...lsStatus.quota, source: 'live' };
      }
    }

    if (!extractedToken || !extractedToken.refresh_token) {
      throw new Error(bt('accounts.err.no_active_login'));
    }

    if (extractedEmail && !extractedToken.email) {
      extractedToken.email = extractedEmail;
    }

    const email = extractedEmail || extractedToken.email;
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email) || email.endsWith('@antigravity.user')) throw new Error(bt('accounts.err.cannot_verify_email'));

    const account = await this.upsertAccount({
      email,
      name: extractedName || undefined,
      refreshToken: extractedToken.refresh_token,
      accessToken: extractedToken.access_token,
      expiryTimestamp: extractedToken.expiry_timestamp,
      expiresIn: Math.max(0, extractedToken.expiry_timestamp - Math.floor(Date.now() / 1000)),
      projectId: extractedToken.project_id || undefined,
      isGcpTos: extractedToken.is_gcp_tos,
      idToken: extractedToken.id_token || undefined,
    });

    if (liveQuota) {
      if (account.quota) {
        const old = account.quota;
        const liveGroupsOk = (liveQuota.quota_groups?.length ?? 0) > 0;
        const resolvedTier = mergeSubscriptionTier(liveQuota.subscription_tier, old.subscription_tier, {
          allowFreeDowngrade: liveGroupsOk,
        });
        const freshGroups = normalizeStoredGroups(liveQuota.quota_groups, liveQuota.last_updated, 'live');
        const { groups, staleGroups } = mergeGroupsWithPrevious(
          freshGroups,
          normalizeStoredGroups(old.quota_groups, old.last_updated ?? liveQuota.last_updated),
          Date.now()
        );
        const { models, carriedCount } = mergeModelsWithPrevious(
          liveQuota.models.map(m => normalizedModelFromStored(m, 'live')),
          (old.models ?? []).map(m => normalizedModelFromStored(m))
        );
        const missingWindows = groups.flatMap(g =>
          g.buckets.filter(b => b.stale).map(b => ({ family: g.family, window: b.window }))
        );
        const staleSeconds = this.getConfiguredQuotaStaleSeconds();
        const baseState = this.getAccountQuotaOverview({ quota: { ...liveQuota, subscription_tier: resolvedTier } }).refreshState;
        const obsValues = [
          ...groups.map(g => g.observed_at),
          ...staleGroups.map(sg => sg.observed_at),
        ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
        const effectiveLastUpdated =
          staleGroups.length > 0 && obsValues.length > 0
            ? Math.floor(Math.min(...obsValues))
            : freshGroups.length === 0 && typeof old.last_updated === 'number' && old.last_updated > 0
              ? old.last_updated
              : liveQuota.last_updated;
        account.quota = {
          ...liveQuota,
          last_updated: effectiveLastUpdated,
          subscription_tier: resolvedTier,
          source: 'live',
          models: applyFamilyWindows(models, familyWindowsFromGroups(groups, Date.now(), staleSeconds)).map(modelQuotaFromNormalized),
          quota_groups: groups.map(groupToQuotaGroup),
          ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
          refresh_state: {
            ...baseState,
            complete: baseState.complete && staleGroups.length === 0,
            missingWindows,
            carriedGroups: staleGroups.length,
            carriedModels: carriedCount,
          },
        };
      } else {
        account.quota = liveQuota;
      }
      account.quota_refresh_error = null;
      account.quota_refresh_error_code = null;
      await this.saveAccount(account);
      if (account.quota) {
        this.emitLiveQuotaObserved({
          accountId: account.id,
          accountEmail: account.email,
          subscriptionTier: account.quota.subscription_tier ?? null,
          environmentKind: 'local',
          environmentId: 'local',
          quota: account.quota,
        });
      }
    }

    await this.setCurrentAccount(account.id);
    this.invalidateRuntimeCaches();
    return (await this.getAccount(account.id)) ?? account;
  }


