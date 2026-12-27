/**
 * AntigravityBox — 单实例常驻 Windows PowerShell 5.1 Worker 底座（零第三方依赖）。
 *
 * 设计要点：
 * 1. 通过绝对路径 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 启动常驻子进程，
 *    采用 stdin/stdout 行级 JSON-RPC 请求-响应协议 + 互斥串行队列防止输出交错；
 * 2. 按模块（`peb-env`、`keyring`、`foreground`）首次调用时一次性编译并缓存内联 C# P/Invoke 类型，
 *    严格保持 WinPS 5.1 默认 C# 5 编译器兼容，后续高频调用零重复启动/编译；
 * 3. 每次请求具备独立超时与输出上限保护，意外退出自动清理待决 Promise 并在下次请求时带退避安全重启；
 * 4. `disposeResidentPsWorker()` 优雅退出并在超时后强制回收子进程，结合 `process.on('exit')` 杜绝孤儿进程。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Win32HelperError } from './errors.js';
import { cacheDir } from './paths.js';
import { buildPowerShellBaseArgs, resolvePowerShellExe } from './shell.js';

export type PsWorkerModuleName = 'peb-env' | 'keyring' | 'foreground';

export interface ResidentPsWorkerMetrics {
  running: boolean;
  pid: number | null;
  requestCount: number;
  restartCount: number;
  compiledModules: PsWorkerModuleName[];
  compileCounts: Record<PsWorkerModuleName, number>;
  lastError: string | null;
  startedAt: number | null;
}

export interface PsWorkerInvokeOptions {
  method: string;
  params?: Record<string, unknown>;
  module?: PsWorkerModuleName;
  csharpSource?: string;
  typeName?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface ResidentPsWorkerConfig {
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
  maxRapidRestarts?: number;
  restartWindowMs?: number;
  cooldownMs?: number;
}

const RPC_PREFIX = '__AGB_PS_RPC__';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_COMPILE_TIMEOUT_MS = 22_000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_RAPID_RESTARTS = 5;
const DEFAULT_RESTART_WINDOW_MS = 30_000;
const DEFAULT_COOLDOWN_MS = 5_000;

const WORKER_BOOTSTRAP_CMD = [
  '$u=New-Object System.Text.UTF8Encoding($false)',
  '$__agbIn=New-Object System.IO.StreamReader([Console]::OpenStandardInput(),$u,$false,65536,$true)',
  '$__agbOut=New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(),$u)',
  '$__agbOut.AutoFlush=$true',
  '$b=$__agbIn.ReadLine()',
  'if ($b) { $s=$u.GetString([Convert]::FromBase64String($b.Trim())); & ([scriptblock]::Create($s)) }',
].join('; ');

/**
 * WinPS 5.1 严格兼容的常驻 JSON-RPC 循环脚本：
 * - 所有参数一律从 JSON stdin 反序列化，绝不做字符串拼接注入；
 * - 响应通过 Base64 封装，完全规避 WinPS 5.1 `ConvertTo-Json` 的 2MB `MaxJsonLength` 限制；
 * - `Add-Type` 严格遵循 WinPS 5.1 默认 C# 5 编译器模式，绝不使用 PS 7+ 专属开关。
 */
export const RESIDENT_PS_WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if ($null -eq $__agbIn) {
  $__agbIn = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8NoBom, $false, 65536, $true)
}
if ($null -eq $__agbOut) {
  $__agbOut = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8NoBom)
  $__agbOut.AutoFlush = $true
}

$__agbCompiledModules = @{}
$__agbCompileCounts = @{
  'peb-env' = 0
  'keyring' = 0
  'foreground' = 0
}

function Write-AgbRpcOk([string]$reqId, [string]$resultText) {
  $safeId = if ($null -eq $reqId) { '' } else { $reqId }
  $safeRes = if ($null -eq $resultText) { '' } else { $resultText }
  $idB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($safeId))
  $resB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($safeRes))
  $jsonLine = '__AGB_PS_RPC__{"idB64":"' + $idB64 + '","ok":true,"resultB64":"' + $resB64 + '"}'
  $__agbOut.WriteLine($jsonLine)
  $__agbOut.Flush()
}

function Write-AgbRpcErr([string]$reqId, [string]$code, [string]$message) {
  $safeId = if ($null -eq $reqId) { '' } else { $reqId }
  $safeCode = if ([string]::IsNullOrEmpty($code)) { 'WORKER_ERROR' } else { $code }
  $safeMsg = if ([string]::IsNullOrEmpty($message)) { 'unknown error' } else { $message }
  $idB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($safeId))
  $codeB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($safeCode))
  $msgB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($safeMsg))
  $jsonLine = '__AGB_PS_RPC__{"idB64":"' + $idB64 + '","ok":false,"codeB64":"' + $codeB64 + '","errorB64":"' + $msgB64 + '"}'
  $__agbOut.WriteLine($jsonLine)
  $__agbOut.Flush()
}

while ($true) {
  $line = $__agbIn.ReadLine()
  if ($null -eq $line) { break }
  $trimmed = $line.Trim()
  if (-not $trimmed) { continue }

  $reqId = ''
  try {
    $req = ConvertFrom-Json -InputObject $trimmed
    if ($null -ne $req.id) { $reqId = [string]$req.id }
    $method = if ($null -ne $req.method) { [string]$req.method } else { '' }
    $p = $req.params

    if ($method -eq 'shutdown') {
      Write-AgbRpcOk $reqId 'BYE'
      break
    }

    if ($method -eq 'ping') {
      if ($null -ne $p -and $null -ne $p.delayMs) {
        $delay = [int]$p.delayMs
        if ($delay -gt 0) {
          if ($delay -gt 5000) { $delay = 5000 }
          Start-Sleep -Milliseconds $delay
        }
      }
      $mods = [object[]]@($__agbCompiledModules.Keys | Sort-Object)
      $payload = [pscustomobject]@{
        pid = [int]$PID
        compiledModules = $mods
        compileCounts = [pscustomobject]@{
          'peb-env' = [int]$__agbCompileCounts['peb-env']
          'keyring' = [int]$__agbCompileCounts['keyring']
          'foreground' = [int]$__agbCompileCounts['foreground']
        }
      }
      Write-AgbRpcOk $reqId (ConvertTo-Json -InputObject $payload -Compress -Depth 4)
      continue
    }

    if ($method -eq 'ensure_module') {
      $modName = [string]$p.module
      $typeName = [string]$p.typeName
      $sourceB64 = [string]$p.sourceB64
      if (-not $modName -or -not $typeName) {
        Write-AgbRpcErr $reqId 'INVALID_ARGS' 'module and typeName are required'
        continue
      }
      if (-not $__agbCompiledModules.ContainsKey($modName)) {
        $existing = ([System.Management.Automation.PSTypeName]$typeName).Type
        if ($null -eq $existing) {
          $src = $utf8NoBom.GetString([Convert]::FromBase64String($sourceB64))
          $null = Add-Type -TypeDefinition $src -Language CSharp
          $__agbCompileCounts[$modName] = [int]$__agbCompileCounts[$modName] + 1
        }
        $__agbCompiledModules[$modName] = $true
      }
      $info = [pscustomobject]@{
        module = $modName
        compileCount = [int]$__agbCompileCounts[$modName]
      }
      Write-AgbRpcOk $reqId (ConvertTo-Json -InputObject $info -Compress -Depth 3)
      continue
    }

    # --- Module: peb-env (AgbWin32) ---
    if ($method -eq 'peb.inspectProcesses') {
      $incEnv = [bool]$p.includeEnv
      $incBrowsers = [bool]$p.includeBrowsers
      $out = [AgbWin32]::InspectAntigravityProcesses($incEnv, $incBrowsers)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.queryProcessIdentity') {
      $targetPid = [uint32]$p.pid
      $out = [AgbWin32]::QueryProcessIdentity($targetPid)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.checkFileOwner') {
      $out = [AgbWin32]::CheckFileOwner([string]$p.path)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.readSafeFile') {
      $out = [AgbWin32]::ReadSafeFileB64([string]$p.path, [int]$p.maxBytes)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.moveToRecycleBin') {
      $out = [AgbWin32]::MoveToRecycleBin([string]$p.path)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.protectDpapi') {
      $out = [AgbWin32]::ProtectDpapiB64([string]$p.plainB64)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.unprotectDpapi') {
      $out = [AgbWin32]::UnprotectDpapiB64([string]$p.cipherB64)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.applyCurrentUserOnlyAcl') {
      $out = [AgbWin32]::ApplyCurrentUserOnlyAcl([string]$p.path)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'peb.verifyAuthenticode') {
      $out = [AgbWin32]::VerifyAuthenticode([string]$p.path)
      Write-AgbRpcOk $reqId $out
      continue
    }

    # --- Module: keyring (AgbCredMan) ---
    if ($method -eq 'keyring.read') {
      $out = [AgbCredMan]::ReadB64([string]$p.targetB64)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'keyring.write') {
      $out = [AgbCredMan]::WriteB64([string]$p.targetB64, [string]$p.userB64, [string]$p.secretB64)
      Write-AgbRpcOk $reqId $out
      continue
    }
    if ($method -eq 'keyring.delete') {
      $out = [AgbCredMan]::DeleteTargetB64([string]$p.targetB64)
      Write-AgbRpcOk $reqId $out
      continue
    }

    # --- Module: foreground (AgbForegroundWin32) ---
    if ($method -eq 'foreground.probe') {
      $appPath = if ($null -ne $p -and $null -ne $p.appPath) { [string]$p.appPath } else { '' }
      $out = [AgbForegroundWin32]::ProbeForegroundFocus($appPath)
      Write-AgbRpcOk $reqId $out
      continue
    }

    # --- Utility: create user-mode .lnk shortcut via WScript.Shell COM ---
    if ($method -eq 'shortcut.create') {
      $shortcutPath = if ($null -ne $p -and $null -ne $p.shortcutPath) { [string]$p.shortcutPath } else { '' }
      $targetPath = if ($null -ne $p -and $null -ne $p.targetPath) { [string]$p.targetPath } else { '' }
      $arguments = if ($null -ne $p -and $null -ne $p.arguments) { [string]$p.arguments } else { '' }
      $workingDirectory = if ($null -ne $p -and $null -ne $p.workingDirectory) { [string]$p.workingDirectory } else { '' }
      $description = if ($null -ne $p -and $null -ne $p.description) { [string]$p.description } else { '' }
      $iconLocation = if ($null -ne $p -and $null -ne $p.iconLocation) { [string]$p.iconLocation } else { '' }
      if (-not $shortcutPath -or -not $targetPath) {
        Write-AgbRpcErr $reqId 'INVALID_ARGS' 'shortcutPath and targetPath are required'
        continue
      }
      $ws = $null
      $lnk = $null
      try {
        $ws = New-Object -ComObject WScript.Shell
        $lnk = $ws.CreateShortcut($shortcutPath)
        $lnk.TargetPath = $targetPath
        $lnk.Arguments = $arguments
        if ($workingDirectory) { $lnk.WorkingDirectory = $workingDirectory }
        if ($description) { $lnk.Description = $description }
        if ($iconLocation) { $lnk.IconLocation = $iconLocation }
        $lnk.Save()
        Write-AgbRpcOk $reqId 'OK'
      } finally {
        if ($null -ne $lnk) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($lnk) } catch {} }
        if ($null -ne $ws) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ws) } catch {} }
      }
      continue
    }

    # --- Utility: read-only process memory & loopback port snapshot for Doctor ---
    if ($method -eq 'doctor.processSnapshot') {
      $procs = [object[]]@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^(Antigravity|language_server|agy)' -or ($_.ExecutablePath -like '*antigravity*') } |
        ForEach-Object {
          [pscustomobject]@{
            pid = [int]$_.ProcessId
            ppid = [int]$_.ParentProcessId
            name = if ($_.Name) { [string]$_.Name } else { '' }
            path = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { '' }
            workingSetBytes = if ($null -ne $_.WorkingSetSize) { [int64]$_.WorkingSetSize } else { 0 }
          }
        })
      $ports = [object[]]@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1' } |
        ForEach-Object {
          [pscustomobject]@{
            pid = [int]$_.OwningProcess
            port = [int]$_.LocalPort
            localAddress = [string]$_.LocalAddress
          }
        })
      $snap = [pscustomobject]@{
        processes = $procs
        loopbackPorts = $ports
      }
      Write-AgbRpcOk $reqId (ConvertTo-Json -InputObject $snap -Compress -Depth 4)
      continue
    }

    Write-AgbRpcErr $reqId 'UNKNOWN_METHOD' ("unknown method: " + $method)
  } catch {
    $msg = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
    Write-AgbRpcErr $reqId 'WORKER_EXEC_ERROR' $msg
  }
}
`;

interface PendingRpc {
  id: string;
  maxOutputBytes: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: string) => void;
  reject: (err: Error) => void;
}

const activeWorkers = new Set<ResidentPowerShellWorker>();
let exitHookRegistered = false;

function registerExitCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const worker of activeWorkers) {
      worker.forceKillSync();
    }
  });
}

function isSafeNonReparseDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export class ResidentPowerShellWorker {
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxRapidRestarts: number;
  private readonly restartWindowMs: number;
  private readonly cooldownMs: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private tempDir: string | null = null;
  private stdoutBuf = '';
  private stdoutLineBytes = 0;
  private stderrTail = '';
  private pending: PendingRpc | null = null;
  private queueTail: Promise<void> = Promise.resolve();

  private nextSeq = 1;
  private hasStartedOnce = false;
  private requestCount = 0;
  private restartCount = 0;
  private startedAt: number | null = null;
  private lastError: string | null = null;
  private readonly compiledModules = new Set<PsWorkerModuleName>();
  private readonly compileCounts: Record<PsWorkerModuleName, number> = {
    'peb-env': 0,
    keyring: 0,
    foreground: 0,
  };
  private crashTimestamps: number[] = [];
  private circuitOpenUntil = 0;
  private intentionalStopping = false;

  constructor(config: ResidentPsWorkerConfig = {}) {
    this.defaultTimeoutMs = Math.max(500, Math.floor(config.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    this.maxOutputBytes = Math.max(4096, Math.floor(config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));
    this.maxRapidRestarts = Math.max(1, Math.floor(config.maxRapidRestarts ?? DEFAULT_MAX_RAPID_RESTARTS));
    this.restartWindowMs = Math.max(1000, Math.floor(config.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS));
    this.cooldownMs = Math.max(500, Math.floor(config.cooldownMs ?? DEFAULT_COOLDOWN_MS));
    registerExitCleanupHook();
  }

  getMetrics(): ResidentPsWorkerMetrics {
    const running = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    return {
      running,
      pid: running && typeof this.child?.pid === 'number' ? this.child.pid : null,
      requestCount: this.requestCount,
      restartCount: this.restartCount,
      compiledModules: Array.from(this.compiledModules).sort() as PsWorkerModuleName[],
      compileCounts: { ...this.compileCounts },
      lastError: this.lastError,
      startedAt: running ? this.startedAt : null,
    };
  }

  private cleanupTempDir(): void {
    if (!this.tempDir) return;
    const dir = this.tempDir;
    this.tempDir = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }

  private recordCrash(reason: string): void {
    const now = Date.now();
    this.lastError = reason.slice(0, 200);
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < this.restartWindowMs);
    this.crashTimestamps.push(now);
    if (this.crashTimestamps.length >= this.maxRapidRestarts) {
      this.circuitOpenUntil = now + this.cooldownMs;
    }
  }

  private detachAndKillChild(reason?: string): void {
    const proc = this.child;
    this.child = null;
    this.stdoutBuf = '';
    this.stdoutLineBytes = 0;
    this.startedAt = null;
    this.compiledModules.clear();
    activeWorkers.delete(this);

    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      clearTimeout(p.timer);
      p.reject(
        new Win32HelperError('WORKER_EXITED', reason || 'resident powershell worker terminated'),
      );
    }

    if (proc) {
      try { proc.stdin.destroy(); } catch { /* ignore */ }
      try { proc.stdout.destroy(); } catch { /* ignore */ }
      try { proc.stderr.destroy(); } catch { /* ignore */ }
      if (proc.exitCode === null && !proc.killed) {
        try { proc.kill(); } catch { /* already gone */ }
      }
    }
    this.cleanupTempDir();
  }

  /** 进程退出时的同步安全网：确保绝不遗留孤儿 powershell.exe。 */
  forceKillSync(): void {
    this.intentionalStopping = true;
    this.detachAndKillChild('process exiting');
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    if (process.platform !== 'win32') {
      throw new Win32HelperError('UNSUPPORTED_PLATFORM', 'resident PowerShell worker requires Windows');
    }
    const now = Date.now();
    if (this.circuitOpenUntil > now) {
      throw new Win32HelperError(
        'WORKER_CIRCUIT_OPEN',
        `resident PowerShell worker cooling down after repeated failures (${this.circuitOpenUntil - now}ms left)`,
      );
    }

    if (this.hasStartedOnce) {
      this.restartCount += 1;
    }
    this.hasStartedOnce = true;
    this.intentionalStopping = false;
    this.compiledModules.clear();
    this.compileCounts['peb-env'] = 0;
    this.compileCounts.keyring = 0;
    this.compileCounts.foreground = 0;
    this.stdoutBuf = '';
    this.stdoutLineBytes = 0;
    this.stderrTail = '';

    const asmDir = join(cacheDir(), 'win32-assemblies');
    const tmpDir = join(asmDir, `ps-worker-${process.pid}-${randomUUID().slice(0, 8)}`);
    let childEnv: NodeJS.ProcessEnv = process.env;
    try {
      mkdirSync(asmDir, { recursive: true, mode: 0o700 });
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      if (isSafeNonReparseDir(tmpDir)) {
        this.tempDir = tmpDir;
        childEnv = { ...process.env, TEMP: tmpDir, TMP: tmpDir };
      }
    } catch {
      this.tempDir = null;
    }

    const exe = resolvePowerShellExe();
    const args = [...buildPowerShellBaseArgs(), '-Command', WORKER_BOOTSTRAP_CMD];
    const proc = spawn(exe, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });

    // 允许空闲状态下不阻断 Node 进程自然退出；活跃请求由超时定时器保活，exit 钩子兜底回收。
    proc.unref();
    (proc.stdout as unknown as { unref?: () => void }).unref?.();
    (proc.stderr as unknown as { unref?: () => void }).unref?.();
    (proc.stdin as unknown as { unref?: () => void }).unref?.();

    this.child = proc;
    this.startedAt = Date.now();
    activeWorkers.add(this);

    proc.stdin.on('error', () => { /* EPIPE handled on close/exit */ });

    proc.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== proc) return;
      this.handleStdoutChunk(chunk);
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (this.child !== proc) return;
      if (this.stderrTail.length < 4096) {
        this.stderrTail += chunk.toString('utf8');
      }
    });

    proc.on('error', (err) => {
      if (this.child !== proc) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (!this.intentionalStopping) this.recordCrash(msg);
      this.detachAndKillChild(msg);
    });

    proc.on('close', (code, signal) => {
      if (this.child !== proc) return;
      const detail = this.stderrTail.trim().slice(0, 160) || `exit=${String(code)} signal=${String(signal)}`;
      if (!this.intentionalStopping) {
        this.recordCrash(`worker exited unexpectedly (${detail})`);
      }
      this.detachAndKillChild(`worker exited (${detail})`);
    });

    const bootB64 = Buffer.from(RESIDENT_PS_WORKER_SCRIPT, 'utf8').toString('base64');
    proc.stdin.write(`${bootB64}\n`, 'ascii');
    return proc;
  }

  private handleStdoutChunk(chunk: Buffer): void {
    const activePending = this.pending;
    const cap = activePending?.maxOutputBytes ?? this.maxOutputBytes;
    this.stdoutLineBytes += chunk.byteLength;
    if (this.stdoutLineBytes > cap) {
      const err = new Win32HelperError('OUTPUT_TRUNCATED', `resident powershell stdout exceeded ${cap} bytes`);
      this.recordCrash(err.message);
      const p = this.pending;
      this.pending = null;
      if (p) clearTimeout(p.timer);
      this.detachAndKillChild(err.message);
      p?.reject(err);
      return;
    }

    this.stdoutBuf += chunk.toString('utf8');
    let nlIdx = this.stdoutBuf.indexOf('\n');
    while (nlIdx >= 0) {
      const rawLine = this.stdoutBuf.slice(0, nlIdx).replace(/\r$/, '');
      this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
      this.stdoutLineBytes = Buffer.byteLength(this.stdoutBuf, 'utf8');
      if (rawLine.startsWith(RPC_PREFIX)) {
        this.handleRpcLine(rawLine.slice(RPC_PREFIX.length));
      }
      nlIdx = this.stdoutBuf.indexOf('\n');
    }
  }

  private handleRpcLine(jsonText: string): void {
    const pending = this.pending;
    if (!pending) return;

    let parsed: {
      idB64?: unknown;
      ok?: unknown;
      resultB64?: unknown;
      codeB64?: unknown;
      errorB64?: unknown;
    };
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return;
    }

    const respId = typeof parsed.idB64 === 'string'
      ? Buffer.from(parsed.idB64, 'base64').toString('utf8')
      : '';
    if (respId !== pending.id) return;

    this.pending = null;
    clearTimeout(pending.timer);

    if (parsed.ok === true) {
      const result = typeof parsed.resultB64 === 'string'
        ? Buffer.from(parsed.resultB64, 'base64').toString('utf8')
        : '';
      this.lastError = null;
      this.crashTimestamps = [];
      this.circuitOpenUntil = 0;
      pending.resolve(result);
      return;
    }

    const code = typeof parsed.codeB64 === 'string'
      ? Buffer.from(parsed.codeB64, 'base64').toString('utf8')
      : 'WORKER_EXEC_ERROR';
    const message = typeof parsed.errorB64 === 'string'
      ? Buffer.from(parsed.errorB64, 'base64').toString('utf8')
      : 'worker execution failed';
    pending.reject(new Win32HelperError(code || 'WORKER_EXEC_ERROR', message));
  }

  private sendRawRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    maxOutputBytes: number,
  ): Promise<string> {
    const proc = this.ensureStarted();
    const id = `r${this.nextSeq++}`;
    const line = JSON.stringify({ id, method, params }) + '\n';

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id !== id) return;
        this.pending = null;
        const timeoutErr = new Win32HelperError(
          'HELPER_TIMEOUT',
          `resident powershell worker timeout after ${timeoutMs}ms (${method})`,
        );
        this.recordCrash(timeoutErr.message);
        this.detachAndKillChild(timeoutErr.message);
        reject(timeoutErr);
      }, timeoutMs);

      this.pending = { id, maxOutputBytes, timer, resolve, reject };
      try {
        proc.stdin.write(line, 'utf8');
      } catch (err) {
        if (this.pending?.id === id) {
          this.pending = null;
          clearTimeout(timer);
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.recordCrash(msg);
        this.detachAndKillChild(msg);
        reject(new Win32HelperError('WORKER_WRITE_FAILED', msg));
      }
    });
  }

  /**
   * 串行提交一次 RPC 请求：如指定了 `module` 且当前常驻进程尚未编译该 C# 模块，
   * 会自动执行一次 `ensure_module` 编译缓存，后续请求零编译直调。
   */
  async invoke(options: PsWorkerInvokeOptions): Promise<string> {
    const run = async (): Promise<string> => {
      const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? this.defaultTimeoutMs));
      const maxOutputBytes = Math.max(4096, Math.floor(options.maxOutputBytes ?? this.maxOutputBytes));

      if (options.module && !this.compiledModules.has(options.module)) {
        if (!options.csharpSource || !options.typeName) {
          throw new Win32HelperError('INVALID_ARGS', `missing csharpSource or typeName for module ${options.module}`);
        }
        const compileTimeout = Math.max(timeoutMs, DEFAULT_COMPILE_TIMEOUT_MS);
        const out = await this.sendRawRpc(
          'ensure_module',
          {
            module: options.module,
            typeName: options.typeName,
            sourceB64: Buffer.from(options.csharpSource, 'utf8').toString('base64'),
          },
          compileTimeout,
          this.maxOutputBytes,
        );
        this.compiledModules.add(options.module);
        try {
          const parsed = JSON.parse(out) as { compileCount?: number };
          if (typeof parsed.compileCount === 'number' && Number.isFinite(parsed.compileCount)) {
            this.compileCounts[options.module] = parsed.compileCount;
          } else {
            this.compileCounts[options.module] += 1;
          }
        } catch {
          this.compileCounts[options.module] += 1;
        }
      }

      const result = await this.sendRawRpc(options.method, options.params ?? {}, timeoutMs, maxOutputBytes);
      this.requestCount += 1;
      return result;
    };

    const next = this.queueTail.then(run, run);
    this.queueTail = next.then(() => undefined, () => undefined);
    return next;
  }

  /** 健康探测（同时返回常驻 powershell.exe PID 与已编译模块）。 */
  async ping(options?: { timeoutMs?: number; delayMs?: number }): Promise<{
    pid: number;
    compiledModules: PsWorkerModuleName[];
    compileCounts: Record<PsWorkerModuleName, number>;
  }> {
    const out = await this.invoke({
      method: 'ping',
      params: options?.delayMs ? { delayMs: options.delayMs } : {},
      timeoutMs: options?.timeoutMs ?? 6_000,
    });
    const parsed = JSON.parse(out) as {
      pid?: number;
      compiledModules?: unknown;
      compileCounts?: Record<string, number>;
    };
    const mods: PsWorkerModuleName[] = Array.isArray(parsed.compiledModules)
      ? parsed.compiledModules.filter((m): m is PsWorkerModuleName => m === 'peb-env' || m === 'keyring' || m === 'foreground')
      : typeof parsed.compiledModules === 'string' &&
          (parsed.compiledModules === 'peb-env' || parsed.compiledModules === 'keyring' || parsed.compiledModules === 'foreground')
        ? [parsed.compiledModules]
        : [];
    return {
      pid: Number(parsed.pid ?? 0),
      compiledModules: mods,
      compileCounts: {
        'peb-env': Number(parsed.compileCounts?.['peb-env'] ?? this.compileCounts['peb-env']),
        keyring: Number(parsed.compileCounts?.keyring ?? this.compileCounts.keyring),
        foreground: Number(parsed.compileCounts?.foreground ?? this.compileCounts.foreground),
      },
    };
  }

  /** 优雅发送 shutdown 退出指令并在超时后回收子进程，绝不遗留孤儿 powershell.exe。 */
  async dispose(timeoutMs = 2_000): Promise<void> {
    this.intentionalStopping = true;
    const proc = this.child;
    if (!proc) {
      this.compiledModules.clear();
      this.cleanupTempDir();
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.killed) {
        resolve();
        return;
      }
      proc.once('close', () => resolve());
      proc.once('exit', () => resolve());
    });

    // 若当前没有阻塞中的请求，优雅发送 shutdown；否则直接中断退出。
    if (!this.pending) {
      try {
        const id = `shutdown-${this.nextSeq++}`;
        proc.stdin.write(JSON.stringify({ id, method: 'shutdown', params: {} }) + '\n', 'utf8');
        proc.stdin.end();
      } catch {
        /* 写失败则由下方超时/强杀兜底 */
      }
    } else {
      this.detachAndKillChild('worker disposed');
      await Promise.race([exitPromise, new Promise<void>((r) => setTimeout(r, 300))]);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(100, timeoutMs));
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (proc.exitCode === null && !proc.killed) {
      try { proc.kill(); } catch { /* ignore */ }
      await Promise.race([exitPromise, new Promise<void>((r) => setTimeout(r, 400))]);
    }

    this.detachAndKillChild('worker disposed');
    this.crashTimestamps = [];
    this.circuitOpenUntil = 0;
  }
}

let singletonWorker: ResidentPowerShellWorker | null = null;

export function getResidentPsWorker(): ResidentPowerShellWorker {
  if (!singletonWorker) {
    singletonWorker = new ResidentPowerShellWorker();
  }
  return singletonWorker;
}

export function invokeResidentPsWorker(options: PsWorkerInvokeOptions): Promise<string> {
  return getResidentPsWorker().invoke(options);
}

export function getResidentPsWorkerMetrics(): ResidentPsWorkerMetrics {
  if (!singletonWorker) {
    return {
      running: false,
      pid: null,
      requestCount: 0,
      restartCount: 0,
      compiledModules: [],
      compileCounts: { 'peb-env': 0, keyring: 0, foreground: 0 },
      lastError: null,
      startedAt: null,
    };
  }
  return singletonWorker.getMetrics();
}

export async function disposeResidentPsWorker(timeoutMs = 2_000): Promise<void> {
  if (!singletonWorker) return;
  await singletonWorker.dispose(timeoutMs);
}
