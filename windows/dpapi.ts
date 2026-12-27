/**
 * AntigravityBox — Windows DPAPI envelope encryption & NTFS current-user ACL helpers.
 * Protects at-rest OAuth rollback journals and sensitive directories on Windows where
 * Node.js POSIX `0o600`/`0o700` mode bits are ignored by NTFS.
 */
import { resolve } from 'node:path';
import {
  applyWin32CurrentUserOnlyAcl,
  protectWin32Dpapi,
  unprotectWin32Dpapi,
} from './peb-env.js';

export const DPAPI_ENVELOPE_PREFIX = 'agbox-dpapi-v1:';

const hardenedDirCache = new Set<string>();

export interface CredentialProtector {
  protect(plainText: string): Promise<string>;
  unprotect(envelope: string): Promise<string>;
  hardenPath?(targetPath: string): Promise<void>;
}

export function isDpapiEnvelope(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(DPAPI_ENVELOPE_PREFIX) && value.length > DPAPI_ENVELOPE_PREFIX.length;
}

export async function protectStringDpapi(plainText: string): Promise<string> {
  const cipherB64 = await protectWin32Dpapi(plainText);
  return `${DPAPI_ENVELOPE_PREFIX}${cipherB64}`;
}

export async function unprotectStringDpapi(envelope: string): Promise<string> {
  if (!isDpapiEnvelope(envelope)) {
    throw new Error('Invalid DPAPI envelope format');
  }
  return unprotectWin32Dpapi(envelope.slice(DPAPI_ENVELOPE_PREFIX.length));
}

/** Apply current-user-only NTFS DACL to a file or directory (cached for directories per process). */
export async function applyCurrentUserOnlyAcl(targetPath: string, options?: { cacheDir?: boolean }): Promise<void> {
  if (process.platform !== 'win32') return;
  const resolved = resolve(targetPath);
  const key = resolved.toLowerCase();
  if (options?.cacheDir && hardenedDirCache.has(key)) return;
  await applyWin32CurrentUserOnlyAcl(resolved);
  if (options?.cacheDir) hardenedDirCache.add(key);
}

/** Best-effort directory ACL hardening (caches successes so repeated writes have zero overhead). */
export async function ensurePrivateDirAcl(dirPath: string): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    await applyCurrentUserOnlyAcl(dirPath, { cacheDir: true });
  } catch {
    /* Non-NTFS volumes or restricted environments fall back gracefully */
  }
}

export const defaultWindowsCredentialProtector: CredentialProtector = {
  protect: protectStringDpapi,
  unprotect: unprotectStringDpapi,
  hardenPath: (p: string) => applyCurrentUserOnlyAcl(p),
};
