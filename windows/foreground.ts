/**
 * AntigravityBox — Windows 前台窗口进程焦点探测（WinPS 5.1 兼容，零第三方依赖）。
 * 通过 user32.dll 的 GetForegroundWindow + GetWindowThreadProcessId + IsIconic
 * 与当前运行中的 Antigravity.exe 进程树（含多窗口与子进程）比对，内置短 TTL 缓存与失败降级。
 */
import {
  buildVerifiedAssemblyLoadSnippet,
  ensureCompiledCSharpAssembly,
  runPowerShellScriptViaStdin,
} from './shell.js';
import { invokeResidentPsWorker } from './ps-worker.js';
import { Win32HelperError } from './errors.js';

export interface ForegroundFocusState {
  isAntigravityFocused: boolean;
  foregroundPid: number | null;
  checkedAt: number;
  available: boolean;
  matchedPids?: number[];
  reason?: string;
}

export interface ProcessTreeNode {
  pid: number;
  ppid: number;
  name: string;
  path?: string;
}

export interface DetectForegroundOptions {
  /** 可选安装目录或 Antigravity.exe 精确路径，用于按安装边界过滤。 */
  appPath?: string;
  /** 缓存 TTL（毫秒），默认 1500ms（1~2s 范围）。 */
  cacheTtlMs?: number;
  /** 强制绕过 TTL 缓存。 */
  force?: boolean;
  /** PowerShell 单次探测超时（毫秒），默认 4000ms。 */
  timeoutMs?: number;
  /** 测试注入时钟（毫秒）。 */
  now?: () => number;
  /** 测试注入底层平台标识。 */
  platform?: NodeJS.Platform;
  /** 测试注入底层探测函数，便于离线单测验证多窗口/子进程/失败降级。 */
  probeImpl?: (appPath: string, timeoutMs: number) => Promise<ForegroundProbeRawResult>;
}

export interface ForegroundProbeRawResult {
  ok: boolean;
  foregroundPid: number | null;
  isIconic?: boolean;
  isAntigravityFocused?: boolean;
  matchedPids?: number[];
  processes?: ProcessTreeNode[];
  reason?: string;
}

const DEFAULT_CACHE_TTL_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 4_000;
const MAX_ANCESTOR_HOPS = 16;

let focusCache: { key: string; expiresAt: number; value: ForegroundFocusState } | null = null;
const inflightByKey = new Map<string, Promise<ForegroundFocusState>>();

function normalizeWinPathLower(value: string): string {
  return value.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function pathMatchesRoot(procPath: string | undefined, appPath: string | undefined): boolean {
  const normRoot = normalizeWinPathLower(appPath ?? '');
  if (!normRoot) return true;
  const normProc = normalizeWinPathLower(procPath ?? '');
  if (!normProc) return true;
  if (normRoot.endsWith('.exe')) return normProc === normRoot;
  return normProc === normRoot || normProc.startsWith(normRoot + '\\');
}

function isAntigravityImageName(name: string | undefined): boolean {
  const lower = String(name ?? '').trim().toLowerCase();
  return lower === 'antigravity.exe' || lower === 'antigravity';
}

/**
 * 纯函数比对：判断 foregroundPid 是否属于任一 Antigravity.exe 主进程（含多窗口）或其子孙进程。
 */
export function isPidInAntigravityTree(
  foregroundPid: number | null,
  processes: readonly ProcessTreeNode[],
  appPath?: string,
): { matched: boolean; matchedPids: number[] } {
  const agPids = new Set<number>();
  const byPid = new Map<number, ProcessTreeNode>();
  for (const proc of processes) {
    if (!Number.isInteger(proc.pid) || proc.pid <= 0) continue;
    byPid.set(proc.pid, proc);
    if (isAntigravityImageName(proc.name) && pathMatchesRoot(proc.path, appPath)) {
      agPids.add(proc.pid);
    }
  }
  const matchedPids = [...agPids].sort((a, b) => a - b);
  if (!foregroundPid || !Number.isInteger(foregroundPid) || foregroundPid <= 0 || agPids.size === 0) {
    return { matched: false, matchedPids };
  }
  if (agPids.has(foregroundPid)) {
    return { matched: true, matchedPids };
  }
  let cur = byPid.get(foregroundPid)?.ppid ?? 0;
  const visited = new Set<number>([foregroundPid]);
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur > 0; hop++) {
    if (visited.has(cur)) break;
    visited.add(cur);
    if (agPids.has(cur)) {
      return { matched: true, matchedPids };
    }
    cur = byPid.get(cur)?.ppid ?? 0;
  }
  return { matched: false, matchedPids };
}

/**
 * WinPS 5.1 兼容内联 C# 源码（通过 csc.exe 预编译缓存加载，严格遵循 C# 5 语法）。
 */
export const CSHARP_FOREGROUND_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AgbForegroundWin32 {
  private const uint TH32CS_SNAPPROCESS = 0x00000002;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct PROCESSENTRY32W {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

  private static string NormalizePathLower(string raw) {
    if (string.IsNullOrWhiteSpace(raw)) return "";
    return raw.Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();
  }

  private static string QueryExePath(uint pid) {
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      StringBuilder sb = new StringBuilder(1024);
      uint size = (uint)sb.Capacity;
      if (QueryFullProcessImageNameW(h, 0, sb, ref size)) {
        return sb.ToString(0, (int)size);
      }
      return "";
    } finally {
      CloseHandle(h);
    }
  }

  private static bool MatchesInstallRoot(string procPath, string normRoot) {
    if (string.IsNullOrEmpty(normRoot)) return true;
    string normProc = NormalizePathLower(procPath);
    if (string.IsNullOrEmpty(normProc)) return true;
    if (normRoot.EndsWith(".exe")) return normProc == normRoot;
    return normProc == normRoot || normProc.StartsWith(normRoot + "\\");
  }

  public static string ProbeForegroundFocus(string appPath) {
    IntPtr hwnd = GetForegroundWindow();
    if (hwnd == IntPtr.Zero) {
      return "OK|0|0|0||no_foreground_window";
    }
    uint fgPid = 0;
    GetWindowThreadProcessId(hwnd, out fgPid);
    bool iconic = IsIconic(hwnd);
    if (fgPid == 0) {
      return "OK|0|" + (iconic ? "1" : "0") + "|0||zero_pid";
    }
    if (iconic) {
      return "OK|" + fgPid.ToString() + "|1|0||minimized";
    }

    string normRoot = NormalizePathLower(appPath);
    Dictionary<uint, uint> parentByPid = new Dictionary<uint, uint>();
    HashSet<uint> agPids = new HashSet<uint>();
    List<uint> agPidList = new List<uint>();

    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) {
      return "ERR|snapshot_failed";
    }
    try {
      PROCESSENTRY32W pe = new PROCESSENTRY32W();
      pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (Process32FirstW(snap, ref pe)) {
        do {
          if (pe.th32ProcessID > 0) {
            parentByPid[pe.th32ProcessID] = pe.th32ParentProcessID;
            string exeName = (pe.szExeFile ?? "").Trim().ToLowerInvariant();
            if (exeName == "antigravity.exe") {
              string exePath = string.IsNullOrEmpty(normRoot) ? "" : QueryExePath(pe.th32ProcessID);
              if (MatchesInstallRoot(exePath, normRoot)) {
                if (agPids.Add(pe.th32ProcessID)) {
                  agPidList.Add(pe.th32ProcessID);
                }
              }
            }
          }
        } while (Process32NextW(snap, ref pe));
      }
    } finally {
      CloseHandle(snap);
    }

    agPidList.Sort();
    bool matched = agPids.Contains(fgPid);
    if (!matched && agPids.Count > 0) {
      uint cur = 0;
      parentByPid.TryGetValue(fgPid, out cur);
      HashSet<uint> visited = new HashSet<uint>();
      visited.Add(fgPid);
      for (int hop = 0; hop < 16 && cur > 0; hop++) {
        if (!visited.Add(cur)) break;
        if (agPids.Contains(cur)) {
          matched = true;
          break;
        }
        uint next = 0;
        if (!parentByPid.TryGetValue(cur, out next)) break;
        cur = next;
      }
    }

    StringBuilder pidSb = new StringBuilder();
    for (int i = 0; i < agPidList.Count; i++) {
      if (i > 0) pidSb.Append(',');
      pidSb.Append(agPidList[i]);
    }
    return "OK|" + fgPid.ToString() + "|0|" + (matched ? "1" : "0") + "|" + pidSb.ToString() + "|";
  }
}
`;

export function parseForegroundProbeOutput(stdout: string): ForegroundProbeRawResult {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    return { ok: false, foregroundPid: null, reason: 'empty_output' };
  }
  const parts = trimmed.split('|');
  if (parts[0] === 'ERR') {
    return { ok: false, foregroundPid: null, reason: parts.slice(1).join('|') || 'probe_error' };
  }
  if (parts[0] !== 'OK' || parts.length < 5) {
    return { ok: false, foregroundPid: null, reason: 'invalid_output' };
  }
  const fgRaw = Number(parts[1]);
  const foregroundPid = Number.isInteger(fgRaw) && fgRaw > 0 ? fgRaw : null;
  const isIconic = parts[2] === '1';
  const matched = parts[3] === '1' && !isIconic;
  const matchedPids = (parts[4] ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const reason = parts.slice(5).join('|').trim() || undefined;
  return {
    ok: true,
    foregroundPid,
    isIconic,
    isAntigravityFocused: matched,
    matchedPids,
    ...(reason ? { reason } : {}),
  };
}

async function runNativeWin32ForegroundProbe(
  appPath: string,
  timeoutMs: number,
): Promise<ForegroundProbeRawResult> {
  if (process.platform === 'win32') {
    try {
      const stdout = await invokeResidentPsWorker({
        module: 'foreground',
        csharpSource: CSHARP_FOREGROUND_SOURCE,
        typeName: 'AgbForegroundWin32',
        method: 'foreground.probe',
        params: { appPath },
        timeoutMs,
      });
      return parseForegroundProbeOutput(stdout);
    } catch (error) {
      if (error instanceof Win32HelperError && error.code === 'HELPER_TIMEOUT') {
        return {
          ok: false,
          foregroundPid: null,
          reason: error.message.slice(0, 120),
        };
      }
      // 常驻 Worker 异常时降级至单次 PowerShell 调用
    }
  }

  const cachedAsm = await ensureCompiledCSharpAssembly('agb-foreground', CSHARP_FOREGROUND_SOURCE);
  const loader = buildVerifiedAssemblyLoadSnippet(cachedAsm, CSHARP_FOREGROUND_SOURCE);
  const script = `
$ErrorActionPreference='Stop'
${loader}
$appPath = if ($env:AGBOX_APP_PATH) { [string]$env:AGBOX_APP_PATH } else { '' }
[Console]::Out.Write([AgbForegroundWin32]::ProbeForegroundFocus($appPath))
`.trim();
  const res = await runPowerShellScriptViaStdin(script, {
    timeoutMs,
    env: { AGBOX_APP_PATH: appPath },
  });
  if (res.code !== 0) {
    return {
      ok: false,
      foregroundPid: null,
      reason: res.stderr.trim().slice(0, 120) || `exit_${res.code}`,
    };
  }
  return parseForegroundProbeOutput(res.stdout);
}

/** 清空前台窗口焦点探测缓存（测试用）。 */
export function clearForegroundFocusCache(): void {
  focusCache = null;
  inflightByKey.clear();
}

/**
 * 探测当前 Windows 前台窗口是否属于 Antigravity.exe 进程（含多窗口与子进程）。
 * 具备短 TTL 缓存、并发去重与全路径失败宽容降级（永不抛错，失败时 available=false 且 isAntigravityFocused=false）。
 */
export async function detectAntigravityForegroundFocus(
  options: DetectForegroundOptions = {},
): Promise<ForegroundFocusState> {
  const nowFn = options.now ?? (() => Date.now());
  const nowMs = nowFn();
  const platform = options.platform ?? process.platform;
  const appPath = (options.appPath ?? '').trim();
  const cacheTtlMs =
    typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? options.cacheTtlMs
      : DEFAULT_CACHE_TTL_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 500
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const cacheKey = normalizeWinPathLower(appPath);

  if (!options.force && cacheTtlMs > 0 && focusCache && focusCache.key === cacheKey && nowMs < focusCache.expiresAt) {
    return { ...focusCache.value };
  }

  if (platform !== 'win32' && !options.probeImpl) {
    const unavailable: ForegroundFocusState = {
      isAntigravityFocused: false,
      foregroundPid: null,
      checkedAt: nowMs,
      available: false,
      reason: 'unsupported_platform',
    };
    return unavailable;
  }

  if (!options.force && !options.probeImpl) {
    const inflight = inflightByKey.get(cacheKey);
    if (inflight) return inflight;
  }

  const probe = options.probeImpl ?? runNativeWin32ForegroundProbe;
  const task = (async (): Promise<ForegroundFocusState> => {
    const checkedAt = nowFn();
    try {
      const raw = await probe(appPath, timeoutMs);
      if (!raw || !raw.ok) {
        const degraded: ForegroundFocusState = {
          isAntigravityFocused: false,
          foregroundPid: null,
          checkedAt,
          available: false,
          reason: raw?.reason || 'probe_failed',
        };
        if (cacheTtlMs > 0) {
          focusCache = { key: cacheKey, expiresAt: checkedAt + Math.min(cacheTtlMs, 1000), value: degraded };
        }
        return degraded;
      }

      let isFocused = false;
      let matchedPids = raw.matchedPids ?? [];
      if (raw.isIconic) {
        isFocused = false;
      } else if (Array.isArray(raw.processes)) {
        const evaluated = isPidInAntigravityTree(raw.foregroundPid, raw.processes, appPath);
        isFocused = evaluated.matched;
        matchedPids = evaluated.matchedPids;
      } else {
        isFocused = raw.isAntigravityFocused === true;
      }

      const result: ForegroundFocusState = {
        isAntigravityFocused: isFocused,
        foregroundPid: raw.foregroundPid ?? null,
        checkedAt,
        available: true,
        matchedPids,
        ...(raw.reason ? { reason: raw.reason } : {}),
      };
      if (cacheTtlMs > 0) {
        focusCache = { key: cacheKey, expiresAt: checkedAt + cacheTtlMs, value: result };
      }
      return result;
    } catch (err) {
      const degraded: ForegroundFocusState = {
        isAntigravityFocused: false,
        foregroundPid: null,
        checkedAt,
        available: false,
        reason: err instanceof Error ? err.message.slice(0, 120) : 'probe_exception',
      };
      if (cacheTtlMs > 0) {
        focusCache = { key: cacheKey, expiresAt: checkedAt + Math.min(cacheTtlMs, 1000), value: degraded };
      }
      return degraded;
    }
  })().finally(() => {
    if (!options.probeImpl && inflightByKey.get(cacheKey) === task) {
      inflightByKey.delete(cacheKey);
    }
  });

  if (!options.probeImpl) {
    inflightByKey.set(cacheKey, task);
  }
  return task;
}
