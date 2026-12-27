/**
 * AntigravityBox — Antigravity 应用生命周期（Windows 适配）。
 * 对齐上游 native/AssistantProcessLifecycle.swift 与 win32-helper app-graceful-close：
 * 1. 优雅请求退出（向可见主窗口发送 WM_CLOSE）；
 * 2. 轮询等待退出（默认永不强杀进程，仅在调用方显式传 confirmBackgroundExit 时才允许处理残留无窗口后台进程）；
 * 3. 带 --remote-debugging-port=0（及可选代理参数与环境变量）重新启动，并主动校验 DevToolsActivePort 生效。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runPowerShell } from './shell.js';
import { findProcessesUnderRoots, listAppProcesses, processPathOfPort } from './processes.js';
import { applicationTarget } from '../core/application-target.js';

export interface LaunchOptions {
  extraEnv?: Record<string, string | undefined>;
  extraArgs?: string[];
  clearProxyAll?: boolean;
}

export interface GracefulCloseAppOptions {
  timeoutMs?: number;
  confirmBackgroundExit?: boolean;
  includeDetachedDaemons?: boolean;
  graceMs?: number;
}

export interface GracefulCloseAppResult {
  closed: boolean;
  remainingPids: number[];
  reason?: 'clean_exit' | 'background_resident' | 'background_terminated' | 'visible_window_open' | 'timeout' | 'uipi_access_denied';
}

/** 优雅请求 Antigravity 退出：向有主窗口的进程发送 WM_CLOSE（CloseMainWindow）。 */
export async function requestGracefulQuit(appPath: string): Promise<{ requested: number }> {
  const script = `
$targets = Get-Process -ErrorAction SilentlyContinue | Where-Object {
  ($_.ProcessName -ieq 'Antigravity') -and ($_.MainWindowHandle -ne 0)
}
$count = 0
foreach ($p in $targets) { if ($p.CloseMainWindow()) { $count++ } }
Write-Output "requested=$count"
`.trim();
  const out = (await runPowerShell(script, { timeoutMs: 10_000, env: { AGBOX_APP_PATH: appPath } })).stdout;
  const m = /requested=(\d+)/.exec(out);
  return { requested: m ? Number(m[1]) : 0 };
}

/** 轮询等待全部 Antigravity 进程退出；永不强杀，超时返回 false。 */
export async function waitForExit(appPath: string, timeoutMs = 20_000, pollMs = 150): Promise<boolean> {
  const target = applicationTarget();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const procs = await findProcessesUnderRoots([appPath || target.appPath]).catch(() => []);
    if (procs.length === 0) {
      await new Promise(r => setTimeout(r, 300));
      return true;
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  return false;
}

/** 以 --remote-debugging-port=0（及可选代理环境与额外参数）启动 Antigravity。 */
export async function launchWithDebugPort(appPath: string, options?: LaunchOptions): Promise<void> {
  const args = ['--remote-debugging-port=0', ...(options?.extraArgs ?? [])];
  const env: Record<string, string | undefined> = {
    AGBOX_APP_PATH: appPath,
    AGBOX_APP_ARGS_B64: Buffer.from(JSON.stringify(args), 'utf8').toString('base64'),
  };
  if (options?.clearProxyAll) {
    env.ALL_PROXY = '';
    env.all_proxy = '';
  }
  if (options?.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v !== undefined) env[k] = v;
    }
  }
  const script = `
$argList = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AGBOX_APP_ARGS_B64)) | ConvertFrom-Json
Start-Process -FilePath $env:AGBOX_APP_PATH -ArgumentList @($argList) -WorkingDirectory (Split-Path $env:AGBOX_APP_PATH)
Write-Output 'launched'
`.trim();
  const result = await runPowerShell(script, { timeoutMs: 15_000, env });
  if (result.code !== 0 || !result.stdout.includes('launched')) {
    throw new Error(result.stderr.trim().slice(0, 200) || `launch failed (powershell exit ${result.code})`);
  }
}

/** 统计带主窗口的 Antigravity UI 进程数；探测失败返回 -1。 */
export async function countWindowedAntigravity(): Promise<number> {
  const script = `
$count = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
  ($_.ProcessName -ieq 'Antigravity') -and ($_.MainWindowHandle -ne 0)
}).Count
Write-Output "windowed=$count"
`.trim();
  const out = (await runPowerShell(script, { timeoutMs: 10_000 })).stdout;
  const m = /windowed=(\d+)/.exec(out);
  return m ? Number(m[1]) : -1;
}

/** 轮询等待带窗口的 UI 进程全部退出（无窗口 sidecar 不阻塞）；永不强杀，超时返回 false。 */
export async function waitForWindowedExit(_appPath: string, timeoutMs = 20_000, pollMs = 150): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await countWindowedAntigravity();
    if (count === 0) {
      await new Promise(r => setTimeout(r, 300));
      return true;
    }
    if (count < 0) return false;
    await new Promise(r => setTimeout(r, pollMs));
  }
  return false;
}

/** 分阶段安全关闭指定安装前缀下的 Antigravity 进程（供 win32-helper appGracefulClose 调用）。 */
export async function gracefulCloseApp(
  prefix: string,
  options?: GracefulCloseAppOptions,
): Promise<GracefulCloseAppResult> {
  const closeTimeoutMs = Math.max(200, Math.floor(options?.timeoutMs ?? 8_000));
  const confirmBg = options?.confirmBackgroundExit === true;
  const includeDetached = confirmBg && options?.includeDetachedDaemons === true;
  const graceMs = Math.max(100, Math.floor(options?.graceMs ?? 2_500));

  const isTargetRole = (role: string) => role === 'ui' || (includeDetached && role === 'detached_daemon');
  const getMatched = async () => (await listAppProcesses([prefix])).filter(p => isTargetRole(p.role));

  const initial = await getMatched();
  if (initial.length === 0) {
    return { closed: true, remainingPids: [], reason: 'clean_exit' };
  }

  await requestGracefulQuit(prefix);
  const deadline = Date.now() + closeTimeoutMs;
  let zeroVisibleSince: number | null = null;
  const stableMs = Math.min(1200, Math.floor(closeTimeoutMs / 2));

  while (Date.now() < deadline) {
    const matched = await getMatched();
    if (matched.length === 0) {
      return { closed: true, remainingPids: [], reason: 'clean_exit' };
    }
    const windowed = await countWindowedAntigravity();
    if (windowed > 0) {
      zeroVisibleSince = null;
    } else if (windowed === 0) {
      if (zeroVisibleSince === null) zeroVisibleSince = Date.now();
      if (Date.now() - zeroVisibleSince >= stableMs) break;
    }
    await new Promise(r => setTimeout(r, 150));
  }

  const afterVisible = await getMatched();
  if (afterVisible.length === 0) {
    return { closed: true, remainingPids: [], reason: 'clean_exit' };
  }
  const stillWindowed = await countWindowedAntigravity();
  if (stillWindowed > 0) {
    return { closed: false, remainingPids: afterVisible.map(p => p.pid), reason: 'visible_window_open' };
  }

  // 等待无窗口驻留进程优雅退出 graceMs
  const graceEnd = Date.now() + graceMs;
  while (Date.now() < graceEnd) {
    const matched = await getMatched();
    if (matched.length === 0) {
      return { closed: true, remainingPids: [], reason: 'clean_exit' };
    }
    await new Promise(r => setTimeout(r, 150));
  }

  const remaining = await getMatched();
  if (remaining.length === 0) {
    return { closed: true, remainingPids: [], reason: 'clean_exit' };
  }
  if (!confirmBg) {
    return { closed: false, remainingPids: remaining.map(p => p.pid), reason: 'background_resident' };
  }

  // 仅当调用方显式传入 confirmBackgroundExit: true 且已反复确认无可见窗口时，清理无窗口驻留进程
  const recheckWindowed = await countWindowedAntigravity();
  if (recheckWindowed !== 0) {
    return { closed: false, remainingPids: remaining.map(p => p.pid), reason: 'visible_window_open' };
  }
  const pidsCsv = remaining.map(p => p.pid).filter(pid => pid > 0 && pid !== process.pid).join(',');
  if (pidsCsv) {
    await runPowerShell(
      `$ErrorActionPreference='SilentlyContinue'; @(${pidsCsv}) | ForEach-Object { Stop-Process -Id $_ -Force }`,
      { timeoutMs: 8_000 },
    ).catch(() => {});
  }
  await new Promise(r => setTimeout(r, 300));
  const finalRemaining = await getMatched();
  return {
    closed: finalRemaining.length === 0,
    remainingPids: finalRemaining.map(p => p.pid),
    reason: finalRemaining.length === 0 ? 'background_terminated' : 'timeout',
  };
}

/** 验证重启后 DevToolsActivePort 监听端口确属目标 Antigravity.exe。 */
async function verifyDevToolsPortReady(appPath: string, profile: string, timeoutMs = 15_000): Promise<boolean> {
  const portFile = join(profile, 'DevToolsActivePort');
  const expectedExe = join(appPath, 'Antigravity.exe').replace(/\//g, '\\').toLowerCase();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(portFile, 'utf8');
      const port = Number(content.split(/\r?\n/)[0]?.trim());
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        const owner = await processPathOfPort(port, { force: true }).catch(() => null);
        if (owner && owner.replace(/\//g, '\\').toLowerCase() === expectedExe) {
          return true;
        }
      }
    } catch { /* 等待 DevToolsActivePort 生成 */ }
    await new Promise(r => setTimeout(r, 350));
  }
  return false;
}

/** 上游 safeRelaunchAntigravityForDebug 的 Windows 等价闭环流程（已获用户确认后调用）。 */
export async function safeRelaunchForDebug(
  appPath: string,
  options?: LaunchOptions & { profile?: string; onBeforeLaunch?: () => void | Promise<void> },
): Promise<{ ok: boolean; phase: string; debugPortVerified?: boolean }> {
  const target = applicationTarget();
  const resolvedAppPath = appPath || target.appPath;
  const exeFile = join(resolvedAppPath, 'Antigravity.exe');
  const profile = options?.profile || target.profile;

  await requestGracefulQuit(resolvedAppPath);
  const uiExited = await waitForWindowedExit(resolvedAppPath);
  if (!uiExited) return { ok: false, phase: 'quit-timeout' };

  try { await options?.onBeforeLaunch?.(); } catch { /* 动画钩子异常不阻断启动 */ }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await launchWithDebugPort(exeFile, options);
    } catch {
      continue;
    }
    await new Promise(r => setTimeout(r, 1200));
    const windowed = await countWindowedAntigravity();
    if (windowed > 0) {
      const debugPortVerified = await verifyDevToolsPortReady(resolvedAppPath, profile, 12_000);
      return { ok: true, phase: 'relaunched', debugPortVerified };
    }
  }
  return { ok: false, phase: 'launch-failed' };
}
