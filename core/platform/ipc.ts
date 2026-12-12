// Ported from Enzoo404/gravitybox (MIT License) — https://github.com/Enzoo404/gravitybox
// Windows adaptation: AntigravityBox project（主架构采用 Electron IPC，此处保留协议工具供核心层与单测复用）。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join, posix, resolve, win32 } from 'node:path';
import { bt } from '../i18n.js';
import { atomicRenameWithRetry, isOwnedByCurrentUser, unlinkWithRetry } from './fs.js';
import { resolveWin32HelperPath, verifyPipeServer } from './win32-helper.js';

const NAMED_PIPE_RE = /^\\\\[.?]\\pipe\\/i;
const WINDOWS_RANDOM_PIPE_RE = /^\\\\\.\\pipe\\gravitybox-[0-9a-f]{16}-[0-9a-f]{16}$/i;
const AUTH_TOKEN_RE = /^[0-9a-f]{64}$/;

export const IPC_SESSION_FILENAME = 'ipc-session.json';

export interface WindowsIpcSession {
  schema: 1;
  pipeName: string;
  authToken: string;
  pid: number;
  createdAt: string;
}

export interface WindowsPipeServerIdentity {
  pipeName: string;
  serverPid: number;
  sameUserSid: boolean;
  exePath?: string;
}

export type WindowsPipeServerIdentityVerifier = (
  session: WindowsIpcSession,
) => Promise<WindowsPipeServerIdentity | null>;

export interface ClientIpcTarget {
  endpoint: string;
  authToken: string | null;
  session: WindowsIpcSession | null;
}

function normalizeWindowsStateDirForHash(stateDir: string): string {
  let resolved = process.platform === 'win32' ? resolve(stateDir) : win32.resolve(stateDir);
  if (/^\\\\\?\\UNC\\/i.test(resolved)) {
    resolved = '\\\\' + resolved.slice(8);
  } else if (/^\\\\\?\\/.test(resolved)) {
    resolved = resolved.slice(4);
  }
  if (/^[a-zA-Z]:$/.test(resolved)) {
    resolved += '\\';
  }
  return resolved.toLowerCase();
}

export function computeWindowsStateHash16(stateDir: string): string {
  return createHash('sha256')
    .update(normalizeWindowsStateDirForHash(stateDir), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function isNamedPipe(endpoint: string): boolean {
  return NAMED_PIPE_RE.test(endpoint);
}

export function isRandomWindowsPipeName(endpoint: string): boolean {
  return WINDOWS_RANDOM_PIPE_RE.test(endpoint);
}

export function isValidIpcAuthToken(token: unknown): token is string {
  return typeof token === 'string' && AUTH_TOKEN_RE.test(token);
}

export function ipcSessionPath(stateDir: string): string {
  return join(stateDir, IPC_SESSION_FILENAME);
}

export function createWindowsIpcSession(
  stateDir: string,
  pid: number = process.pid,
): WindowsIpcSession {
  const stateHash16 = computeWindowsStateHash16(stateDir);
  const random16 = randomBytes(8).toString('hex');
  const authToken = randomBytes(32).toString('hex');
  return {
    schema: 1,
    pipeName: `\\\\.\\pipe\\gravitybox-${stateHash16}-${random16}`,
    authToken,
    pid,
    createdAt: new Date().toISOString(),
  };
}

export async function writeIpcSession(
  stateDir: string,
  session: WindowsIpcSession,
): Promise<string> {
  const expectedPrefix = `\\\\.\\pipe\\gravitybox-${computeWindowsStateHash16(stateDir)}-`;
  if (
    !session ||
    session.schema !== 1 ||
    !isRandomWindowsPipeName(session.pipeName) ||
    !session.pipeName.toLowerCase().startsWith(expectedPrefix) ||
    !isValidIpcAuthToken(session.authToken) ||
    !Number.isInteger(session.pid) ||
    session.pid <= 0
  ) {
    throw new Error(bt('main.socket_mismatch'));
  }

  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const targetPath = ipcSessionPath(stateDir);
  try {
    const existing = await lstat(targetPath);
    if (!existing.isFile() || existing.isSymbolicLink() || !isOwnedByCurrentUser(existing)) {
      throw new Error(bt('files.refuse_non_user_file'));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  const payload = JSON.stringify(session, null, 2) + '\n';
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await atomicRenameWithRetry(tempPath, targetPath);
  } finally {
    await unlinkWithRetry(tempPath).catch(() => {});
  }
  return targetPath;
}

export async function readIpcSession(stateDir: string): Promise<WindowsIpcSession | null> {
  const targetPath = ipcSessionPath(stateDir);
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
    throw new Error(bt('main.socket_mismatch'));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(targetPath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const pipeName = typeof record.pipeName === 'string' ? record.pipeName.trim() : '';
  const authToken = record.authToken;
  const pid = record.pid;
  const createdAt = typeof record.createdAt === 'string' ? record.createdAt : '';

  if (record.schema !== 1) return null;
  if (!isRandomWindowsPipeName(pipeName)) return null;
  const expectedPrefix = `\\\\.\\pipe\\gravitybox-${computeWindowsStateHash16(stateDir)}-`;
  if (!pipeName.toLowerCase().startsWith(expectedPrefix)) return null;
  if (!isValidIpcAuthToken(authToken)) return null;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;

  return {
    schema: 1,
    pipeName,
    authToken,
    pid,
    createdAt,
  };
}

export async function cleanupIpcSession(stateDir: string, expectedPid?: number): Promise<void> {
  const targetPath = ipcSessionPath(stateDir);
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    return;
  }
  if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) return;

  if (expectedPid !== undefined) {
    try {
      const parsed = JSON.parse(await readFile(targetPath, 'utf8')) as { pid?: unknown };
      if (typeof parsed?.pid === 'number' && parsed.pid !== expectedPid) {
        return;
      }
    } catch {}
  }
  await unlinkWithRetry(targetPath).catch(() => {});
}

export function verifyIpcAuthToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function resolveIpcEndpoint(
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const digest = createHash('sha256')
      .update(normalizeWindowsStateDirForHash(stateDir), 'utf8')
      .digest('hex')
      .slice(0, 24);
    return `\\\\.\\pipe\\gravitybox-${digest}`;
  }
  return posix.join(stateDir, 'control.sock');
}

function probeIpcServerAlive(endpoint: string, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolveLive, reject) => {
    const client = createConnection(endpoint);
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    client.once('connect', () => {
      done(() => {
        client.destroy();
        resolveLive(true);
      });
    });
    client.once('error', (error: NodeJS.ErrnoException) => {
      done(() => {
        client.destroy();
        const code = error.code ?? '';
        if (code === 'ECONNREFUSED' || code === 'ENOENT') {
          resolveLive(false);
        } else if (isNamedPipe(endpoint) && (code === 'EBUSY' || code === 'EACCES' || code === 'EPIPE')) {
          reject(new Error(bt('main.socket_busy')));
        } else {
          reject(new Error(bt('main.socket_unconfirmed')));
        }
      });
    });
    client.setTimeout(timeoutMs, () => {
      done(() => {
        client.destroy();
        reject(new Error(bt('main.socket_busy')));
      });
    });
  });
}

export async function prepareWindowsIpcForListen(
  stateDir: string,
  options: { probeTimeoutMs?: number; pid?: number } = {},
): Promise<WindowsIpcSession> {
  const timeoutMs = options.probeTimeoutMs ?? 1500;
  const existing = await readIpcSession(stateDir);
  if (existing) {
    const live = await probeIpcServerAlive(existing.pipeName, timeoutMs);
    if (live) {
      throw new Error(bt('main.assistant_already_running'));
    }
    await cleanupIpcSession(stateDir, existing.pid);
  }
  return createWindowsIpcSession(stateDir, options.pid ?? process.pid);
}

export async function resolveClientIpcTarget(
  stateDir: string,
  options: {
    platform?: NodeJS.Platform;
    verifyServerIdentity?: WindowsPipeServerIdentityVerifier;
    helperPath?: string;
    resolveHelperPathImpl?: (overridePath?: string) => string | null;
    verifyPipeServerImpl?: typeof verifyPipeServer;
    deferPipeVerification?: boolean;
  } = {},
): Promise<ClientIpcTarget | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      endpoint: resolveIpcEndpoint(stateDir, platform),
      authToken: null,
      session: null,
    };
  }
  const session = await readIpcSession(stateDir);
  if (!session) return null;
  if (options.verifyServerIdentity) {
    const identity = await options.verifyServerIdentity(session);
    if (!identity || !identity.sameUserSid || identity.serverPid !== session.pid) {
      throw new Error(bt('main.socket_mismatch'));
    }
  } else if (
    !options.deferPipeVerification &&
    (process.platform === 'win32' || options.resolveHelperPathImpl || options.verifyPipeServerImpl)
  ) {
    const resolveHelper = options.resolveHelperPathImpl ?? resolveWin32HelperPath;
    const verifyPipe = options.verifyPipeServerImpl ?? verifyPipeServer;
    const helperPath = resolveHelper(options.helperPath);
    if (!helperPath) {
      throw new Error(bt('main.socket_mismatch'));
    }
    const verified = await verifyPipe(session.pipeName, {
      expectedPid: session.pid,
      expectedExe: 'node.exe',
      helperPath,
    });
    if (verified.reason === 'pipe_not_found') {
      return null;
    }
    if (!verified.verified || !verified.sameUserSid || verified.serverPid !== session.pid) {
      throw new Error(bt('main.socket_mismatch'));
    }
  }
  return {
    endpoint: session.pipeName,
    authToken: session.authToken,
    session,
  };
}

export async function prepareIpcEndpointForListen(
  endpoint: string,
  options: { probeTimeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.probeTimeoutMs ?? 1500;
  if (isNamedPipe(endpoint)) {
    const live = await probeIpcServerAlive(endpoint, timeoutMs);
    if (live) throw new Error(bt('main.assistant_already_running'));
    return;
  }

  try {
    const info = await lstat(endpoint);
    if (!info.isSocket() || !isOwnedByCurrentUser(info)) {
      throw new Error(bt('main.socket_mismatch'));
    }
    const live = await probeIpcServerAlive(endpoint, timeoutMs);
    if (live) throw new Error(bt('main.assistant_already_running'));
    const current = await lstat(endpoint);
    if (current.ino !== info.ino || current.dev !== info.dev) {
      throw new Error(bt('main.socket_changed'));
    }
    await unlink(endpoint);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function finalizeIpcEndpointAfterListen(endpoint: string): Promise<void> {
  if (isNamedPipe(endpoint)) return;
  await chmod(endpoint, 0o600);
}

export async function cleanupIpcEndpoint(endpoint: string): Promise<void> {
  if (isNamedPipe(endpoint)) return;
  await unlink(endpoint).catch(() => {});
}

export async function validateIpcEndpointForClient(endpoint: string): Promise<void> {
  if (isNamedPipe(endpoint)) return;
  const sockInfo = await lstat(endpoint).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') throw new Error(bt('main.assistant_not_running'));
    throw err;
  });
  if (!sockInfo.isSocket() || sockInfo.isSymbolicLink() || !isOwnedByCurrentUser(sockInfo)) {
    throw new Error(bt('main.socket_mismatch'));
  }
}
