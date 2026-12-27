/**
 * AntigravityBox — Windows Credential Manager adapter (go-keyring compatible).
 * Antigravity's Go language server stores its OAuth token as a Windows generic
 * credential with target name `gemini:antigravity` and raw UTF-8 JSON payload.
 * We read/write/delete via advapi32 CredReadW/CredWriteW/CredDeleteW using our
 * cached compiled C# assembly; all arguments and secrets travel over UTF-8/Base64 stdin, never argv.
 */
import { randomUUID } from 'node:crypto';
import {
  buildVerifiedAssemblyLoadSnippet,
  ensureCompiledCSharpAssembly,
  requirePowerShell,
  runPowerShellScriptViaStdin,
} from './shell.js';
import { invokeResidentPsWorker } from './ps-worker.js';
import { Win32HelperError } from './errors.js';

const CRED_ERROR_NOT_FOUND = 1168;

export const CSHARP_CREDMAN_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AgbCredMan {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credPtr);
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredWrite(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);

  private static string DecodeB64(string b64) {
    if (string.IsNullOrEmpty(b64)) return "";
    return Encoding.UTF8.GetString(Convert.FromBase64String(b64));
  }

  public static string ReadB64(string targetB64) {
    string target = DecodeB64(targetB64);
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return "NOT_FOUND";
      return "ERR:" + err;
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      string blobB64 = "";
      if (c.CredentialBlob != IntPtr.Zero && c.CredentialBlobSize > 0) {
        byte[] blob = new byte[c.CredentialBlobSize];
        Marshal.Copy(c.CredentialBlob, blob, 0, c.CredentialBlobSize);
        blobB64 = Convert.ToBase64String(blob);
      }
      return "OK\n" + blobB64 + "|" + Convert.ToBase64String(Encoding.UTF8.GetBytes(c.UserName ?? ""));
    } finally { CredFree(p); }
  }

  public static string WriteB64(string targetB64, string userB64, string secretB64) {
    string target = DecodeB64(targetB64);
    byte[] blob = Convert.FromBase64String(secretB64 ?? "");
    string user = DecodeB64(userB64);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.UserName = user;
    c.CredentialBlobSize = blob.Length; c.Persist = 2;
    IntPtr p = Marshal.AllocHGlobal(Math.Max(1, blob.Length));
    try {
      if (blob.Length > 0) Marshal.Copy(blob, 0, p, blob.Length);
      c.CredentialBlob = p;
      if (CredWrite(ref c, 0)) return "OK";
      return "ERR:" + Marshal.GetLastWin32Error();
    } finally {
      Array.Clear(blob, 0, blob.Length);
      Marshal.FreeHGlobal(p);
    }
  }

  public static string DeleteTargetB64(string targetB64) {
    string target = DecodeB64(targetB64);
    if (CredDelete(target, 1, 0)) return "OK";
    int err = Marshal.GetLastWin32Error();
    if (err == 1168) return "NOT_FOUND";
    return "ERR:" + err;
  }
}
`;

export interface KeychainAdapter {
  readonly payloadEncoding?: 'go-keyring-base64' | 'raw';
  readPassword(service: string, account: string): Promise<string | null>;
  writePassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<void>;
}

/** Windows Credential Manager 通用凭据 blob 最大容量（5 * 512 字节）。 */
export const WIN32_CRED_MAX_BLOB_BYTES = 2560;

function targetName(service: string, account: string): string {
  // go-keyring/wincred convention observed on this machine: `LegacyGeneric:target=gemini:antigravity`.
  return `${service}:${account}`;
}

function encodeB64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

const STRICT_BASE64_RE = /^[A-Za-z0-9+/=]*$/;

function assertValidBase64Arg(arg: string): string {
  if (!STRICT_BASE64_RE.test(arg)) {
    throw new Win32HelperError('INVALID_ARGS', 'credman protocol argument must be valid base64');
  }
  return arg;
}

/** 对 targetName 进行 UTF-8 Base64 编码，防止含换行或特殊字符时在协议中发生字段错位。 */
export function encodeCredManTargetB64(service: string, account: string): string {
  return encodeB64(targetName(service, account));
}

/** 解析 C# ReadB64 输出：区分 NOT_FOUND（null）、空凭据（""）与正常 UTF-8 凭据。 */
export function parseCredManReadOutput(out: string): string | null {
  const trimmed = out.trim();
  if (trimmed === 'NOT_FOUND') return null;
  if (trimmed.startsWith('ERR:')) {
    const code = trimmed.slice(4);
    throw new Win32HelperError('CRED_READ_FAILED', `credman read failed (win32 ${code})`);
  }
  const [status, payload] = out.split(/\r?\n/);
  if (status?.trim() !== 'OK' || payload === undefined) return null;
  const sepIdx = payload.indexOf('|');
  if (sepIdx < 0) return null;
  const blobB64 = payload.slice(0, sepIdx);
  if (!blobB64) return '';
  return Buffer.from(blobB64, 'base64').toString('utf8');
}

export type CredManInvokeFn = (
  action: 'read' | 'write' | 'delete',
  argsB64: string[],
  timeoutMs?: number,
) => Promise<string>;

async function defaultInvokeCredMan(
  action: 'read' | 'write' | 'delete',
  argsB64: string[],
  timeoutMs = 8_000,
): Promise<string> {
  const safeArgs = argsB64.map(a => assertValidBase64Arg(a ?? ''));

  if (process.platform === 'win32') {
    try {
      const method =
        action === 'read' ? 'keyring.read' : action === 'write' ? 'keyring.write' : 'keyring.delete';
      const params: Record<string, unknown> =
        action === 'write'
          ? {
              targetB64: safeArgs[0] ?? '',
              userB64: safeArgs[1] ?? '',
              secretB64: safeArgs[2] ?? '',
            }
          : { targetB64: safeArgs[0] ?? '' };
      return await invokeResidentPsWorker({
        module: 'keyring',
        csharpSource: CSHARP_CREDMAN_SOURCE,
        typeName: 'AgbCredMan',
        method,
        params,
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof Win32HelperError && (error.code === 'HELPER_TIMEOUT' || error.code === 'OUTPUT_TRUNCATED')) {
        throw error;
      }
      // 常驻 Worker 不可用时降级到单次 PowerShell 安全调用
    }
  }

  const cachedAsm = await ensureCompiledCSharpAssembly('agb-credman', CSHARP_CREDMAN_SOURCE);
  const loader = buildVerifiedAssemblyLoadSnippet(cachedAsm, CSHARP_CREDMAN_SOURCE);
  let callExpr = '';
  if (action === 'read') {
    callExpr = `[Console]::Out.Write([AgbCredMan]::ReadB64('${safeArgs[0] ?? ''}'))`;
  } else if (action === 'write') {
    callExpr = `[Console]::Out.Write([AgbCredMan]::WriteB64('${safeArgs[0] ?? ''}', '${safeArgs[1] ?? ''}', '${safeArgs[2] ?? ''}'))`;
  } else {
    callExpr = `[Console]::Out.Write([AgbCredMan]::DeleteTargetB64('${safeArgs[0] ?? ''}'))`;
  }
  const script = `
$ErrorActionPreference='Stop'
${loader}
${callExpr}
`.trim();
  const result = await runPowerShellScriptViaStdin(script, { timeoutMs });
  if (result.code !== 0) {
    throw new Win32HelperError('HELPER_ERROR', result.stderr.trim() || `credman exit ${result.code}`);
  }
  return result.stdout;
}

/** Windows Credential Manager backed adapter compatible with gravitybox's KeychainAdapter interface. */
export class WindowsCredentialAdapter implements KeychainAdapter {
  readonly payloadEncoding = 'raw' as const;
  private readonly invokeFn: CredManInvokeFn;

  constructor(options?: { invokeFn?: CredManInvokeFn }) {
    this.invokeFn = options?.invokeFn ?? defaultInvokeCredMan;
  }

  async readPassword(service: string, account: string): Promise<string | null> {
    const out = await this.invokeFn('read', [encodeCredManTargetB64(service, account)]);
    return parseCredManReadOutput(out);
  }

  async writePassword(service: string, account: string, password: string): Promise<void> {
    const rawBytes = Buffer.byteLength(password, 'utf8');
    if (rawBytes > WIN32_CRED_MAX_BLOB_BYTES) {
      throw new Win32HelperError(
        'PAYLOAD_TOO_LARGE',
        `credman write failed: credential blob ${rawBytes} bytes exceeds ${WIN32_CRED_MAX_BLOB_BYTES}-byte limit`,
      );
    }
    const out = (await this.invokeFn(
      'write',
      [encodeCredManTargetB64(service, account), encodeB64(account), encodeB64(password)],
      8_000,
    )).trim();
    if (out === 'OK') return;
    if (out.startsWith('ERR:')) {
      const win32Code = Number(out.slice(4));
      if (win32Code === 87) {
        throw new Win32HelperError('PAYLOAD_TOO_LARGE', `credman write rejected parameter/size (win32 ${win32Code})`);
      }
      throw new Win32HelperError('CRED_WRITE_FAILED', `credman write failed (win32 ${out.slice(4)})`);
    }
    throw new Win32HelperError('CRED_WRITE_FAILED', out || 'credman write failed');
  }

  async deletePasswordWithStatus(service: string, account: string): Promise<{ deleted: boolean }> {
    const out = (await this.invokeFn('delete', [encodeCredManTargetB64(service, account)])).trim();
    if (out === 'OK') return { deleted: true };
    if (out === 'NOT_FOUND') return { deleted: false };
    if (out.startsWith('ERR:')) {
      const win32Code = Number(out.slice(4));
      if (win32Code === CRED_ERROR_NOT_FOUND) return { deleted: false };
      throw new Win32HelperError('CRED_DELETE_FAILED', `credman delete failed (win32 ${out.slice(4)})`);
    }
    throw new Win32HelperError('CRED_DELETE_FAILED', out || 'credman delete failed');
  }

  async deletePassword(service: string, account: string): Promise<void> {
    // Throws on real Win32 failures (e.g. ERROR_ACCESS_DENIED); treats ERROR_NOT_FOUND as idempotent success.
    await this.deletePasswordWithStatus(service, account);
  }
}

/** One-off handshake probe used by doctor/verify: proves CredRead works without touching target data. */
export async function credentialManagerAvailable(): Promise<boolean> {
  const probeTarget = `antigravitybox-probe-${randomUUID()}`;
  try {
    await defaultInvokeCredMan('write', [encodeB64(probeTarget), encodeB64('probe'), encodeB64('ok')], 10_000);
    const out = await defaultInvokeCredMan('read', [encodeB64(probeTarget)]);
    return out.startsWith('OK');
  } catch {
    return false;
  } finally {
    await defaultInvokeCredMan('delete', [encodeB64(probeTarget)]).catch(() => undefined);
  }
}

export { requirePowerShell, Win32HelperError };
