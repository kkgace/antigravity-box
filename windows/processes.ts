/**
 * AntigravityBox — Windows 进程枚举、PEB 探活、端口归属与代理检查。
 * 结合 PowerShell Get-NetTCPConnection 与 windows/peb-env.ts 实现零外部二进制依赖的
 * Win32 进程角色分类、language_server CSRF 提取与运行态代理核验。
 */
import { requirePowerShell, runPowerShell } from './shell.js';
import { inspectAntigravityPebs } from './peb-env.js';

export interface ProcessInfo {
  pid: number;
  ppid?: number;
  name: string;
  path: string;
  commandLine?: string;
}

export interface PortOwnerResult {
  pid: number;
  exePath: string;
  localAddress: string;
  port: number;
}

export interface LsInspectResult {
  pid: number;
  ppid?: number;
  exePath: string;
  cmdLine: string;
  ports: number[];
  csrfToken: string | null;
  creationTime?: number | null;
  attachedToUi?: boolean;
}

export interface ProxyInspectResult {
  pid: number;
  ppid: number;
  kind: 'main' | 'language_server';
  exePath: string;
  envReadable: boolean;
  httpsProxy: string | null;
  httpProxy: string | null;
  allProxy: string | null;
  noProxy: string | null;
  nodeUseEnvProxy: string | null;
  cliProxyServer: string | null;
  cliProxyServerRejected: boolean;
}

const PROC_CACHE_TTL = 3_000;
const PORT_CACHE_TTL = 10_000;

let procCache: { at: number; value: ProcessInfo[] } | null = null;
const portCache = new Map<string, { at: number; value: string | null }>();

function normalizePath(value: string): string {
  return value.trim().replace(/\//g, '\\');
}

function normalizePathLower(value: string): string {
  return normalizePath(value).replace(/\\+$/, '').toLowerCase();
}

function pathMatchesPrefix(targetPath: string, prefix: string): boolean {
  const normExe = normalizePathLower(targetPath);
  const normPre = normalizePathLower(prefix);
  if (!normExe || !normPre) return false;
  return normExe === normPre || normExe.startsWith(normPre + '\\');
}

/** 对进入日志、诊断或进程快照的命令行敏感参数（CSRF/Token/口令与代理 URL 账密）进行脱敏。 */
export function redactProcessCommandLine(cmdLine: string): string {
  if (!cmdLine) return '';
  let out = cmdLine.replace(
    /--(csrf[_-]token|auth[_-]token|access[_-]token|refresh[_-]token|api[_-]key|token|password|secret|bearer)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi,
    '--$1=[REDACTED]',
  );
  out = out.replace(
    /((?:^|\s|["'])--proxy-server)(=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi,
    (full, flag: string, _sep: string, dq?: string, sq?: string, bare?: string) => {
      const raw = dq ?? sq ?? bare ?? '';
      if (!raw.trim()) return full;
      const clean = redactProxyEntryOrRules(raw);
      if (clean) return `${flag}=${clean}`;
      if (raw.includes('@')) return `${flag}=[REDACTED]`;
      return full;
    },
  );
  out = out.replace(
    /((?:https?|socks5h?|socks4a?|socks|ftp|wss?):\/\/)[^\s/?#"';@]+@([^\s/?#"';]+)/gi,
    '$1[REDACTED]@$2',
  );
  return out;
}

function parseJsonArrayOutput(stdout: string): Array<Record<string, unknown>> {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
    }
    if (parsed && typeof parsed === 'object') {
      return [parsed as Record<string, unknown>];
    }
  } catch {
    return [];
  }
  return [];
}

/** 解析 PowerShell ConvertTo-Json 输出的进程列表，支持命令行含 | 或换行且默认脱敏敏感参数。 */
export function parseProcessInfoJson(stdout: string, options?: { redact?: boolean }): ProcessInfo[] {
  const shouldRedact = options?.redact !== false;
  const list: ProcessInfo[] = [];
  for (const item of parseJsonArrayOutput(stdout)) {
    const pid = Number(item.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const ppidRaw = Number(item.ppid);
    const rawCmd = typeof item.cmd === 'string' ? item.cmd : '';
    list.push({
      pid,
      ppid: Number.isInteger(ppidRaw) && ppidRaw >= 0 ? ppidRaw : 0,
      name: typeof item.name === 'string' ? item.name : '',
      path: normalizePath(typeof item.path === 'string' ? item.path : ''),
      commandLine: shouldRedact ? redactProcessCommandLine(rawCmd) : rawCmd,
    });
  }
  return list;
}

/** 解析 PowerShell ConvertTo-Json 输出的进程命令行快照，默认脱敏敏感参数。 */
export function parseProcessCommandsJson(
  stdout: string,
  options?: { redact?: boolean },
): { pid: number; command: string }[] {
  const shouldRedact = options?.redact !== false;
  const list: { pid: number; command: string }[] = [];
  for (const item of parseJsonArrayOutput(stdout)) {
    const pid = Number(item.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const rawCmd = typeof item.command === 'string' ? item.command : '';
    if (!rawCmd) continue;
    list.push({
      pid,
      command: shouldRedact ? redactProcessCommandLine(rawCmd) : rawCmd,
    });
  }
  return list;
}

/** 解析 PowerShell ConvertTo-Json 输出的完整进程树，命令行统一脱敏。 */
export function parseProcessTreeJson(stdout: string): Array<{
  pid: number;
  ppid: number;
  exeName: string;
  exePath: string;
  cmdLine: string;
}> {
  const list: Array<{ pid: number; ppid: number; exeName: string; exePath: string; cmdLine: string }> = [];
  for (const item of parseJsonArrayOutput(stdout)) {
    const pid = Number(item.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const ppidRaw = Number(item.ppid);
    const rawCmd = typeof item.cmd === 'string' ? item.cmd : '';
    list.push({
      pid,
      ppid: Number.isInteger(ppidRaw) && ppidRaw >= 0 ? ppidRaw : 0,
      exeName: typeof item.name === 'string' ? item.name : '',
      exePath: normalizePath(typeof item.path === 'string' ? item.path : ''),
      cmdLine: redactProcessCommandLine(rawCmd),
    });
  }
  return list;
}

/** 查询所有符合根路径或进程名匹配的运行中 Antigravity 相关进程。 */
export async function findProcessesUnderRoots(
  rootPaths: string[],
  options?: { imageNames?: string[]; force?: boolean },
): Promise<ProcessInfo[]> {
  const now = Date.now();
  if (!options?.force && procCache && now - procCache.at < PROC_CACHE_TTL) {
    return filterProcesses(procCache.value, rootPaths, options?.imageNames);
  }
  const script = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$items = @(Get-CimInstance Win32_Process |
  Where-Object { $_.Name -match '^(Antigravity|language_server|agy)' -or ($_.ExecutablePath -like '*antigravity*') } |
  ForEach-Object {
    [pscustomobject]@{
      pid = [int]$_.ProcessId
      ppid = [int]$_.ParentProcessId
      name = if ($_.Name) { [string]$_.Name } else { '' }
      path = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { '' }
      cmd = if ($_.CommandLine) { [string]$_.CommandLine } else { '' }
    }
  })
if ($items.Count -eq 0) { [Console]::Out.Write('[]') }
else { [Console]::Out.Write((ConvertTo-Json -InputObject $items -Compress -Depth 3)) }
`.trim();
  const stdout = await requirePowerShell(script, { timeoutMs: 12_000 });
  const list = parseProcessInfoJson(stdout, { redact: true });
  procCache = { at: now, value: list };
  return filterProcesses(list, rootPaths, options?.imageNames);
}

export function filterProcesses(list: ProcessInfo[], rootPaths: string[], imageNames?: string[]): ProcessInfo[] {
  const roots = rootPaths.map(normalizePathLower).filter(Boolean);
  const names = (imageNames ?? []).map(n => n.toLowerCase()).filter(Boolean);
  return list.filter(p => {
    const lower = normalizePathLower(p.path);
    if (lower && roots.some(root => lower === root || lower.startsWith(root + '\\'))) return true;
    if (names.includes(p.name.toLowerCase())) return true;
    return false;
  });
}

/** 判断指定安装路径下是否有 Antigravity 主进程或 language_server 在运行。 */
export async function isApplicationRunning(rootPaths: string[], executableNames = ['Antigravity.exe']): Promise<boolean> {
  const list = await findProcessesUnderRoots(rootPaths, { imageNames: [...executableNames, 'language_server.exe'] });
  return list.length > 0;
}

/** 获取进程命令行快照（仅用于向后兼容旧版调用，默认脱敏敏感参数）。 */
export async function listProcessCommands(options?: { redact?: boolean }): Promise<{ pid: number; command: string }[]> {
  const script = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$items = @(Get-CimInstance Win32_Process | ForEach-Object {
  $cl = $_.CommandLine
  if (-not $cl) { $cl = $_.ExecutablePath }
  if ($cl) {
    [pscustomobject]@{
      pid = [int]$_.ProcessId
      command = [string]$cl
    }
  }
})
if ($items.Count -eq 0) { [Console]::Out.Write('[]') }
else { [Console]::Out.Write((ConvertTo-Json -InputObject $items -Compress -Depth 3)) }
`.trim();
  const stdout = await requirePowerShell(script, { timeoutMs: 8_000 });
  return parseProcessCommandsJson(stdout, { redact: options?.redact !== false });
}

/** 枚举完整活跃进程树（pid, ppid, exeName, exePath, cmdLine），供隧道与进程隔离检测。 */
export async function listProcessTree(): Promise<Array<{
  pid: number;
  ppid: number;
  exeName: string;
  exePath: string;
  cmdLine: string;
}>> {
  const script = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$items = @(Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    ppid = [int]$_.ParentProcessId
    name = if ($_.Name) { [string]$_.Name } else { '' }
    path = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { '' }
    cmd = if ($_.CommandLine) { [string]$_.CommandLine } else { '' }
  }
})
if ($items.Count -eq 0) { [Console]::Out.Write('[]') }
else { [Console]::Out.Write((ConvertTo-Json -InputObject $items -Compress -Depth 3)) }
`.trim();
  const stdout = await requirePowerShell(script, { timeoutMs: 10_000 });
  return parseProcessTreeJson(stdout);
}

/** 查询所有回环监听端口按 PID 分组。 */
async function queryLoopbackPortsByPid(): Promise<Map<number, number[]>> {
  const script = `
$ErrorActionPreference='SilentlyContinue'
Get-NetTCPConnection -State Listen | Where-Object {
  $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1'
} | ForEach-Object {
  [Console]::Out.Write("PID=$($_.OwningProcess)|PORT=$($_.LocalPort)\`n")
}
`.trim();
  const map = new Map<number, Set<number>>();
  const stdout = await requirePowerShell(script, { timeoutMs: 8_000 }).catch(() => '');
  for (const line of stdout.split('\n')) {
    const m = line.match(/^PID=(\d+)\|PORT=(\d+)/);
    if (!m) continue;
    const pid = Number(m[1]);
    const port = Number(m[2]);
    if (pid > 0 && port > 0 && port <= 65535) {
      let set = map.get(pid);
      if (!set) { set = new Set<number>(); map.set(pid, set); }
      set.add(port);
    }
  }
  const result = new Map<number, number[]>();
  for (const [pid, set] of map.entries()) {
    result.set(pid, Array.from(set).sort((a, b) => a - b));
  }
  return result;
}

/** 查询指定端口的所有监听进程（对应 win32-helper portOwner）。 */
export async function queryPortOwners(port: number): Promise<PortOwnerResult[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  const script = `
$ErrorActionPreference='SilentlyContinue'
$conns = Get-NetTCPConnection -LocalPort ${port} -State Listen
foreach ($c in $conns) {
  $proc = Get-Process -Id $c.OwningProcess
  $path = if ($proc -and $proc.Path) { $proc.Path } elseif ($proc) { $proc.ProcessName } else { '' }
  [Console]::Out.Write("PID=$($c.OwningProcess)|ADDR=$($c.LocalAddress)|PORT=$($c.LocalPort)|PATH=$path\`n")
}
`.trim();
  const stdout = await requirePowerShell(script, { timeoutMs: 8_000 }).catch(() => '');
  const results: PortOwnerResult[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split('\n')) {
    const m = line.match(/^PID=(\d+)\|ADDR=([^|]*)\|PORT=(\d+)\|PATH=(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const localAddress = (m[2] ?? '').trim();
    const p = Number(m[3]) || port;
    const exePath = normalizePath(m[4] ?? '');
    const key = `${pid}:${localAddress}:${p}`;
    if (pid > 0 && !seen.has(key)) {
      seen.add(key);
      results.push({ pid, exePath, localAddress, port: p });
    }
  }
  return results;
}

/** 解析监听某回环 TCP 端口的进程可执行路径，不存在返回 null。 */
export async function processPathOfPort(port: number, options?: { force?: boolean }): Promise<string | null> {
  const key = String(port);
  const now = Date.now();
  const cached = portCache.get(key);
  if (!options?.force && cached && now - cached.at < PORT_CACHE_TTL) return cached.value;
  try {
    const owners = await queryPortOwners(port);
    let result: string | null = null;
    for (const o of owners) {
      const isLoopback = o.localAddress === '127.0.0.1' || o.localAddress === '::1';
      if (isLoopback && o.exePath) {
        result = o.exePath;
        break;
      }
    }
    portCache.set(key, { at: now, value: result });
    return result;
  } catch {
    portCache.set(key, { at: now, value: null });
    return null;
  }
}

function isDefaultLsExe(exeNameLower: string): boolean {
  if (exeNameLower === 'language_server.exe') return true;
  return exeNameLower.startsWith('language_server_windows_') && exeNameLower.endsWith('.exe');
}

/**
 * 探活运行中的 Antigravity language_server 进程：
 * 返回 PID、可执行路径、已脱敏命令行、回环监听端口，以及通过 PEB/子孙进程树恢复的 CSRF 令牌。
 */
export async function inspectLanguageServers(exeFilter?: string): Promise<LsInspectResult[]> {
  const [pebs, portsByPid] = await Promise.all([
    inspectAntigravityPebs({ includeEnv: true }),
    queryLoopbackPortsByPid(),
  ]);
  const filterNorm = exeFilter?.trim() ? normalizePathLower(exeFilter) : '';
  const exeNameByPid = new Map<number, string>();
  const parentByPid = new Map<number, number>();
  for (const item of pebs) {
    exeNameByPid.set(item.pid, item.exeName);
    parentByPid.set(item.pid, item.ppid);
  }
  const hasUiAncestor = (pid: number, ppid: number): boolean => {
    let cur = ppid;
    const visited = new Set<number>([pid]);
    for (let hop = 0; hop < 16 && cur > 0; hop++) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const pName = exeNameByPid.get(cur)?.toLowerCase() ?? '';
      if (pName === 'antigravity.exe') return true;
      cur = parentByPid.get(cur) ?? 0;
    }
    return false;
  };
  const results: LsInspectResult[] = [];
  for (const item of pebs) {
    const baseNameLower = (item.exeName || item.exePath.split('\\').pop() || '').toLowerCase();
    const matched = filterNorm
      ? (filterNorm.includes('\\')
          ? normalizePathLower(item.exePath) === filterNorm
          : baseNameLower === filterNorm)
      : isDefaultLsExe(baseNameLower);
    if (!matched) continue;
    results.push({
      pid: item.pid,
      ppid: item.ppid,
      exePath: item.exePath,
      cmdLine: redactProcessCommandLine(item.cmdLine),
      ports: portsByPid.get(item.pid) ?? [],
      csrfToken: item.csrfToken,
      creationTime: item.creationTime,
      attachedToUi: hasUiAncestor(item.pid, item.ppid),
    });
  }
  // H-11: Prefer UI-attached & most recently created language_server over stale residual processes.
  return results.sort((a, b) => {
    const aUi = a.attachedToUi ? 1 : 0;
    const bUi = b.attachedToUi ? 1 : 0;
    if (aUi !== bUi) return bUi - aUi;
    const aCt = typeof a.creationTime === 'number' && Number.isFinite(a.creationTime) ? a.creationTime : -1;
    const bCt = typeof b.creationTime === 'number' && Number.isFinite(b.creationTime) ? b.creationTime : -1;
    if (aCt !== bCt) return bCt - aCt;
    return b.pid - a.pid;
  });
}

/** 按路径前缀枚举 Antigravity 相关进程及角色分类（prefixes 为空时额外包含浏览器进程供存储维护占用检测）。 */
export async function listAppProcesses(prefixes: string[] = []): Promise<Array<{
  pid: number;
  ppid: number;
  exePath: string;
  cmdLine: string;
  role: 'ui' | 'detached_daemon' | 'crashpad' | 'other';
  creationTime: number | null;
}>> {
  const pebs = await inspectAntigravityPebs({
    includeEnv: false,
    includeBrowsers: prefixes.length === 0,
  });
  const exeNameByPid = new Map<number, string>();
  const parentByPid = new Map<number, number>();
  for (const item of pebs) {
    exeNameByPid.set(item.pid, item.exeName);
    parentByPid.set(item.pid, item.ppid);
  }
  const results: Array<{
    pid: number;
    ppid: number;
    exePath: string;
    cmdLine: string;
    role: 'ui' | 'detached_daemon' | 'crashpad' | 'other';
    creationTime: number | null;
  }> = [];

  for (const item of pebs) {
    if (prefixes.length > 0 && !prefixes.some(p => pathMatchesPrefix(item.exePath, p))) {
      continue;
    }
    const exeLower = (item.exeName || item.exePath.split('\\').pop() || '').toLowerCase();
    const cmdLower = item.cmdLine.toLowerCase();
    let role: 'ui' | 'detached_daemon' | 'crashpad' | 'other' = 'other';
    if (exeLower === 'chrome_crashpad_handler.exe' || cmdLower.includes('chrome_crashpad_handler')) {
      role = 'crashpad';
    } else if (exeLower === 'antigravity.exe') {
      role = 'ui';
    } else {
      const isChromiumHelper = ['--type=renderer', '--type=gpu-process', '--type=utility', '--type=zygote', '--type=broker', '--type=ppapi']
        .some(f => cmdLower.includes(f));
      const isDaemonCandidate = exeLower.startsWith('language_server') || (cmdLower.includes('sidecar_sdk') && !isChromiumHelper);
      if (isDaemonCandidate) {
        let cur = item.ppid;
        const visited = new Set<number>([item.pid]);
        let attached = false;
        for (let hop = 0; hop < 16 && cur > 0; hop++) {
          if (visited.has(cur)) break;
          visited.add(cur);
          const pName = exeNameByPid.get(cur)?.toLowerCase() ?? '';
          if (pName === 'antigravity.exe') {
            attached = true;
            break;
          }
          cur = parentByPid.get(cur) ?? 0;
        }
        role = attached ? 'ui' : 'detached_daemon';
      } else if (exeLower.startsWith('antigravity') || isChromiumHelper) {
        role = 'ui';
      }
    }
    results.push({
      pid: item.pid,
      ppid: item.ppid,
      exePath: item.exePath,
      cmdLine: redactProcessCommandLine(item.cmdLine),
      role,
      creationTime: item.creationTime,
    });
  }
  return results.sort((a, b) => a.pid - b.pid);
}

function redactProxyEntryOrRules(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  const redactUrl = (u: string): string | null => {
    const t = u.trim();
    if (!t || t.length > 2048 || /[\x00-\x1f\x7f]/.test(t)) return null;
    const m = t.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?([^/?#]+)(.*)$/);
    if (!m) return null;
    const scheme = m[1] ?? '';
    const auth = m[2] ?? '';
    const at = auth.lastIndexOf('@');
    const hostPort = at >= 0 ? auth.slice(at + 1) : auth;
    return hostPort ? `${scheme}${hostPort}` : null;
  };
  const segs = trimmed.split(';').map(s => s.trim()).filter(Boolean);
  const isRuleList = segs.length > 0 && segs.every(seg => {
    const eq = seg.indexOf('=');
    if (eq <= 0) return false;
    const proto = seg.slice(0, eq).trim().toLowerCase();
    return ['http', 'https', 'socks', 'socks4', 'socks5', 'ftp'].includes(proto) && seg.slice(eq + 1).trim().length > 0;
  });
  if (!isRuleList) return redactUrl(trimmed);
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const eq = seg.indexOf('=');
    const proto = seg.slice(0, eq).trim();
    const target = seg.slice(eq + 1).trim();
    const rest = target.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').replace(/\/+$/, '');
    if (/[/?#]/.test(rest) && i + 1 < segs.length) return null;
    const clean = redactUrl(target);
    if (!clean) return null;
    out.push(`${proto}=${clean}`);
  }
  return out.length > 0 ? out.join(';') : null;
}

function scanCliProxyServer(cmdLine: string): { value: string | null; rejected: boolean } {
  if (!cmdLine) return { value: null, rejected: false };
  const re = /(?:^|\s|["'])--proxy-server(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi;
  let value: string | null = null;
  let rejected = false;
  for (const m of cmdLine.matchAll(re)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    if (!raw.trim()) continue;
    const clean = redactProxyEntryOrRules(raw);
    if (clean) {
      if (!value) value = clean;
    } else {
      rejected = true;
    }
  }
  return { value, rejected };
}

/** 检查运行中 Antigravity 主进程与 language_server 进程的代理环境变量及 CLI 参数。 */
export async function inspectProcessProxies(prefixes: string[]): Promise<ProxyInspectResult[]> {
  if (prefixes.length === 0) return [];
  const pebs = await inspectAntigravityPebs({ includeEnv: true });
  const exeNameByPid = new Map<number, string>();
  for (const p of pebs) exeNameByPid.set(p.pid, p.exeName);

  const out: ProxyInspectResult[] = [];
  for (const item of pebs) {
    if (!prefixes.some(p => pathMatchesPrefix(item.exePath, p))) continue;
    const exeLower = (item.exeName || item.exePath.split('\\').pop() || '').toLowerCase();
    if (exeLower === 'chrome_crashpad_handler.exe') continue;
    let kind: 'main' | 'language_server' | null = null;
    if (exeLower.startsWith('language_server')) {
      kind = 'language_server';
    } else if (exeLower === 'antigravity.exe') {
      if (item.cmdLine) {
        if (!item.cmdLine.toLowerCase().includes('--type=')) kind = 'main';
      } else {
        const parentIsAg = (exeNameByPid.get(item.ppid)?.toLowerCase() ?? '') === 'antigravity.exe';
        if (!parentIsAg) kind = 'main';
      }
    }
    if (!kind) continue;
    const cli = scanCliProxyServer(item.cmdLine);
    out.push({
      pid: item.pid,
      ppid: item.ppid,
      kind,
      exePath: item.exePath,
      envReadable: item.envReadable,
      httpsProxy: item.httpsProxy,
      httpProxy: item.httpProxy,
      allProxy: item.allProxy,
      noProxy: item.noProxy,
      nodeUseEnvProxy: item.nodeUseEnvProxy,
      cliProxyServer: cli.value,
      cliProxyServerRejected: cli.rejected,
    });
  }
  return out.sort((a, b) => a.pid - b.pid);
}

/** 读取可执行文件 PE 版本信息（FileVersion/ProductVersion/ProductName/CompanyName）。 */
export async function queryPeVersion(exePath: string): Promise<{
  fileVersion: string;
  productVersion: string;
  productName: string;
  companyName: string;
}> {
  const script = `
$ErrorActionPreference='SilentlyContinue'
$p = $env:AGB_PE_PATH
if (-not (Test-Path -LiteralPath $p)) { exit 0 }
$vi = (Get-Item -LiteralPath $p).VersionInfo
[Console]::Out.Write("FV=$($vi.FileVersion)|PV=$($vi.ProductVersion)|PN=$($vi.ProductName)|CN=$($vi.CompanyName)")
`.trim();
  const res = await runPowerShell(script, { timeoutMs: 6_000, env: { AGB_PE_PATH: exePath } });
  const m = res.stdout.match(/^FV=([^|]*)\|PV=([^|]*)\|PN=([^|]*)\|CN=(.*)$/);
  return {
    fileVersion: m?.[1]?.trim() ?? '',
    productVersion: m?.[2]?.trim() ?? '',
    productName: m?.[3]?.trim() ?? '',
    companyName: m?.[4]?.trim() ?? '',
  };
}
