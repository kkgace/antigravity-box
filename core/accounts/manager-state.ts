/**
 * AccountsManager — 共享状态基类（全部实例字段 + 构造函数）。
 *
 * 拆分自原 `core/accounts.ts`（按职责拆分，详见 core/accounts.ts 顶部门面说明）。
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

import type { LiveQuotaObservedEvent } from '../accounts.js';

export class AccountsManagerStateBase {
  target: ApplicationTarget;
  accountsDir: string;
  indexPath: string;
  autoSwitchPath: string;
  tombstonesPath: string;
  reconciled = false;
  dirReadyPromise: Promise<void> | null = null;
  inFlightRefreshes = new Map<string, { promise: Promise<Account>; hasExternalCancellation: boolean; signal?: AbortSignal; shouldContinue?: () => boolean }>();
  mutex = new ReentrantMutex();
  liveProbeCache: { status: LiveLanguageServerStatus; expiresAt: number } | null = null;
  identityProbeCache: { status: LiveLanguageServerStatus; expiresAt: number } | null = null;
  runtimeCacheEpoch = 0;
  liveProbeGeneration = 0;
  inFlightProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  inFlightIdentityProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  inFlightForceProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  probeLiveOnceOverride?: typeof probeLiveLanguageServerOnce;
  indexCache: { mtimeMs: number; size: number; index: AccountIndex } | null = null;
  configStaleCache: { raw: string; refreshMinutes: number; staleSeconds: number } | null = null;
  accountCache = new Map<string, { mtimeMs: number; size: number; account: Account; digest: string; revision: string }>();
  accountFileDigests = new WeakMap<Account, string>();
  refreshSaveMeta = new WeakMap<Account, { expectedRefreshToken: string; isRefreshUpdate: boolean }>();
  onLiveQuotaObserved?: (event: LiveQuotaObservedEvent) => void;
  stateDir: string;

  desktopEmailCache: { email: string | null; expiresAt: number } | null = null;
  vscdbEmailCache: { sig: string; email: string | null } | null = null;


  constructor(stateDir: string, options: { providerContext?: CloudProviderContext; target?: ApplicationTarget; probeLiveOnce?: typeof probeLiveLanguageServerOnce } = {}) {
    this.stateDir = stateDir;
    this.target = options.target ?? applicationTarget();
    this.probeLiveOnceOverride = options.probeLiveOnce;
    this.accountsDir = join(stateDir, 'accounts');
    this.indexPath = join(stateDir, 'accounts.json');
    this.autoSwitchPath = join(stateDir, 'auto_switch.json');
    this.tombstonesPath = join(stateDir, 'accounts-deleted.json');
  }

}
