// Ported from Enzoo404/gravitybox (MIT License) — https://github.com/Enzoo404/gravitybox
// Windows adaptation: AntigravityBox project（零 Rust 外部二进制依赖，全部能力委托给 windows/*.ts PowerShell + C# P/Invoke 实现）。
import { defaultAntigravityInstallDirs, isPathUnder, normalizePathForCompare } from './paths.js';
import { WindowsCredentialAdapter } from '../../windows/keyring.js';
import {
  inspectLanguageServers,
  queryPortOwners,
  listAppProcesses,
  listProcessTree,
  inspectProcessProxies,
  queryPeVersion,
  type ProxyInspectResult,
} from '../../windows/processes.js';
import {
  checkWin32FileOwner,
  queryWin32ProcessIdentity,
  readWin32SafeFile,
  verifyWin32Authenticode,
  type AuthenticodeVerifyResult,
  type Win32ProcessIdentity,
} from '../../windows/peb-env.js';
import { Win32HelperError } from '../../windows/errors.js';
import { gracefulCloseApp } from '../../windows/lifecycle.js';
import { moveBatchToRecycleBin } from '../../windows/trash.js';

export type { AuthenticodeVerifyResult, Win32ProcessIdentity };
export { Win32HelperError };

export interface Win32HelperOptions {
  helperPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface Win32LsProcess {
  pid: number;
  ppid?: number;
  exePath: string;
  cmdLine: string;
  ports: number[];
  csrfToken: string | null;
  creationTime?: number | null;
  attachedToUi?: boolean;
}

export interface Win32PortOwner {
  pid: number;
  exePath: string;
  localAddress: string;
  port: number;
}

export type Win32AppProcessRole = 'ui' | 'detached_daemon' | 'crashpad' | 'other';

export interface Win32AppProcess {
  pid: number;
  ppid?: number;
  exePath: string;
  cmdLine: string;
  role?: Win32AppProcessRole;
}

export interface Win32ProcessTreeEntry {
  pid: number;
  ppid: number;
  exeName: string;
  exePath: string;
  cmdLine: string;
}

export type WindowsDetachedDaemonKind = 'language_server' | 'sidecar';

export interface WindowsProcessClassification {
  uiRunning: boolean;
  insidersRunning: boolean;
  detachedDaemons: Array<{
    pid: number;
    ppid: number;
    kind: WindowsDetachedDaemonKind;
    exePath: string;
    cmdLine: string;
  }>;
  detachedDaemonKinds: WindowsDetachedDaemonKind[];
}

export type Win32GracefulCloseReason =
  | 'clean_exit'
  | 'background_resident'
  | 'background_terminated'
  | 'visible_window_open'
  | 'timeout'
  | (string & {});

export interface Win32GracefulCloseResult {
  closed: boolean;
  remainingPids: number[];
  reason?: Win32GracefulCloseReason;
}

export interface Win32GracefulCloseOptions extends Win32HelperOptions {
  closeTimeoutMs?: number;
  confirmBackgroundExit?: boolean;
  includeDetachedDaemons?: boolean;
  graceMs?: number;
}

export type Win32PipeVerifyReason =
  | 'pid_mismatch'
  | 'sid_mismatch'
  | 'integrity_mismatch'
  | 'exe_mismatch'
  | 'pipe_not_found'
  | (string & {});

export interface Win32VerifyPipeServerOptions extends Win32HelperOptions {
  expectedPid?: number;
  expectedExe?: string;
}

export interface Win32VerifyPipeServerResult {
  verified: boolean;
  pipeName: string;
  serverPid: number | null;
  sameUserSid: boolean;
  exePath: string;
  reason: Win32PipeVerifyReason | null;
}

export interface Win32FileOwnerResult {
  ownedByCurrentUser: boolean;
  isReparsePoint: boolean;
  reason: string | null;
}

export interface Win32PipeRequestOptions extends Win32HelperOptions {
  pipeName: string;
  expectedPid: number;
  expectedExe?: string;
  requestPayload: Record<string, unknown>;
}

export interface Win32PeVersion {
  fileVersion: string;
  productVersion: string;
  productName: string;
  companyName: string;
}

const WINDOWS_BUILTIN_BRIDGE_MARKER = 'powershell-win32-bridge';

export function resolveWin32HelperCandidates(explicitPath?: string): string[] {
  if (explicitPath?.trim()) return [explicitPath.trim()];
  return process.platform === 'win32' ? [WINDOWS_BUILTIN_BRIDGE_MARKER] : [];
}

export function resolveWin32HelperPath(
  explicitPath?: string,
  _existsFn?: (path: string) => boolean,
): string | null {
  if (explicitPath?.trim()) return explicitPath.trim();
  return process.platform === 'win32' ? WINDOWS_BUILTIN_BRIDGE_MARKER : null;
}

const credAdapter = new WindowsCredentialAdapter();

export async function credRead(
  service: string,
  account: string,
  _options?: Win32HelperOptions,
): Promise<string | null> {
  return credAdapter.readPassword(service, account);
}

export async function credWrite(
  service: string,
  account: string,
  value: string,
  _options?: Win32HelperOptions,
): Promise<void> {
  await credAdapter.writePassword(service, account, value);
}

export async function credDelete(
  service: string,
  account: string,
  _options?: Win32HelperOptions,
): Promise<{ deleted: boolean }> {
  return credAdapter.deletePasswordWithStatus(service, account);
}

export async function lsInspect(
  options?: Win32HelperOptions & { exeFilter?: string },
): Promise<Win32LsProcess[]> {
  options?.signal?.throwIfAborted();
  return inspectLanguageServers(options?.exeFilter);
}

export async function portOwner(
  port: number,
  options?: Win32HelperOptions,
): Promise<Win32PortOwner[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Win32HelperError('INVALID_PORT', `Invalid TCP port: ${String(port)}`);
  }
  options?.signal?.throwIfAborted();
  return queryPortOwners(port);
}

export async function appProcesses(
  prefixes: string[] = [],
  options?: Win32HelperOptions,
): Promise<Win32AppProcess[]> {
  options?.signal?.throwIfAborted();
  return listAppProcesses(prefixes);
}

export async function processTree(
  options?: Win32HelperOptions,
): Promise<Win32ProcessTreeEntry[]> {
  options?.signal?.throwIfAborted();
  return listProcessTree();
}

export async function proxyInspect(
  prefixes: string[],
  options?: Win32HelperOptions,
): Promise<ProxyInspectResult[]> {
  options?.signal?.throwIfAborted();
  return inspectProcessProxies(prefixes);
}

function windowsExeBasenameLower(exePath: string, cmdLine: string): string {
  const norm = normalizePathForCompare(exePath || '', 'win32');
  if (norm) {
    const slash = norm.lastIndexOf('/');
    return slash >= 0 ? norm.slice(slash + 1) : norm;
  }
  const trimmed = cmdLine.trim();
  if (!trimmed) return '';
  const firstToken = trimmed.startsWith('"')
    ? trimmed.slice(1, Math.max(1, trimmed.indexOf('"', 1)))
    : (trimmed.split(/\s+/)[0] ?? '');
  const normTok = normalizePathForCompare(firstToken, 'win32');
  const slash = normTok.lastIndexOf('/');
  return slash >= 0 ? normTok.slice(slash + 1) : normTok;
}

const WINDOWS_INSIDERS_PATH_RE = /\/antigravity(?:\s*-\s*|\s+)insiders(?:\/|$)/i;
const WINDOWS_INSIDERS_EXE_RE = /^antigravity(?:\s*-\s*|\s+)insiders\.exe$/i;

export function classifyWindowsProcesses(
  processes: Win32AppProcess[],
  stableAppPath: string,
  installDirs: string[] = defaultAntigravityInstallDirs(),
): WindowsProcessClassification {
  const cleanDir = (dir: string) => dir.replace(/[\\/]+$/, '');
  const stableRoots = Array.from(new Set([
    stableAppPath,
    ...installDirs.map((dir) => `${cleanDir(dir)}\\Antigravity`),
  ].filter(Boolean)));
  const insidersRoots = Array.from(new Set(
    installDirs.flatMap((dir) => {
      const base = cleanDir(dir);
      return [
        `${base}\\Antigravity - Insiders`,
        `${base}\\Antigravity Insiders`,
        `${base}\\Antigravity-Insiders`,
      ];
    }),
  ));
  const isInsidersProcess = (proc: Win32AppProcess, exeName: string): boolean => {
    if (insidersRoots.some((root) => isPathUnder(proc.exePath, root, 'win32'))) return true;
    const normExe = normalizePathForCompare(proc.exePath, 'win32');
    return WINDOWS_INSIDERS_PATH_RE.test(normExe) || WINDOWS_INSIDERS_EXE_RE.test(exeName);
  };

  const byPid = new Map<number, Win32AppProcess>();
  const uiRootPids = new Set<number>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    const exeName = windowsExeBasenameLower(proc.exePath, proc.cmdLine);
    if (proc.role === 'crashpad' || exeName === 'chrome_crashpad_handler.exe') continue;
    if (isInsidersProcess(proc, exeName)) continue;
    if (proc.role === 'ui' || (proc.role === undefined && exeName === 'antigravity.exe')) {
      uiRootPids.add(proc.pid);
    }
  }

  const hasUiAncestor = (proc: Win32AppProcess): boolean => {
    if (typeof proc.ppid !== 'number' || proc.ppid <= 0) return false;
    const visited = new Set<number>([proc.pid]);
    let cur = proc.ppid;
    while (cur > 0 && !visited.has(cur)) {
      if (uiRootPids.has(cur)) return true;
      visited.add(cur);
      const parent = byPid.get(cur);
      if (!parent || typeof parent.ppid !== 'number' || parent.ppid <= 0) break;
      cur = parent.ppid;
    }
    return false;
  };

  let uiRunning = false;
  let insidersRunning = false;
  const detachedDaemons: WindowsProcessClassification['detachedDaemons'] = [];

  for (const proc of processes) {
    const exeName = windowsExeBasenameLower(proc.exePath, proc.cmdLine);
    if (
      proc.role === 'crashpad' ||
      exeName === 'chrome_crashpad_handler.exe' ||
      proc.cmdLine.toLowerCase().includes('chrome_crashpad_handler')
    ) {
      continue;
    }
    if (isInsidersProcess(proc, exeName)) {
      insidersRunning = true;
      continue;
    }
    const matchesStable = stableRoots.some((root) => isPathUnder(proc.exePath, root, 'win32'));
    if (!matchesStable && proc.role === undefined) {
      continue;
    }

    if (proc.role === 'detached_daemon') {
      const kind: WindowsDetachedDaemonKind = exeName.includes('language_server') ? 'language_server' : 'sidecar';
      detachedDaemons.push({
        pid: proc.pid,
        ppid: proc.ppid ?? 0,
        kind,
        exePath: proc.exePath,
        cmdLine: proc.cmdLine,
      });
      continue;
    }

    if (proc.role === 'ui') {
      uiRunning = true;
      continue;
    }

    const isLsExe = exeName.startsWith('language_server');
    const isSidecarCmd =
      proc.cmdLine.includes('sidecar_sdk') && !/--type=(renderer|gpu-process|utility|zygote|broker|ppapi)\b/i.test(proc.cmdLine);
    if (proc.role === undefined && (isLsExe || isSidecarCmd)) {
      const attachedToUi = typeof proc.ppid === 'number' && proc.ppid > 0
        ? hasUiAncestor(proc)
        : uiRootPids.size > 0;
      if (!attachedToUi) {
        detachedDaemons.push({
          pid: proc.pid,
          ppid: proc.ppid ?? 0,
          kind: isLsExe ? 'language_server' : 'sidecar',
          exePath: proc.exePath,
          cmdLine: proc.cmdLine,
        });
        continue;
      }
    }

    uiRunning = true;
  }

  const presentKinds = new Set(detachedDaemons.map((d) => d.kind));
  const detachedDaemonKinds: WindowsDetachedDaemonKind[] = (['language_server', 'sidecar'] as const).filter((k) =>
    presentKinds.has(k),
  );

  return {
    uiRunning,
    insidersRunning,
    detachedDaemons,
    detachedDaemonKinds,
  };
}

export async function appGracefulClose(
  prefix: string,
  options?: Win32GracefulCloseOptions,
): Promise<Win32GracefulCloseResult> {
  return gracefulCloseApp(prefix, {
    timeoutMs: options?.closeTimeoutMs,
    confirmBackgroundExit: options?.confirmBackgroundExit,
    includeDetachedDaemons: options?.includeDetachedDaemons,
    graceMs: options?.graceMs,
  });
}

export async function verifyPipeServer(
  pipeName: string,
  _options?: Win32VerifyPipeServerOptions,
): Promise<Win32VerifyPipeServerResult> {
  // Electron 主进程内直调不走外部 Pipe；保留桩签名以兼容平台接口测试。
  return {
    verified: false,
    pipeName,
    serverPid: null,
    sameUserSid: false,
    exePath: '',
    reason: 'pipe_not_found',
  };
}

export async function checkFileOwner(
  filePath: string,
  options?: Win32HelperOptions,
): Promise<Win32FileOwnerResult> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'filePath must be a non-empty string');
  }
  return checkWin32FileOwner(filePath, options?.timeoutMs ?? 8_000);
}

export async function readSafeFile(
  filePath: string,
  maxBytes: number,
  options?: Win32HelperOptions,
): Promise<Buffer> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'filePath must be a non-empty string');
  }
  const safeMaxBytes = Math.max(1, Math.min(4 * 1024 * 1024, Math.floor(maxBytes)));
  const res = await readWin32SafeFile(filePath, safeMaxBytes, options?.timeoutMs ?? 8_000);
  if (!res.ok || !res.contentBase64) {
    throw new Win32HelperError(res.code || 'HELPER_ERROR', res.error || 'readSafeFile failed');
  }
  const decoded = Buffer.from(res.contentBase64, 'base64');
  if (decoded.byteLength > safeMaxBytes) {
    throw new Win32HelperError('FILE_TOO_LARGE', `file exceeded ${safeMaxBytes} bytes`);
  }
  return decoded;
}

export async function sendAuthenticatedPipeRequest(
  _options: Win32PipeRequestOptions,
): Promise<string> {
  throw new Win32HelperError('PIPE_UNSUPPORTED', 'Electron main-process IPC does not use external pipe-request');
}

export async function trashMove(
  paths: string[],
  _options?: Win32HelperOptions,
): Promise<{ moved: string[] }> {
  const cleaned = paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
  if (cleaned.length === 0) return { moved: [] };
  return moveBatchToRecycleBin(cleaned);
}

export async function peVersion(
  exePath: string,
  _options?: Win32HelperOptions,
): Promise<Win32PeVersion> {
  return queryPeVersion(exePath);
}

export async function verifyAuthenticode(
  filePath: string,
  options?: Win32HelperOptions,
): Promise<AuthenticodeVerifyResult> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'filePath must be a non-empty string');
  }
  return verifyWin32Authenticode(filePath, options?.timeoutMs ?? 10_000);
}

export async function queryProcessIdentity(
  pid: number,
  options?: Win32HelperOptions,
): Promise<Win32ProcessIdentity> {
  return queryWin32ProcessIdentity(pid, options?.timeoutMs ?? 6_000);
}
