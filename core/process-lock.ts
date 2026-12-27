import { open, lstat, readFile, readdir, unlink, link, rename } from 'node:fs/promises';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { bt } from './i18n.js';
import {
  atomicRenameWithRetry,
  isOwnedByCurrentUser,
  isWindows,
  normalizePathForCompare,
  pathsEqual,
  queryProcessIdentity,
  unlinkWithRetry,
  type Win32ProcessIdentity,
} from './platform/index.js';

const context = new AsyncLocalStorage<Map<string, string>>();
const active = new Map<string, string>();
const WINDOWS_LOCK_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
export type ProcessLease = { release(): Promise<void>; releaseSync(): void };

export type ProcessLockPayload = {
  pid: number;
  nonce: string;
  execPath?: string;
  processStartTime?: number | null;
};

export type ProcessIdentityQueryFn = (pid: number) => Promise<Win32ProcessIdentity>;

let processIdentityQueryHook: ProcessIdentityQueryFn | null = null;
let cachedSelfIdentityPromise: Promise<{ execPath: string; processStartTime: number | null }> | null = null;

/** 仅用于测试注入覆盖 Windows 进程身份查询器。 */
export function setProcessIdentityQueryForTest(queryFn: ProcessIdentityQueryFn | null): void {
  processIdentityQueryHook = queryFn;
  cachedSelfIdentityPromise = null;
}

function getProcessIdentityQueryFn(): ProcessIdentityQueryFn | null {
  if (processIdentityQueryHook) return processIdentityQueryHook;
  if (isWindows()) return (pid: number) => queryProcessIdentity(pid);
  return null;
}

async function resolveSelfLockIdentity(): Promise<{ execPath: string; processStartTime: number | null }> {
  if (!cachedSelfIdentityPromise) {
    cachedSelfIdentityPromise = (async () => {
      const queryFn = getProcessIdentityQueryFn();
      if (!queryFn) {
        return { execPath: process.execPath, processStartTime: null };
      }
      try {
        const identity = await queryFn(process.pid);
        return {
          execPath: identity.exePath?.trim() || process.execPath,
          processStartTime:
            typeof identity.creationTime === 'number' && Number.isFinite(identity.creationTime)
              ? identity.creationTime
              : null,
        };
      } catch {
        return { execPath: process.execPath, processStartTime: null };
      }
    })();
  }
  return cachedSelfIdentityPromise;
}

async function buildLockPayloadJson(nonce: string): Promise<string> {
  const selfIdentity = await resolveSelfLockIdentity();
  const payload: ProcessLockPayload = {
    pid: process.pid,
    nonce,
    execPath: selfIdentity.execPath,
    processStartTime: selfIdentity.processStartTime,
  };
  return JSON.stringify(payload);
}

/** 校验持锁 PID 当前对应的运行进程是否与锁记录中的身份一致（防 Windows PID 复用死锁）。 */
export function isLockOwnerMismatch(
  lockMeta: { execPath?: string; processStartTime?: number | null },
  identity: Win32ProcessIdentity,
): boolean {
  if (!identity.alive || !identity.sameUser) return true;
  if (
    typeof lockMeta.processStartTime === 'number' &&
    Number.isFinite(lockMeta.processStartTime) &&
    typeof identity.creationTime === 'number' &&
    Number.isFinite(identity.creationTime) &&
    identity.creationTime !== lockMeta.processStartTime
  ) {
    return true;
  }
  if (
    typeof lockMeta.execPath === 'string' &&
    lockMeta.execPath.trim() &&
    typeof identity.exePath === 'string' &&
    identity.exePath.trim() &&
    !pathsEqual(identity.exePath, lockMeta.execPath, 'win32')
  ) {
    return true;
  }
  return false;
}

const IDENTITY_RECHECK_INTERVAL_MS = 500;

const statLockFile = (lockPath: string) => (isWindows() ? lstat(lockPath, { bigint: true }) : lstat(lockPath));

const ORPHAN_LOCK_CLEANUP_AGE_MS = 10 * 60_000;

/** Best-effort removal of stale `.orphan-*` and `.rel-*` lock remnants older than `maxAgeMs`. */
export async function cleanupStaleOrphanLocks(
  lockPath: string,
  maxAgeMs = ORPHAN_LOCK_CLEANUP_AGE_MS,
): Promise<number> {
  const dir = dirname(lockPath);
  const lockBase = basename(lockPath);
  const orphanPrefix = `${lockBase}.orphan-`;
  const relPrefix = `${lockBase}.rel-`;
  const now = Date.now();
  let removed = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.startsWith(orphanPrefix) && !name.startsWith(relPrefix)) continue;
    const candidate = resolve(dir, name);
    const info = await statLockFile(candidate).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser({ uid: Number(info.uid) })) {
      continue;
    }
    if (now - Number(info.mtimeMs) <= maxAgeMs) continue;
    try {
      if (isWindows()) {
        await unlinkWithRetry(candidate, { maxRetries: 2, baseDelayMs: 15 });
      } else {
        await unlink(candidate);
      }
      removed++;
    } catch {}
  }
  return removed;
}

const MAX_ENOENT_SPINS = 16;
const MAX_RECLAIM_RECURSION_DEPTH = 2;

/** Same-user exclusive lease. Only a provably dead owner may be reclaimed. */
export async function acquireProcessLease(path: string, timeoutMs = 15000, busyMessage = bt('lock.busy')): Promise<ProcessLease> {
  return acquireProcessLeaseInternal(path, timeoutMs, busyMessage, 0);
}

async function acquireProcessLeaseInternal(
  path: string,
  timeoutMs: number,
  busyMessage: string,
  reclaimDepth: number,
): Promise<ProcessLease> {
  const safeTimeoutMs = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0);
  const deadline = Date.now() + safeTimeoutMs, nonce = randomUUID();
  let enoentSpins = 0;
  let postReclaimCreateRetryUsed = false;
  let reclaimedLockRetryUsed = false;
  let lastVerifiedLiveHolder: { text: string; at: number } | null = null;
  const payloadJson = await buildLockPayloadJson(nonce);
  while (true) {
    try {
      if (isWindows()) {
        const file = await open(path, 'wx', 0o600);
        let committed = false;
        try {
          await file.writeFile(payloadJson);
          await file.sync();
          committed = true;
        } finally {
          await file.close().catch(() => {});
          if (!committed) await unlinkWithRetry(path).catch(() => {});
        }
      } else {
        const temporary=path+'.'+nonce+'.tmp',file=await open(temporary,'wx',0o600);
        try {await file.writeFile(payloadJson);await file.sync();await file.close();await link(temporary,path);}
        finally {await file.close().catch(()=>{});await unlink(temporary).catch(()=>{});}
      }
      const owns = (text: string) => { try { return JSON.parse(text).nonce === nonce; } catch { return false; } };
      void cleanupStaleOrphanLocks(path).catch(() => {});
      return {
        async release() {
          try {
            if (!owns(await readFile(path, 'utf8'))) return;
            if (isWindows()) {
              const releasedPath = `${path}.rel-${nonce}`;
              try {
                await atomicRenameWithRetry(path, releasedPath, { maxRetries: 3, baseDelayMs: 15 });
                await unlinkWithRetry(releasedPath).catch(() => {});
                return;
              } catch {
                await unlinkWithRetry(path);
                return;
              }
            }
            await unlink(path);
          } catch {}
        },
        releaseSync() {
          try {
            if (!owns(readFileSync(path, 'utf8'))) return;
            if (isWindows()) {
              const releasedPath = `${path}.rel-${nonce}`;
              try {
                renameSync(path, releasedPath);
                try { unlinkSync(releasedPath); } catch {}
                return;
              } catch {}
            }
            unlinkSync(path);
          } catch {}
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code !== 'EEXIST') {
        if (isWindows() && WINDOWS_LOCK_RETRY_CODES.has(code)) {
          if (Date.now() >= deadline) throw new Error(busyMessage);
          await delay(30);
          continue;
        }
        throw error;
      }
      const info = await statLockFile(path).catch(() => null);
      if (!info) {
        enoentSpins++;
        if (Date.now() < deadline) {
          if (enoentSpins > MAX_ENOENT_SPINS) await delay(10);
          continue;
        }
        if (enoentSpins <= 2) continue;
        throw new Error(busyMessage);
      }
      if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser({ uid: Number(info.uid) })) throw new Error(bt('lock.identity_mismatch'));
      const text = await readFile(path, 'utf8').catch(() => '');
      let pid = 0;
      let lockExecPath = '';
      let lockStartTime: number | null = null;
      try {
        const parsed = JSON.parse(text) as Partial<ProcessLockPayload>;
        if (typeof parsed?.pid === 'number') pid = parsed.pid;
        if (typeof parsed?.execPath === 'string' && parsed.execPath.trim()) {
          lockExecPath = parsed.execPath.trim();
        }
        if (typeof parsed?.processStartTime === 'number' && Number.isFinite(parsed.processStartTime)) {
          lockStartTime = parsed.processStartTime;
        }
      } catch {
        const legacyPid = Number(text.trim());
        if (Number.isSafeInteger(legacyPid) && legacyPid > 0) pid = legacyPid;
      }
      if ((!Number.isSafeInteger(pid)||pid<=0) && Date.now()-Number(info.mtimeMs)>15000) {
        if (isWindows()) {
          // Windows 下不使用 /usr/sbin/lsof：对超过宽限期且无有效 PID 的残损锁直接尝试原子移走；
          // 若仍有句柄占用，Windows 会以 EBUSY/EPERM 拒绝重命名，自然保护活跃锁。
          const check = await statLockFile(path).catch(() => null);
          if (check?.ino === info.ino && check.dev === info.dev && await readFile(path, 'utf8').catch(() => null) === text) {
            try {
              await atomicRenameWithRetry(path, path + '.orphan-' + Date.now() + '-' + nonce, { maxRetries: 1, baseDelayMs: 15 });
              if (Date.now() < deadline) continue;
              if (!postReclaimCreateRetryUsed) {
                postReclaimCreateRetryUsed = true;
                continue;
              }
            } catch {
              // 仍被占用或已被其它进程回收，按正常退避重试
            }
          }
        } else {
          // Legacy half-created locks cannot have an owner after their descriptor is closed.
          let closed=false;
          try {await promisify(execFile)('/usr/sbin/lsof',['-t','--',path],{timeout:1500});}
          catch(error) {closed=(error as any).code===1 && !(error as any).stdout && !(error as any).stderr;}
          const check=await statLockFile(path).catch(()=>null);
          if(closed&&check?.ino===info.ino&&check.dev===info.dev&&await readFile(path,'utf8').catch(()=>null)===text) {
            try {
              await rename(path,path+'.orphan-'+Date.now()+'-'+nonce);
              if (Date.now() < deadline) continue;
              if (!postReclaimCreateRetryUsed) {
                postReclaimCreateRetryUsed = true;
                continue;
              }
            } catch {}
          }
        }
      }
      let lastStaleReclaimError: NodeJS.ErrnoException | null = null;
      if (Number.isSafeInteger(pid) && pid > 0) {
        let dead = false;
        try { process.kill(pid, 0); } catch (failure) {
          const killCode = (failure as NodeJS.ErrnoException).code;
          dead = killCode === 'ESRCH';
        }
        if (!dead) {
          const queryFn = getProcessIdentityQueryFn();
          const hasRecordedIdentity = lockStartTime !== null || lockExecPath.length > 0;
          const nowMs = Date.now();
          const recentlyVerifiedSameHolder =
            lastVerifiedLiveHolder !== null &&
            lastVerifiedLiveHolder.text === text &&
            nowMs - lastVerifiedLiveHolder.at < IDENTITY_RECHECK_INTERVAL_MS;
          if (queryFn && hasRecordedIdentity && !recentlyVerifiedSameHolder) {
            try {
              const identity = await queryFn(pid);
              if (isLockOwnerMismatch({ execPath: lockExecPath, processStartTime: lockStartTime }, identity)) {
                dead = true;
                lastVerifiedLiveHolder = null;
              } else {
                lastVerifiedLiveHolder = { text, at: nowMs };
              }
            } catch {
              // 查询瞬时失败时保守视为持锁进程存活，避免误抢活跃锁
            }
          }
        }
        if (dead) {
          const reclaimPath = path + '.reclaim';
          let reclaim;
          let reclaimCommitted = false;
          try {
            reclaim = await open(reclaimPath, 'wx', 0o600);
            await reclaim.writeFile(payloadJson);
            await reclaim.sync();
            reclaimCommitted = true;
          } catch (failure) {
            if (reclaim) {
              await reclaim.close().catch(() => {});
              if (!reclaimCommitted) await unlinkWithRetry(reclaimPath).catch(() => {});
            }
            if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure;
            // Acquire/release the recovery lease through the same stale-owner protocol.
            if (reclaimDepth >= MAX_RECLAIM_RECURSION_DEPTH) {
              throw new Error(busyMessage);
            }
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              if (reclaimedLockRetryUsed) {
                throw new Error(busyMessage);
              }
              const cleanup = await acquireProcessLeaseInternal(reclaimPath, 0, busyMessage, reclaimDepth + 1);
              await cleanup.release();
              reclaimedLockRetryUsed = true;
              continue;
            }
            const cleanup = await acquireProcessLeaseInternal(reclaimPath, remainingMs, busyMessage, reclaimDepth + 1);
            await cleanup.release();
            if (Date.now() < deadline) continue;
            if (!reclaimedLockRetryUsed) {
              reclaimedLockRetryUsed = true;
              continue;
            }
          }
          if (reclaim) {
            let reclaimed = false;
            try {
              const check = await statLockFile(path).catch(() => null);
              if (!check) {
                reclaimed = true;
              } else if (check.ino === info.ino && check.dev === info.dev && await readFile(path, 'utf8').catch(() => '') === text) {
                try {
                  await unlinkWithRetry(path);
                  reclaimed = true;
                } catch (unlinkFailure) {
                  const err = unlinkFailure as NodeJS.ErrnoException;
                  if (err?.code === 'ENOENT') {
                    reclaimed = true;
                  } else {
                    lastStaleReclaimError = err;
                  }
                }
              }
            } finally {
              await reclaim.close().catch(() => {});
              await unlinkWithRetry(reclaimPath).catch(() => {});
            }
            if (reclaimed) {
              if (Date.now() < deadline) continue;
              if (!postReclaimCreateRetryUsed) {
                postReclaimCreateRetryUsed = true;
                continue;
              }
            }
          }
        }
      }
      if (Date.now() >= deadline) {
        if (lastStaleReclaimError) {
          throw new Error(`${busyMessage}: ${lastStaleReclaimError.code ?? lastStaleReclaimError.message}`);
        }
        throw new Error(busyMessage);
      }
      await delay(30);
    }
  }
}

export async function withProcessLease<T>(
  path: string,
  action: () => Promise<T>,
  options?: { timeoutMs?: number; busyMessage?: string }
): Promise<T> {
  const lockKey = normalizePathForCompare(resolve(path));
  const inherited = context.getStore()?.get(lockKey);
  if (inherited && active.get(lockKey) === inherited) return action();
  const lease = await acquireProcessLease(path, options?.timeoutMs, options?.busyMessage), id = randomUUID();
  active.set(lockKey, id);
  const next = new Map(context.getStore()); next.set(lockKey, id);
  try { return await context.run(next, action); }
  finally { active.delete(lockKey); await lease.release(); }
}
