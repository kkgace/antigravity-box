/**
 * AntigravityBox — Antigravity 应用生命周期（Windows 适配）。
 * 对齐上游 native/AssistantProcessLifecycle.swift 与 win32-helper app-graceful-close：
 * 1. 优雅请求退出（向可见主窗口发送 WM_CLOSE）；
 * 2. 轮询等待退出（默认永不强杀进程，仅在调用方显式传 confirmBackgroundExit 时才允许处理残留无窗口后台进程）；
 * 3. 带 --remote-debugging-port=0（及可选代理参数与环境变量）重新启动，并主动校验 DevToolsActivePort 生效。
 */
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runPowerShell } from './shell.js';
import { queryWin32ProcessIdentity } from './peb-env.js';
import { findProcessesUnderRoots, listAppProcesses, processPathOfPort } from './processes.js';
import { applicationTarget } from '../core/application-target.js';

export interface LaunchOptions {
  extraEnv?: Record<string, string | undefined>;
  extraArgs?: string[];
  clearProxyAll?: boolean;
}

export interface LaunchDebugPortSpec {
  exePath: string;
  cwd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface VerifiedKillTarget {
  pid: number;
  exePath: string;
  creationTime: number;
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

function normalizeWinPathLower(value: string): string {
  return value.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** 严格按目录边界（或精确 .exe 路径）校验进程可执行路径是否归属于指定安装根目录。 */
export function matchesAppInstallPath(procPath: string, appPath: string): boolean {
  const normProc = normalizeWinPathLower(procPath);
  const normApp = normalizeWinPathLower(appPath);
  if (!normProc || !normApp) return false;
  if (normApp.endsWith('.exe')) return normProc === normApp;
  return normProc === normApp || normProc.startsWith(normApp + '\\');
}

/** 构造按 AGBOX_APP_PATH 目录边界过滤带主窗口 Antigravity 进程的 PowerShell 脚本。 */
export function buildWindowedAntigravityScript(mode: 'quit' | 'count'): string {
  const filterBlock = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$rawRoot = $env:AGBOX_APP_PATH
$root = if ($rawRoot) { $rawRoot.Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant() } else { '' }
$rootIsExe = $root.EndsWith('.exe')
$targets = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
  if (($_.ProcessName -ine 'Antigravity') -or ($_.MainWindowHandle -eq 0)) { return $false }
  if (-not $root) { return $true }
  $pp = ''
  try { $pp = $_.Path } catch { $pp = '' }
  if (-not $pp) { return $false }
  $pl = $pp.Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
  if ($rootIsExe) { return $pl -eq $root }
  return ($pl -eq $root) -or $pl.StartsWith($root + '\\')
})
`.trim();
  if (mode === 'quit') {
    return `${filterBlock}
$count = 0
foreach ($p in $targets) { if ($p.CloseMainWindow()) { $count++ } }
Write-Output "requested=$count"`;
  }
  return `${filterBlock}
Write-Output "windowed=$($targets.Count)"`;
}

/** 构造带 PID 可执行路径与 StartTime 双重核验的安全强杀脚本，防 Windows PID 复用误杀。 */
export function buildVerifiedKillScript(): string {
  return `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$rawRoot = $env:AGBOX_APP_PATH
$root = if ($rawRoot) { $rawRoot.Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant() } else { '' }
$rootIsExe = $root.EndsWith('.exe')
$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AGBOX_KILL_TARGETS_B64))
$targets = @($json | ConvertFrom-Json)
$killed = 0
foreach ($t in $targets) {
  $pidVal = [int]$t.pid
  if ($pidVal -le 0) { continue }
  $expPath = if ($t.exePath) { ([string]$t.exePath).Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant() } else { '' }
  $expCt = [int64]$t.creationTime
  if (-not $expPath -or $expCt -le 0) { continue }
  $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
  if (-not $proc) { continue }
  try {
    $actualPath = ''
    try { $actualPath = $proc.Path } catch { $actualPath = '' }
    if (-not $actualPath) { continue }
    $actualNorm = $actualPath.Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
    if ($actualNorm -ne $expPath) { continue }
    if ($root) {
      $inRoot = if ($rootIsExe) { $actualNorm -eq $root } else { ($actualNorm -eq $root) -or $actualNorm.StartsWith($root + '\\') }
      if (-not $inRoot) { continue }
    }
    $actualCt = $null
    try { $actualCt = [int64]$proc.StartTime.ToFileTimeUtc() } catch { $actualCt = $null }
    if ($null -eq $actualCt) { continue }
    if ([Math]::Abs($actualCt - $expCt) -gt 10000) { continue }
    $proc.Kill()
    $killed++
  } catch {
  } finally {
    try { $proc.Dispose() } catch {}
  }
}
Write-Output "killed=$killed"
`.trim();
}

export function resolveLaunchExecutable(appPath: string): string {
  const trimmed = appPath.trim();
  if (!trimmed) return trimmed;
  try {
    if (statSync(trimmed).isDirectory()) {
      return join(trimmed, 'Antigravity.exe');
    }
  } catch {
    // 路径尚不存在或为可执行文件路径时保持原样
  }
  return trimmed;
}

/** 构造原生 child_process.spawn 启动 Antigravity 所需的参数与环境，避免 PowerShell 参数转义缺陷。 */
export function buildLaunchDebugPortSpec(
  appPath: string,
  options?: LaunchOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
): LaunchDebugPortSpec {
  const exePath = resolveLaunchExecutable(appPath);
  const args = ['--remote-debugging-port=0', ...(options?.extraArgs ?? [])];
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (options?.clearProxyAll) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'all_proxy') delete env[key];
    }
    env.ALL_PROXY = '';
    env.all_proxy = '';
  }
  if (options?.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v !== undefined) env[k] = v;
    }
  }
  return {
    exePath,
    cwd: dirname(exePath),
    args,
    env,
  };
}

/** 优雅请求 Antigravity 退出：仅向指定安装根路径下有主窗口的进程发送 WM_CLOSE（CloseMainWindow）。 */
export async function requestGracefulQuit(appPath: string): Promise<{ requested: number }> {
  const script = buildWindowedAntigravityScript('quit');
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

/** 以 --remote-debugging-port=0（及可选代理环境与额外参数）通过 Node.js 原生 spawn 启动 Antigravity。 */
export async function launchWithDebugPort(appPath: string, options?: LaunchOptions): Promise<void> {
  const spec = buildLaunchDebugPortSpec(appPath, options);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(spec.exePath, spec.args, {
      cwd: spec.cwd,
      detached: true,
      stdio: 'ignore',
      env: spec.env,
    });
    let settled = false;
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

/** 统计指定安装根路径下带主窗口的 Antigravity UI 进程数；探测失败返回 -1。 */
export async function countWindowedAntigravity(appPath?: string): Promise<number> {
  const script = buildWindowedAntigravityScript('count');
  const env = appPath && appPath.trim() ? { AGBOX_APP_PATH: appPath } : undefined;
  const out = (await runPowerShell(script, { timeoutMs: 10_000, env })).stdout;
  const m = /windowed=(\d+)/.exec(out);
  return m ? Number(m[1]) : -1;
}

/** 轮询等待带窗口的 UI 进程全部退出（无窗口 sidecar 不阻塞）；永不强杀，超时返回 false。 */
export async function waitForWindowedExit(appPath: string, timeoutMs = 20_000, pollMs = 150): Promise<boolean> {
  const resolvedAppPath = appPath || applicationTarget().appPath;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await countWindowedAntigravity(resolvedAppPath);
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
    const windowed = await countWindowedAntigravity(prefix);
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
  const stillWindowed = await countWindowedAntigravity(prefix);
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

  // 仅当调用方显式传入 confirmBackgroundExit: true 且已反复确认无可见窗口时，核验 PID 路径与 StartTime 后清理
  const recheckWindowed = await countWindowedAntigravity(prefix);
  if (recheckWindowed !== 0) {
    return { closed: false, remainingPids: remaining.map(p => p.pid), reason: 'visible_window_open' };
  }
  const verifiedTargets: VerifiedKillTarget[] = [];
  for (const proc of remaining) {
    if (!Number.isInteger(proc.pid) || proc.pid <= 0 || proc.pid === process.pid) continue;
    let exePath = proc.exePath;
    let creationTime = proc.creationTime;
    if (!exePath || typeof creationTime !== 'number' || !Number.isFinite(creationTime) || creationTime <= 0) {
      const id = await queryWin32ProcessIdentity(proc.pid).catch(() => null);
      if (!id || !id.alive || !id.sameUser || !id.exePath || !id.creationTime || id.creationTime <= 0) {
        continue;
      }
      exePath = id.exePath;
      creationTime = id.creationTime;
    }
    if (!matchesAppInstallPath(exePath, prefix)) continue;
    verifiedTargets.push({ pid: proc.pid, exePath, creationTime });
  }
  if (verifiedTargets.length > 0) {
    await runPowerShell(buildVerifiedKillScript(), {
      timeoutMs: 8_000,
      env: {
        AGBOX_APP_PATH: prefix,
        AGBOX_KILL_TARGETS_B64: Buffer.from(JSON.stringify(verifiedTargets), 'utf8').toString('base64'),
      },
    }).catch(() => {});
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
    const windowed = await countWindowedAntigravity(resolvedAppPath);
    if (windowed > 0) {
      const debugPortVerified = await verifyDevToolsPortReady(resolvedAppPath, profile, 12_000);
      return { ok: true, phase: 'relaunched', debugPortVerified };
    }
  }
  return { ok: false, phase: 'launch-failed' };
}
