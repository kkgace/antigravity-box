/**
 * AccountsManager — 自动切号策略配置、评分与最佳账号选择。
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



  // ---- 额度与监控双窗口熔合体系 ----

export function fuseQuota(this: AccountsManager, fetchAvailableModelsData: any, quotaSummaryData?: any): QuotaData {
    return fuseQuotaData(fetchAvailableModelsData, quotaSummaryData);
  }


  // ---- 智能轮换调度策略配置与推荐算法 ----

export async function getAutoSwitchConfig(this: AccountsManager): Promise<AutoSwitchConfig> {
    try {
      const raw = await readFile(this.autoSwitchPath, 'utf8');
      const parsed = JSON.parse(raw);
      validateAccountPolicy(parsed);
      const reserve = Math.min(98, Math.max(1, Number(parsed.reserve_percentage ?? parsed.reservePercentage) || 10));
      const candidateMin = Math.min(100, Math.max(2, Number(parsed.candidate_min_percentage ?? parsed.candidateMinPercentage) || 30));
      if (reserve >= candidateMin) throw Error(bt('accounts.err.threshold_relation'));
      return {
        enabled: parsed.enabled ?? false,
        strategy: parsed.strategy === 'round_robin' ? 'round_robin' : 'priority',
        reserve_percentage: reserve,
        reservePercentage: reserve,
        candidate_min_percentage: candidateMin,
        candidateMinPercentage: candidateMin,
        monitored_model: parsed.monitored_model ?? 'all',
        candidate_account_ids: Array.isArray(parsed.candidate_account_ids) ? parsed.candidate_account_ids : [],
        last_switched_id: parsed.last_switched_id ?? undefined,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error(bt('accounts.err.policy_corrupted'));
      return {
        enabled: false,
        strategy: 'priority',
        reserve_percentage: 10,
        reservePercentage: 10,
        candidate_min_percentage: 30,
        candidateMinPercentage: 30,
        monitored_model: 'all',
        candidate_account_ids: [],
      };
    }
  }


export function resolveValidatedPolicyConfig(this: AccountsManager, 
    config: Partial<AutoSwitchConfig> & Record<string, any>,
    current: AutoSwitchConfig
  ): AutoSwitchConfig {
    validateAccountPolicy(config);
    const reserveRaw = config.reserve_percentage ?? config.reservePercentage;
    if (reserveRaw !== undefined) {
      const num = Number(reserveRaw);
      if (isNaN(num) || num < 1 || num > 98) {
        throw new Error(bt('accounts.err.reserve_range'));
      }
    }
    const candidateMinRaw = config.candidate_min_percentage ?? config.candidateMinPercentage;
    if (candidateMinRaw !== undefined) {
      const num = Number(candidateMinRaw);
      if (isNaN(num) || num < 2 || num > 100) {
        throw new Error(bt('accounts.err.candidate_range'));
      }
    }
    const reserve = reserveRaw !== undefined ? Number(reserveRaw) : current.reserve_percentage;
    const candidateMin = candidateMinRaw !== undefined ? Number(candidateMinRaw) : current.candidate_min_percentage;
    if (reserve >= candidateMin) {
      throw new Error(bt('accounts.err.threshold_gt'));
    }
    return {
      enabled: config.enabled !== undefined ? Boolean(config.enabled) : current.enabled,
      strategy: config.strategy !== undefined ? (config.strategy === 'round_robin' ? 'round_robin' : 'priority') : current.strategy,
      reserve_percentage: reserve,
      reservePercentage: reserve,
      candidate_min_percentage: candidateMin,
      candidateMinPercentage: candidateMin,
      monitored_model: config.monitored_model !== undefined ? config.monitored_model : current.monitored_model,
      candidate_account_ids: Array.isArray(config.candidate_account_ids) ? config.candidate_account_ids : current.candidate_account_ids,
      last_switched_id: config.last_switched_id !== undefined ? (config.last_switched_id ?? undefined) : current.last_switched_id,
    };
  }


export async function setAutoSwitchConfig(this: AccountsManager, config: Partial<AutoSwitchConfig> & Record<string, any>): Promise<AutoSwitchConfig> {
    validateAccountPolicy(config);
    await this.init();
    return this.withWriteLock(async () => {
      const current = await this.getAutoSwitchConfig();
      const updated = this.resolveValidatedPolicyConfig(config, current);
      await atomicJson(this.autoSwitchPath, updated);
      return updated;
    });
  }


export async function recordAutoSwitchChoice(this: AccountsManager, accountId: string): Promise<void> {
    await this.setAutoSwitchConfig({ last_switched_id: accountId });
  }


  /**
   * 提取账号指定模型的可用额度百分比（结合 5 小时与周额度进行双窗口熔合与硬拦截）
   */
export function getAccountRemaining(this: AccountsManager, account: Account, monitoredModel = 'all', nowMs?: number): number | null {
    return computeAccountRemaining(account, monitoredModel, {
      staleAfterSeconds: this.getConfiguredQuotaStaleSeconds(),
      ...(typeof nowMs === 'number' ? { nowMs } : {}),
    });
  }


export function subscriptionTierRankMethodImpl(this: AccountsManager, account: Account | AccountSummary | null | undefined): number {
    return subscriptionTierRank(account);
  }


  /**
   * 智能挑选最佳切号候选账号（高阶订阅 ULTRA > PRO > FREE 优先，杜绝把免费账号优先推荐于 PRO 账号之上）
   */
export async function selectBestAccount(this: AccountsManager, config?: Partial<AutoSwitchConfig> & Record<string, any>, options?: { currentId?:string; currentEmail?:string; currentQuota?:QuotaData; nowMs?: number }): Promise<{
    currentAccount: Account | null;
    bestCandidate: Account | null;
    shouldSwitch: boolean;
    reason: string;
    bestCandidateScore?: StandbyRecommendationScore | null;
    soonestCoolingCandidate?: SoonestCoolingCandidate | null;
  }> {
    if (config !== undefined) validateAccountPolicy(config);
    const savedCfg = await this.getAutoSwitchConfig();
    const cfg = config !== undefined ? this.resolveValidatedPolicyConfig(config, savedCfg) : savedCfg;
    const index = await this.loadIndex();
    const currentId = options?.currentId ?? index.current_account_id;
    const storedCurrent = currentId ? await this.getAccount(currentId) : null;
    const currentAccount = storedCurrent && options?.currentQuota && options.currentEmail?.toLowerCase()===storedCurrent.email.toLowerCase()
      ? {...storedCurrent,quota:options.currentQuota} : storedCurrent;

    if (!cfg.enabled) {
      return {
        currentAccount,
        bestCandidate: null,
        shouldSwitch: false,
        reason: bt('accounts.recommend.disabled'),
        bestCandidateScore: null,
        soonestCoolingCandidate: null,
      };
    }

    if (!currentAccount) {
      return {
        currentAccount: null,
        bestCandidate: null,
        shouldSwitch: false,
        reason: bt('accounts.recommend.no_current'),
        bestCandidateScore: null,
        soonestCoolingCandidate: null,
      };
    }

    const nowMs = options?.nowMs ?? Date.now();
    const effectiveModel = resolveEffectiveMonitoredModel(currentAccount, cfg.monitored_model);
    const currentRem = this.getAccountRemaining(currentAccount, effectiveModel, nowMs);
    const isLow = currentRem !== null && currentRem <= cfg.reserve_percentage;

    const candidateIds = cfg.candidate_account_ids.length > 0
      ? cfg.candidate_account_ids.filter(id => id !== currentId)
      : index.accounts.map(a => a.id).filter(id => id !== currentId);

    const candidates: Account[] = [];
    for (const cid of candidateIds) {
      const acc = await this.getAccount(cid);
      if (acc) candidates.push(acc);
    }

    // Filter valid & evaluate each candidate across fresh / snapshot / cooldown_elapsed tiers
    const staleAfterSeconds = this.getConfiguredQuotaStaleSeconds();
    type ScoredCandidate = {
      acc: Account;
      evalResult: StandbyCandidateEvaluation;
      tierRank: number;
      scored: StandbyRecommendationScore;
    };
    const allValidScored: ScoredCandidate[] = [];
    for (const acc of candidates) {
      const evalResult = evaluateStandbyCandidate(acc, cfg.monitored_model, {
        staleAfterSeconds,
        nowMs,
        minPercentage: cfg.candidate_min_percentage,
      });
      if (!evalResult) continue;
      const tierRank = this.subscriptionTierRank(acc);
      const cooldown = computeStandbyCooldownEstimate(acc, { isActive: false, nowMs });
      const scored = scoreStandbyCandidate({
        accountId: acc.id,
        tierRank,
        evaluationTier: evalResult.tier,
        remaining: evalResult.remaining,
        earliestResetMs: evalResult.earliestResetMs,
        cooldown,
        nowMs,
      });
      allValidScored.push({ acc, evalResult, tierRank, scored });
    }

    const soonestCoolingCandidate = findSoonestCoolingStandby(candidates, nowMs);

    if (allValidScored.length === 0) {
      return {
        currentAccount,
        bestCandidate: null,
        shouldSwitch: false,
        reason: buildNoCandidatesReason(soonestCoolingCandidate),
        bestCandidateScore: null,
        soonestCoolingCandidate,
      };
    }

    // 优先在付费高阶账号（ULTRA / PRO / 企业待确认）中挑选；仅当没有任何达标高阶账号时才回退考虑 FREE 账号
    const paidScored = allValidScored.filter(item => item.tierRank >= 2);
    const validScored = paidScored.length > 0 ? paidScored : allValidScored;

    let bestItem: ScoredCandidate;
    if (cfg.strategy === 'round_robin') {
      // 环形轮询：基于全局候选全集池 poolOrder 与游标选择下一个可用账号（包含 fresh/snapshot/cooldown_elapsed）
      const poolOrder = cfg.candidate_account_ids.length > 0
        ? cfg.candidate_account_ids
        : index.accounts.map(a => a.id);
      const cursorId = (cfg.last_switched_id && poolOrder.includes(cfg.last_switched_id))
        ? cfg.last_switched_id
        : currentId;
      const cursorIndex = cursorId ? poolOrder.indexOf(cursorId) : -1;
      if (cursorIndex !== -1) {
        let chosen: ScoredCandidate | undefined;
        for (let i = 1; i < poolOrder.length; i++) {
          const nextId = poolOrder[(cursorIndex + i) % poolOrder.length]!;
          if (nextId === currentId) continue;
          const candidate = validScored.find(item => item.acc.id === nextId);
          if (candidate) {
            chosen = candidate;
            break;
          }
        }
        bestItem = chosen ?? validScored[0]!;
      } else {
        bestItem = validScored[0]!;
      }
    } else {
      // Priority: 融合套餐等级、采样新鲜度、历史余量与 resetTime 冷却恢复状态的统一评分排序
      validScored.sort((a, b) => compareStandbyCandidateScores(a.scored, b.scored));
      bestItem = validScored[0]!;
    }

    const best = bestItem.acc;
    const bestDisplay = best.name ? `${best.name} (${best.email})` : best.email;
    // 当前为 PRO/ULTRA 而唯一候选为 FREE 时，除非当前账号已彻底耗尽（0%），否则不主动触发向免费账号的降级推荐
    const isDowngradeToFree = this.subscriptionTierRank(currentAccount) >= 2 && this.subscriptionTierRank(best) < 2;
    const effectiveShouldSwitch = isLow && (!isDowngradeToFree || (currentRem !== null && currentRem <= 0));

    const switchReason = buildStandbyRecommendationReason({
      effectiveShouldSwitch,
      isLow,
      isDowngradeToFree,
      currentRem,
      bestDisplay,
      bestScore: bestItem.scored,
    });

    return {
      currentAccount,
      bestCandidate: best,
      shouldSwitch: effectiveShouldSwitch,
      reason: switchReason,
      bestCandidateScore: bestItem.scored,
      soonestCoolingCandidate,
    };
  }


