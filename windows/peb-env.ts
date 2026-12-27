/**
 * AntigravityBox — Windows PEB 进程环境与 Win32 原语探测（PowerShell + 缓存编译 C# P/Invoke，零外部运行时依赖）。
 * 实现能力：
 * 1. 读取同用户 64 位进程的 PEB CommandLine 与 Environment（Fail-Closed SID 校验 + WoW64 32 位过滤）；
 * 2. 沿 language_server.exe 子孙进程树（最多 4 层 BFS）恢复 ANTIGRAVITY_SERVER_CSRF_TOKEN / ANTIGRAVITY_CSRF_TOKEN；
 * 3. 提取并脱敏进程代理环境变量（HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY / NODE_USE_ENV_PROXY）；
 * 4. 校验文件属主、祖先与目标重解析点（FILE_FLAG_OPEN_REPARSE_POINT + GetFinalPathNameByHandleW 反查防 TOCTOU）；
 * 5. Win32 WinVerifyTrust Authenticode 数字签名校验、DPAPI 静态凭据加密、当前用户 NTFS ACL、同步回收站投递及单 PID 身份复核。
 */
import {
  buildVerifiedAssemblyLoadSnippet,
  ensureCompiledCSharpAssembly,
  runPowerShellScriptViaStdin,
} from './shell.js';
import { invokeResidentPsWorker } from './ps-worker.js';
import { Win32HelperError } from './errors.js';

export interface PebProcessInspectItem {
  pid: number;
  ppid: number;
  exeName: string;
  exePath: string;
  cmdLine: string;
  csrfToken: string | null;
  lsPort: number | null;
  envReadable: boolean;
  httpProxy: string | null;
  httpsProxy: string | null;
  allProxy: string | null;
  noProxy: string | null;
  nodeUseEnvProxy: string | null;
  creationTime: number | null;
}

export interface FileOwnerCheckResult {
  ownedByCurrentUser: boolean;
  isReparsePoint: boolean;
  reason: string | null;
}

export interface SafeFileReadResult {
  ok: boolean;
  code?: string;
  error?: string;
  contentBase64?: string;
}

export interface AuthenticodeVerifyResult {
  valid: boolean;
  status: 'Valid' | 'NotSigned' | 'HashMismatch' | 'UntrustedRoot' | 'Revoked' | 'Expired' | 'UnknownError';
  winVerifyTrustStatus: number;
  subject: string;
  issuer: string;
  thumbprint: string;
  error?: string;
}

export interface Win32ProcessIdentity {
  alive: boolean;
  sameUser: boolean;
  exePath: string;
  creationTime: number | null;
}

export const CSHARP_WIN32_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

public static class AgbWin32 {
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint PROCESS_VM_READ = 0x0010;
  private const uint TH32CS_SNAPPROCESS = 0x00000002;
  private const uint MEM_COMMIT = 0x1000;
  private const uint PAGE_NOACCESS = 0x01;
  private const uint PAGE_GUARD = 0x100;
  private const int MAX_ENV_BYTES = 256 * 1024;
  private const int MAX_CMDLINE_BYTES = 64 * 1024;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x0400;
  private const uint FILE_SHARE_ALL = 0x07;
  private const uint OPEN_EXISTING = 3;
  private const uint GENERIC_READ = 0x80000000;
  private const int OWNER_SECURITY_INFORMATION = 1;
  private const int SE_FILE_OBJECT = 1;
  private const uint CRYPTPROTECT_UI_FORBIDDEN = 0x1;

  private const uint FO_DELETE = 0x0003;
  private const ushort FOF_SILENT = 0x0004;
  private const ushort FOF_NOCONFIRMATION = 0x0010;
  private const ushort FOF_ALLOWUNDO = 0x0040;
  private const ushort FOF_NOERRORUI = 0x0400;

  private const uint WTD_UI_NONE = 2;
  private const uint WTD_REVOKE_NONE = 0;
  private const uint WTD_CHOICE_FILE = 1;
  private const uint WTD_STATEACTION_VERIFY = 1;
  private const uint WTD_STATEACTION_CLOSE = 2;
  private const uint WTD_CACHE_ONLY_URL_RETRIEVAL = 0x00000004;

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_BASIC_INFORMATION {
    public IntPtr Reserved1;
    public IntPtr PebBaseAddress;
    public IntPtr Reserved2_0;
    public IntPtr Reserved2_1;
    public UIntPtr UniqueProcessId;
    public IntPtr InheritedFromUniqueProcessId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MEMORY_BASIC_INFORMATION {
    public IntPtr BaseAddress;
    public IntPtr AllocationBase;
    public uint AllocationProtect;
    public ushort PartitionId;
    public UIntPtr RegionSize;
    public uint State;
    public uint Protect;
    public uint Type;
  }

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

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME_PAIR {
    public uint Low;
    public uint High;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public FILETIME_PAIR CreationTime;
    public FILETIME_PAIR LastAccessTime;
    public FILETIME_PAIR LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct DATA_BLOB {
    public int cbData;
    public IntPtr pbData;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct SHFILEOPSTRUCTW_X64 {
    public IntPtr hwnd;
    public uint wFunc;
    public IntPtr pFrom;
    public IntPtr pTo;
    public ushort fFlags;
    [MarshalAs(UnmanagedType.Bool)]
    public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    public IntPtr lpszProgressTitle;
  }

  [StructLayout(LayoutKind.Sequential, Pack = 1, CharSet = CharSet.Unicode)]
  private struct SHFILEOPSTRUCTW_X86 {
    public IntPtr hwnd;
    public uint wFunc;
    public IntPtr pFrom;
    public IntPtr pTo;
    public ushort fFlags;
    [MarshalAs(UnmanagedType.Bool)]
    public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    public IntPtr lpszProgressTitle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WINTRUST_FILE_INFO {
    public uint cbStruct;
    public IntPtr pcwszFilePath;
    public IntPtr hFile;
    public IntPtr pgKnownSubject;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WINTRUST_DATA {
    public uint cbStruct;
    public IntPtr pPolicyCallbackData;
    public IntPtr pSIPClientData;
    public uint dwUIChoice;
    public uint fdwRevocationChecks;
    public uint dwUnionChoice;
    public IntPtr pFile;
    public uint dwStateAction;
    public IntPtr hWVTStateData;
    public IntPtr pwszURLReference;
    public uint dwProvFlags;
    public uint dwUIContext;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool IsWow64Process(IntPtr hProcess, [MarshalAs(UnmanagedType.Bool)] out bool wow64Process);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReadProcessMemory(IntPtr hProcess, IntPtr lpBaseAddress, byte[] lpBuffer, int dwSize, out IntPtr lpNumberOfBytesRead);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern UIntPtr VirtualQueryEx(IntPtr hProcess, IntPtr lpAddress, out MEMORY_BASIC_INFORMATION lpBuffer, UIntPtr dwLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);

  [DllImport("ntdll.dll")]
  private static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass, ref PROCESS_BASIC_INFORMATION processInformation, int processInformationLength, out int returnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength, out int ReturnLength);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileSizeEx(IntPtr hFile, out long lpFileSize);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetLongPathNameW(string lpszShortPath, StringBuilder lpszLongPath, uint cchBuffer);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern uint GetSecurityInfo(IntPtr handle, int objectType, int securityInfo, out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl, out IntPtr ppSecurityDescriptor);

  [DllImport("kernel32.dll")]
  private static extern IntPtr LocalFree(IntPtr hMem);

  [DllImport("crypt32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CryptProtectData(
    ref DATA_BLOB pDataIn,
    string szDataDescr,
    IntPtr pOptionalEntropy,
    IntPtr pvReserved,
    IntPtr pPromptStruct,
    uint dwFlags,
    out DATA_BLOB pDataOut);

  [DllImport("crypt32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CryptUnprotectData(
    ref DATA_BLOB pDataIn,
    IntPtr ppszDataDescr,
    IntPtr pOptionalEntropy,
    IntPtr pvReserved,
    IntPtr pPromptStruct,
    uint dwFlags,
    out DATA_BLOB pDataOut);

  [DllImport("shell32.dll", EntryPoint = "SHFileOperationW", CharSet = CharSet.Unicode)]
  private static extern int SHFileOperationX64(ref SHFILEOPSTRUCTW_X64 lpFileOp);

  [DllImport("shell32.dll", EntryPoint = "SHFileOperationW", CharSet = CharSet.Unicode)]
  private static extern int SHFileOperationX86(ref SHFILEOPSTRUCTW_X86 lpFileOp);

  [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID, ref WINTRUST_DATA pWVTData);

  private static byte[] GetProcessSidBytes(IntPtr hProcess) {
    IntPtr hToken;
    if (!OpenProcessToken(hProcess, 0x0008, out hToken)) return null;
    try {
      int needed = 0;
      GetTokenInformation(hToken, 1, IntPtr.Zero, 0, out needed);
      if (needed <= 0 || needed > 65536) return null;
      IntPtr buf = Marshal.AllocHGlobal(needed);
      try {
        int actual = 0;
        if (!GetTokenInformation(hToken, 1, buf, needed, out actual)) return null;
        IntPtr sidPtr = Marshal.ReadIntPtr(buf, 0);
        if (sidPtr == IntPtr.Zero) return null;
        SecurityIdentifier sid = new SecurityIdentifier(sidPtr);
        byte[] bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        return bytes;
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    } finally {
      CloseHandle(hToken);
    }
  }

  private static byte[] RequireSelfSidBytes() {
    IntPtr selfHandle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)System.Diagnostics.Process.GetCurrentProcess().Id);
    byte[] selfSid = selfHandle != IntPtr.Zero ? GetProcessSidBytes(selfHandle) : null;
    if (selfHandle != IntPtr.Zero) CloseHandle(selfHandle);
    if (selfSid == null || selfSid.Length == 0) {
      throw new InvalidOperationException("SELF_SID_UNAVAILABLE");
    }
    return selfSid;
  }

  private static bool IsSameUserSid(IntPtr hProcess, byte[] selfSid) {
    if (selfSid == null || selfSid.Length == 0) return false;
    byte[] other = GetProcessSidBytes(hProcess);
    if (other == null || other.Length != selfSid.Length) return false;
    for (int i = 0; i < selfSid.Length; i++) {
      if (other[i] != selfSid[i]) return false;
    }
    return true;
  }

  private static string QueryExePath(IntPtr hProcess) {
    StringBuilder sb = new StringBuilder(1024);
    uint size = (uint)sb.Capacity;
    if (QueryFullProcessImageNameW(hProcess, 0, sb, ref size)) {
      return sb.ToString(0, (int)size);
    }
    return "";
  }

  private static byte[] ReadRemote(IntPtr hProcess, ulong addr, int len) {
    if (addr == 0 || len <= 0) return null;
    byte[] buf = new byte[len];
    IntPtr readLen;
    if (!ReadProcessMemory(hProcess, new IntPtr((long)addr), buf, len, out readLen)) return null;
    int n = readLen.ToInt32();
    if (n <= 0) return null;
    if (n < len) Array.Resize(ref buf, n);
    return buf;
  }

  private static ulong? ReadRemoteU64(IntPtr hProcess, ulong addr) {
    byte[] b = ReadRemote(hProcess, addr, 8);
    if (b == null || b.Length < 8) return null;
    return BitConverter.ToUInt64(b, 0);
  }

  private static bool ReadPebInfo(IntPtr hProcess, out string cmdLine, out ulong envAddr, out int envSizeHint) {
    cmdLine = "";
    envAddr = 0;
    envSizeHint = 0;
    if (IntPtr.Size != 8) return false;

    // H-03: Guard against 32-bit WoW64 processes whose PEB/RTL_USER_PROCESS_PARAMETERS offsets differ from x64.
    bool isWow64 = false;
    if (!IsWow64Process(hProcess, out isWow64) || isWow64) return false;

    PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
    int retLen;
    int status = NtQueryInformationProcess(hProcess, 0, ref pbi, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out retLen);
    if (status < 0 || pbi.PebBaseAddress == IntPtr.Zero) return false;

    ulong? paramsAddr = ReadRemoteU64(hProcess, (ulong)pbi.PebBaseAddress.ToInt64() + 0x20);
    if (!paramsAddr.HasValue || paramsAddr.Value == 0) return false;

    byte[] head = ReadRemote(hProcess, paramsAddr.Value, 0x88);
    if (head == null || head.Length < 0x88) return false;

    uint structLen = BitConverter.ToUInt32(head, 0x04);
    ushort cmdLenBytes = BitConverter.ToUInt16(head, 0x70);
    ulong cmdBuf = BitConverter.ToUInt64(head, 0x78);
    envAddr = BitConverter.ToUInt64(head, 0x80);

    if (cmdLenBytes > 0 && (cmdLenBytes % 2) == 0 && (int)cmdLenBytes <= MAX_CMDLINE_BYTES && cmdBuf != 0) {
      byte[] cmdRaw = ReadRemote(hProcess, cmdBuf, cmdLenBytes);
      if (cmdRaw != null) {
        string text = Encoding.Unicode.GetString(cmdRaw);
        int nul = text.IndexOf('\0');
        cmdLine = nul >= 0 ? text.Substring(0, nul) : text;
      }
    }

    if (structLen >= 0x3F8) {
      ulong? sz = ReadRemoteU64(hProcess, paramsAddr.Value + 0x3F0);
      if (sz.HasValue && sz.Value > 0 && sz.Value <= int.MaxValue) {
        envSizeHint = (int)sz.Value;
      }
    }
    return true;
  }

  private static Dictionary<string, string> ReadEnvMap(IntPtr hProcess, ulong envAddr, int sizeHint, HashSet<string> wantKeys) {
    if (envAddr == 0) return null;
    MEMORY_BASIC_INFORMATION mbi;
    UIntPtr q = VirtualQueryEx(hProcess, new IntPtr((long)envAddr), out mbi, new UIntPtr((uint)Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION))));
    if (q == UIntPtr.Zero) return null;
    if (mbi.State != MEM_COMMIT || (mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD)) != 0) return null;

    ulong regionEnd = (ulong)mbi.BaseAddress.ToInt64() + mbi.RegionSize.ToUInt64();
    ulong avail = regionEnd > envAddr ? regionEnd - envAddr : 0;
    int maxBytes = (int)Math.Min(avail, (ulong)MAX_ENV_BYTES);
    if (sizeHint > 0 && sizeHint < maxBytes) maxBytes = sizeHint;
    maxBytes &= ~1;
    if (maxBytes < 2) return null;

    byte[] raw = ReadRemote(hProcess, envAddr, maxBytes);
    if (raw == null || raw.Length < 2) return null;
    int evenLen = raw.Length & ~1;
    string block = Encoding.Unicode.GetString(raw, 0, evenLen);
    Array.Clear(raw, 0, raw.Length);

    Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    int pos = 0;
    while (pos < block.Length) {
      if (block[pos] == '\0') break;
      int end = block.IndexOf('\0', pos);
      if (end < 0) end = block.Length;
      string entry = block.Substring(pos, end - pos);
      int eq = entry.IndexOf('=');
      if (eq > 0) {
        string k = entry.Substring(0, eq);
        if (wantKeys.Contains(k)) {
          string v = entry.Substring(eq + 1).Trim();
          if (v.Length > 0) map[k] = v;
        }
      }
      pos = end + 1;
    }
    return map;
  }

  private static string RedactProxyUrl(string raw) {
    if (string.IsNullOrWhiteSpace(raw)) return null;
    string t = raw.Trim();
    if (t.Length > 2048) return null;
    foreach (char c in t) { if (c < 0x20 || c == 0x7f) return null; }
    int schemeIdx = t.IndexOf("://");
    string prefix = "";
    string rest = t;
    if (schemeIdx > 0) {
      prefix = t.Substring(0, schemeIdx + 3);
      rest = t.Substring(schemeIdx + 3);
    }
    int authEnd = rest.IndexOfAny(new char[] { '/', '?', '#' });
    string authority = authEnd >= 0 ? rest.Substring(0, authEnd) : rest;
    int atIdx = authority.LastIndexOf('@');
    string hostPort = atIdx >= 0 ? authority.Substring(atIdx + 1) : authority;
    if (string.IsNullOrEmpty(hostPort)) return null;
    return prefix + hostPort;
  }

  private static string ExtractCmdlineCsrf(string cmd) {
    if (string.IsNullOrEmpty(cmd)) return null;
    Match m = Regex.Match(cmd, @"(?:^|\s)--csrf_token(?:=|\s+)(?:""([^""]+)""|'([^']+)'|([^\s""']+))");
    if (!m.Success) return null;
    for (int i = 1; i <= 3; i++) {
      if (m.Groups[i].Success && !string.IsNullOrEmpty(m.Groups[i].Value)) {
        string val = m.Groups[i].Value;
        return val.StartsWith("--") ? null : val;
      }
    }
    return null;
  }

  private static string RedactCmdline(string cmd) {
    if (string.IsNullOrEmpty(cmd)) return "";
    string r = Regex.Replace(cmd, @"(--(?:csrf_token|csrf-token|auth-token|auth_token|access-token|access_token|refresh-token|refresh_token|api-key|api_key|token|password|secret|bearer)(?:=|\s+))(?:""[^""]*""|'[^']*'|[^\s""']+)", "$1[REDACTED]", RegexOptions.IgnoreCase);
    r = Regex.Replace(r, @"((?:https?|socks5h?|socks4a?|socks|wss?)://)[^\s/?#""']+@([^\s/?#""']+)", "$1[REDACTED]@$2", RegexOptions.IgnoreCase);
    return r;
  }

  private static int? ParsePortFromAddress(string addr) {
    if (string.IsNullOrWhiteSpace(addr)) return null;
    string t = addr.Trim().TrimEnd('/');
    int idx = t.LastIndexOf(':');
    if (idx < 0) return null;
    int p;
    if (int.TryParse(t.Substring(idx + 1), out p) && p > 0 && p <= 65535) return p;
    return null;
  }

  private static string B64(string s) {
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? ""));
  }

  private static string ResolveLongPath(string fullPath) {
    StringBuilder sb = new StringBuilder(1024);
    uint len = GetLongPathNameW(fullPath, sb, (uint)sb.Capacity);
    if (len > sb.Capacity) {
      sb = new StringBuilder((int)len + 1);
      len = GetLongPathNameW(fullPath, sb, (uint)sb.Capacity);
    }
    return len > 0 ? sb.ToString(0, (int)len) : fullPath;
  }

  private static string QueryFinalPath(IntPtr hFile) {
    StringBuilder sb = new StringBuilder(1024);
    uint len = GetFinalPathNameByHandleW(hFile, sb, (uint)sb.Capacity, 0);
    if (len == 0) return null;
    if (len > sb.Capacity) {
      sb = new StringBuilder((int)len + 1);
      len = GetFinalPathNameByHandleW(hFile, sb, (uint)sb.Capacity, 0);
      if (len == 0) return null;
    }
    return sb.ToString(0, (int)len);
  }

  private static bool IsBrowserExe(string exeLower) {
    return exeLower == "chrome.exe"
      || exeLower == "chromium.exe"
      || exeLower == "msedge.exe"
      || exeLower == "brave.exe"
      || exeLower == "helium.exe"
      || exeLower == "vivaldi.exe"
      || exeLower == "opera.exe"
      || exeLower == "arc.exe"
      || exeLower == "firefox.exe"
      || exeLower == "headless_shell.exe"
      || exeLower == "chrome-headless-shell.exe";
  }

  private struct SnapProc {
    public uint Pid;
    public uint Ppid;
    public string ExeName;
  }

  private static List<SnapProc> SnapshotProcs() {
    List<SnapProc> list = new List<SnapProc>();
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return list;
    try {
      PROCESSENTRY32W pe = new PROCESSENTRY32W();
      pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (!Process32FirstW(snap, ref pe)) return list;
      do {
        list.Add(new SnapProc { Pid = pe.th32ProcessID, Ppid = pe.th32ParentProcessID, ExeName = pe.szExeFile ?? "" });
      } while (Process32NextW(snap, ref pe));
    } finally {
      CloseHandle(snap);
    }
    return list;
  }

  public static string InspectAntigravityProcesses(bool includeEnv, bool includeBrowsers) {
    // H-03: Fail-Closed when current process SID cannot be resolved.
    byte[] selfSid = RequireSelfSidBytes();

    List<SnapProc> snaps = SnapshotProcs();
    Dictionary<uint, List<uint>> children = new Dictionary<uint, List<uint>>();
    foreach (SnapProc sp in snaps) {
      if (sp.Pid == 0 || sp.Ppid == 0 || sp.Pid == sp.Ppid) continue;
      List<uint> c;
      if (!children.TryGetValue(sp.Ppid, out c)) { c = new List<uint>(); children[sp.Ppid] = c; }
      c.Add(sp.Pid);
    }

    HashSet<string> wantEnv = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "ANTIGRAVITY_SERVER_CSRF_TOKEN",
      "ANTIGRAVITY_CSRF_TOKEN",
      "ANTIGRAVITY_LS_ADDRESS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "NODE_USE_ENV_PROXY"
    };

    StringBuilder sb = new StringBuilder();
    foreach (SnapProc sp in snaps) {
      if (sp.Pid == 0) continue;
      string exeLower = sp.ExeName.ToLowerInvariant();
      bool isAg = exeLower.StartsWith("antigravity") || exeLower.StartsWith("language_server") || exeLower == "agy.exe" || exeLower == "agy-tunnel.exe" || exeLower.Contains("chrome_crashpad");
      bool isBrowser = includeBrowsers && IsBrowserExe(exeLower);
      if (!isAg && !isBrowser) continue;

      bool hasVmRead = true;
      IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, sp.Pid);
      if (h == IntPtr.Zero) {
        hasVmRead = false;
        h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, sp.Pid);
      }
      if (h == IntPtr.Zero) continue;
      try {
        // H-03: Strict same-user SID enforcement (never fail-open).
        if (!IsSameUserSid(h, selfSid)) continue;
        string exePath = QueryExePath(h);
        long ct = 0, ex = 0, kr = 0, us = 0;
        bool hasCt = GetProcessTimes(h, out ct, out ex, out kr, out us);

        string rawCmd = "";
        ulong envAddr = 0;
        int envHint = 0;
        if (hasVmRead) ReadPebInfo(h, out rawCmd, out envAddr, out envHint);

        string csrf = isAg ? ExtractCmdlineCsrf(rawCmd) : null;
        int? lsPort = null;
        bool envReadable = false;
        string httpProxy = "", httpsProxy = "", allProxy = "", noProxy = "", nodeUseEnvProxy = "";

        if (includeEnv && isAg && hasVmRead && envAddr != 0) {
          Dictionary<string, string> envMap = ReadEnvMap(h, envAddr, envHint, wantEnv);
          if (envMap != null) {
            envReadable = true;
            string sCsrf;
            if (string.IsNullOrEmpty(csrf) && envMap.TryGetValue("ANTIGRAVITY_SERVER_CSRF_TOKEN", out sCsrf)) csrf = sCsrf;
            if (string.IsNullOrEmpty(csrf) && envMap.TryGetValue("ANTIGRAVITY_CSRF_TOKEN", out sCsrf)) csrf = sCsrf;
            string lsAddr;
            if (envMap.TryGetValue("ANTIGRAVITY_LS_ADDRESS", out lsAddr)) lsPort = ParsePortFromAddress(lsAddr);
            string pv;
            if (envMap.TryGetValue("HTTP_PROXY", out pv)) httpProxy = RedactProxyUrl(pv) ?? "";
            if (envMap.TryGetValue("HTTPS_PROXY", out pv)) httpsProxy = RedactProxyUrl(pv) ?? "";
            if (envMap.TryGetValue("ALL_PROXY", out pv)) allProxy = RedactProxyUrl(pv) ?? "";
            if (envMap.TryGetValue("NO_PROXY", out pv)) noProxy = pv;
            if (envMap.TryGetValue("NODE_USE_ENV_PROXY", out pv)) nodeUseEnvProxy = pv;
          }
        }

        if (includeEnv && exeLower.StartsWith("language_server") && string.IsNullOrEmpty(csrf)) {
          HashSet<uint> visited = new HashSet<uint>();
          visited.Add(sp.Pid);
          Queue<KeyValuePair<uint, int>> q = new Queue<KeyValuePair<uint, int>>();
          List<uint> rootChildren;
          if (children.TryGetValue(sp.Pid, out rootChildren)) {
            foreach (uint cp in rootChildren) {
              if (visited.Add(cp)) q.Enqueue(new KeyValuePair<uint, int>(cp, 1));
            }
          }
          int inspected = 0;
          while (q.Count > 0 && inspected < 64) {
            KeyValuePair<uint, int> cur = q.Dequeue();
            inspected++;
            IntPtr ch = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, cur.Key);
            if (ch != IntPtr.Zero) {
              try {
                // H-03: Strict same-user SID check for descendant sidecars.
                if (IsSameUserSid(ch, selfSid)) {
                  bool ctOk = true;
                  if (hasCt) {
                    long cct = 0, cex = 0, ckr = 0, cus = 0;
                    if (!GetProcessTimes(ch, out cct, out cex, out ckr, out cus) || cct < ct) ctOk = false;
                  }
                  if (ctOk) {
                    string cCmd; ulong cEnv; int cHint;
                    if (ReadPebInfo(ch, out cCmd, out cEnv, out cHint) && cEnv != 0) {
                      Dictionary<string, string> cMap = ReadEnvMap(ch, cEnv, cHint, wantEnv);
                      if (cMap != null) {
                        string cCsrf = null;
                        if (!cMap.TryGetValue("ANTIGRAVITY_SERVER_CSRF_TOKEN", out cCsrf)) cMap.TryGetValue("ANTIGRAVITY_CSRF_TOKEN", out cCsrf);
                        if (!string.IsNullOrEmpty(cCsrf)) {
                          csrf = cCsrf;
                          string cAddr;
                          if (cMap.TryGetValue("ANTIGRAVITY_LS_ADDRESS", out cAddr)) lsPort = ParsePortFromAddress(cAddr);
                          break;
                        }
                      }
                    }
                  }
                }
              } finally { CloseHandle(ch); }
            }
            if (cur.Value < 4) {
              List<uint> grand;
              if (children.TryGetValue(cur.Key, out grand)) {
                foreach (uint gp in grand) {
                  if (visited.Add(gp)) q.Enqueue(new KeyValuePair<uint, int>(gp, cur.Value + 1));
                }
              }
            }
          }
        }

        string safeCmd = RedactCmdline(rawCmd);
        sb.Append(sp.Pid).Append('|')
          .Append(sp.Ppid).Append('|')
          .Append(B64(sp.ExeName)).Append('|')
          .Append(B64(exePath)).Append('|')
          .Append(B64(safeCmd)).Append('|')
          .Append(B64(csrf ?? "")).Append('|')
          .Append(lsPort.HasValue ? lsPort.Value.ToString() : "").Append('|')
          .Append(envReadable ? "1" : "0").Append('|')
          .Append(B64(httpProxy)).Append('|')
          .Append(B64(httpsProxy)).Append('|')
          .Append(B64(allProxy)).Append('|')
          .Append(B64(noProxy)).Append('|')
          .Append(B64(nodeUseEnvProxy)).Append('|')
          .Append(hasCt ? ct.ToString() : "")
          .Append('\n');
      } finally {
        CloseHandle(h);
      }
    }
    return sb.ToString();
  }

  public static string QueryProcessIdentity(uint pid) {
    if (pid == 0) return "0|0||";
    byte[] selfSid = RequireSelfSidBytes();
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return "0|0||";
    try {
      bool same = IsSameUserSid(h, selfSid);
      if (!same) return "1|0||";
      string exePath = QueryExePath(h);
      long ct = 0, ex = 0, kr = 0, us = 0;
      bool hasCt = GetProcessTimes(h, out ct, out ex, out kr, out us);
      return "1|1|" + B64(exePath) + "|" + (hasCt ? ct.ToString() : "");
    } finally {
      CloseHandle(h);
    }
  }

  public static string CheckFileOwner(string path) {
    if (string.IsNullOrWhiteSpace(path)) return "0|0|empty_path";
    IntPtr h = CreateFileW(path, GENERIC_READ, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
    if (h == IntPtr.Zero || h == new IntPtr(-1)) {
      int err = Marshal.GetLastWin32Error();
      return "0|0|open_failed_" + err;
    }
    try {
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(h, out info)) return "0|0|stat_failed";
      bool isReparse = (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
      IntPtr ownerSid, groupSid, dacl, sacl, sd;
      uint rc = GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, out ownerSid, out groupSid, out dacl, out sacl, out sd);
      if (rc != 0) return "0|" + (isReparse ? "1" : "0") + "|sec_failed_" + rc;
      try {
        WindowsIdentity me = WindowsIdentity.GetCurrent();
        SecurityIdentifier owner = new SecurityIdentifier(ownerSid);
        bool match = me.User != null && owner.Equals(me.User);
        if (!match && me.Owner != null && owner.Equals(me.Owner)) match = true;
        return (match ? "1" : "0") + "|" + (isReparse ? "1" : "0") + "|" + (match ? "" : "owner_mismatch");
      } finally {
        if (sd != IntPtr.Zero) LocalFree(sd);
      }
    } finally {
      CloseHandle(h);
    }
  }

  private static string CheckAncestorReparsePoints(string fullPath) {
    string root = Path.GetPathRoot(fullPath);
    if (string.IsNullOrEmpty(root)) return "invalid_root";
    if (root.StartsWith(@"\\") || root.StartsWith("//")) return "unc_path";
    string rel = fullPath.Substring(root.Length);
    string[] segs = rel.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
    string cur = root;
    for (int i = 0; i < segs.Length - 1; i++) {
      cur = Path.Combine(cur, segs[i]);
      try {
        FileAttributes attrs = File.GetAttributes(cur);
        if ((attrs & FileAttributes.ReparsePoint) != 0) return "ancestor_reparse";
      } catch {
        return "ancestor_inaccessible";
      }
    }
    return null;
  }

  public static string ReadSafeFileB64(string path, int maxBytes) {
    if (string.IsNullOrWhiteSpace(path)) return "ERR|INVALID_PATH|empty path";
    string trimmed = path.Trim();
    if (trimmed.StartsWith(@"\\") || trimmed.StartsWith("//")) {
      return "ERR|REPARSE_POINT|unc or device path rejected";
    }
    string full = ResolveLongPath(Path.GetFullPath(trimmed));
    string ancErr = CheckAncestorReparsePoints(full);
    if (ancErr == "unc_path" || ancErr == "ancestor_reparse") return "ERR|REPARSE_POINT|" + ancErr;
    if (ancErr != null) return "ERR|OPEN_FAILED|" + ancErr;

    IntPtr h = CreateFileW(full, GENERIC_READ, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
    if (h == IntPtr.Zero || h == new IntPtr(-1)) {
      int err = Marshal.GetLastWin32Error();
      return "ERR|OPEN_FAILED|win32_" + err;
    }
    try {
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(h, out info)) return "ERR|STAT_FAILED|stat failed";
      if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return "ERR|REPARSE_POINT|target is reparse point";
      if ((info.FileAttributes & 0x10) != 0) return "ERR|NOT_REGULAR_FILE|target is directory";

      // H-05: Mitigate ancestor reparse-point TOCTOU by verifying the opened handle's canonical final path.
      string finalPath = QueryFinalPath(h);
      if (string.IsNullOrEmpty(finalPath)) return "ERR|STAT_FAILED|final path unavailable";
      if (finalPath.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) {
        return "ERR|REPARSE_POINT|final path is UNC";
      }
      string normalizedFinal = finalPath.StartsWith(@"\\?\") ? finalPath.Substring(4) : finalPath;
      if (!string.Equals(normalizedFinal, full, StringComparison.OrdinalIgnoreCase)) {
        return "ERR|REPARSE_POINT|final path mismatch (ancestor reparse or TOCTOU)";
      }
      string postAncErr = CheckAncestorReparsePoints(normalizedFinal);
      if (postAncErr != null) {
        return "ERR|REPARSE_POINT|post-open " + postAncErr;
      }

      long exactSize;
      if (!GetFileSizeEx(h, out exactSize) || exactSize < 0) return "ERR|STAT_FAILED|size failed";
      ulong size = (ulong)exactSize;
      if (size > (ulong)maxBytes) return "ERR|FILE_TOO_LARGE|exceeded " + maxBytes;

      IntPtr ownerSid, groupSid, dacl, sacl, sd;
      uint rc = GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, out ownerSid, out groupSid, out dacl, out sacl, out sd);
      if (rc != 0) return "ERR|OWNER_CHECK_FAILED|sec_" + rc;
      try {
        WindowsIdentity me = WindowsIdentity.GetCurrent();
        SecurityIdentifier owner = new SecurityIdentifier(ownerSid);
        bool match = me.User != null && owner.Equals(me.User);
        if (!match && me.Owner != null && owner.Equals(me.Owner)) match = true;
        if (!match) return "ERR|OWNER_MISMATCH|not owned by current user";
      } finally {
        if (sd != IntPtr.Zero) LocalFree(sd);
      }

      using (FileStream fs = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(h, false), FileAccess.Read)) {
        byte[] buf = new byte[(int)size];
        int offset = 0;
        while (offset < buf.Length) {
          int n = fs.Read(buf, offset, buf.Length - offset);
          if (n <= 0) break;
          offset += n;
        }
        return "OK|" + Convert.ToBase64String(buf, 0, offset);
      }
    } finally {
      CloseHandle(h);
    }
  }

  public static string MoveToRecycleBin(string path) {
    if (string.IsNullOrWhiteSpace(path)) return "ERR|EMPTY_PATH";
    string trimmed = path.Trim();
    if (trimmed.StartsWith(@"\\") || trimmed.StartsWith("//")) return "ERR|UNC_REJECTED";
    string full = Path.GetFullPath(trimmed).TrimEnd('\\', '/');
    bool exists = File.Exists(full) || Directory.Exists(full);
    if (!exists) return "MISSING";

    string ancErr = CheckAncestorReparsePoints(full);
    if (ancErr != null) return "ERR|REPARSE_POINT|" + ancErr;
    try {
      FileAttributes targetAttr = File.GetAttributes(full);
      if ((targetAttr & FileAttributes.ReparsePoint) != 0) return "ERR|REPARSE_POINT|target_reparse";
    } catch {
      return "ERR|STAT_FAILED";
    }

    byte[] fromBytes = Encoding.Unicode.GetBytes(full + "\0\0");
    IntPtr pFrom = Marshal.AllocHGlobal(fromBytes.Length);
    try {
      Marshal.Copy(fromBytes, 0, pFrom, fromBytes.Length);
      ushort flags = (ushort)(FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT);
      int rc;
      bool aborted;
      if (IntPtr.Size == 8) {
        SHFILEOPSTRUCTW_X64 op = new SHFILEOPSTRUCTW_X64();
        op.hwnd = IntPtr.Zero;
        op.wFunc = FO_DELETE;
        op.pFrom = pFrom;
        op.pTo = IntPtr.Zero;
        op.fFlags = flags;
        rc = SHFileOperationX64(ref op);
        aborted = op.fAnyOperationsAborted;
      } else {
        SHFILEOPSTRUCTW_X86 op = new SHFILEOPSTRUCTW_X86();
        op.hwnd = IntPtr.Zero;
        op.wFunc = FO_DELETE;
        op.pFrom = pFrom;
        op.pTo = IntPtr.Zero;
        op.fFlags = flags;
        rc = SHFileOperationX86(ref op);
        aborted = op.fAnyOperationsAborted;
      }
      if (rc != 0) return "ERR|SHFILEOP_" + rc;
      if (aborted) return "ERR|ABORTED";
      if (File.Exists(full) || Directory.Exists(full)) return "ERR|STILL_EXISTS";
      return "OK";
    } finally {
      Marshal.FreeHGlobal(pFrom);
    }
  }

  public static string ProtectDpapiB64(string plainB64) {
    byte[] input = Convert.FromBase64String(plainB64 ?? "");
    DATA_BLOB inBlob = new DATA_BLOB();
    DATA_BLOB outBlob = new DATA_BLOB();
    inBlob.cbData = input.Length;
    inBlob.pbData = Marshal.AllocHGlobal(Math.Max(1, input.Length));
    try {
      if (input.Length > 0) Marshal.Copy(input, 0, inBlob.pbData, input.Length);
      if (!CryptProtectData(ref inBlob, "AntigravityBox", IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, CRYPTPROTECT_UI_FORBIDDEN, out outBlob)) {
        return "ERR|" + Marshal.GetLastWin32Error();
      }
      try {
        byte[] output = new byte[outBlob.cbData];
        if (outBlob.cbData > 0) Marshal.Copy(outBlob.pbData, output, 0, outBlob.cbData);
        return "OK|" + Convert.ToBase64String(output);
      } finally {
        if (outBlob.pbData != IntPtr.Zero) LocalFree(outBlob.pbData);
      }
    } finally {
      Array.Clear(input, 0, input.Length);
      Marshal.FreeHGlobal(inBlob.pbData);
    }
  }

  public static string UnprotectDpapiB64(string cipherB64) {
    byte[] input = Convert.FromBase64String(cipherB64 ?? "");
    DATA_BLOB inBlob = new DATA_BLOB();
    DATA_BLOB outBlob = new DATA_BLOB();
    inBlob.cbData = input.Length;
    inBlob.pbData = Marshal.AllocHGlobal(Math.Max(1, input.Length));
    try {
      if (input.Length > 0) Marshal.Copy(input, 0, inBlob.pbData, input.Length);
      if (!CryptUnprotectData(ref inBlob, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, CRYPTPROTECT_UI_FORBIDDEN, out outBlob)) {
        return "ERR|" + Marshal.GetLastWin32Error();
      }
      try {
        byte[] output = new byte[outBlob.cbData];
        if (outBlob.cbData > 0) Marshal.Copy(outBlob.pbData, output, 0, outBlob.cbData);
        string b64 = Convert.ToBase64String(output);
        Array.Clear(output, 0, output.Length);
        return "OK|" + b64;
      } finally {
        if (outBlob.pbData != IntPtr.Zero) LocalFree(outBlob.pbData);
      }
    } finally {
      Marshal.FreeHGlobal(inBlob.pbData);
    }
  }

  public static string ApplyCurrentUserOnlyAcl(string targetPath) {
    if (string.IsNullOrWhiteSpace(targetPath)) return "ERR|EMPTY_PATH";
    string full = Path.GetFullPath(targetPath.Trim());
    bool isDir = Directory.Exists(full);
    bool isFile = !isDir && File.Exists(full);
    if (!isDir && !isFile) return "ERR|NOT_FOUND";
    FileAttributes attrs = File.GetAttributes(full);
    if ((attrs & FileAttributes.ReparsePoint) != 0) return "ERR|REPARSE_POINT";

    SecurityIdentifier me = WindowsIdentity.GetCurrent().User;
    if (me == null) return "ERR|NO_USER_SID";

    if (isDir) {
      DirectorySecurity sec = new DirectorySecurity();
      sec.SetAccessRuleProtection(true, false);
      FileSystemAccessRule rule = new FileSystemAccessRule(
        me,
        FileSystemRights.FullControl,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
        PropagationFlags.None,
        AccessControlType.Allow
      );
      sec.SetAccessRule(rule);
      Directory.SetAccessControl(full, sec);
      return "OK";
    } else {
      FileSecurity sec = new FileSecurity();
      sec.SetAccessRuleProtection(true, false);
      FileSystemAccessRule rule = new FileSystemAccessRule(
        me,
        FileSystemRights.FullControl,
        AccessControlType.Allow
      );
      sec.SetAccessRule(rule);
      File.SetAccessControl(full, sec);
      return "OK";
    }
  }

  public static string VerifyAuthenticode(string filePath) {
    if (string.IsNullOrWhiteSpace(filePath)) return "0|UnknownError|-1|||";
    string full = Path.GetFullPath(filePath.Trim());
    if (!File.Exists(full)) return "0|UnknownError|-2|||";
    FileAttributes attrs = File.GetAttributes(full);
    if ((attrs & FileAttributes.ReparsePoint) != 0) return "0|UnknownError|-3|||";

    Guid action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
    IntPtr pathPtr = Marshal.StringToCoTaskMemUni(full);
    IntPtr fileInfoPtr = IntPtr.Zero;
    WINTRUST_DATA data = new WINTRUST_DATA();
    int wvtStatus = -1;
    try {
      WINTRUST_FILE_INFO fileInfo = new WINTRUST_FILE_INFO();
      fileInfo.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));
      fileInfo.pcwszFilePath = pathPtr;
      fileInfo.hFile = IntPtr.Zero;
      fileInfo.pgKnownSubject = IntPtr.Zero;
      fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
      Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);

      data.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));
      data.dwUIChoice = WTD_UI_NONE;
      data.fdwRevocationChecks = WTD_REVOKE_NONE;
      data.dwUnionChoice = WTD_CHOICE_FILE;
      data.pFile = fileInfoPtr;
      data.dwStateAction = WTD_STATEACTION_VERIFY;
      data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;

      wvtStatus = WinVerifyTrust(IntPtr.Zero, action, ref data);
    } finally {
      if (data.hWVTStateData != IntPtr.Zero) {
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        try { WinVerifyTrust(IntPtr.Zero, action, ref data); } catch { }
      }
      if (fileInfoPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(fileInfoPtr);
      if (pathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(pathPtr);
    }

    string subject = "";
    string issuer = "";
    string thumbprint = "";
    try {
      X509Certificate baseCert = X509Certificate.CreateFromSignedFile(full);
      X509Certificate2 cert2 = new X509Certificate2(baseCert);
      subject = cert2.Subject ?? "";
      issuer = cert2.Issuer ?? "";
      thumbprint = cert2.Thumbprint ?? "";
      cert2.Reset();
    } catch { }

    uint uStatus = unchecked((uint)wvtStatus);
    string statusName;
    if (wvtStatus == 0) statusName = "Valid";
    else if (uStatus == 0x800B0100) statusName = "NotSigned";
    else if (uStatus == 0x80096010) statusName = "HashMismatch";
    else if (uStatus == 0x800B0109 || uStatus == 0x800B010A || uStatus == 0x800B010B) statusName = "UntrustedRoot";
    else if (uStatus == 0x800B010C) statusName = "Revoked";
    else if (uStatus == 0x800B0101) statusName = "Expired";
    else statusName = "UnknownError";

    return (wvtStatus == 0 ? "1" : "0") + "|" + statusName + "|" + wvtStatus + "|" + B64(subject) + "|" + B64(issuer) + "|" + B64(thumbprint);
  }
}
`;

function decodeB64(raw: string | undefined): string {
  if (!raw) return '';
  return Buffer.from(raw, 'base64').toString('utf8');
}

async function runWin32Snippet(
  invokeExpr: string,
  options?: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    maxOutputBytes?: number;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cachedAsm = await ensureCompiledCSharpAssembly('agb-win32', CSHARP_WIN32_SOURCE);
  const loader = buildVerifiedAssemblyLoadSnippet(cachedAsm, CSHARP_WIN32_SOURCE);
  const script = `
$ErrorActionPreference='Stop'
${loader}
${invokeExpr}
`.trim();
  return runPowerShellScriptViaStdin(script, options);
}

async function invokePebWin32(
  method: string,
  params: Record<string, unknown>,
  fallbackInvokeExpr: string,
  options?: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    maxOutputBytes?: number;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (process.platform === 'win32') {
    try {
      const stdout = await invokeResidentPsWorker({
        module: 'peb-env',
        csharpSource: CSHARP_WIN32_SOURCE,
        typeName: 'AgbWin32',
        method,
        params,
        timeoutMs: options?.timeoutMs,
        maxOutputBytes: options?.maxOutputBytes,
      });
      return { code: 0, stdout, stderr: '' };
    } catch (error) {
      if (error instanceof Win32HelperError && (error.code === 'HELPER_TIMEOUT' || error.code === 'OUTPUT_TRUNCATED')) {
        throw error;
      }
      // 常驻 Worker 不可用时安全降级到单次 PowerShell 调用
    }
  }
  return runWin32Snippet(fallbackInvokeExpr, options);
}

/** 批量探测本机 Antigravity（及可选浏览器）同用户 64 位进程、PEB 命令行与环境变量。 */
export async function inspectAntigravityPebs(options?: {
  includeEnv?: boolean;
  includeBrowsers?: boolean;
  timeoutMs?: number;
}): Promise<PebProcessInspectItem[]> {
  const includeEnv = options?.includeEnv !== false;
  const includeBrowsers = options?.includeBrowsers === true;
  const res = await invokePebWin32(
    'peb.inspectProcesses',
    { includeEnv, includeBrowsers },
    `$out = [AgbWin32]::InspectAntigravityProcesses($${includeEnv ? 'true' : 'false'}, $${includeBrowsers ? 'true' : 'false'})\n[Console]::Out.Write($out)`,
    { timeoutMs: options?.timeoutMs ?? 12_000 },
  );
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `PEB inspect failed (exit ${res.code})`);
  }
  const items: PebProcessInspectItem[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('|');
    if (cols.length < 14) continue;
    const pid = Number(cols[0]);
    const ppid = Number(cols[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const csrfRaw = decodeB64(cols[5]);
    const portNum = cols[6] ? Number(cols[6]) : NaN;
    const ctNum = cols[13] ? Number(cols[13]) : NaN;
    const optStr = (idx: number): string | null => {
      const val = decodeB64(cols[idx]).trim();
      return val.length > 0 ? val : null;
    };
    items.push({
      pid,
      ppid: Number.isInteger(ppid) && ppid >= 0 ? ppid : 0,
      exeName: decodeB64(cols[2]),
      exePath: decodeB64(cols[3]).replace(/\//g, '\\'),
      cmdLine: decodeB64(cols[4]),
      csrfToken: csrfRaw.length > 0 ? csrfRaw : null,
      lsPort: Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : null,
      envReadable: cols[7] === '1',
      httpProxy: optStr(8),
      httpsProxy: optStr(9),
      allProxy: optStr(10),
      noProxy: optStr(11),
      nodeUseEnvProxy: optStr(12),
      creationTime: Number.isFinite(ctNum) ? ctNum : null,
    });
  }
  return items;
}

/** 查询单个 PID 的同用户身份、可执行路径与创建时间（用于 cachedLiveEndpoint 防 PID 复用校验）。 */
export async function queryWin32ProcessIdentity(pid: number, timeoutMs = 6_000): Promise<Win32ProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { alive: false, sameUser: false, exePath: '', creationTime: null };
  }
  const res = await invokePebWin32(
    'peb.queryProcessIdentity',
    { pid },
    `[Console]::Out.Write([AgbWin32]::QueryProcessIdentity([uint32]${pid}))`,
    { timeoutMs },
  );
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `process identity check failed (exit ${res.code})`);
  }
  const [aliveRaw, sameRaw, exeB64, ctRaw] = res.stdout.trim().split('|');
  const ctNum = ctRaw ? Number(ctRaw) : NaN;
  return {
    alive: aliveRaw === '1',
    sameUser: sameRaw === '1',
    exePath: decodeB64(exeB64).replace(/\//g, '\\'),
    creationTime: Number.isFinite(ctNum) ? ctNum : null,
  };
}

/** 单句柄（FILE_FLAG_OPEN_REPARSE_POINT）校验 Windows 文件/目录属主与重解析点状态。 */
export async function checkWin32FileOwner(filePath: string, timeoutMs = 8_000): Promise<FileOwnerCheckResult> {
  const res = await invokePebWin32(
    'peb.checkFileOwner',
    { path: filePath },
    `[Console]::Out.Write([AgbWin32]::CheckFileOwner($env:AGB_TARGET_PATH))`,
    { timeoutMs, env: { AGB_TARGET_PATH: filePath } },
  );
  if (res.code !== 0) {
    return { ownedByCurrentUser: false, isReparsePoint: false, reason: res.stderr.trim() || `exit_${res.code}` };
  }
  const [own, rep, ...rest] = res.stdout.trim().split('|');
  const reason = rest.join('|').trim();
  return {
    ownedByCurrentUser: own === '1',
    isReparsePoint: rep === '1',
    reason: reason.length > 0 ? reason : null,
  };
}

/** 校验祖先及目标非重解析点（含 GetFinalPathNameByHandleW 反查防 TOCTOU）、属主一致且大小不超限后读取文件。 */
export async function readWin32SafeFile(
  filePath: string,
  maxBytes: number,
  timeoutMs = 10_000,
): Promise<SafeFileReadResult> {
  const safeMax = Math.max(1, Math.min(4 * 1024 * 1024, Math.floor(maxBytes)));
  const requiredStdoutBytes = Math.max(8 * 1024 * 1024, Math.ceil((safeMax * 4) / 3) + 262_144);
  try {
    const res = await invokePebWin32(
      'peb.readSafeFile',
      { path: filePath, maxBytes: safeMax },
      `[Console]::Out.Write([AgbWin32]::ReadSafeFileB64($env:AGB_TARGET_PATH, ${safeMax}))`,
      {
        timeoutMs,
        env: { AGB_TARGET_PATH: filePath },
        maxOutputBytes: requiredStdoutBytes,
      },
    );
    if (res.code !== 0) {
      return { ok: false, code: 'HELPER_ERROR', error: res.stderr.trim() || `exit_${res.code}` };
    }
    const out = res.stdout.trim();
    if (out.startsWith('OK|')) {
      return { ok: true, contentBase64: out.slice(3) };
    }
    if (out.startsWith('ERR|')) {
      const [, code, ...msg] = out.split('|');
      return { ok: false, code: code || 'HELPER_ERROR', error: msg.join('|') || 'read failed' };
    }
    return { ok: false, code: 'HELPER_INVALID_RESPONSE', error: 'unexpected output' };
  } catch (error) {
    if (error instanceof Win32HelperError) {
      return { ok: false, code: error.code, error: error.message };
    }
    return { ok: false, code: 'HELPER_ERROR', error: error instanceof Error ? error.message : String(error) };
  }
}

/** 使用同步 SHFileOperationW（FO_DELETE + FOF_ALLOWUNDO）投递至 Windows 回收站，通过 Base64 传路径免疫编码乱码。 */
export async function moveWin32PathToRecycleBin(filePath: string, timeoutMs = 15_000): Promise<'OK' | 'MISSING'> {
  const pathB64 = Buffer.from(filePath, 'utf8').toString('base64');
  const res = await invokePebWin32(
    'peb.moveToRecycleBin',
    { path: filePath },
    `$p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AGB_TRASH_B64))\n[Console]::Out.Write([AgbWin32]::MoveToRecycleBin($p))`,
    { timeoutMs, env: { AGB_TRASH_B64: pathB64 } },
  );
  if (res.code !== 0) {
    throw new Win32HelperError('TRASH_FAILED', res.stderr.trim() || `recycle bin exit ${res.code}`);
  }
  const out = res.stdout.trim();
  if (out === 'OK') return 'OK';
  if (out === 'MISSING') return 'MISSING';
  throw new Win32HelperError('TRASH_FAILED', out || 'recycle bin move failed');
}

/** Windows DPAPI（CurrentUser 作用域）加密 UTF-8 字符串，返回 Base64 密文。 */
export async function protectWin32Dpapi(plainText: string, timeoutMs = 8_000): Promise<string> {
  const plainB64 = Buffer.from(plainText, 'utf8').toString('base64');
  const res = await invokePebWin32(
    'peb.protectDpapi',
    { plainB64 },
    `[Console]::Out.Write([AgbWin32]::ProtectDpapiB64('${plainB64}'))`,
    { timeoutMs },
  );
  if (res.code !== 0) {
    throw new Win32HelperError('DPAPI_PROTECT_FAILED', res.stderr.trim() || `dpapi exit ${res.code}`);
  }
  const out = res.stdout.trim();
  if (out.startsWith('OK|')) return out.slice(3);
  throw new Win32HelperError('DPAPI_PROTECT_FAILED', out || 'dpapi protect failed');
}

/** Windows DPAPI（CurrentUser 作用域）解密 Base64 密文，返回 UTF-8 明文。 */
export async function unprotectWin32Dpapi(cipherB64: string, timeoutMs = 8_000): Promise<string> {
  const cleanB64 = String(cipherB64 ?? '').trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
    throw new Win32HelperError('DPAPI_UNPROTECT_FAILED', 'invalid base64 cipher');
  }
  const res = await invokePebWin32(
    'peb.unprotectDpapi',
    { cipherB64: cleanB64 },
    `[Console]::Out.Write([AgbWin32]::UnprotectDpapiB64('${cleanB64}'))`,
    { timeoutMs },
  );
  if (res.code !== 0) {
    throw new Win32HelperError('DPAPI_UNPROTECT_FAILED', res.stderr.trim() || `dpapi exit ${res.code}`);
  }
  const out = res.stdout.trim();
  if (out.startsWith('OK|')) return Buffer.from(out.slice(3), 'base64').toString('utf8');
  throw new Win32HelperError('DPAPI_UNPROTECT_FAILED', out || 'dpapi unprotect failed');
}

/** 为文件或目录施加仅限当前用户 SID 的 NTFS DACL（禁用权限继承，拒绝重解析点）。 */
export async function applyWin32CurrentUserOnlyAcl(targetPath: string, timeoutMs = 8_000): Promise<void> {
  const pathB64 = Buffer.from(targetPath, 'utf8').toString('base64');
  const res = await invokePebWin32(
    'peb.applyCurrentUserOnlyAcl',
    { path: targetPath },
    `$p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AGB_ACL_PATH_B64))\n[Console]::Out.Write([AgbWin32]::ApplyCurrentUserOnlyAcl($p))`,
    { timeoutMs, env: { AGB_ACL_PATH_B64: pathB64 } },
  );
  if (res.code !== 0 || res.stdout.trim() !== 'OK') {
    throw new Win32HelperError('ACL_FAILED', res.stdout.trim() || res.stderr.trim() || `acl exit ${res.code}`);
  }
}

/** 通过 Win32 WinVerifyTrust 核验可执行文件的 Authenticode 数字签名及证书主体信息。 */
export async function verifyWin32Authenticode(filePath: string, timeoutMs = 10_000): Promise<AuthenticodeVerifyResult> {
  const pathB64 = Buffer.from(filePath, 'utf8').toString('base64');
  const res = await invokePebWin32(
    'peb.verifyAuthenticode',
    { path: filePath },
    `$p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AGB_SIGN_PATH_B64))\n[Console]::Out.Write([AgbWin32]::VerifyAuthenticode($p))`,
    { timeoutMs, env: { AGB_SIGN_PATH_B64: pathB64 } },
  );
  if (res.code !== 0) {
    return {
      valid: false,
      status: 'UnknownError',
      winVerifyTrustStatus: -1,
      subject: '',
      issuer: '',
      thumbprint: '',
      error: res.stderr.trim() || `authenticode exit ${res.code}`,
    };
  }
  const cols = res.stdout.trim().split('|');
  const valid = cols[0] === '1';
  const rawStatus = cols[1] as AuthenticodeVerifyResult['status'] | undefined;
  const allowedStatuses = new Set<AuthenticodeVerifyResult['status']>([
    'Valid',
    'NotSigned',
    'HashMismatch',
    'UntrustedRoot',
    'Revoked',
    'Expired',
    'UnknownError',
  ]);
  const status: AuthenticodeVerifyResult['status'] = rawStatus && allowedStatuses.has(rawStatus)
    ? rawStatus
    : 'UnknownError';
  const wvtCode = Number(cols[2]);
  return {
    valid,
    status,
    winVerifyTrustStatus: Number.isFinite(wvtCode) ? wvtCode : -1,
    subject: decodeB64(cols[3]),
    issuer: decodeB64(cols[4]),
    thumbprint: decodeB64(cols[5]),
  };
}
