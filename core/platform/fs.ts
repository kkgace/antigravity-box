// Ported from Enzoo404/gravitybox (MIT License) — https://github.com/Enzoo404/gravitybox
// Windows adaptation: AntigravityBox project.
import { constants, cpSync, lstatSync, renameSync, rmSync, type Stats } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { trashMove, type Win32HelperOptions } from './win32-helper.js';

const WINDOWS_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** 校验文件系统条目是否归当前用户所有（Windows 下不做 POSIX uid 比对，属主校验由 Win32 安全接口承担）。 */
export function isOwnedByCurrentUser(
  stat: Pick<Stats, 'uid'> | { uid?: number },
  platform: NodeJS.Platform = process.platform,
  currentUid: number | undefined = typeof process.getuid === 'function' ? process.getuid() : undefined,
): boolean {
  if (platform === 'win32') return true;
  if (currentUid === undefined) return false;
  return stat.uid === currentUid;
}

/** 只读非跟随打开标志。 */
export function safeOpenFlagsNoFollow(platform: NodeJS.Platform = process.platform): number {
  if (platform === 'win32') return constants.O_RDONLY;
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
}

export interface AtomicRenameRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  renameFn?: (src: string, dest: string) => void;
  cpFn?: typeof cpSync;
  rmFn?: (
    targetPath: string,
    options: { recursive: boolean; force: boolean; maxRetries?: number; retryDelay?: number },
  ) => void;
  allowCrossDevice?: boolean;
}

export interface UnlinkRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  unlinkFn?: (targetPath: string) => Promise<void>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 原子重命名覆盖目标路径，Windows 下针对杀毒软件/索引器短暂锁冲突自动指数退避重试。 */
export async function atomicRenameWithRetry(
  src: string,
  dest: string,
  options: AtomicRenameRetryOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const renameFn = options.renameFn ?? renameSync;
  const maxRetries = platform === 'win32' ? Math.max(0, Math.floor(options.maxRetries ?? 8)) : 0;
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? 20));

  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      renameFn(src, dest);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EXDEV' && options.allowCrossDevice) {
        const rmFn = options.rmFn ?? rmSync;
        const cpFn = options.cpFn ?? cpSync;
        const rmOpts =
          platform === 'win32'
            ? {
                recursive: true,
                force: true,
                maxRetries: Math.max(1, maxRetries),
                retryDelay: Math.max(20, baseDelayMs),
              }
            : { recursive: true, force: true };
        const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        const staging = `${dest}.exdev-${suffix}.tmp`;
        const sameVolumeOpts: AtomicRenameRetryOptions = {
          maxRetries,
          baseDelayMs,
          signal: options.signal,
          platform,
          allowCrossDevice: false,
        };
        try {
          for (let cpAttempt = 0; ; cpAttempt++) {
            options.signal?.throwIfAborted();
            try {
              cpFn(src, staging, { recursive: true, force: true, errorOnExist: true });
              break;
            } catch (cpErr) {
              const cpCode = (cpErr as NodeJS.ErrnoException | undefined)?.code;
              if (cpAttempt >= maxRetries || !cpCode || !WINDOWS_RETRYABLE_RENAME_CODES.has(cpCode)) {
                throw cpErr;
              }
              try { rmFn(staging, rmOpts); } catch {}
              const delayMs = Math.min(300, baseDelayMs * (2 ** cpAttempt)) + Math.floor(Math.random() * 15);
              await sleep(delayMs, options.signal);
            }
          }
          let destIsDir = false;
          try {
            destIsDir = lstatSync(dest).isDirectory();
          } catch {}
          if (destIsDir) {
            const backup = `${dest}.exdev-bak-${suffix}.tmp`;
            await atomicRenameWithRetry(dest, backup, sameVolumeOpts);
            try {
              await atomicRenameWithRetry(staging, dest, sameVolumeOpts);
            } catch (commitErr) {
              try {
                await atomicRenameWithRetry(backup, dest, sameVolumeOpts);
              } catch {}
              throw commitErr;
            }
            try { rmFn(backup, rmOpts); } catch {}
          } else {
            await atomicRenameWithRetry(staging, dest, sameVolumeOpts);
          }
        } catch (cpError) {
          try { rmFn(staging, rmOpts); } catch {}
          throw cpError;
        }
        const srcRmMaxRetries = platform === 'win32' ? Math.max(3, maxRetries) : 2;
        for (let rmAttempt = 0; ; rmAttempt++) {
          options.signal?.throwIfAborted();
          try {
            rmFn(src, rmOpts);
            return;
          } catch (rmError) {
            const rmCode = (rmError as NodeJS.ErrnoException | undefined)?.code;
            if (rmCode === 'ENOENT') return;
            const retryable =
              rmCode === 'EBUSY' ||
              rmCode === 'EAGAIN' ||
              rmCode === 'EPERM' ||
              (platform === 'win32' && rmCode === 'EACCES');
            if (rmAttempt >= srcRmMaxRetries || !retryable) {
              if (rmError && typeof rmError === 'object') {
                (rmError as { destCommitted?: boolean }).destCommitted = true;
              }
              throw rmError;
            }
            const delayMs = Math.min(300, baseDelayMs * (2 ** rmAttempt)) + Math.floor(Math.random() * 15);
            await sleep(delayMs, options.signal);
          }
        }
      }
      if (attempt >= maxRetries || !code || !WINDOWS_RETRYABLE_RENAME_CODES.has(code)) {
        throw error;
      }
      const delayMs = Math.min(300, baseDelayMs * (2 ** attempt)) + Math.floor(Math.random() * 15);
      await sleep(delayMs, options.signal);
    }
  }
}

/** 带短暂锁冲突重试的异步删文件函数。 */
export async function unlinkWithRetry(
  targetPath: string,
  options: UnlinkRetryOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const unlinkFn = options.unlinkFn ?? unlink;
  const maxRetries = platform === 'win32' ? Math.max(0, Math.floor(options.maxRetries ?? 6)) : 0;
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? 20));

  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      await unlinkFn(targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt > 0 && code === 'ENOENT') {
        return;
      }
      if (attempt >= maxRetries || !code || !WINDOWS_RETRYABLE_RENAME_CODES.has(code)) {
        throw error;
      }
      const delayMs = Math.min(300, baseDelayMs * (2 ** attempt)) + Math.floor(Math.random() * 15);
      await sleep(delayMs, options.signal);
    }
  }
}

/** 将文件/目录移动至操作系统回收站（Windows 走 Shell.Application 回收站投递）。 */
export async function moveToSystemTrash(
  paths: string[],
  options: Win32HelperOptions & { platform?: NodeJS.Platform } = {},
): Promise<{ moved: string[] }> {
  const platform = options.platform ?? process.platform;
  if (paths.length === 0) return { moved: [] };
  if (platform === 'win32') {
    return trashMove(paths, options);
  }
  throw new Error('moveToSystemTrash is only implemented on Windows');
}
