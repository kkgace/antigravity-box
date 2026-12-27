/**
 * AntigravityBox — 一键「安全切换并重启」五阶段编排状态机（P0-2）。
 *
 * 严格遵循五阶段流转与不强杀底线：
 * 1. graceful_quit : 通过 windows/lifecycle.ts 发送 WM_CLOSE 优雅请求 Antigravity 退出；
 * 2. wait_exit     : 轮询 windows/processes.ts 等待 Antigravity.exe 与 language_server 清退（默认 15s 超时），
 *                    实时汇报进度；绝不执行 taskkill /F 或 Stop-Process -Force，超时安全中止并提示手动保存退出；
 * 3. switch        : 调用既有 core/account-switch.ts 四阶段事务切号；
 * 4. sync_cli      : 按偏好开关调用 core/agy-cli-sync.ts 同步 agy CLI（失败绝不破坏已提交的桌面切号，返回结构化告警）；
 * 5. relaunch      : 清除实时端点缓存并通过 windows/lifecycle.ts 的 launchWithDebugPort 以 --remote-debugging-port=0 重启。
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  launchWithDebugPort,
  requestGracefulQuit,
  resolveLaunchExecutable,
  type LaunchOptions,
} from '../windows/lifecycle.js';
import { findProcessesUnderRoots, type ProcessInfo } from '../windows/processes.js';
import { clearLiveEndpointCache } from './account-probe.js';
import { syncAgyCliCredentials, type AgyCliSyncOptions, type AgyCliSyncResult } from './agy-cli-sync.js';
import type { Account } from './account-quota.js';
import { sanitizeError } from './files.js';
import { defaultAntigravityInstallDirs } from './platform/index.js';

export type AccountSwitchFlowStage =
  | 'idle'
  | 'graceful_quit'
  | 'wait_exit'
  | 'switch'
  | 'sync_cli'
  | 'relaunch'
  | 'completed'
  | 'aborted'
  | 'failed';

export interface AccountSwitchFlowStatus {
  flowId: string | null;
  inFlight: boolean;
  targetAccountId: string | null;
  targetEmail: string | null;
  stage: AccountSwitchFlowStage;
  stageIndex: number;
  totalStages: number;
  progressPct: number;
  message: string;
  elapsedMs: number;
  timeoutMs: number;
  remainingPids: number[];
  cliSync: AgyCliSyncResult | null;
  warnings: string[];
  error: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
}

export interface AccountSwitchFlowResult {
  ok: boolean;
  aborted: boolean;
  switched: boolean;
  relaunched: boolean;
  stage: AccountSwitchFlowStage;
  reason?: string;
  switchedTo?: string;
  remainingPids?: number[];
  cliSync?: AgyCliSyncResult | null;
  warnings: string[];
  message: string;
  error?: string;
  status: AccountSwitchFlowStatus;
}

export interface RunningProcessSample {
  pid: number;
  name?: string;
  path?: string;
}

export interface AccountSwitchFlowDeps {
  requestGracefulQuit?: (appPath: string) => Promise<{ requested: number }>;
  listRunningProcesses?: (appPath: string) => Promise<RunningProcessSample[]>;
  switchAccount: (
    id: string,
    target?: 'all' | 'app',
    options?: { syncCli?: boolean },
  ) => Promise<{ switchedTo: string; message: string; cliSynced?: number; cliWarnings?: string[] }>;
  getAccount: (id: string) => Promise<Account | null>;
  getRecoveryInfo?: () => Promise<{ available?: boolean; pending?: boolean; status?: string }>;
  syncAgyCli?: (account: Account, options: AgyCliSyncOptions) => Promise<AgyCliSyncResult>;
  launchWithDebugPort?: (exePath: string, options?: LaunchOptions) => Promise<void>;
  buildLaunchOptions?: () => Promise<LaunchOptions>;
  clearLiveEndpointCache?: () => void;
  invalidateCaches?: () => void;
  onBeforeLaunch?: () => void | Promise<void>;
  onLaunchFailed?: () => void | Promise<void>;
  onAfterRelaunch?: () => void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface AccountSwitchFlowConfig {
  appPath: string;
  stateDir: string;
  geminiDir?: string;
  appDataDir?: string;
  waitExitTimeoutMs?: number;
  pollIntervalMs?: number;
  settleDelayMs?: number;
  onProgress?: (status: AccountSwitchFlowStatus) => void;
}

export interface AccountSwitchFlowExecuteOptions {
  targetAccountId: string;
  syncAgyCli?: boolean;
  waitExitTimeoutMs?: number;
  pollIntervalMs?: number;
  settleDelayMs?: number;
  onProgress?: (status: AccountSwitchFlowStatus) => void;
  onBeforeLaunch?: () => void | Promise<void>;
  onLaunchFailed?: () => void | Promise<void>;
  onAfterRelaunch?: () => void | Promise<void>;
}

export const DEFAULT_WAIT_EXIT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 300;
const DEFAULT_SETTLE_DELAY_MS = 300;
const TOTAL_STAGES = 5;

const BLOCKING_IMAGE_NAMES = [
  'Antigravity.exe',
  'language_server.exe',
  'language_server_windows_x64.exe',
  'language_server_windows_arm64.exe',
];

/** 判断进程是否属于需等待清退的 Antigravity / language_server 进程（排除 crashpad 与 agy CLI）。 */
export function isBlockingAntigravityProcess(proc: Pick<ProcessInfo, 'name' | 'path'>): boolean {
  const nameLower = (proc.name || proc.path?.split(/[\\/]/).pop() || '').trim().toLowerCase();
  if (!nameLower) return false;
  if (nameLower === 'chrome_crashpad_handler.exe') return false;
  if (nameLower === 'agy.exe' || nameLower === 'agy-cli.exe') return false;
  if (nameLower === 'antigravity.exe') return true;
  if (nameLower.startsWith('language_server')) return true;
  return true;
}

async function defaultListRunningProcesses(appPath: string): Promise<RunningProcessSample[]> {
  const roots = new Set<string>();
  if (appPath && appPath.trim()) roots.add(appPath.trim());
  for (const dir of defaultAntigravityInstallDirs()) {
    roots.add(join(dir, 'Antigravity'));
    roots.add(join(dir, 'Antigravity - Insiders'));
    roots.add(join(dir, 'Antigravity Insiders'));
    roots.add(join(dir, 'Antigravity-Insiders'));
  }
  const list = await findProcessesUnderRoots(Array.from(roots), {
    imageNames: BLOCKING_IMAGE_NAMES,
    force: true,
  });
  return list
    .filter(isBlockingAntigravityProcess)
    .map(p => ({ pid: p.pid, name: p.name, path: p.path }));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createIdleStatus(): AccountSwitchFlowStatus {
  return {
    flowId: null,
    inFlight: false,
    targetAccountId: null,
    targetEmail: null,
    stage: 'idle',
    stageIndex: 0,
    totalStages: TOTAL_STAGES,
    progressPct: 0,
    message: '',
    elapsedMs: 0,
    timeoutMs: DEFAULT_WAIT_EXIT_TIMEOUT_MS,
    remainingPids: [],
    cliSync: null,
    warnings: [],
    error: null,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
  };
}

function describeRemainingProcesses(procs: RunningProcessSample[]): string {
  const hasUi = procs.some(p => (p.name ?? '').toLowerCase() === 'antigravity.exe');
  const hasLs = procs.some(p => (p.name ?? '').toLowerCase().startsWith('language_server'));
  if (hasUi && hasLs) return 'Antigravity.exe 与 language_server';
  if (hasLs) return 'language_server';
  if (hasUi) return 'Antigravity.exe';
  return 'Antigravity 相关进程';
}

export class AccountSwitchFlowOrchestrator {
  private status: AccountSwitchFlowStatus = createIdleStatus();

  constructor(
    private readonly config: AccountSwitchFlowConfig,
    private readonly deps: AccountSwitchFlowDeps,
  ) {}

  getStatus(): AccountSwitchFlowStatus {
    return structuredClone(this.status);
  }

  isRunning(): boolean {
    return this.status.inFlight;
  }

  async execute(options: AccountSwitchFlowExecuteOptions): Promise<AccountSwitchFlowResult> {
    if (this.status.inFlight) {
      const msg = '已有安全切号流程正在执行中，请等待当前流程完成后再操作';
      return {
        ok: false,
        aborted: true,
        switched: false,
        relaunched: false,
        stage: this.status.stage,
        reason: 'in_flight',
        warnings: [],
        message: msg,
        error: msg,
        status: this.getStatus(),
      };
    }

    const nowFn = this.deps.now ?? Date.now;
    const sleepFn = this.deps.sleep ?? defaultSleep;
    const requestQuitFn = this.deps.requestGracefulQuit ?? requestGracefulQuit;
    const listProcsFn = this.deps.listRunningProcesses ?? defaultListRunningProcesses;
    const syncCliFn = this.deps.syncAgyCli ?? syncAgyCliCredentials;
    const launchFn = this.deps.launchWithDebugPort ?? launchWithDebugPort;
    const clearEndpointFn = this.deps.clearLiveEndpointCache ?? clearLiveEndpointCache;

    const waitTimeoutMs = Math.max(
      200,
      Math.floor(options.waitExitTimeoutMs ?? this.config.waitExitTimeoutMs ?? DEFAULT_WAIT_EXIT_TIMEOUT_MS),
    );
    const pollIntervalMs = Math.max(
      10,
      Math.floor(options.pollIntervalMs ?? this.config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    const settleDelayMs = Math.max(
      0,
      Math.floor(options.settleDelayMs ?? this.config.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS),
    );
    const syncAgyCli = options.syncAgyCli !== false;
    const flowId = randomUUID();
    const flowStartedMs = nowFn();
    const startedIso = new Date(flowStartedMs).toISOString();
    const warnings: string[] = [];

    const emit = (patch: Partial<AccountSwitchFlowStatus>) => {
      const currentMs = nowFn();
      this.status = {
        ...this.status,
        ...patch,
        elapsedMs: Math.max(0, currentMs - flowStartedMs),
        updatedAt: new Date(currentMs).toISOString(),
        warnings: [...warnings],
      };
      const snapshot = this.getStatus();
      try { this.config.onProgress?.(snapshot); } catch {}
      try { options.onProgress?.(snapshot); } catch {}
    };

    // 前置校验：在请求 Antigravity 退出前先确认目标账号有效且无阻塞恢复点
    const targetAccount = await this.deps.getAccount(options.targetAccountId);
    if (!targetAccount || targetAccount.disabled || targetAccount.validation_blocked) {
      const msg = '目标账号不可用，已取消切换';
      this.status = {
        ...createIdleStatus(),
        flowId,
        targetAccountId: options.targetAccountId,
        targetEmail: targetAccount?.email ?? null,
        stage: 'failed',
        message: msg,
        error: msg,
        startedAt: startedIso,
        updatedAt: startedIso,
        finishedAt: startedIso,
        timeoutMs: waitTimeoutMs,
      };
      return {
        ok: false,
        aborted: false,
        switched: false,
        relaunched: false,
        stage: 'failed',
        reason: 'account_unavailable',
        warnings: [],
        message: msg,
        error: msg,
        status: this.getStatus(),
      };
    }
    if (!targetAccount.token?.refresh_token) {
      const msg = '目标账号缺少有效刷新凭据，请先刷新或重新授权后再切换';
      this.status = {
        ...createIdleStatus(),
        flowId,
        targetAccountId: targetAccount.id,
        targetEmail: targetAccount.email,
        stage: 'failed',
        message: msg,
        error: msg,
        startedAt: startedIso,
        updatedAt: startedIso,
        finishedAt: startedIso,
        timeoutMs: waitTimeoutMs,
      };
      return {
        ok: false,
        aborted: false,
        switched: false,
        relaunched: false,
        stage: 'failed',
        reason: 'missing_refresh_token',
        warnings: [],
        message: msg,
        error: msg,
        status: this.getStatus(),
      };
    }
    if (this.deps.getRecoveryInfo) {
      const rec = await this.deps.getRecoveryInfo().catch(() => null);
      if (rec?.pending) {
        const msg = '检测到上一次切号恢复点尚未完成，请先撤销或清理恢复点后再执行一键切换';
        this.status = {
          ...createIdleStatus(),
          flowId,
          targetAccountId: targetAccount.id,
          targetEmail: targetAccount.email,
          stage: 'failed',
          message: msg,
          error: msg,
          startedAt: startedIso,
          updatedAt: startedIso,
          finishedAt: startedIso,
          timeoutMs: waitTimeoutMs,
        };
        return {
          ok: false,
          aborted: false,
          switched: false,
          relaunched: false,
          stage: 'failed',
          reason: 'previous_incomplete',
          warnings: [],
          message: msg,
          error: msg,
          status: this.getStatus(),
        };
      }
    }

    this.status = {
      ...createIdleStatus(),
      flowId,
      inFlight: true,
      targetAccountId: targetAccount.id,
      targetEmail: targetAccount.email,
      stage: 'graceful_quit',
      stageIndex: 1,
      progressPct: 10,
      message: '正在检测并优雅请求 Antigravity 退出…',
      timeoutMs: waitTimeoutMs,
      startedAt: startedIso,
      updatedAt: startedIso,
    };
    emit({});

    try {
      // ===== 阶段 1：graceful_quit =====
      const initialProcs = await listProcsFn(this.config.appPath);
      if (initialProcs.length > 0) {
        emit({
          stage: 'graceful_quit',
          stageIndex: 1,
          progressPct: 15,
          remainingPids: initialProcs.map(p => p.pid),
          message: '已向 Antigravity 发送 WM_CLOSE 优雅退出请求…',
        });
        await requestQuitFn(this.config.appPath);

        // ===== 阶段 2：wait_exit（绝不强杀，超时安全中止） =====
        const waitStartMs = nowFn();
        const deadlineMs = waitStartMs + waitTimeoutMs;
        let remaining = await listProcsFn(this.config.appPath);

        while (remaining.length > 0) {
          const curMs = nowFn();
          const waitedMs = Math.max(0, curMs - waitStartMs);
          if (curMs >= deadlineMs) {
            const pids = remaining.map(p => p.pid);
            const procDesc = describeRemainingProcesses(remaining);
            const abortMsg = `等待 ${procDesc} 退出超时（${Math.round(waitTimeoutMs / 1000)}s，未执行强制关闭）。请先在 Antigravity 中保存未保存的工作并手动完全退出，然后重试切换。`;
            const finishedIso = new Date(curMs).toISOString();
            emit({
              inFlight: false,
              stage: 'aborted',
              stageIndex: 2,
              progressPct: 40,
              remainingPids: pids,
              message: abortMsg,
              error: abortMsg,
              finishedAt: finishedIso,
            });
            return {
              ok: false,
              aborted: true,
              switched: false,
              relaunched: false,
              stage: 'aborted',
              reason: 'wait_exit_timeout',
              remainingPids: pids,
              warnings: [...warnings],
              message: abortMsg,
              error: abortMsg,
              status: this.getStatus(),
            };
          }

          const ratio = Math.min(0.95, waitedMs / waitTimeoutMs);
          const pct = Math.round(20 + ratio * 25);
          const procDesc = describeRemainingProcesses(remaining);
          emit({
            stage: 'wait_exit',
            stageIndex: 2,
            progressPct: pct,
            remainingPids: remaining.map(p => p.pid),
            message: `等待 ${procDesc} 优雅退出…（${(waitedMs / 1000).toFixed(1)}s / ${Math.round(waitTimeoutMs / 1000)}s，剩余 ${remaining.length} 个进程）`,
          });

          const stepMs = Math.min(pollIntervalMs, Math.max(10, deadlineMs - curMs));
          await sleepFn(stepMs);
          remaining = await listProcsFn(this.config.appPath);
        }

        if (settleDelayMs > 0) {
          await sleepFn(settleDelayMs);
          const afterSettle = await listProcsFn(this.config.appPath);
          if (afterSettle.length > 0) {
            const pids = afterSettle.map(p => p.pid);
            const abortMsg = '检测到 Antigravity 后台进程尚未完全释放（未执行强制关闭）。请确认已保存并手动退出后再试。';
            const finishedIso = new Date(nowFn()).toISOString();
            emit({
              inFlight: false,
              stage: 'aborted',
              stageIndex: 2,
              progressPct: 40,
              remainingPids: pids,
              message: abortMsg,
              error: abortMsg,
              finishedAt: finishedIso,
            });
            return {
              ok: false,
              aborted: true,
              switched: false,
              relaunched: false,
              stage: 'aborted',
              reason: 'wait_exit_timeout',
              remainingPids: pids,
              warnings: [...warnings],
              message: abortMsg,
              error: abortMsg,
              status: this.getStatus(),
            };
          }
        }
      } else {
        emit({
          stage: 'wait_exit',
          stageIndex: 2,
          progressPct: 45,
          remainingPids: [],
          message: 'Antigravity 当前未运行，直接进入安全切号…',
        });
      }

      // ===== 阶段 3：switch（四阶段事务切号） =====
      emit({
        stage: 'switch',
        stageIndex: 3,
        progressPct: 55,
        remainingPids: [],
        message: '正在执行四阶段事务切号（钥匙串 + 账号索引 + state.vscdb）…',
      });
      // 关闭 switchAccount 内置 CLI 同步，统一由阶段 4 的 core/agy-cli-sync.ts 编排并受开关控制
      const switchRes = await this.deps.switchAccount(targetAccount.id, 'all', { syncCli: false });

      // ===== 阶段 4：sync_cli（失败不破坏已提交的桌面切号） =====
      emit({
        stage: 'sync_cli',
        stageIndex: 4,
        progressPct: 75,
        message: syncAgyCli ? '正在联动同步 agy CLI 凭据…' : '已按偏好跳过 agy CLI 凭据同步',
      });
      let cliSyncResult: AgyCliSyncResult | null = null;
      try {
        const freshAccount = (await this.deps.getAccount(targetAccount.id).catch(() => null)) ?? targetAccount;
        cliSyncResult = await syncCliFn(freshAccount, {
          enabled: syncAgyCli,
          stateDir: this.config.stateDir,
          geminiDir: this.config.geminiDir,
          appDataDir: this.config.appDataDir,
        });
        if (cliSyncResult.status === 'not_found') {
          warnings.push(cliSyncResult.message);
        } else if (cliSyncResult.status === 'partial' || cliSyncResult.status === 'failed') {
          warnings.push(cliSyncResult.message);
          for (const w of cliSyncResult.warnings) {
            warnings.push(w.message);
          }
        }
      } catch (cliErr) {
        const cleanCliErr = sanitizeError(cliErr instanceof Error ? cliErr.message : String(cliErr));
        cliSyncResult = {
          status: 'failed',
          enabled: syncAgyCli,
          syncedPaths: [],
          skippedPaths: [],
          warnings: [{ path: 'agy-cli', code: 'write_failed', message: cleanCliErr }],
          backupPath: null,
          keychainSynced: false,
          message: `agy CLI 同步出现非致命错误（桌面切号已提交）：${cleanCliErr}`,
        };
        warnings.push(cliSyncResult.message);
      }

      emit({
        stage: 'sync_cli',
        stageIndex: 4,
        progressPct: 82,
        cliSync: cliSyncResult,
        message: cliSyncResult?.message ?? 'agy CLI 同步阶段完成',
      });

      // ===== 阶段 5：relaunch（清除端点缓存并以 --remote-debugging-port=0 重启） =====
      emit({
        stage: 'relaunch',
        stageIndex: 5,
        progressPct: 90,
        cliSync: cliSyncResult,
        message: '正在清除端点缓存并以调试端口重启 Antigravity…',
      });

      try { clearEndpointFn(); } catch {}
      try { this.deps.invalidateCaches?.(); } catch {}

      let relaunched = false;
      try {
        await (options.onBeforeLaunch ?? this.deps.onBeforeLaunch)?.();
      } catch {
        // 启动前钩子（如开机动画）异常不阻断启动
      }

      try {
        const launchOpts = (await this.deps.buildLaunchOptions?.().catch(() => ({}))) ?? {};
        const exePath = resolveLaunchExecutable(this.config.appPath);
        await launchFn(exePath, launchOpts);
        relaunched = true;
      } catch (launchErr) {
        try { await (options.onLaunchFailed ?? this.deps.onLaunchFailed)?.(); } catch {}
        const cleanLaunchErr = sanitizeError(launchErr instanceof Error ? launchErr.message : String(launchErr));
        warnings.push(`账号已安全切换，但自动重启 Antigravity 失败（${cleanLaunchErr}），请手动重新打开 Antigravity`);
      }

      if (relaunched) {
        try { await (options.onAfterRelaunch ?? this.deps.onAfterRelaunch)?.(); } catch {}
      }

      const finalMsg = relaunched
        ? (cliSyncResult?.status === 'synced'
            ? `已安全切换至 ${switchRes.switchedTo}，同步 agy CLI 并以调试模式重启 Antigravity`
            : `已安全切换至 ${switchRes.switchedTo} 并以调试模式重启 Antigravity`)
        : `已安全切换至 ${switchRes.switchedTo}，请手动重新打开 Antigravity`;

      const finishedIso = new Date(nowFn()).toISOString();
      emit({
        inFlight: false,
        stage: 'completed',
        stageIndex: 5,
        progressPct: 100,
        cliSync: cliSyncResult,
        message: finalMsg,
        error: null,
        finishedAt: finishedIso,
      });

      return {
        ok: true,
        aborted: false,
        switched: true,
        relaunched,
        stage: 'completed',
        switchedTo: switchRes.switchedTo,
        cliSync: cliSyncResult,
        warnings: [...warnings],
        message: finalMsg,
        status: this.getStatus(),
      };
    } catch (error) {
      const cleanErr = sanitizeError(error instanceof Error ? error.message : String(error));
      const finishedIso = new Date(nowFn()).toISOString();
      emit({
        inFlight: false,
        stage: 'failed',
        message: `安全切号失败：${cleanErr}`,
        error: cleanErr,
        finishedAt: finishedIso,
      });
      return {
        ok: false,
        aborted: false,
        switched: false,
        relaunched: false,
        stage: 'failed',
        reason: 'switch_error',
        warnings: [...warnings],
        message: `安全切号失败：${cleanErr}`,
        error: cleanErr,
        status: this.getStatus(),
      };
    }
  }
}
