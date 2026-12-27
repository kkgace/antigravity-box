/**
 * AntigravityBox — Windows PowerShell execution helper.
 * Runs short PowerShell snippets with absolute system executable resolution,
 * timeouts, strict output-cap enforcement (never silently truncating stdout),
 * and an isolated per-process C# assembly cache to avoid repeated `%TEMP%`
 * `Add-Type`/`csc.exe` compilations.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, win32 as win32Path } from 'node:path';
import { cacheDir } from './paths.js';
import { Win32HelperError } from './errors.js';

const DEFAULT_STDOUT_CAP = 8 * 1024 * 1024;
const DEFAULT_STDERR_CAP = 2 * 1024 * 1024;

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunPowerShellOptions {
  timeoutMs?: number;
  stdin?: string | Buffer;
  env?: Record<string, string | undefined>;
  maxOutputBytes?: number;
}

/**
 * Resolve the absolute path to the built-in Windows PowerShell executable under `%SystemRoot%`.
 * Prevents `PATH` / current-working-directory hijacking of bare `powershell.exe`.
 */
export function resolvePowerShellExe(env: NodeJS.ProcessEnv = process.env): string {
  const rawRoot = (env.SystemRoot || env.SYSTEMROOT || env.WINDIR || '').trim();
  const validRoot = /^[A-Za-z]:\\/.test(rawRoot) && !rawRoot.includes('..')
    ? rawRoot.replace(/[\\/]+$/, '')
    : 'C:\\Windows';
  return win32Path.join(validRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function buildPowerShellBaseArgs(): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-OutputFormat',
    'Text',
  ];
}

export function encodeScript(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runSpawnedPowerShell(
  args: string[],
  options?: {
    timeoutMs?: number;
    stdin?: string | Buffer;
    stdinEncoding?: BufferEncoding;
    env?: Record<string, string | undefined>;
    maxOutputBytes?: number;
  },
): Promise<ShellResult> {
  const timeoutMs = options?.timeoutMs ?? 8_000;
  const maxStdout = Math.max(1024, Math.floor(options?.maxOutputBytes ?? DEFAULT_STDOUT_CAP));
  const exe = resolvePowerShellExe();

  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(() => reject(new Win32HelperError('HELPER_TIMEOUT', `powershell timeout after ${timeoutMs}ms`)));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdout) {
        try { child.kill(); } catch { /* already gone */ }
        finish(() => reject(new Win32HelperError('OUTPUT_TRUNCATED', `powershell stdout exceeded ${maxStdout} bytes`)));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (stderrBytes < DEFAULT_STDERR_CAP) {
        stderrBytes += chunk.byteLength;
        stderr += chunk.toString('utf8');
      }
    });
    child.stdin.on('error', () => { /* EPIPE when the process exits early; handled via close */ });
    if (options?.stdin !== undefined) {
      if (typeof options.stdin === 'string' && options.stdinEncoding) {
        child.stdin.write(options.stdin, options.stdinEncoding);
      } else {
        child.stdin.write(options.stdin);
      }
    }
    child.stdin.end();
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => finish(() => resolve({ code: code ?? -1, stdout, stderr })));
  });
}

/** Run built-in Windows PowerShell with a UTF-16LE encoded command. */
export function runPowerShell(script: string, options?: RunPowerShellOptions): Promise<ShellResult> {
  return runSpawnedPowerShell(
    [...buildPowerShellBaseArgs(), '-EncodedCommand', encodeScript(script)],
    options,
  );
}

/**
 * Run a large UTF-8 PowerShell script passed via base64 over stdin (avoids Windows command-line length limits).
 * Forces UTF-8 console output encoding and rejects on stdout overflow instead of silently truncating.
 */
export function runPowerShellScriptViaStdin(
  script: string,
  options?: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    maxOutputBytes?: number;
  },
): Promise<ShellResult> {
  const bootstrap = [
    '[Console]::InputEncoding=[Text.Encoding]::UTF8',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    '$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim()))',
    '& ([scriptblock]::Create($s))',
  ].join('; ');
  return runSpawnedPowerShell(
    [...buildPowerShellBaseArgs(), '-Command', bootstrap],
    {
      timeoutMs: options?.timeoutMs ?? 10_000,
      stdin: Buffer.from(script, 'utf8').toString('base64'),
      stdinEncoding: 'ascii',
      env: options?.env,
      maxOutputBytes: options?.maxOutputBytes,
    },
  );
}

/** Like runPowerShell but treats non-zero exit as a rejection with stderr text. */
export async function requirePowerShell(script: string, options?: RunPowerShellOptions): Promise<string> {
  const result = await runPowerShell(script, options);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `powershell exit ${result.code}`);
  return result.stdout;
}

interface CompiledAssemblyEntry {
  dllPath: string;
  sha256: string;
  sourceHash: string;
}

const compiledAssemblies = new Map<string, CompiledAssemblyEntry>();
const compilingAssemblies = new Map<string, Promise<CompiledAssemblyEntry | null>>();

function isSafeNonReparseDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function sha256FileSync(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Compile a C# helper assembly at most once per process into a private cache subdirectory
 * using isolated private `TEMP`/`TMP` (never writing compiler artifacts to shared `%TEMP%`),
 * and pin its SHA-256 digest in memory so subsequent calls load via `Add-Type -Path` after
 * hash verification instead of invoking `csc.exe` on every call.
 */
export async function ensureCompiledCSharpAssembly(
  name: string,
  csharpSource: string,
  referencedAssemblies: string[] = [],
): Promise<CompiledAssemblyEntry | null> {
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeName) return null;
  const sourceHash = createHash('sha256')
    .update(csharpSource)
    .update('\0')
    .update(referencedAssemblies.join(','))
    .digest('hex')
    .slice(0, 16);
  const cacheKey = `${safeName}:${sourceHash}`;

  const existing = compiledAssemblies.get(cacheKey);
  if (existing) {
    const actualHash = sha256FileSync(existing.dllPath);
    if (actualHash && actualHash === existing.sha256) {
      return existing;
    }
    compiledAssemblies.delete(cacheKey);
  }

  const inflight = compilingAssemblies.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<CompiledAssemblyEntry | null> => {
    const baseCache = cacheDir();
    const asmDir = join(baseCache, 'win32-assemblies');
    const tmpSubdir = join(asmDir, `tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
    const dllPath = join(asmDir, `${safeName}-${sourceHash}-${process.pid}.dll`);
    try {
      mkdirSync(asmDir, { recursive: true, mode: 0o700 });
      if (!isSafeNonReparseDir(asmDir)) return null;
      mkdirSync(tmpSubdir, { recursive: true, mode: 0o700 });
      if (!isSafeNonReparseDir(tmpSubdir)) return null;

      // Apply current-user-only NTFS ACL to the assembly cache directory before compiling.
      const refsExpr = referencedAssemblies.length > 0
        ? `-ReferencedAssemblies @(${referencedAssemblies.map(r => `'${r.replace(/'/g, "''")}'`).join(',')})`
        : '';
      const compileScript = `
$ErrorActionPreference='Stop'
$asmDir = $env:AGB_ASM_DIR
$dllPath = $env:AGB_DLL_PATH
try {
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($me) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $me,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
      [System.Security.AccessControl.PropagationFlags]::None,
      [System.Security.AccessControl.AccessControlType]::Allow
    )
    $acl.SetAccessRule($rule)
    [System.IO.Directory]::SetAccessControl($asmDir, $acl)
  }
} catch {}
$src = @'
${csharpSource}
'@
if (Test-Path -LiteralPath $dllPath) { Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue }
Add-Type -TypeDefinition $src -Language CSharp -OutputAssembly $dllPath -OutputType Library ${refsExpr}
[Console]::Out.Write('COMPILED')
`.trim();

      const res = await runPowerShellScriptViaStdin(compileScript, {
        timeoutMs: 20_000,
        env: {
          AGB_ASM_DIR: asmDir,
          AGB_DLL_PATH: dllPath,
          TEMP: tmpSubdir,
          TMP: tmpSubdir,
        },
      });
      if (res.code !== 0 || res.stdout.trim() !== 'COMPILED' || !existsSync(dllPath)) {
        return null;
      }
      const digest = sha256FileSync(dllPath);
      if (!digest) return null;
      const entry: CompiledAssemblyEntry = { dllPath, sha256: digest, sourceHash };
      compiledAssemblies.set(cacheKey, entry);
      return entry;
    } catch {
      return null;
    } finally {
      try { rmSync(tmpSubdir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  })().finally(() => {
    compilingAssemblies.delete(cacheKey);
  });

  compilingAssemblies.set(cacheKey, task);
  return task;
}

/**
 * Build a PowerShell snippet that loads a verified cached C# assembly (checking SHA-256 inside PS
 * before calling `Add-Type -Path`), falling back to in-memory `Add-Type -TypeDefinition` if compilation cache is unavailable.
 */
export function buildVerifiedAssemblyLoadSnippet(
  entry: CompiledAssemblyEntry | null,
  fallbackSource: string,
  referencedAssemblies: string[] = [],
): string {
  const refsExpr = referencedAssemblies.length > 0
    ? `-ReferencedAssemblies @(${referencedAssemblies.map(r => `'${r.replace(/'/g, "''")}'`).join(',')})`
    : '';
  if (entry) {
    const escapedPath = entry.dllPath.replace(/'/g, "''");
    return `
$__agbDll = '${escapedPath}'
$__agbExpected = '${entry.sha256}'
$__agbBytes = [System.IO.File]::ReadAllBytes($__agbDll)
$__agbSha = [System.Security.Cryptography.SHA256]::Create()
try {
  $__agbActual = [BitConverter]::ToString($__agbSha.ComputeHash($__agbBytes)).Replace('-', '').ToLowerInvariant()
} finally {
  $__agbSha.Dispose()
}
if ($__agbActual -ne $__agbExpected) { throw 'ASSEMBLY_DIGEST_MISMATCH' }
[void][System.Reflection.Assembly]::Load($__agbBytes)
`.trim();
  }
  return `
$src = @'
${fallbackSource}
'@
Add-Type -TypeDefinition $src -Language CSharp ${refsExpr}
`.trim();
}

/** Clean up per-process compiled assemblies on exit (best effort). */
process.once('exit', () => {
  for (const entry of compiledAssemblies.values()) {
    try { rmSync(entry.dllPath, { force: true }); } catch { /* locked or gone */ }
  }
});
