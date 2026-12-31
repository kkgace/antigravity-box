/**
 * AccountsManager — 单账号读写、导入导出、添加/删除/重排序与当前账号切换。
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



export async function peekAccountEntry(this: AccountsManager, id: string): Promise<{ account: Account; digest: string; revision: string } | null> {
    await this.init();
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(bt('accounts.err.invalid_id'));
    const filePath = join(this.accountsDir, `${id}.json`);
    try {
      const st = await lstat(filePath);
      const cached = this.accountCache.get(id);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached;
      }
      const raw = await readFile(filePath);
      const acc = JSON.parse(sanitizeJsonString(raw)) as Account;
      if (!acc) return null;
      if (acc.quota_refresh_error && /双周期|dual window/i.test(acc.quota_refresh_error)) {
        acc.quota_refresh_error = null;
      }
      const digest = createHash('sha256').update(raw).digest('hex');
      const revision = computeAccountRevision(acc);
      const entry = { mtimeMs: st.mtimeMs, size: st.size, account: acc, digest, revision };
      this.accountCache.set(id, entry);
      return entry;
    } catch (error) {
      this.accountCache.delete(id);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(bt('accounts.err.corrupt_file'));
    }
  }


export async function saveAccount(this: AccountsManager, 
    account: Account,
    options?: { expectedRefreshToken?: string; expectedFileDigest?: string; isRefreshUpdate?: boolean }
  ): Promise<void> {
    if (typeof account?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(account.id)) throw new CodedAccountError('invalid_id', bt('accounts.err.invalid_id'));
    await this.init();

    return this.withWriteLock(async () => {
      const meta = this.refreshSaveMeta.get(account);
      const expectedRefresh = options?.expectedRefreshToken ?? meta?.expectedRefreshToken;
      const isRefreshUpdate = options?.isRefreshUpdate ?? meta?.isRefreshUpdate ?? false;

      const accountPath = join(this.accountsDir, `${account.id}.json`);
      const diskAccount = await this.getAccount(account.id);
      const expectedFileDigest = options?.expectedFileDigest ?? this.accountFileDigests.get(account);
      const diskDigest = diskAccount ? this.accountFileDigests.get(diskAccount) : undefined;
      if (!isRefreshUpdate && expectedFileDigest && (!diskAccount || expectedFileDigest !== diskDigest)) throw new CodedAccountError('conflict_modified', bt('accounts.err.conflict_modified'));

      if (expectedRefresh !== undefined && diskAccount) {
        if (diskAccount.token.refresh_token !== expectedRefresh) {
          throw new CodedAccountError('credentials_updated', bt('accounts.err.credentials_updated'));
        }
      }

      if (isRefreshUpdate && !diskAccount) {
        throw new CodedAccountError('deleted_stop_refresh', bt('accounts.err.deleted_stop_refresh', { id: account.id }));
      }

      let toSave: Account = account;
      if (isRefreshUpdate && diskAccount) {
        toSave = {
          ...diskAccount,
          name: diskAccount.name || account.name,
          token: {
            ...diskAccount.token,
            ...account.token,
          },
          custom_label: diskAccount.custom_label,
          disabled: diskAccount.disabled,
          disabled_reason: diskAccount.disabled_reason,
          disabled_at: diskAccount.disabled_at,
          protected_models: diskAccount.protected_models,
          created_at: diskAccount.created_at,
          quota: account.quota,
          quota_refresh_error: account.quota_refresh_error,
          quota_refresh_error_code: account.quota_refresh_error_code ?? null,
        };
      }

      if (diskAccount?.insiders_quota && !toSave.insiders_quota) {
        toSave = { ...toSave, insiders_quota: diskAccount.insiders_quota,
          insiders_quota_refresh_error: diskAccount.insiders_quota_refresh_error };
      }

      // 显式保存/重新添加同一账号时撤销删除标记；刷新写入不得复活已删除账号。
      if (!isRefreshUpdate) await this.clearTombstones(toSave.id, toSave.email);

      // Update index summary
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
        quota_refresh_error_code: toSave.quota_refresh_error_code ?? null,
        revision: computeAccountRevision(toSave),
        quota_last_updated: toSave.quota?.last_updated ?? 0,
      };

      const existingIdx = index.accounts.findIndex(a => a.id === toSave.id);
      if (existingIdx >= 0) {
        index.accounts[existingIdx] = summary;
      } else {
        index.accounts.unshift(summary);
      }

      if (!index.current_account_id) {
        index.current_account_id = toSave.id;
      }
      // 成对原子写入账号文件与索引文件，杜绝两次独立落盘中间崩溃引起的索引不一致
      await commitAccountAndIndex(accountPath, toSave, this.indexPath, index);
      this.indexCache = null;
      this.accountCache.delete(toSave.id);
      const nextDigest = createHash('sha256').update(await readFile(accountPath)).digest('hex');
      this.accountFileDigests.set(account, nextDigest);
      this.accountFileDigests.set(toSave, nextDigest);
    });
  }


  /**
   * 原子读-改-写：在锁内读取最新账号数据，执行 mutator，然后落盘更新，
   * 彻底杜绝先读出旧快照、再覆盖期间并发更新（如配额刷新）的 Lost Update 问题。
   */
export async function updateAccount<T>(this: AccountsManager, id: string, mutate: (current: Account) => T | Promise<T>): Promise<{ account: Account; result: T }> {
    await this.init();
    return this.withWriteLock(async () => {
      const current = await this.getAccount(id);
      if (!current) throw new Error(bt('accounts.err.not_found_by_id', { id }));
      const result = await mutate(current);
      await this.saveAccount(current);
      return { account: current, result };
    });
  }


export async function renameAccount(this: AccountsManager, id: string, name: string): Promise<Account> {
    if (typeof name !== "string" || name.trim().length > 80) throw new Error(bt('accounts.err.name_too_long'));
    return (await this.updateAccount(id, current => { current.name = name.trim() || current.email.split('@')[0] || current.email; })).account;
  }


export async function upsertAccount(this: AccountsManager, data: any): Promise<Account> {
    await this.init();
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      const email = String(data.email ?? data.token?.email ?? data.id_token_email ?? '').trim();
      const emailLower = email.toLowerCase();
      const byEmail = emailLower ? index.accounts.find(a => a.email.toLowerCase() === emailLower) : undefined;
      const byId = data.id ? index.accounts.find(a => a.id === data.id) : undefined;
      const existingSummary = byEmail ?? (!emailLower ? byId : undefined);

      let account: Account;
      if (data.id && !/^[a-zA-Z0-9_-]+$/.test(String(data.id))) throw new Error(bt('accounts.err.invalid_id'));
      const now = Math.floor(Date.now() / 1000);
      const refreshToken = data.refreshToken ?? data.refresh_token ?? data.token?.refresh_token ?? data.token?.refreshToken;
      const accessToken = data.accessToken ?? data.access_token ?? data.token?.access_token ?? data.token?.accessToken;
      const rawExpiresIn = data.expiresIn ?? data.expires_in ?? data.token?.expires_in ?? data.token?.expiresIn;
      const expiresIn = typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) ? Math.floor(rawExpiresIn) : undefined;
      const explicitExpiryTs = AccountsManager.parseExplicitExpiryTimestamp(
        data.expiryTimestamp ?? data.expiry_timestamp ?? data.token?.expiry_timestamp ?? data.token?.expiryTimestamp,
        data.expiry ?? data.token?.expiry
      );
      const customLabel = data.custom_label !== undefined ? data.custom_label : data.customLabel;
      const name = data.name;
      const projectId = data.projectId !== undefined ? data.projectId : (data.project_id !== undefined ? data.project_id : (data.token?.project_id !== undefined ? data.token.project_id : data.token?.projectId));
      const oauthClientKey = data.oauthClientKey !== undefined ? data.oauthClientKey : (data.oauth_client_key !== undefined ? data.oauth_client_key : (data.token?.oauth_client_key !== undefined ? data.token.oauth_client_key : data.token?.oauthClientKey));
      const isGcpTos = data.isGcpTos !== undefined ? data.isGcpTos : (data.is_gcp_tos !== undefined ? data.is_gcp_tos : (data.token?.is_gcp_tos !== undefined ? data.token.is_gcp_tos : data.token?.isGcpTos));
      const idToken = data.idToken !== undefined ? data.idToken : (data.id_token !== undefined ? data.id_token : (data.token?.id_token !== undefined ? data.token.id_token : data.token?.idToken));
      const tokenType = data.token_type ?? data.tokenType ?? data.token?.token_type ?? data.token?.tokenType;

      if (existingSummary) {
        const existing = (await this.getAccount(existingSummary.id))!;
        const hasNewCreds = Boolean(refreshToken || (accessToken && accessToken !== 'pending_refresh'));
        const resolvedExpiryTs = explicitExpiryTs !== undefined
          ? explicitExpiryTs
          : (expiresIn !== undefined ? now + expiresIn : existing.token.expiry_timestamp);
        const resolvedExpiresIn = explicitExpiryTs !== undefined
          ? (expiresIn ?? Math.max(0, explicitExpiryTs - now))
          : (expiresIn ?? existing.token.expires_in);
        const refreshTokenChanged = Boolean(refreshToken && refreshToken !== existing.token.refresh_token);
        const existingAccessValid = Boolean(
          existing.token.access_token && existing.token.access_token !== 'pending_refresh'
        );
        const incomingAccessValid = Boolean(accessToken && accessToken !== 'pending_refresh');
        // Never regress a fresher valid access_token on the same refresh_token with an older/expired disk snapshot.
        const preserveExistingAccess =
          !refreshTokenChanged &&
          existingAccessValid &&
          Number.isFinite(existing.token.expiry_timestamp) &&
          (!incomingAccessValid || existing.token.expiry_timestamp > resolvedExpiryTs);
        const finalAccessToken = preserveExistingAccess
          ? existing.token.access_token
          : (accessToken ?? existing.token.access_token);
        const finalExpiryTs = preserveExistingAccess ? existing.token.expiry_timestamp : resolvedExpiryTs;
        const finalExpiresIn = preserveExistingAccess ? existing.token.expires_in : resolvedExpiresIn;
        const hadMissingOAuthClientError =
          existing.quota_refresh_error_code === 'missing_oauth_client' ||
          (typeof existing.quota_refresh_error === 'string' && MISSING_OAUTH_CLIENT_PATTERN.test(existing.quota_refresh_error.trim()));
        const hasUsableAccessToken = Boolean(
          finalAccessToken &&
          finalAccessToken !== 'pending_refresh' &&
          Number.isFinite(finalExpiryTs) &&
          finalExpiryTs > now + 300
        );
        const oauthConfigured = Boolean(getGoogleClientId() && getGoogleClientSecret());
        const shouldClearQuotaRefreshError =
          hasNewCreds && (!hadMissingOAuthClientError || refreshTokenChanged || hasUsableAccessToken || oauthConfigured);
        account = {
          ...existing,
          name: name !== undefined ? name : existing.name,
          custom_label: customLabel !== undefined ? customLabel : existing.custom_label,
          disabled: false,
          disabled_reason: null,
          disabled_at: null,
          ...(shouldClearQuotaRefreshError ? {
            quota_refresh_error: null,
            quota_refresh_error_code: null,
          } : {}),
          ...(hasNewCreds ? {
            validation_blocked: false,
            validation_blocked_until: null,
            validation_blocked_reason: null,
            validation_url: null,
          } : {}),
          token: {
            ...existing.token,
            refresh_token: refreshToken || existing.token.refresh_token,
            access_token: finalAccessToken,
            expires_in: finalExpiresIn,
            expiry_timestamp: finalExpiryTs,
            token_type: typeof tokenType === 'string' && tokenType ? tokenType : (existing.token.token_type || 'Bearer'),
            email: email || existing.token.email || existing.email,
            project_id: projectId !== undefined ? projectId : existing.token.project_id,
            oauth_client_key: oauthClientKey !== undefined ? oauthClientKey : existing.token.oauth_client_key,
            is_gcp_tos: isGcpTos !== undefined ? Boolean(isGcpTos) : existing.token.is_gcp_tos,
            id_token: idToken !== undefined ? idToken : existing.token.id_token,
          },
        };
      } else {
        if (!refreshToken) throw new CodedAccountError('missing_refresh_token', bt('accounts.err.missing_refresh_token'));
        if (!email) throw new CodedAccountError('missing_email', bt('accounts.err.missing_email'));
        const id = (data.id && !byId) ? String(data.id) : randomUUID();
        const resolvedExpiryTs = explicitExpiryTs !== undefined
          ? explicitExpiryTs
          : now + (expiresIn ?? 3600);
        const exp = explicitExpiryTs !== undefined
          ? (expiresIn ?? Math.max(0, explicitExpiryTs - now))
          : (expiresIn ?? 3600);
        account = {
          id,
          email,
          name: name ?? null,
          token: {
            access_token: accessToken ?? 'pending_refresh',
            refresh_token: refreshToken,
            expires_in: exp,
            expiry_timestamp: resolvedExpiryTs,
            token_type: typeof tokenType === 'string' && tokenType ? tokenType : 'Bearer',
            email,
            project_id: projectId ?? null,
            oauth_client_key: oauthClientKey ?? null,
            is_gcp_tos: Boolean(isGcpTos ?? false),
            id_token: idToken ?? null,
          },
          device_profile: generateDeviceProfile(),
          quota: null,
          disabled: false,
          protected_models: Array.isArray(data.protected_models) ? data.protected_models.filter((m: unknown): m is string => typeof m === 'string') : [],
          validation_blocked: false,
          created_at: typeof data.created_at === 'number' && Number.isFinite(data.created_at) ? Math.floor(data.created_at) : now,
          last_used: typeof data.last_used === 'number' && Number.isFinite(data.last_used) ? Math.floor(data.last_used) : now,
          custom_label: customLabel ?? null,
        };
      }

      await this.saveAccount(account);
      return account;
    });
  }


export function createBackupHost(this: AccountsManager): AccountBackupHost {
    return {
      stateDir: this.stateDir,
      accountsDir: this.accountsDir,
      indexPath: this.indexPath,
      tombstonesPath: this.tombstonesPath,
      init: () => this.init(),
      withWriteLock: <T>(fn: () => Promise<T>) => this.withWriteLock(fn),
      loadIndex: () => this.loadIndex(),
      getAccount: (id: string) => this.getAccount(id),
      loadTombstones: () => this.loadTombstones(),
      deleteAccountCacheEntry: (id: string) => { this.accountCache.delete(id); },
      clearIndexCache: () => { this.indexCache = null; },
    };
  }


  /**
   * 批量从 JSON 文件或目录导入账号（单锁批量事务，仅按标准化 email 去重，隔离外部 id 碰撞）
   */
export async function importAccountsFromJson(this: AccountsManager, rawPaths: unknown): Promise<{
    imported: number;
    updated: number;
    skipped: Array<{ source: string; reason: string }>;
    expiredWithoutRefreshConfig: number;
  }> {
    return importAccountsFromJsonWithHost(this.createBackupHost(), rawPaths);
  }


  /**
   * 自动探测或从指定路径批量导入本机常见兼容工具的账号 JSON 凭据（支持 dryRun 仅探测不写入）
   */
export async function importAccountsFromLocalScan(this: AccountsManager, 
    homeDir: string,
    options: { customPaths?: unknown; env?: NodeJS.ProcessEnv; dryRun?: boolean } = {}
  ): Promise<LocalAccountScanImportResult> {
    return importAccountsFromLocalScanWithHost(this.createBackupHost(), homeDir, options);
  }


  /** @deprecated 请优先使用 importAccountsFromLocalScan */
export async function importAccountsFromCockpit(this: AccountsManager, 
    homeDir: string,
    customPaths?: unknown,
    env?: NodeJS.ProcessEnv
  ): Promise<LocalAccountScanImportResult> {
    return this.importAccountsFromLocalScan(homeDir, { customPaths, env });
  }


  /**
   * 导出账号备份 JSON（支持全量或按 accountIds 选择导出；强制 confirmed === true，由后端直接以 0600 权限原子落盘，IPC 零凭据返回）
   */
export async function exportAccountsBackup(this: AccountsManager, 
    targetPath: string,
    confirmed: boolean,
    accountIds?: string[]
  ): Promise<{ path: string; count: number }> {
    return exportAccountsBackupWithHost(this.createBackupHost(), targetPath, confirmed, accountIds);
  }


export async function addAccountWithRefreshToken(this: AccountsManager, 
    raw: string,
    fetchImpl: typeof fetch = globalThis.fetch,
    options?: { signal?: AbortSignal; beforeCommit?: () => void }
  ): Promise<Account> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const refreshToken = String(raw).trim();
    if (!refreshToken || refreshToken.length > 8192 || /[\r\n\x00]/.test(refreshToken)) throw new CodedAccountError('invalid_refresh_token', bt('accounts.err.invalid_refresh_token'));
    const clientId = getGoogleClientId(), clientSecret = getGoogleClientSecret();
    if (fetchImpl === globalThis.fetch && (!clientId || !clientSecret)) {
      throw new CodedAccountError('missing_oauth_client', bt('oauth.err.missing_client'));
    }
    const outboundFetch = resolveOutboundFetch(fetchImpl);
    const makeTimeoutSignal = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000));
    const tokenReply = await outboundFetch('https://oauth2.googleapis.com/token', {
      method: 'POST', signal: makeTimeoutSignal(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
    }).catch((err) => {
      if (signal?.aborted) throw err;
      throw new CodedAccountError('token_network', bt('accounts.err.token_network'));
    });
    signal?.throwIfAborted();
    if (!tokenReply.ok) throw new CodedAccountError('token_invalid', bt('accounts.err.token_invalid'));
    const token: any = await tokenReply.json();
    signal?.throwIfAborted();
    if (typeof token.access_token !== 'string' || !token.access_token) throw new CodedAccountError('token_no_access', bt('accounts.err.token_no_access'));
    const identityReply = await outboundFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}` }, signal: makeTimeoutSignal(),
    }).catch((err) => {
      if (signal?.aborted) throw err;
      throw new CodedAccountError('identity_verify_failed', bt('accounts.err.identity_verify_failed'));
    });
    signal?.throwIfAborted();
    if (!identityReply.ok) throw new CodedAccountError('identity_verify_failed', bt('accounts.err.identity_verify_failed'));
    const identity: any = await identityReply.json();
    signal?.throwIfAborted();
    if (typeof identity.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity.email) || identity.verified_email === false) throw new CodedAccountError('email_unverified', bt('accounts.err.email_unverified'));
    // P1-07: 在账号写锁内先校验取消并进入不可取消 commit 阶段，防止取消后仍落盘账号。
    return this.withWriteLock(async () => {
      signal?.throwIfAborted();
      options?.beforeCommit?.();
      return this.upsertAccount({
        email: identity.email,
        name: identity.name,
        accessToken: token.access_token,
        refreshToken: token.refresh_token || refreshToken,
        expiresIn: Number(token.expires_in) || 3600,
        idToken: token.id_token,
      });
    });
  }


export async function addAccountFromOAuth(this: AccountsManager, token: { access_token: string; refresh_token: string; expires_in?: number; id_token?: string }, signal: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<void> {
    const outboundFetch = resolveOutboundFetch(fetchImpl);
    const reply = await outboundFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!reply.ok) throw new CodedAccountError('oauth_verify_failed', bt('accounts.err.oauth_verify_failed'));
    const identity: any = await reply.json();
    if (typeof identity.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity.email) || identity.verified_email !== true) throw new CodedAccountError('oauth_unverified_email', bt('accounts.err.oauth_unverified_email'));
    signal.throwIfAborted();
    await this.upsertAccount({ email: identity.email, name: identity.name, accessToken: token.access_token,
      refreshToken: token.refresh_token, expiresIn: Number(token.expires_in) || 3600, idToken: token.id_token });
  }


export async function deleteAccount(this: AccountsManager, id: string): Promise<boolean> {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(bt('accounts.err.invalid_id'));
    await this.init();
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      const summary = index.accounts.find(item => item.id === id);
      const existing = await this.getAccount(id).catch(() => null);
      const email = existing?.email ?? summary?.email ?? '';
      const accountPath = join(this.accountsDir, `${id}.json`);
      const tombstones = (await this.loadTombstones()).filter(item => item.id !== id && (!email || item.email.toLowerCase() !== email.toLowerCase()));
      if (summary || existing) tombstones.push({ id, email, at: Math.floor(Date.now()/1000) });
      index.accounts = index.accounts.filter(a => a.id !== id);
      if (index.current_account_id === id) index.current_account_id = null;
      await commitFileSet(join(this.stateDir, 'account-delete-commit.json'), [
        { path: this.tombstonesPath, after: JSON.stringify(tombstones.slice(-500), null, 2)+'\n' },
        { path: accountPath, after: null },
        { path: this.indexPath, after: JSON.stringify(index, null, 2)+'\n' },
      ]);
      this.indexCache = null;
      this.accountCache.delete(id);
      await this.purgeLegacyRemovedSnapshots(id, email).catch(() => {});
      return true;
    });
  }


export async function purgeLegacyRemovedSnapshots(this: AccountsManager, id: string, email: string): Promise<void> {
    const removedDir = join(this.stateDir, 'accounts-removed');
    const entries = await readdir(removedDir).catch(() => null);
    if (!entries) return;
    const emailLower = email.trim().toLowerCase();
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const entryPath = join(removedDir, entry);
      let matched = entry.startsWith(`${id}-`);
      if (!matched && emailLower) {
        try {
          const parsed = JSON.parse(sanitizeJsonString(await readFile(entryPath)));
          const archivedEmail = typeof parsed?.account?.email === 'string'
            ? parsed.account.email.trim().toLowerCase()
            : '';
          matched = parsed?.account?.id === id || (archivedEmail !== '' && archivedEmail === emailLower);
        } catch {}
      }
      if (matched) {
        await unlinkWithRetry(entryPath).catch(() => unlink(entryPath).catch(() => {}));
      }
    }
    const remaining = await readdir(removedDir).catch(() => []);
    if (remaining.length === 0) {
      await rmdir(removedDir).catch(() => {});
    }
  }


export async function reorderAccounts(this: AccountsManager, ids: string[]): Promise<AccountIndex> {
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      const idMap = new Map(index.accounts.map(a => [a.id, a]));
      const reordered: AccountSummary[] = [];

      for (const id of ids) {
        const item = idMap.get(id);
        if (item) {
          reordered.push(item);
          idMap.delete(id);
        }
      }
      // Append remaining
      for (const remaining of idMap.values()) {
        reordered.push(remaining);
      }

      index.accounts = reordered;
      await this.saveIndex(index);
      return index;
    });
  }


export async function setCurrentAccount(this: AccountsManager, id: string, target?: 'app' | 'ide' | 'vscode' | 'all'): Promise<void> {
    await this.init();
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      if (!index.accounts.some(a => a.id === id)) {
        throw new Error(bt('accounts.err.not_found_simple', { id }));
      }

      const now = Math.floor(Date.now() / 1000);
      const acc = await this.getAccount(id);
      if (acc) {
        acc.last_used = now;
        await this.saveAccount(acc);
      }

      const latest = await this.loadIndex();
      switch (target) {
        case 'ide':
          latest.current_ide_account_id = id;
          break;
        case 'vscode':
          latest.current_vscode_account_id = id;
          break;
        case 'all':
          latest.current_account_id = id;
          latest.current_ide_account_id = id;
          latest.current_vscode_account_id = id;
          break;
        default:
          latest.current_account_id = id;
          break;
      }

      latest.current_target_ide = target ?? 'app';
      await this.saveIndex(latest);
      this.desktopEmailCache = null;
      this.liveProbeCache = null;
    });
  }


