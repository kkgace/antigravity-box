/**
 * AccountsManager — 当前登录邮箱探测与账号列表投影。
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



  /**
   * 探测本机 Antigravity 当前真实登录邮箱：
   * 1. 优先通过运行中 language_server RPC 探测；
   * 2. 若 language_server 未启动（如未打开工作区窗口），在宿主默认状态目录下回退读取 Antigravity state.vscdb 与 Keychain。
   */
export async function detectCurrentAntigravityEmail(this: AccountsManager, options?: { liveEmailHint?: string | null }): Promise<string | null> {
    if (options && options.liveEmailHint !== undefined) {
      if (options.liveEmailHint) return options.liveEmailHint;
    } else {
      const ls = await this.probeLiveLanguageServer(globalThis.fetch, { identityOnly: true }).catch(() => null);
      if (ls?.email) return ls.email;
    }
    const isDefaultStateDir = pathsEqual(this.stateDir, defaultGravityBoxStateDir());
    if (!isDefaultStateDir) return null;
    const now = Date.now();
    if (this.desktopEmailCache && now < this.desktopEmailCache.expiresAt) {
      return this.desktopEmailCache.email;
    }
    let detected: string | null = null;
    const vscdbPath = join(this.target.profile, 'User', 'globalStorage', 'state.vscdb');
    const [vscStat, vscWalStat] = await Promise.all([
      lstat(vscdbPath).catch(() => null),
      lstat(`${vscdbPath}-wal`).catch(() => null),
    ]);
    const vscSig = vscStat ? `${vscStat.mtimeMs}:${vscStat.size}:${vscWalStat?.mtimeMs ?? 0}:${vscWalStat?.size ?? 0}` : 'missing';
    if (this.vscdbEmailCache && this.vscdbEmailCache.sig === vscSig) {
      detected = this.vscdbEmailCache.email;
    } else {
      const stateRows = vscStat
        ? await readAntigravityStateDb(vscdbPath, [...ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS])
        : new Map<string, string>();
      const vscdbEmail = decodeUserStatusEmail(stateRows.get(ANTIGRAVITY_VSCDB_KEYS.USER_STATUS));
      if (vscdbEmail && /^[^\s@]+@[^\s@]+$/.test(vscdbEmail)) {
        detected = vscdbEmail;
      }
      if (!detected) {
        const authStatusRaw = stateRows.get(ANTIGRAVITY_VSCDB_KEYS.AUTH_STATUS);
        if (authStatusRaw) {
          try {
            const parsed = JSON.parse(authStatusRaw);
            if (typeof parsed?.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(parsed.email)) {
              detected = parsed.email;
            }
          } catch {}
        }
      }
      this.vscdbEmailCache = { sig: vscSig, email: detected };
    }
    if (!detected) {
      try {
        const pass = await new SystemKeychainAdapter().readPassword('gemini', 'antigravity');
        const raw = decodeKeychainOauthPayload(pass);
        if (raw) {
          const parsed = JSON.parse(raw);
          const email = parsed?.token?.email || parsed?.id_token_email;
          if (typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email)) detected = email;
        }
      } catch {}
    }
    this.desktopEmailCache = { email: detected, expiresAt: now + 5000 };
    return detected;
  }


  /**
   * 列出所有账号及当前激活账号详情
   */
export async function listAccounts(this: AccountsManager, options?: { liveEmailHint?: string | null }): Promise<{
    active_account_id: string | null;
    active_account: Account | null;
    accounts: AccountSummary[];
    total: number;
    revision: string;
  }> {
    const index = await this.loadIndex();
    let effectiveActiveId = index.current_account_id;
    const detectedEmail = await this.detectCurrentAntigravityEmail(options).catch(() => null);
    if (detectedEmail) {
      const matched = index.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase());
      effectiveActiveId = matched?.id ?? null;
    }
    const activeEntry = effectiveActiveId ? await this.peekAccountEntry(effectiveActiveId) : null;
    const activeAccount = activeEntry ? structuredClone(activeEntry.account) : null;
    const hasLocalOAuthClient = Boolean(getGoogleClientId() && getGoogleClientSecret());
    const listNowMs = Date.now();
    const accountsWithRevision = await Promise.all(index.accounts.map(async acc => {
      const entry = await this.peekAccountEntry(acc.id);
      const saved = entry?.account ?? null;
      const readiness = accountCredentialReadiness(saved ?? acc as Account, listNowMs / 1000);
      const standbyStatus = computeStandbyRefreshStatus(saved ?? acc, {
        isActive: acc.id === effectiveActiveId,
        hasLocalOAuthClient,
        nowMs: listNowMs,
      });
      const baseRevision = entry ? entry.revision : computeAccountRevision(acc);
      return {
        ...acc,
        quota: saved?.quota ?? null,
        quota_refresh_error: cleanAndLocalizeRefreshError(saved?.quota_refresh_error),
        quota_refresh_error_code: saved?.quota_refresh_error_code ?? acc.quota_refresh_error_code ?? null,
        revision: `${baseRevision}:${readiness.state}:${standbyStatus.mode}`,
        credentialReadiness: readiness,
        standbyRefreshStatus: standbyStatus,
        quota_last_updated: saved?.quota?.last_updated ?? 0,
      };
    }));
    // 确保当前激活账号始终排在第一位
    accountsWithRevision.sort((a, b) => {
      const aActive = a.id === effectiveActiveId ? 1 : 0;
      const bActive = b.id === effectiveActiveId ? 1 : 0;
      return bActive - aActive;
    });
    const activeRevision = activeEntry ? activeEntry.revision : '';
    const poolRevision = accountsWithRevision.map(a => a.revision).join(':');
    return {
      active_account_id: effectiveActiveId,
      active_account: activeAccount,
      accounts: accountsWithRevision,
      total: index.accounts.length,
      revision: createHash('sha256').update(activeRevision + ':' + poolRevision).digest('hex'),
    };
  }


