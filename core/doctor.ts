/**
 * AntigravityBox — Windows 环境深度体检与安全引导编排器（P2-1）。
 *
 * 四大底线：
 * 1. 零侵入：绝不修改官方安装目录、`app.asar`、官方原有快捷方式或 `HKLM` 注册表；
 * 2. 纯本地优先：不发起外部网络请求（回环可达性仅探测本机 127.0.0.1 / ::1 代理端口）；
 * 3. 零第三方运行时依赖：全部基于 Node.js 标准库与内置 WinPS 5.1 常驻 Worker；
 * 4. 所有写操作（创建独立调试快捷方式）均须用户明确触发，且严格限制于用户态桌面/开始菜单并校验重解析点。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile, stat } from 'node:fs/promises';
import * as net from 'node:net';
import { arch as osArch, homedir, release as osRelease, userInfo } from 'node:os';
import { dirname, join, win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import {
  detectInstalledChannels,
  probeBundleCapabilities,
  resolveBundleLayout,
} from './application-target.js';
import {
  discover,
  inspectBundle,
  isTrustedGooglePublisher,
  type Endpoint,
} from './discovery.js';
import {
  getRuntimeProxyConfig,
  parseEnvProxySnapshot,
  parseWindowsInternetSettingsOutput,
  redactProxyUrl,
  resolveEffectiveProxy,
  resolveWindowsRegExePath,
  type EffectiveProxyResolution,
  type SystemProxySnapshot,
} from './proxy.js';
import { APP_VERSION } from './version.js';
import { assertNoReparsePointChain, type ReparsePointChecker } from '../windows/paths.js';
import {
  checkWin32FileOwner,
  verifyWin32Authenticode,
  type AuthenticodeVerifyResult,
} from '../windows/peb-env.js';
import {
  inspectProcessProxies,
  listAppProcesses,
  queryPortOwners,
  type ProxyInspectResult,
} from '../windows/processes.js';
import {
  getResidentPsWorkerMetrics,
  invokeResidentPsWorker,
  type ResidentPsWorkerMetrics,
} from '../windows/ps-worker.js';
import { runPowerShellScriptViaStdin } from '../windows/shell.js';
import type { HudDomProbeHealthReport } from './hud/types.js';

const execFileAsync = promisify(execFile);

export type DoctorSeverity = 'ok' | 'warn' | 'error';

export type DoctorCheckId =
  | 'install_adaptation'
  | 'debug_port'
  | 'proxy_matrix'
  | 'process_port_health'
  | 'toolchain_path'
  | 'ps_worker'
  | 'hud_dom_probe';

export type DebugShortcutTarget = 'desktop' | 'start_menu';

export const DEBUG_SHORTCUT_FILENAME = 'Antigravity (Debug).lnk';
export const DEBUG_SHORTCUT_ARGS = '--remote-debugging-port=0';
export const TOOLCHAIN_TOOLS = ['git', 'node', 'python', 'pwsh', 'wsl'] as const;
export type ToolchainName = (typeof TOOLCHAIN_TOOLS)[number];

export interface DoctorCheckCard {
  id: DoctorCheckId;
  status: DoctorSeverity;
  title: string;
  summary: string;
  details: string[];
  advice: string | null;
}

export interface AdaptationLiveResult {
  installed: boolean;
  version: string;
  architecture: string;
  executableExists: boolean;
  asarExists: boolean;
  languageServerExists: boolean;
  signatureValid: boolean;
  signatureStatus: string;
  signaturePublisher: string;
  legacyPatch: boolean;
  fingerprint: string | null;
  adaptationStatus: 'verified' | 'degraded' | 'missing' | 'signature_invalid';
  error?: string;
}

export interface DebugPortDiagnosis {
  status: DoctorSeverity;
  appRunning: boolean;
  hasDebugPortArg: boolean;
  cdpPort: number | null;
  cdpConnected: boolean;
  hudMode: string;
  hudConnectionState: string;
  hudWindows: number;
}

export interface ProxyMatrixSourceRow {
  source: 'system' | 'env' | 'peb' | 'loopback';
  status: DoctorSeverity;
  effectiveUrl: string | null;
  httpUrl: string | null;
  httpsUrl: string | null;
  socksUrl: string | null;
  pacUrl: string | null;
  note: string;
}

export type ProxyConflictCode =
  | 'dead_loopback_proxy'
  | 'peb_vs_system_mismatch'
  | 'peb_vs_env_mismatch'
  | 'env_vs_system_mismatch'
  | 'peb_internal_mismatch'
  | 'peb_vs_configured_mismatch'
  | 'socks_or_pac_unsupported'
  | 'peb_env_unreadable'
  | 'invalid_manual_proxy';

export interface ProxyConflictItem {
  code: ProxyConflictCode;
  severity: 'warn' | 'error';
  message: string;
}

export interface ProxyConsistencyMatrix {
  status: DoctorSeverity;
  consistent: boolean;
  configuredMode: string;
  configuredEffectiveUrl: string | null;
  rows: ProxyMatrixSourceRow[];
  conflicts: ProxyConflictItem[];
  loopbackTarget: string | null;
  loopbackReachable: boolean | null;
  loopbackLatencyMs: number | null;
}

export interface ProcessSnapshotRecord {
  pid: number;
  ppid: number;
  name: string;
  path: string;
  workingSetBytes: number;
  role?: 'ui' | 'detached_daemon' | 'crashpad' | 'other';
  cmdLine?: string;
  ports?: number[];
}

export interface ProcessPortHealthItem {
  pid: number;
  ppid: number;
  name: string;
  role: 'ui' | 'detached_daemon' | 'crashpad' | 'other';
  workingSetBytes: number;
  ports: number[];
  isOrphanSidecar: boolean;
  isHighMemory: boolean;
  advice: string | null;
}

export interface ProcessPortHealthDiagnosis {
  status: DoctorSeverity;
  totalProcesses: number;
  orphanSidecarCount: number;
  highMemoryCount: number;
  totalWorkingSetBytes: number;
  items: ProcessPortHealthItem[];
  staleDevToolsPort: number | null;
  advice: string | null;
}

export interface ToolchainItem {
  name: ToolchainName;
  found: boolean;
  resolvedPath: string | null;
}

export interface ToolchainDiagnosis {
  status: DoctorSeverity;
  items: ToolchainItem[];
  foundCount: number;
  totalCount: number;
}

export interface DoctorPsWorkerDiagnosis extends ResidentPsWorkerMetrics {
  status: DoctorSeverity;
}

export interface HudDomProbeDiagnosis {
  status: DoctorSeverity;
  available: boolean;
  skipped: boolean;
  skipReason: string | null;
  probeStatus: 'ok' | 'degraded' | 'broken' | 'skipped';
  hitRate: number | null;
  requiredHitRate: number | null;
  matchedCount: number;
  totalChecks: number;
  requiredMatched: number;
  requiredTotal: number;
  degradedReasons: string[];
  checkedAt: number | null;
}

export interface DoctorReport {
  schema: 1;
  checkedAt: string;
  boxVersion: string;
  platform: string;
  arch: string;
  overallStatus: DoctorSeverity;
  counts: { ok: number; warn: number; error: number };
  checks: DoctorCheckCard[];
  adaptation: AdaptationLiveResult;
  debugPort: DebugPortDiagnosis;
  proxyMatrix: ProxyConsistencyMatrix;
  processHealth: ProcessPortHealthDiagnosis;
  toolchain: ToolchainDiagnosis;
  psWorker: DoctorPsWorkerDiagnosis;
  hudDomProbe?: HudDomProbeDiagnosis;
}

export interface DoctorDeps {
  checkAdaptationLive?: (appPath: string) => Promise<AdaptationLiveResult>;
  listAppProcesses?: (prefixes: string[]) => Promise<Array<{
    pid: number;
    ppid: number;
    exePath: string;
    cmdLine: string;
    role: 'ui' | 'detached_daemon' | 'crashpad' | 'other';
    creationTime: number | null;
  }>>;
  readProcessMemorySnapshot?: () => Promise<{
    processes: Array<{ pid: number; ppid: number; name: string; path: string; workingSetBytes: number }>;
    loopbackPorts: Array<{ pid: number; port: number; localAddress: string }>;
  }>;
  discoverEndpoint?: (appPath: string, profile: string) => Promise<Endpoint | undefined>;
  readDevToolsActivePort?: (profile: string) => Promise<number | null>;
  queryPortOwners?: (port: number) => Promise<Array<{ pid: number; exePath: string; localAddress: string; port: number }>>;
  readSystemProxyRegistry?: () => Promise<SystemProxySnapshot>;
  inspectProcessProxies?: (prefixes: string[]) => Promise<ProxyInspectResult[]>;
  resolveConfiguredProxy?: () => Promise<EffectiveProxyResolution>;
  probeTcpLoopback?: (host: string, port: number, timeoutMs?: number) => Promise<{ reachable: boolean; latencyMs: number | null }>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  accessFn?: (filePath: string) => Promise<void>;
  isFileFn?: (filePath: string) => Promise<boolean>;
  getPsWorkerMetrics?: () => ResidentPsWorkerMetrics;
  queryHudDomProbeHealth?: () => Promise<HudDomProbeHealthReport | null>;
  highMemoryWarnBytes?: number;
  highMemoryErrorBytes?: number;
  now?: () => Date;
}

export interface RunDoctorOptions {
  appPath: string;
  profile: string;
  stateDir?: string;
  boxVersion?: string;
  hudStatus?: Record<string, unknown> | null;
  hudDomProbeHealth?: HudDomProbeHealthReport | null;
  deps?: DoctorDeps;
}

const DEFAULT_HIGH_MEM_WARN_BYTES = 1.5 * 1024 * 1024 * 1024;
const DEFAULT_HIGH_MEM_ERROR_BYTES = 3.0 * 1024 * 1024 * 1024;

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

function normalizeProxyForCompare(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const redacted = redactProxyUrl(raw);
  if (!redacted) return null;
  const trimmed = redacted.trim();
  if (!trimmed) return null;
  // Strip any redacted auth prefix (`user:[REDACTED]@` or `[REDACTED]@`) so auth masking doesn't cause false mismatches.
  const withoutAuth = trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/, '$1');
  try {
    const candidate = withoutAuth.includes('://') ? withoutAuth : `http://${withoutAuth}`;
    const u = new URL(candidate);
    const port = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
    if (!u.hostname || !port) return withoutAuth.toLowerCase();
    return `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}:${port}`;
  } catch {
    return withoutAuth.toLowerCase();
  }
}

function parseLoopbackHostPort(rawUrl: string | null | undefined): { host: string; port: number; label: string } | null {
  if (!rawUrl) return null;
  const norm = normalizeProxyForCompare(rawUrl);
  if (!norm) return null;
  try {
    const candidate = norm.includes('://') ? norm : `http://${norm}`;
    const u = new URL(candidate);
    if (!isLoopbackHost(u.hostname)) return null;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return { host, port, label: `${host}:${port}` };
  } catch {
    return null;
  }
}

function redactNullableProxy(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = redactProxyUrl(trimmed);
  if (!base) return null;
  // Also strip any remaining proxy username before `@` so neither username nor password leaks in UI or reports.
  return base.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/, '$1<REDACTED>@');
}

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * 1. 安装版本与指纹适配实时核验（复用安装探测、Authenticode 签名与 asar 能力探测）。
 */
export async function checkAdaptationLive(
  appPath: string,
  options?: {
    verifySignature?: (filePath: string) => Promise<AuthenticodeVerifyResult>;
    platform?: NodeJS.Platform;
  },
): Promise<AdaptationLiveResult> {
  const plat = options?.platform ?? process.platform;
  const layout = resolveBundleLayout(appPath);
  const [execSt, asarSt, lsSt] = await Promise.all([
    stat(layout.executablePath).catch(() => null),
    stat(layout.asarPath).catch(() => null),
    stat(layout.languageServerPath).catch(() => null),
  ]);

  const executableExists = Boolean(execSt?.isFile());
  const asarExists = Boolean(asarSt?.isFile());
  const languageServerExists = Boolean(lsSt?.isFile());

  const installedInfo = detectInstalledChannels('stable');
  const installed = executableExists || (installedInfo.channels.length > 0 && asarExists);

  if (!executableExists) {
    return {
      installed: false,
      version: '',
      architecture: 'unknown',
      executableExists: false,
      asarExists,
      languageServerExists,
      signatureValid: false,
      signatureStatus: 'Missing',
      signaturePublisher: '',
      legacyPatch: false,
      fingerprint: null,
      adaptationStatus: 'missing',
      error: 'Antigravity.exe 未找到',
    };
  }

  const caps = probeBundleCapabilities(appPath);
  let version = caps.version || '';
  let legacyPatch = false;
  let signatureValid = false;
  let signatureStatus = 'Unchecked';
  let signaturePublisher = '';
  let errorMsg: string | undefined;

  if (plat === 'win32') {
    const verifyFn = options?.verifySignature ?? verifyWin32Authenticode;
    try {
      const sig = await verifyFn(layout.executablePath);
      signatureStatus = sig.status;
      signaturePublisher = sig.subject || '';
      signatureValid = Boolean(sig.valid && isTrustedGooglePublisher(sig.subject));
      if (!signatureValid) {
        errorMsg = sig.valid
          ? '签名颁发主体不属于官方 Google 发布者'
          : `Authenticode 签名校验未通过 (${sig.status})`;
      }
    } catch (err) {
      signatureStatus = 'UnknownError';
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  } else {
    signatureValid = true;
    signatureStatus = 'Valid';
  }

  if (asarExists && signatureValid) {
    try {
      const bundle = await inspectBundle(
        appPath,
        options?.verifySignature ? { verifySignature: options.verifySignature } : undefined,
      );
      if (bundle.version) version = bundle.version;
      legacyPatch = bundle.legacyPatch;
    } catch (err) {
      if (!errorMsg) errorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        version,
        architecture: caps.architecture,
        execSize: execSt?.size ?? 0,
        asarSize: asarSt?.size ?? 0,
        lsSize: lsSt?.size ?? 0,
        legacyPatch,
      }),
    )
    .digest('hex')
    .slice(0, 16);

  let adaptationStatus: AdaptationLiveResult['adaptationStatus'] = 'verified';
  if (!signatureValid) {
    adaptationStatus = 'signature_invalid';
  } else if (!asarExists || !languageServerExists || legacyPatch || !version || caps.architecture !== 'wcv-hub') {
    adaptationStatus = 'degraded';
  }

  return {
    installed,
    version,
    architecture: caps.architecture,
    executableExists,
    asarExists,
    languageServerExists,
    signatureValid,
    signatureStatus,
    signaturePublisher,
    legacyPatch,
    fingerprint,
    adaptationStatus,
    ...(errorMsg ? { error: errorMsg } : {}),
  };
}

/**
 * 5. 纯静态 PATH + PATHEXT 开发工具链可见性检查（严禁 spawn 任何工具链子进程）。
 */
export async function checkToolchainPathVisibility(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  accessFn?: (filePath: string) => Promise<void>;
  isFileFn?: (filePath: string) => Promise<boolean>;
}): Promise<ToolchainDiagnosis> {
  const env = options?.env ?? process.env;
  const plat = options?.platform ?? process.platform;
  const isWin = plat === 'win32';
  const pathRaw = env.PATH ?? env.Path ?? env.path ?? '';
  const sep = isWin ? ';' : ':';
  const seenDirs = new Set<string>();
  const pathDirs: string[] = [];

  for (const segment of pathRaw.split(sep)) {
    const cleaned = segment.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!cleaned) continue;
    const key = isWin ? cleaned.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : cleaned.replace(/\/+$/, '');
    if (!key || seenDirs.has(key)) continue;
    seenDirs.add(key);
    pathDirs.push(cleaned);
  }

  let extensions: string[] = [''];
  if (isWin) {
    const pathextRaw = env.PATHEXT ?? env.Pathext ?? env.pathext ?? '.COM;.EXE;.BAT;.CMD';
    const parsedExts = pathextRaw
      .split(';')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.startsWith('.') && s.length >= 2);
    const dedup = Array.from(new Set(parsedExts.length > 0 ? parsedExts : ['.exe', '.cmd', '.bat', '.com']));
    // 优先匹配 .exe，保持常见工具解析一致
    extensions = dedup.sort((a, b) => (a === '.exe' ? -1 : b === '.exe' ? 1 : 0));
  }

  const accessFn = options?.accessFn ?? ((p: string) => access(p, fsConstants.F_OK));
  const isFileFn =
    options?.isFileFn ??
    (async (p: string) => {
      try {
        const st = await stat(p);
        return st.isFile();
      } catch {
        return false;
      }
    });

  const joinPath = isWin ? win32Path.join : join;
  const items: ToolchainItem[] = [];

  for (const tool of TOOLCHAIN_TOOLS) {
    let resolvedPath: string | null = null;
    outer: for (const dir of pathDirs) {
      for (const ext of extensions) {
        const candidate = joinPath(dir, `${tool}${ext}`);
        try {
          await accessFn(candidate);
          if (await isFileFn(candidate)) {
            resolvedPath = candidate;
            break outer;
          }
        } catch {
          // 静态探测未命中，继续下一候选
        }
      }
    }
    items.push({ name: tool, found: resolvedPath !== null, resolvedPath });
  }

  const foundCount = items.filter((it) => it.found).length;
  const hasGit = items.some((it) => it.name === 'git' && it.found);
  const hasNode = items.some((it) => it.name === 'node' && it.found);

  let status: DoctorSeverity = 'ok';
  if (pathDirs.length === 0 || (!hasGit && !hasNode)) {
    status = 'error';
  } else if (!hasGit || !hasNode || foundCount < 3) {
    status = 'warn';
  }

  return {
    status,
    items,
    foundCount,
    totalCount: items.length,
  };
}

async function defaultReadWindowsSystemProxyRegistry(): Promise<SystemProxySnapshot> {
  if (process.platform !== 'win32') {
    return {
      httpEnabled: false,
      httpUrl: null,
      httpsEnabled: false,
      httpsUrl: null,
      socksEnabled: false,
      socksUrl: null,
      pacEnabled: false,
      pacUrl: null,
      exceptions: [],
    };
  }
  try {
    const { stdout } = await execFileAsync(
      resolveWindowsRegExePath(),
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true },
    );
    return parseWindowsInternetSettingsOutput(stdout);
  } catch {
    return {
      httpEnabled: false,
      httpUrl: null,
      httpsEnabled: false,
      httpsUrl: null,
      socksEnabled: false,
      socksUrl: null,
      pacEnabled: false,
      pacUrl: null,
      exceptions: [],
    };
  }
}

export async function probeLoopbackTcpReachable(
  host: string,
  port: number,
  timeoutMs = 900,
): Promise<{ reachable: boolean; latencyMs: number | null }> {
  if (!isLoopbackHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { reachable: false, latencyMs: null };
  }
  const start = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const done = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ reachable, latencyMs: reachable ? Math.max(0, Date.now() - start) : null });
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function defaultReadProcessMemorySnapshot(): Promise<{
  processes: Array<{ pid: number; ppid: number; name: string; path: string; workingSetBytes: number }>;
  loopbackPorts: Array<{ pid: number; port: number; localAddress: string }>;
}> {
  if (process.platform !== 'win32') {
    return { processes: [], loopbackPorts: [] };
  }
  try {
    const raw = await invokeResidentPsWorker({
      method: 'doctor.processSnapshot',
      params: {},
      timeoutMs: 8_000,
    });
    const parsed = JSON.parse(raw) as {
      processes?: unknown;
      loopbackPorts?: unknown;
    };
    const rawProcs = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes && typeof parsed.processes === 'object'
        ? [parsed.processes]
        : [];
    const rawPorts = Array.isArray(parsed.loopbackPorts)
      ? parsed.loopbackPorts
      : parsed.loopbackPorts && typeof parsed.loopbackPorts === 'object'
        ? [parsed.loopbackPorts]
        : [];

    const processes = rawProcs
      .map((item: any) => ({
        pid: Number(item?.pid ?? 0),
        ppid: Number(item?.ppid ?? 0),
        name: typeof item?.name === 'string' ? item.name : '',
        path: typeof item?.path === 'string' ? item.path.replace(/\//g, '\\') : '',
        workingSetBytes: Number(item?.workingSetBytes ?? 0) || 0,
      }))
      .filter((p) => Number.isInteger(p.pid) && p.pid > 0);

    const loopbackPorts = rawPorts
      .map((item: any) => ({
        pid: Number(item?.pid ?? 0),
        port: Number(item?.port ?? 0),
        localAddress: typeof item?.localAddress === 'string' ? item.localAddress : '',
      }))
      .filter((p) => Number.isInteger(p.pid) && p.pid > 0 && Number.isInteger(p.port) && p.port > 0 && p.port <= 65535);

    return { processes, loopbackPorts };
  } catch {
    return { processes: [], loopbackPorts: [] };
  }
}

async function defaultReadDevToolsActivePort(profile: string): Promise<number | null> {
  try {
    const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    const port = Number(text.split(/\r?\n/)[0]?.trim());
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/**
 * 3. 构建代理四方一致性矩阵（Windows 系统代理、当前进程环境变量、Antigravity PEB 实况、本机回环可达性）。
 * 所有 URL 凭据严格脱敏，绝不透出明文账号密码。
 */
export async function evaluateProxyConsistencyMatrix(options: {
  appPath: string;
  systemSnapshot: SystemProxySnapshot;
  envSnapshot: SystemProxySnapshot;
  pebProxies: ProxyInspectResult[];
  configured: EffectiveProxyResolution;
  probeTcpLoopback: (host: string, port: number, timeoutMs?: number) => Promise<{ reachable: boolean; latencyMs: number | null }>;
}): Promise<ProxyConsistencyMatrix> {
  const { systemSnapshot, envSnapshot, pebProxies, configured, probeTcpLoopback } = options;

  const sysEffectiveRaw = systemSnapshot.httpsUrl ?? systemSnapshot.httpUrl ?? systemSnapshot.socksUrl ?? null;
  const envEffectiveRaw = envSnapshot.httpsUrl ?? envSnapshot.httpUrl ?? envSnapshot.socksUrl ?? null;

  const sysEffective = redactNullableProxy(sysEffectiveRaw);
  const envEffective = redactNullableProxy(envEffectiveRaw);
  const configuredEffective = redactNullableProxy(configured.httpsUrl ?? configured.httpUrl ?? configured.effectiveUrl);

  const conflicts: ProxyConflictItem[] = [];

  if (configured.source === 'invalid_manual') {
    conflicts.push({
      code: 'invalid_manual_proxy',
      severity: 'error',
      message: 'AntigravityBox 手动代理配置 URL 无效，请检查设置页中的代理地址。',
    });
  }

  if (systemSnapshot.pacEnabled && !systemSnapshot.httpEnabled && !systemSnapshot.httpsEnabled) {
    conflicts.push({
      code: 'socks_or_pac_unsupported',
      severity: 'warn',
      message: 'Windows 系统代理仅配置了 PAC 自动脚本，Electron 与 Go language_server 行为可能不一致。',
    });
  } else if (systemSnapshot.socksEnabled && !systemSnapshot.httpEnabled && !systemSnapshot.httpsEnabled) {
    conflicts.push({
      code: 'socks_or_pac_unsupported',
      severity: 'warn',
      message: 'Windows 系统代理仅配置了 SOCKS 代理，建议使用本地 HTTP/HTTPS 代理端口保持一致。',
    });
  }

  // 解析运行中 Antigravity PEB 代理实况
  let pebEffective: string | null = null;
  let pebHttp: string | null = null;
  let pebHttps: string | null = null;
  let pebAll: string | null = null;
  let pebNote = 'Antigravity 未运行';
  let pebRowStatus: DoctorSeverity = 'ok';
  const distinctPebNormalized = new Set<string>();
  let anyUnreadable = false;

  if (pebProxies.length > 0) {
    for (const proc of pebProxies) {
      const active = proc.cliProxyServer ?? proc.httpsProxy ?? proc.httpProxy ?? proc.allProxy ?? null;
      const redactedActive = redactNullableProxy(active);
      if (!proc.envReadable && !proc.cliProxyServer) {
        anyUnreadable = true;
      } else {
        const norm = normalizeProxyForCompare(redactedActive) ?? 'DIRECT';
        distinctPebNormalized.add(norm);
        if (!pebEffective && redactedActive) pebEffective = redactedActive;
        if (!pebHttp && proc.httpProxy) pebHttp = redactNullableProxy(proc.httpProxy);
        if (!pebHttps && proc.httpsProxy) pebHttps = redactNullableProxy(proc.httpsProxy);
        if (!pebAll && proc.allProxy) pebAll = redactNullableProxy(proc.allProxy);
      }
    }
    if (distinctPebNormalized.size > 1) {
      pebRowStatus = 'warn';
      conflicts.push({
        code: 'peb_internal_mismatch',
        severity: 'warn',
        message: 'Antigravity 主进程与 language_server 进程 PEB 代理环境变量不一致，建议重启 Antigravity。',
      });
      pebNote = `检测到 ${pebProxies.length} 个进程，存在内部代理差异`;
    } else if (anyUnreadable && distinctPebNormalized.size === 0) {
      pebRowStatus = 'warn';
      conflicts.push({
        code: 'peb_env_unreadable',
        severity: 'warn',
        message: '无法读取运行中 Antigravity 进程的 PEB 环境变量（可能存在权限边界差异）。',
      });
      pebNote = 'PEB 环境变量不可读';
    } else {
      pebNote = pebEffective
        ? `已检测到 ${pebProxies.length} 个进程使用 ${pebEffective}`
        : `已检测到 ${pebProxies.length} 个进程（直连）`;
    }
  }

  // 四方对比（标准化后比对，避免因凭据脱敏差异误判）
  const normSys = normalizeProxyForCompare(sysEffective);
  const normEnv = normalizeProxyForCompare(envEffective);
  const normPeb = pebProxies.length > 0 && distinctPebNormalized.size === 1
    ? (Array.from(distinctPebNormalized)[0] === 'DIRECT' ? null : Array.from(distinctPebNormalized)[0]!)
    : null;
  const normCfg = configured.mode === 'off' ? null : normalizeProxyForCompare(configuredEffective);

  if (normSys !== normEnv && (normSys !== null || normEnv !== null)) {
    conflicts.push({
      code: 'env_vs_system_mismatch',
      severity: 'warn',
      message: `进程环境变量代理 (${envEffective ?? '直连'}) 与 Windows 系统代理 (${sysEffective ?? '直连'}) 不一致。`,
    });
  }

  if (pebProxies.length > 0 && distinctPebNormalized.size === 1) {
    if (normPeb !== normSys && (normPeb !== null || normSys !== null)) {
      conflicts.push({
        code: 'peb_vs_system_mismatch',
        severity: 'warn',
        message: `运行中 Antigravity 代理 (${pebEffective ?? '直连'}) 与 Windows 系统代理 (${sysEffective ?? '直连'}) 不一致，重启后可同步。`,
      });
    }
    if (normPeb !== normEnv && (normPeb !== null || normEnv !== null)) {
      conflicts.push({
        code: 'peb_vs_env_mismatch',
        severity: 'warn',
        message: `运行中 Antigravity 代理 (${pebEffective ?? '直连'}) 与当前进程环境变量 (${envEffective ?? '直连'}) 不一致。`,
      });
    }
    if (configured.mode !== 'off' && normCfg !== normPeb) {
      conflicts.push({
        code: 'peb_vs_configured_mismatch',
        severity: 'warn',
        message: `运行中 Antigravity 代理 (${pebEffective ?? '直连'}) 与 AntigravityBox 配置 (${configuredEffective ?? '直连'}) 不一致。`,
      });
    }
  }

  // 回环可达性探测（仅探测本机 127.0.0.1 / localhost / ::1 代理端口，绝不外联）
  const loopbackCandidate =
    parseLoopbackHostPort(configuredEffective) ??
    parseLoopbackHostPort(pebEffective) ??
    parseLoopbackHostPort(envEffective) ??
    parseLoopbackHostPort(sysEffective);

  let loopbackTarget: string | null = null;
  let loopbackReachable: boolean | null = null;
  let loopbackLatencyMs: number | null = null;
  let loopbackStatus: DoctorSeverity = 'ok';
  let loopbackNote = '未配置本地回环代理（直连模式）';

  if (loopbackCandidate) {
    loopbackTarget = loopbackCandidate.label;
    const probe = await probeTcpLoopback(loopbackCandidate.host, loopbackCandidate.port, 900);
    loopbackReachable = probe.reachable;
    loopbackLatencyMs = probe.latencyMs;
    if (probe.reachable) {
      loopbackStatus = 'ok';
      loopbackNote = `本机回环 ${loopbackCandidate.label} 可达 (${probe.latencyMs ?? 0}ms)`;
    } else {
      loopbackStatus = 'error';
      loopbackNote = `本机回环 ${loopbackCandidate.label} 不可达（代理软件未启动或端口失效）`;
      conflicts.push({
        code: 'dead_loopback_proxy',
        severity: 'error',
        message: `配置指向本机代理 ${loopbackCandidate.label}，但该回环端口无监听响应，会导致请求失败。`,
      });
    }
  } else if (sysEffective || envEffective || pebEffective || configuredEffective) {
    loopbackNote = '代理指向非回环主机（本地优先模式跳过远端拨号）';
  }

  const sysRowStatus: DoctorSeverity =
    conflicts.some((c) => c.code === 'socks_or_pac_unsupported' || c.code === 'peb_vs_system_mismatch' || c.code === 'env_vs_system_mismatch')
      ? 'warn'
      : 'ok';
  const envRowStatus: DoctorSeverity =
    conflicts.some((c) => c.code === 'env_vs_system_mismatch' || c.code === 'peb_vs_env_mismatch')
      ? 'warn'
      : 'ok';
  if (conflicts.some((c) => c.code === 'peb_vs_system_mismatch' || c.code === 'peb_vs_env_mismatch' || c.code === 'peb_vs_configured_mismatch')) {
    pebRowStatus = 'warn';
  }

  const rows: ProxyMatrixSourceRow[] = [
    {
      source: 'system',
      status: sysRowStatus,
      effectiveUrl: sysEffective,
      httpUrl: redactNullableProxy(systemSnapshot.httpUrl),
      httpsUrl: redactNullableProxy(systemSnapshot.httpsUrl),
      socksUrl: redactNullableProxy(systemSnapshot.socksUrl),
      pacUrl: redactNullableProxy(systemSnapshot.pacUrl),
      note: sysEffective
        ? `系统代理已启用 (${sysEffective})`
        : systemSnapshot.pacEnabled
          ? '系统启用了 PAC 脚本'
          : '系统代理未启用（直连）',
    },
    {
      source: 'env',
      status: envRowStatus,
      effectiveUrl: envEffective,
      httpUrl: redactNullableProxy(envSnapshot.httpUrl),
      httpsUrl: redactNullableProxy(envSnapshot.httpsUrl),
      socksUrl: redactNullableProxy(envSnapshot.socksUrl),
      pacUrl: null,
      note: envEffective ? `环境变量已设置 (${envEffective})` : '未设置代理环境变量（直连）',
    },
    {
      source: 'peb',
      status: pebRowStatus,
      effectiveUrl: pebEffective,
      httpUrl: pebHttp,
      httpsUrl: pebHttps,
      socksUrl: pebAll,
      pacUrl: null,
      note: pebNote,
    },
    {
      source: 'loopback',
      status: loopbackStatus,
      effectiveUrl: loopbackTarget ? `tcp://${loopbackTarget}` : null,
      httpUrl: null,
      httpsUrl: null,
      socksUrl: null,
      pacUrl: null,
      note: loopbackNote,
    },
  ];

  const hasError = conflicts.some((c) => c.severity === 'error');
  const hasWarn = conflicts.some((c) => c.severity === 'warn');
  const status: DoctorSeverity = hasError ? 'error' : hasWarn ? 'warn' : 'ok';

  return {
    status,
    consistent: conflicts.length === 0,
    configuredMode: configured.mode,
    configuredEffectiveUrl: configuredEffective,
    rows,
    conflicts,
    loopbackTarget,
    loopbackReachable,
    loopbackLatencyMs,
  };
}

/**
 * 6. 统一运行 6 项环境深度体检并聚合为结构化 DoctorReport。
 */
export async function runEnvironmentDoctor(options: RunDoctorOptions): Promise<DoctorReport> {
  const deps = options.deps ?? {};
  const plat = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const nowDate = (deps.now ?? (() => new Date()))();
  const highMemWarn = deps.highMemoryWarnBytes ?? DEFAULT_HIGH_MEM_WARN_BYTES;
  const highMemErr = deps.highMemoryErrorBytes ?? DEFAULT_HIGH_MEM_ERROR_BYTES;

  const checkAdaptationFn = deps.checkAdaptationLive ?? ((p: string) => checkAdaptationLive(p, { platform: plat }));
  const listProcsFn = deps.listAppProcesses ?? ((prefixes: string[]) => listAppProcesses(prefixes));
  const readMemSnapFn = deps.readProcessMemorySnapshot ?? defaultReadProcessMemorySnapshot;
  const discoverFn = deps.discoverEndpoint ?? ((a: string, pr: string) => discover(a, pr));
  const readDevToolsPortFn = deps.readDevToolsActivePort ?? defaultReadDevToolsActivePort;
  const queryPortOwnersFn = deps.queryPortOwners ?? queryPortOwners;
  const readSysProxyFn = deps.readSystemProxyRegistry ?? defaultReadWindowsSystemProxyRegistry;
  const inspectPebProxiesFn = deps.inspectProcessProxies ?? inspectProcessProxies;
  const resolveCfgProxyFn = deps.resolveConfiguredProxy ?? (() => resolveEffectiveProxy({ config: getRuntimeProxyConfig(), forceRefreshSystem: true }));
  const probeLoopbackFn = deps.probeTcpLoopback ?? probeLoopbackTcpReachable;
  const getWorkerMetricsFn = deps.getPsWorkerMetrics ?? getResidentPsWorkerMetrics;

  // 并行采集独立只读信号（PS Worker 内部串行排队，不会交错）
  const [
    adaptation,
    appProcs,
    memSnap,
    endpoint,
    devToolsFilePort,
    systemProxySnap,
    pebProxies,
    configuredProxy,
    toolchain,
  ] = await Promise.all([
    checkAdaptationFn(options.appPath).catch(
      (err): AdaptationLiveResult => ({
        installed: false,
        version: '',
        architecture: 'unknown',
        executableExists: false,
        asarExists: false,
        languageServerExists: false,
        signatureValid: false,
        signatureStatus: 'UnknownError',
        signaturePublisher: '',
        legacyPatch: false,
        fingerprint: null,
        adaptationStatus: 'missing',
        error: err instanceof Error ? err.message : String(err),
      }),
    ),
    listProcsFn([options.appPath]).catch(() => []),
    readMemSnapFn().catch(() => ({ processes: [], loopbackPorts: [] })),
    discoverFn(options.appPath, options.profile).catch(() => undefined),
    readDevToolsPortFn(options.profile).catch(() => null),
    readSysProxyFn().catch(() => ({
      httpEnabled: false,
      httpUrl: null,
      httpsEnabled: false,
      httpsUrl: null,
      socksEnabled: false,
      socksUrl: null,
      pacEnabled: false,
      pacUrl: null,
      exceptions: [],
    })),
    inspectPebProxiesFn([options.appPath]).catch(() => []),
    resolveCfgProxyFn().catch(
      (): EffectiveProxyResolution => ({
        mode: 'off',
        manualUrl: '',
        effectiveUrl: null,
        httpUrl: null,
        httpsUrl: null,
        exceptions: [],
        source: 'off',
      }),
    ),
    checkToolchainPathVisibility({
      env,
      platform: plat,
      accessFn: deps.accessFn,
      isFileFn: deps.isFileFn,
    }),
  ]);

  // --- Check 1: 安装版本与指纹适配 ---
  const installStatus: DoctorSeverity =
    !adaptation.installed || !adaptation.executableExists || !adaptation.signatureValid
      ? 'error'
      : adaptation.adaptationStatus === 'degraded' || adaptation.legacyPatch
        ? 'warn'
        : 'ok';

  const installCard: DoctorCheckCard = {
    id: 'install_adaptation',
    status: installStatus,
    title: '安装版本与指纹适配',
    summary:
      installStatus === 'ok'
        ? `官方 Antigravity ${adaptation.version || '已就绪'} · 签名与适配通过`
        : !adaptation.executableExists
          ? '未检测到官方 Antigravity.exe 安装'
          : !adaptation.signatureValid
            ? `数字签名校验异常 (${adaptation.signatureStatus})`
            : adaptation.legacyPatch
              ? '检测到旧版补丁痕迹，建议恢复官方原版'
              : `已安装 ${adaptation.version || '未知版本'}，存在部分组件降级`,
    details: [
      `版本：${adaptation.version || '未知'} · 架构：${adaptation.architecture || 'unknown'}`,
      `签名状态：${adaptation.signatureValid ? 'Google 官方有效签名' : adaptation.signatureStatus}`,
      `指纹：${adaptation.fingerprint ?? '—'} · asar=${adaptation.asarExists ? '存在' : '缺失'} · LS=${adaptation.languageServerExists ? '存在' : '缺失'}`,
      ...(adaptation.error ? [`详情：${adaptation.error}`] : []),
    ],
    advice:
      installStatus === 'ok'
        ? null
        : !adaptation.executableExists
          ? '请先安装官方 Google Antigravity 桌面版后重新体检。'
          : !adaptation.signatureValid
            ? '官方可执行文件签名未通过，请从官方渠道重新安装 Antigravity。'
            : '请确认官方安装目录完整且未应用第三方侵入式补丁。',
  };

  // --- Check 2: 调试端口挂载状态 ---
  const uiProcs = appProcs.filter((p) => p.role === 'ui');
  const appRunning = uiProcs.length > 0;
  const hasDebugPortArg =
    uiProcs.some((p) => /--remote-debugging-port(?:=|\s+)\d+/i.test(p.cmdLine || '')) || Boolean(endpoint);
  const hudMode = typeof options.hudStatus?.mode === 'string' ? options.hudStatus.mode : 'off';
  const hudConnectionState =
    typeof options.hudStatus?.connectionState === 'string'
      ? options.hudStatus.connectionState
      : endpoint
        ? 'connected'
        : appRunning
          ? 'debug_port_missing'
          : 'waiting_app';
  const hudWindows = typeof options.hudStatus?.windows === 'number' ? options.hudStatus.windows : 0;
  const cdpConnected = Boolean(endpoint) || hudConnectionState === 'connected';
  const cdpPort = endpoint?.port ?? (cdpConnected ? devToolsFilePort : null);

  let debugStatus: DoctorSeverity = 'ok';
  if (appRunning && (!hasDebugPortArg || hudConnectionState === 'debug_port_missing' || hudConnectionState === 'error' || !cdpConnected)) {
    debugStatus = 'error';
  } else if (!appRunning || (cdpConnected && hudMode === 'waiting-window')) {
    debugStatus = 'warn';
  }

  const debugPort: DebugPortDiagnosis = {
    status: debugStatus,
    appRunning,
    hasDebugPortArg,
    cdpPort,
    cdpConnected,
    hudMode,
    hudConnectionState,
    hudWindows,
  };

  const debugCard: DoctorCheckCard = {
    id: 'debug_port',
    status: debugStatus,
    title: '调试端口挂载状态',
    summary:
      debugStatus === 'ok'
        ? `CDP 调试通道已连通${cdpPort ? ` (127.0.0.1:${cdpPort})` : ''} · ${hudWindows} 个窗口`
        : !appRunning
          ? 'Antigravity 当前未运行（待启动）'
          : !hasDebugPortArg
            ? 'Antigravity 运行中但未挂载 --remote-debugging-port'
            : '调试端口或 HUD 通道未就绪',
    details: [
      `运行状态：${appRunning ? `运行中 (${uiProcs.length} 个 UI 进程)` : '未运行'}`,
      `调试参数：${hasDebugPortArg ? '已启用 --remote-debugging-port' : '未启用'}`,
      `HUD/CDP 状态：${hudConnectionState} · 端口：${cdpPort ?? '无'} · 窗口：${hudWindows}`,
    ],
    advice:
      debugStatus === 'ok'
        ? null
        : !appRunning
          ? '可使用下方「生成桌面/开始菜单调试快捷方式」或通过 AntigravityBox 启动 Antigravity。'
          : '请先保存工作后使用「一键安全重启」或在下方创建独立调试快捷方式以挂载 HUD 调试端口。',
  };

  // --- Check 3: 代理四方一致性矩阵 ---
  const envProxySnap = parseEnvProxySnapshot(env);
  const proxyMatrix = await evaluateProxyConsistencyMatrix({
    appPath: options.appPath,
    systemSnapshot: systemProxySnap,
    envSnapshot: envProxySnap,
    pebProxies,
    configured: configuredProxy,
    probeTcpLoopback: probeLoopbackFn,
  });

  const proxyCard: DoctorCheckCard = {
    id: 'proxy_matrix',
    status: proxyMatrix.status,
    title: '代理一致性矩阵',
    summary:
      proxyMatrix.status === 'ok'
        ? proxyMatrix.rows[0]?.effectiveUrl
          ? `四方代理配置一致且回环可达 (${proxyMatrix.rows[0].effectiveUrl})`
          : '四方代理状态一致（直连模式）'
        : proxyMatrix.status === 'error'
          ? proxyMatrix.conflicts.find((c) => c.severity === 'error')?.message ?? '代理回环不可达或配置异常'
          : `检测到 ${proxyMatrix.conflicts.length} 项代理状态不一致`,
    details: proxyMatrix.rows.map((r) => `${r.source}: ${r.note}`),
    advice:
      proxyMatrix.status === 'ok'
        ? null
        : proxyMatrix.conflicts.some((c) => c.code === 'dead_loopback_proxy')
          ? '请确认本机代理客户端已启动并监听对应端口，或在系统/设置页关闭失效代理。'
          : '请统一系统代理与环境变量配置，并重启 Antigravity 使 PEB 代理环境同步生效。',
  };

  // --- Check 4: 进程与端口健康度（严格只读，绝不自动强杀）---
  const memByPid = new Map<number, { name: string; workingSetBytes: number }>();
  for (const mp of memSnap.processes) {
    memByPid.set(mp.pid, { name: mp.name, workingSetBytes: mp.workingSetBytes });
  }
  const portsByPid = new Map<number, number[]>();
  for (const lp of memSnap.loopbackPorts) {
    const arr = portsByPid.get(lp.pid) ?? [];
    if (!arr.includes(lp.port)) arr.push(lp.port);
    portsByPid.set(lp.pid, arr.sort((a, b) => a - b));
  }

  const mergedPids = new Set<number>();
  const healthItems: ProcessPortHealthItem[] = [];

  for (const proc of appProcs) {
    mergedPids.add(proc.pid);
    const memInfo = memByPid.get(proc.pid);
    const exeBase = memInfo?.name || proc.exePath.split(/[\\/]/).pop() || 'Antigravity';
    const workingSetBytes = memInfo?.workingSetBytes ?? 0;
    const ports = portsByPid.get(proc.pid) ?? [];
    const isOrphanSidecar = proc.role === 'detached_daemon';
    const isHighMemory = workingSetBytes >= highMemWarn;
    let itemAdvice: string | null = null;
    if (isOrphanSidecar) {
      itemAdvice = `残留孤儿进程 (${exeBase} PID ${proc.pid})，建议在任务管理器核实无任务后手动结束，或重启 Antigravity。`;
    } else if (isHighMemory) {
      itemAdvice = `内存占用偏高 (${formatMb(workingSetBytes)})，建议适时重启 Antigravity 释放内存。`;
    }
    healthItems.push({
      pid: proc.pid,
      ppid: proc.ppid,
      name: exeBase,
      role: proc.role,
      workingSetBytes,
      ports,
      isOrphanSidecar,
      isHighMemory,
      advice: itemAdvice,
    });
  }

  // 补充只在 Win32_Process 内存快照中出现的 language_server 进程（防漏报）
  for (const mp of memSnap.processes) {
    if (mergedPids.has(mp.pid)) continue;
    const lowerName = mp.name.toLowerCase();
    const isLs = lowerName.startsWith('language_server');
    if (!isLs && !lowerName.startsWith('antigravity')) continue;
    const isOrphan = isLs && !appRunning;
    const isHighMemory = mp.workingSetBytes >= highMemWarn;
    healthItems.push({
      pid: mp.pid,
      ppid: mp.ppid,
      name: mp.name,
      role: isOrphan ? 'detached_daemon' : 'other',
      workingSetBytes: mp.workingSetBytes,
      ports: portsByPid.get(mp.pid) ?? [],
      isOrphanSidecar: isOrphan,
      isHighMemory,
      advice: isOrphan
        ? `检测到 UI 未运行时的残留 ${mp.name} (PID ${mp.pid})，建议手动核实后结束。`
        : isHighMemory
          ? `内存占用偏高 (${formatMb(mp.workingSetBytes)})，建议适时重启释放。`
          : null,
    });
  }

  healthItems.sort((a, b) => Number(b.isOrphanSidecar) - Number(a.isOrphanSidecar) || b.workingSetBytes - a.workingSetBytes || a.pid - b.pid);

  let staleDevToolsPort: number | null = null;
  if (devToolsFilePort && !endpoint) {
    const owners = await queryPortOwnersFn(devToolsFilePort).catch(() => []);
    if (owners.length > 0 && owners.every((o) => !o.exePath.toLowerCase().includes('antigravity'))) {
      staleDevToolsPort = devToolsFilePort;
    }
  }

  const orphanSidecarCount = healthItems.filter((it) => it.isOrphanSidecar).length;
  const highMemoryCount = healthItems.filter((it) => it.isHighMemory).length;
  const severeMemoryCount = healthItems.filter((it) => it.workingSetBytes >= highMemErr).length;
  const totalWorkingSetBytes = healthItems.reduce((sum, it) => sum + it.workingSetBytes, 0);

  let procStatus: DoctorSeverity = 'ok';
  if (orphanSidecarCount >= 4 || severeMemoryCount > 0 || staleDevToolsPort !== null) {
    procStatus = 'error';
  } else if (orphanSidecarCount > 0 || highMemoryCount > 0) {
    procStatus = 'warn';
  }

  const procAdvice =
    procStatus === 'ok'
      ? null
      : staleDevToolsPort !== null
        ? `DevToolsActivePort (${staleDevToolsPort}) 被非 Antigravity 进程占用，建议重启 Antigravity 重建调试端口。`
        : orphanSidecarCount > 0
          ? `发现 ${orphanSidecarCount} 个孤儿 sidecar/language_server 进程（只读诊断，绝不自动强杀），可在任务管理器核实后手动清理。`
          : `检测到 ${highMemoryCount} 个高内存进程，建议保存工作后重启 Antigravity 释放内存。`;

  const processHealth: ProcessPortHealthDiagnosis = {
    status: procStatus,
    totalProcesses: healthItems.length,
    orphanSidecarCount,
    highMemoryCount,
    totalWorkingSetBytes,
    items: healthItems,
    staleDevToolsPort,
    advice: procAdvice,
  };

  const procCard: DoctorCheckCard = {
    id: 'process_port_health',
    status: procStatus,
    title: '进程与端口健康度',
    summary:
      procStatus === 'ok'
        ? healthItems.length > 0
          ? `${healthItems.length} 个相关进程运行正常 · 总内存 ${formatMb(totalWorkingSetBytes)}`
          : '无异常残留进程或端口冲突'
        : `${orphanSidecarCount} 个残留孤儿进程 · ${highMemoryCount} 个高内存进程`,
    details: [
      `检测进程数：${healthItems.length} · 孤儿 sidecar：${orphanSidecarCount} · 高内存：${highMemoryCount}`,
      `累计工作集内存：${formatMb(totalWorkingSetBytes)}`,
      ...(staleDevToolsPort ? [`端口冲突：DevToolsActivePort ${staleDevToolsPort} 归属异常`] : []),
    ],
    advice: procAdvice,
  };

  // --- Check 5: 开发工具链 PATH 可见性 ---
  const missingTools = toolchain.items.filter((it) => !it.found).map((it) => it.name);
  const foundTools = toolchain.items.filter((it) => it.found).map((it) => it.name);
  const toolchainCard: DoctorCheckCard = {
    id: 'toolchain_path',
    status: toolchain.status,
    title: '开发工具链 PATH 可见性',
    summary:
      toolchain.status === 'ok'
        ? `${toolchain.foundCount}/${toolchain.totalCount} 常用工具在 PATH 中可见 (${foundTools.join(', ')})`
        : `检测到 ${toolchain.foundCount}/${toolchain.totalCount} 工具，缺少：${missingTools.join(', ')}`,
    details: toolchain.items.map((it) => `${it.name}: ${it.found ? '已就绪' : '未在 PATH 中找到'}`),
    advice:
      toolchain.status === 'ok'
        ? null
        : `建议将缺失工具 (${missingTools.join(', ')}) 所在目录加入用户 PATH 后重启 Antigravity。`,
  };

  // --- Check 6: 常驻 PowerShell Worker 状态 ---
  const workerMetrics = getWorkerMetricsFn();
  let workerStatus: DoctorSeverity = 'ok';
  if (plat !== 'win32') {
    workerStatus = 'ok';
  } else if (workerMetrics.restartCount >= 3 || (workerMetrics.lastError && !workerMetrics.running)) {
    workerStatus = 'error';
  } else if (!workerMetrics.running || workerMetrics.restartCount > 0 || workerMetrics.lastError) {
    workerStatus = 'warn';
  }

  const psWorker: DoctorPsWorkerDiagnosis = {
    ...workerMetrics,
    status: workerStatus,
  };

  const workerCard: DoctorCheckCard = {
    id: 'ps_worker',
    status: workerStatus,
    title: '常驻 PowerShell Worker 状态',
    summary:
      plat !== 'win32'
        ? '非 Windows 平台（无需 WinPS Worker）'
        : workerMetrics.running
          ? `单实例常驻运行中 (PID ${workerMetrics.pid ?? '—'}) · 已复用 ${workerMetrics.requestCount} 次`
          : workerMetrics.requestCount === 0
            ? '按需待命中（首次 Win32 探测时自动启动）'
            : `Worker 未运行 · 重启次数 ${workerMetrics.restartCount}`,
    details: [
      `运行状态：${workerMetrics.running ? `运行中 (PID ${workerMetrics.pid ?? '—'})` : '未启动/待命'}`,
      `累计复用请求：${workerMetrics.requestCount} · 异常重启次数：${workerMetrics.restartCount}`,
      `已缓存编译模块：${workerMetrics.compiledModules.length > 0 ? workerMetrics.compiledModules.join(', ') : '尚未触发编译'}`,
      ...(workerMetrics.lastError ? [`最近异常：${workerMetrics.lastError}`] : []),
    ],
    advice:
      workerStatus === 'error'
        ? '常驻 PowerShell Worker 近期出现多次重启，请检查本机安全软件是否拦截了 powershell.exe 或 csc.exe。'
        : null,
  };

  // --- Check 7: HUD DOM 选择器自检（P0-2 探针接入；未运行时优雅跳过，绝不阻塞或抛错）---
  let rawDomProbe: HudDomProbeHealthReport | null = options.hudDomProbeHealth ?? null;
  if (!rawDomProbe && deps.queryHudDomProbeHealth) {
    try {
      rawDomProbe = await deps.queryHudDomProbeHealth();
    } catch {
      rawDomProbe = null;
    }
  }
  const hasValidDomProbe = Boolean(
    rawDomProbe &&
    typeof rawDomProbe === 'object' &&
    rawDomProbe.schema === 1 &&
    typeof rawDomProbe.hitRate === 'number' &&
    Array.isArray(rawDomProbe.checks),
  );

  let hudDomProbe: HudDomProbeDiagnosis;
  let hudDomProbeCard: DoctorCheckCard;

  if (hasValidDomProbe && rawDomProbe) {
    const hitPct = Math.round(Math.max(0, Math.min(1, rawDomProbe.hitRate)) * 1000) / 10;
    const reqHitPct = Math.round(Math.max(0, Math.min(1, rawDomProbe.requiredHitRate)) * 1000) / 10;
    const reasons = Array.isArray(rawDomProbe.degradedReasons)
      ? rawDomProbe.degradedReasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    const probeSeverity: DoctorSeverity =
      rawDomProbe.status === 'broken'
        ? 'error'
        : rawDomProbe.status === 'degraded' || rawDomProbe.degraded
          ? 'warn'
          : 'ok';

    hudDomProbe = {
      status: probeSeverity,
      available: true,
      skipped: false,
      skipReason: null,
      probeStatus: rawDomProbe.status,
      hitRate: rawDomProbe.hitRate,
      requiredHitRate: rawDomProbe.requiredHitRate,
      matchedCount: rawDomProbe.matchedCount,
      totalChecks: rawDomProbe.totalChecks,
      requiredMatched: rawDomProbe.requiredMatched,
      requiredTotal: rawDomProbe.requiredTotal,
      degradedReasons: reasons,
      checkedAt: typeof rawDomProbe.checkedAt === 'number' ? rawDomProbe.checkedAt : null,
    };

    const missedSelectors = rawDomProbe.checks
      .filter((c) => !c.matched)
      .slice(0, 6)
      .map((c) => c.id);

    hudDomProbeCard = {
      id: 'hud_dom_probe',
      status: probeSeverity,
      title: 'HUD DOM 选择器自检',
      summary:
        probeSeverity === 'ok'
          ? `DOM 选择器命中率 ${hitPct}% (${rawDomProbe.matchedCount}/${rawDomProbe.totalChecks}) · 核心 ${rawDomProbe.requiredMatched}/${rawDomProbe.requiredTotal}`
          : probeSeverity === 'warn'
            ? `DOM 选择器部分降级 · 命中率 ${hitPct}% (${reasons.join(', ') || 'fallback'})`
            : `HUD 核心 DOM 选择器失配 · 核心 ${rawDomProbe.requiredMatched}/${rawDomProbe.requiredTotal} (${reasons.join(', ') || 'missing_required'})`,
      details: [
        `总体命中率：${hitPct}% (${rawDomProbe.matchedCount}/${rawDomProbe.totalChecks})`,
        `核心选择器命中率：${reqHitPct}% (${rawDomProbe.requiredMatched}/${rawDomProbe.requiredTotal})`,
        `降级原因：${reasons.length > 0 ? reasons.join(', ') : '无'}`,
        ...(missedSelectors.length > 0 ? [`未命中项：${missedSelectors.join(', ')}`] : []),
      ],
      advice:
        probeSeverity === 'ok'
          ? null
          : probeSeverity === 'warn'
            ? 'Antigravity 界面结构可能已有小幅变动，HUD 已自动回退至备用选择器；可关注后续 AntigravityBox 适配更新。'
            : 'Antigravity 新版本 DOM 结构可能发生变更，导致 HUD 核心挂载点失配，建议更新 AntigravityBox 或附上本脱敏诊断报告反馈。',
    };
  } else {
    const skipReason = !appRunning
      ? 'Antigravity 未运行，已跳过 HUD DOM 选择器自检'
      : !cdpConnected
        ? 'CDP 调试端口未连通，无法读取实时 HUD DOM 探针（已跳过）'
        : 'HUD 运行时尚未上报 DOM 选择器自检快照（信息性跳过）';
    hudDomProbe = {
      status: 'ok',
      available: false,
      skipped: true,
      skipReason,
      probeStatus: 'skipped',
      hitRate: null,
      requiredHitRate: null,
      matchedCount: 0,
      totalChecks: 0,
      requiredMatched: 0,
      requiredTotal: 0,
      degradedReasons: [],
      checkedAt: null,
    };
    hudDomProbeCard = {
      id: 'hud_dom_probe',
      status: 'ok',
      title: 'HUD DOM 选择器自检',
      summary: skipReason,
      details: [
        `运行状态：${appRunning ? '运行中' : '未运行'} · CDP 连通：${cdpConnected ? '是' : '否'}`,
        '启动 Antigravity 并连通 HUD 后可实时展示 DOM 选择器命中率与降级原因。',
      ],
      advice: null,
    };
  }

  const checks: DoctorCheckCard[] = [
    installCard,
    debugCard,
    proxyCard,
    procCard,
    toolchainCard,
    workerCard,
    hudDomProbeCard,
  ];

  const counts = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    error: checks.filter((c) => c.status === 'error').length,
  };
  const overallStatus: DoctorSeverity = counts.error > 0 ? 'error' : counts.warn > 0 ? 'warn' : 'ok';

  return {
    schema: 1,
    checkedAt: nowDate.toISOString(),
    boxVersion: options.boxVersion || APP_VERSION,
    platform: `${plat} ${osRelease()}`,
    arch: osArch(),
    overallStatus,
    counts,
    checks,
    adaptation,
    debugPort,
    proxyMatrix,
    processHealth,
    toolchain,
    psWorker,
    hudDomProbe,
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 严格 Zero-PII 脱敏函数（不截断全文）：
 * 剥离 OS 用户名、邮箱地址、完整用户主目录路径、代理 URL 账密以及任意 Token/密钥。
 */
export function sanitizeDoctorReportText(
  rawText: string,
  options?: {
    homeDir?: string;
    username?: string;
    extraSecrets?: string[];
  },
): string {
  let text = String(rawText ?? '');

  // 1. 剥离完整用户主目录路径（支持正反斜杠）
  const candidateHomes = new Set<string>();
  const resolvedHome = (options?.homeDir ?? process.env.USERPROFILE ?? homedir() ?? '').trim();
  if (resolvedHome && resolvedHome.length >= 4) {
    candidateHomes.add(resolvedHome.replace(/[\\/]+$/, ''));
  }
  for (const h of candidateHomes) {
    const winForm = h.replace(/\//g, '\\');
    const posixForm = h.replace(/\\/g, '/');
    text = text.replace(new RegExp(escapeRegExp(winForm), 'gi'), '<USER_HOME>');
    text = text.replace(new RegExp(escapeRegExp(posixForm), 'gi'), '<USER_HOME>');
  }

  // 泛化任何 Windows 用户目录模式 C:\Users\<name> 或 C:/Users/<name>
  text = text.replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s'"`),;|<>]+/gi, '<USER_HOME>');
  text = text.replace(/\/Users\/[^/\s'"`),;|<>]+/g, '<USER_HOME>');
  text = text.replace(/\/home\/[^/\s'"`),;|<>]+/g, '<USER_HOME>');

  // 2. 剥离 URL/代理内嵌账号密码（含明文或半脱敏 user:pass@）
  text = text.replace(
    /(\b(?:https?|socks5h?|socks4a?|socks|ftp|wss?):\/\/)[^\s/?#"';@]+@([^\s/?#"';]+)/gi,
    '$1<REDACTED>@$2',
  );

  // 3. 剥离邮箱地址
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<EMAIL>');

  // 4. 剥离各类 Token、Authorization 头、API Key 与敏感命令行参数
  text = text.replace(
    /\b((?:proxy-)?authorization\s*[:=]\s*)(?:bearer|basic|digest|token)\s+[^\s,;]+/gi,
    '$1<REDACTED>',
  );
  text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 <REDACTED>');
  text = text.replace(
    /(--?(?:csrf[_-]token|auth[_-]token|access[_-]token|refresh[_-]token|api[_-]key|token|password|secret)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'`,;]+)/gi,
    '$1<REDACTED>',
  );
  text = text.replace(
    /\b((?:csrf[_-]token|auth[_-]token|access[_-]token|refresh[_-]token|api[_-]key|x-api-key|session[_-]token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`,;]+)/gi,
    '$1<REDACTED>',
  );
  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]{4,}|AIza[A-Za-z0-9_-]{4,}|ya29\.[A-Za-z0-9._-]+|gh[pousr]_[A-Za-z0-9]{4,}|xox[baprs]-[A-Za-z0-9-]{4,}|AKIA[0-9A-Z]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,
    '<REDACTED>',
  );

  // 5. 剥离显式额外敏感值
  for (const secret of options?.extraSecrets ?? []) {
    if (typeof secret === 'string' && secret.trim().length >= 3) {
      text = text.replace(new RegExp(escapeRegExp(secret.trim()), 'g'), '<REDACTED>');
    }
  }

  // 6. 剥离当前操作系统用户名
  const names = new Set<string>();
  const explicitUser = options?.username?.trim();
  if (explicitUser && explicitUser.length >= 2) names.add(explicitUser);
  for (const envUser of [process.env.USERNAME, process.env.USER]) {
    if (envUser && envUser.trim().length >= 2) names.add(envUser.trim());
  }
  try {
    const infoName = userInfo().username?.trim();
    if (infoName && infoName.length >= 2) names.add(infoName);
  } catch {
    /* ignore */
  }
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    const escaped = escapeRegExp(name);
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'gi'), '<USER>');
  }

  return text;
}

/** 生成纯文本/Markdown 格式的一键 Zero-PII 脱敏诊断报告。 */
export function buildSanitizedDoctorReport(
  report: DoctorReport,
  options?: {
    homeDir?: string;
    username?: string;
    extraSecrets?: string[];
  },
): string {
  const statusTag = (s: DoctorSeverity) => (s === 'ok' ? 'OK' : s === 'warn' ? 'WARN' : 'ERROR');
  const lines: string[] = [
    '# AntigravityBox Environment Doctor Report (Zero-PII)',
    '',
    `- **Generated At**: ${report.checkedAt}`,
    `- **AntigravityBox Version**: ${report.boxVersion}`,
    `- **Platform**: ${report.platform} (${report.arch})`,
    `- **Overall Health**: [${statusTag(report.overallStatus)}] (ok=${report.counts.ok}, warn=${report.counts.warn}, error=${report.counts.error})`,
    '',
    '## 1. Health Checks Summary',
    '',
  ];

  for (const check of report.checks) {
    lines.push(`### [${statusTag(check.status)}] ${check.title} (\`${check.id}\`)`);
    lines.push(`- Summary: ${check.summary}`);
    for (const d of check.details) {
      lines.push(`- ${d}`);
    }
    if (check.advice) {
      lines.push(`- Advice: ${check.advice}`);
    }
    lines.push('');
  }

  lines.push('## 2. Proxy 4-Way Consistency Matrix', '');
  lines.push(`- Configured Mode: \`${report.proxyMatrix.configuredMode}\` (${report.proxyMatrix.configuredEffectiveUrl ?? 'DIRECT'})`);
  lines.push(`- Consistent: ${report.proxyMatrix.consistent ? 'yes' : 'no'}`);
  lines.push('');
  lines.push('| Source | Status | Effective URL | Note |');
  lines.push('| --- | --- | --- | --- |');
  for (const row of report.proxyMatrix.rows) {
    lines.push(`| ${row.source} | ${statusTag(row.status)} | ${row.effectiveUrl ?? 'DIRECT'} | ${row.note} |`);
  }
  if (report.proxyMatrix.conflicts.length > 0) {
    lines.push('', 'Conflicts:');
    for (const c of report.proxyMatrix.conflicts) {
      lines.push(`- [${statusTag(c.severity)}] \`${c.code}\`: ${c.message}`);
    }
  }

  lines.push('', '## 3. Process & Port Health (Read-Only)', '');
  if (report.processHealth.items.length === 0) {
    lines.push('- No running Antigravity or language_server processes detected.');
  } else {
    lines.push('| PID | Name | Role | Memory | Ports | Flags |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const item of report.processHealth.items) {
      const flags = [
        item.isOrphanSidecar ? 'orphan' : '',
        item.isHighMemory ? 'high-mem' : '',
      ].filter(Boolean).join(', ') || 'ok';
      lines.push(
        `| ${item.pid} | ${item.name} | ${item.role} | ${formatMb(item.workingSetBytes)} | ${item.ports.join(', ') || '—'} | ${flags} |`,
      );
    }
  }

  lines.push('', '## 4. Developer Toolchain PATH Visibility (Static fs.access)', '');
  for (const item of report.toolchain.items) {
    lines.push(`- \`${item.name}\`: ${item.found ? `found (${item.resolvedPath})` : 'missing'}`);
  }

  lines.push('', '## 5. Resident PowerShell Worker', '');
  lines.push(`- Running: ${report.psWorker.running ? 'yes' : 'no'}`);
  lines.push(`- PID: ${report.psWorker.pid ?? 'none'}`);
  lines.push(`- Request Count: ${report.psWorker.requestCount}`);
  lines.push(`- Restart Count: ${report.psWorker.restartCount}`);
  lines.push(`- Compiled Modules: ${report.psWorker.compiledModules.join(', ') || 'none'}`);

  if (report.hudDomProbe) {
    lines.push('', '## 6. HUD DOM Selector Probe Health', '');
    if (report.hudDomProbe.skipped || !report.hudDomProbe.available) {
      lines.push(`- Status: SKIPPED (${report.hudDomProbe.skipReason ?? 'unavailable'})`);
    } else {
      const hitPct = report.hudDomProbe.hitRate !== null ? `${Math.round(report.hudDomProbe.hitRate * 1000) / 10}%` : 'n/a';
      const reqPct = report.hudDomProbe.requiredHitRate !== null ? `${Math.round(report.hudDomProbe.requiredHitRate * 1000) / 10}%` : 'n/a';
      lines.push(`- Probe Status: ${report.hudDomProbe.probeStatus.toUpperCase()}`);
      lines.push(`- Selector Hit Rate: ${hitPct} (${report.hudDomProbe.matchedCount}/${report.hudDomProbe.totalChecks})`);
      lines.push(`- Required Hit Rate: ${reqPct} (${report.hudDomProbe.requiredMatched}/${report.hudDomProbe.requiredTotal})`);
      lines.push(`- Degraded Reasons: ${report.hudDomProbe.degradedReasons.join(', ') || 'none'}`);
    }
  }

  return sanitizeDoctorReportText(lines.join('\n') + '\n', options);
}

export interface CreateDebugShortcutOptions {
  appPath: string;
  userProfileDir?: string;
  appDataDir?: string;
  platform?: NodeJS.Platform;
  verifySignature?: (filePath: string) => Promise<AuthenticodeVerifyResult>;
  checkFileOwner?: ReparsePointChecker;
  invokeShortcutCreate?: (params: {
    shortcutPath: string;
    targetPath: string;
    arguments: string;
    workingDirectory: string;
    description: string;
    iconLocation: string;
  }) => Promise<void>;
}

export interface CreateDebugShortcutResult {
  created: true;
  target: DebugShortcutTarget;
  shortcutName: string;
  shortcutPath: string;
  displayLocation: string;
  arguments: string;
}

async function defaultInvokeShortcutCreate(params: {
  shortcutPath: string;
  targetPath: string;
  arguments: string;
  workingDirectory: string;
  description: string;
  iconLocation: string;
}): Promise<void> {
  try {
    const out = await invokeResidentPsWorker({
      method: 'shortcut.create',
      params,
      timeoutMs: 10_000,
    });
    if (out.trim() === 'OK') return;
    throw new Error(out.trim() || 'shortcut creation failed');
  } catch {
    // 单次安全 JSON-stdin 降级路径（严禁字符串拼接注入）
    const payloadB64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
    const script = `
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$p = ConvertFrom-Json -InputObject ($utf8.GetString([Convert]::FromBase64String($env:AGB_SHORTCUT_B64)))
$ws = $null
$lnk = $null
try {
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut([string]$p.shortcutPath)
  $lnk.TargetPath = [string]$p.targetPath
  $lnk.Arguments = [string]$p.arguments
  if ($p.workingDirectory) { $lnk.WorkingDirectory = [string]$p.workingDirectory }
  if ($p.description) { $lnk.Description = [string]$p.description }
  if ($p.iconLocation) { $lnk.IconLocation = [string]$p.iconLocation }
  $lnk.Save()
  [Console]::Out.Write('OK')
} finally {
  if ($null -ne $lnk) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($lnk) } catch {} }
  if ($null -ne $ws) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ws) } catch {} }
}
`.trim();
    const res = await runPowerShellScriptViaStdin(script, {
      timeoutMs: 10_000,
      env: { AGB_SHORTCUT_B64: payloadB64 },
    });
    if (res.code !== 0 || res.stdout.trim() !== 'OK') {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `shortcut creation exit ${res.code}`);
    }
  }
}

/**
 * 引导式创建独立的 `Antigravity (Debug).lnk` 快捷方式（须由用户明确点击触发）。
 * - 仅允许输出至用户态 Desktop 或 Start Menu\Programs 目录；
 * - 强制校验目标官方 `Antigravity.exe` 存在、非重解析点且通过 Google Authenticode 数字签名校验；
 * - 强制校验输出目录及目标路径无符号链接 / NTFS 重解析点劫持；
 * - 绝不修改官方安装目录、绝不改写官方原有 `Antigravity.lnk`、绝不写 `HKLM` 注册表。
 */
export async function createDebugShortcut(
  target: DebugShortcutTarget,
  options: CreateDebugShortcutOptions,
): Promise<CreateDebugShortcutResult> {
  if (target !== 'desktop' && target !== 'start_menu') {
    throw new Error('仅支持在桌面（desktop）或开始菜单程序目录（start_menu）创建调试快捷方式');
  }

  const plat = options.platform ?? process.platform;
  if (plat !== 'win32' && !options.invokeShortcutCreate) {
    throw new Error('创建 Windows 调试快捷方式仅支持 Windows 平台');
  }

  const layout = resolveBundleLayout(options.appPath);
  const exePath = layout.executablePath;
  const exeStat = await lstat(exePath).catch(() => null);
  if (!exeStat || !exeStat.isFile() || exeStat.isSymbolicLink()) {
    throw new Error('未找到有效的官方 Antigravity.exe，无法创建调试快捷方式');
  }

  const ownerCheck = options.checkFileOwner ?? (plat === 'win32' ? checkWin32FileOwner : undefined);
  if (ownerCheck) {
    const exeCheck = await ownerCheck(exePath).catch(() => null);
    if (exeCheck?.isReparsePoint) {
      throw new Error('检测到目标可执行文件为重解析点，已拒绝创建快捷方式');
    }
  }

  const verifyFn = options.verifySignature ?? verifyWin32Authenticode;
  const sig = await verifyFn(exePath);
  if (!sig.valid || !isTrustedGooglePublisher(sig.subject)) {
    throw new Error(`目标 Antigravity.exe 未通过 Google 官方数字签名校验 (${sig.status})，已拒绝创建快捷方式`);
  }

  const userProfile = (options.userProfileDir ?? process.env.USERPROFILE ?? homedir()).trim();
  const appData = (options.appDataDir ?? process.env.APPDATA ?? join(userProfile, 'AppData', 'Roaming')).trim();

  const rootDir = target === 'desktop' ? userProfile : appData;
  const outputDir =
    target === 'desktop'
      ? join(userProfile, 'Desktop')
      : join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');

  const dirStat = await lstat(outputDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('目标快捷方式目录不存在或为符号链接，已安全拒绝');
  }

  const shortcutPath = join(outputDir, DEBUG_SHORTCUT_FILENAME);
  const validated = await assertNoReparsePointChain(rootDir, shortcutPath, {
    allowMissingLeaf: true,
    checkFileOwner: ownerCheck,
  });

  const invokeCreate = options.invokeShortcutCreate ?? defaultInvokeShortcutCreate;
  await invokeCreate({
    shortcutPath: validated.realTarget,
    targetPath: exePath,
    arguments: DEBUG_SHORTCUT_ARGS,
    workingDirectory: dirname(exePath),
    description: 'Launch Antigravity with local remote debugging port for AntigravityBox HUD',
    iconLocation: `${exePath},0`,
  });

  return {
    created: true,
    target,
    shortcutName: DEBUG_SHORTCUT_FILENAME,
    shortcutPath: validated.realTarget,
    displayLocation: target === 'desktop' ? 'Desktop\\Antigravity (Debug).lnk' : 'Start Menu\\Programs\\Antigravity (Debug).lnk',
    arguments: DEBUG_SHORTCUT_ARGS,
  };
}
