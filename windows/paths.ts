/**
 * AntigravityBox — Windows path constants and shared platform helpers.
 * Single source of truth for our own data locations and the target app layout.
 */
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isPathUnder, pathsEqual } from '../core/platform/paths.js';
import { checkFileOwner as defaultCheckFileOwner } from '../core/platform/win32-helper.js';

export const APP_NAME = 'AntigravityBox';

/** Our own state dir: %APPDATA%\AntigravityBox (counterpart of ~/Library/Application Support/GravityBox). */
export function stateDir(): string {
  return process.env.ANTIGRAVITYBOX_STATE_DIR_OVERRIDE
    || process.env.AGRAVITYBOX_STATE_DIR_OVERRIDE /* 兼容历史拼写 */
    || join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), APP_NAME);
}

/** Our own cache dir: %LOCALAPPDATA%\AntigravityBox. */
export function cacheDir(): string {
  return process.env.ANTIGRAVITYBOX_CACHE_DIR_OVERRIDE
    || process.env.AGRAVITYBOX_CACHE_DIR_OVERRIDE /* 兼容历史拼写 */
    || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), APP_NAME);
}

/** Read-only conversation databases root (identical layout to macOS). */
export function defaultGeminiDir(): string {
  return process.env.ANTIGRAVITYBOX_GEMINI_DIR_OVERRIDE || join(homedir(), '.gemini');
}

/**
 * Windows replacement for the POSIX `uid` check used across gravitybox file handling:
 * on Windows we only require a regular, non-symlink file owned by whoever we run as
 * (NTFS ACLs under the user profile provide the isolation POSIX 0600 did).
 */
export function isRegularUserFile(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink();
}

export type ReparsePointChecker = (filePath: string) => Promise<{
  ownedByCurrentUser: boolean;
  isReparsePoint: boolean;
  reason?: string | null;
}>;

function isUncOrDevicePath(raw: string): boolean {
  return (
    raw.startsWith('\\\\') ||
    raw.startsWith('//') ||
    raw.startsWith('\\??\\') ||
    /^\/\/[?.]\//.test(raw)
  );
}

/**
 * 校验目标路径及其自 `rootDir` 起的全部祖先节点均无符号链接或 NTFS 重解析点，
 * 且真实路径严格受限于 `rootDir` 边界内，防止写盘或读取时通过联结/符号链接越界。
 */
export async function assertNoReparsePointChain(
  rootDir: string,
  targetPath: string,
  options: {
    requireRegularFile?: boolean;
    allowMissingLeaf?: boolean;
    allowRootItself?: boolean;
    checkFileOwner?: ReparsePointChecker;
  } = {},
): Promise<{ resolvedRoot: string; resolvedTarget: string; realTarget: string }> {
  if (typeof rootDir !== 'string' || !rootDir.trim() || typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('路径校验失败：路径不能为空');
  }
  const cleanRoot = rootDir.trim();
  const cleanTarget = targetPath.trim();
  if (/[\x00-\x1f\x7f]/.test(cleanRoot) || /[\x00-\x1f\x7f]/.test(cleanTarget)) {
    throw new Error('路径校验失败：路径包含控制字符');
  }
  if (isUncOrDevicePath(cleanRoot) || isUncOrDevicePath(cleanTarget) || !isAbsolute(cleanRoot) || !isAbsolute(cleanTarget)) {
    throw new Error('路径校验失败：仅允许本地绝对路径，拒绝 UNC 或设备路径');
  }

  const resolvedRoot = resolve(cleanRoot);
  const resolvedTarget = resolve(cleanTarget);
  const withinRoot = options.allowRootItself
    ? (pathsEqual(resolvedTarget, resolvedRoot) || isPathUnder(resolvedTarget, resolvedRoot))
    : isPathUnder(resolvedTarget, resolvedRoot);
  if (!withinRoot) {
    throw new Error('路径校验失败：目标路径超出受信任根目录范围');
  }

  const ownerCheck = options.checkFileOwner ?? (process.platform === 'win32' ? defaultCheckFileOwner : undefined);

  const rootStat = await lstat(resolvedRoot).catch((err) => {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootStat) {
    throw new Error('路径校验失败：受信任根目录不存在');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('路径校验失败：受信任根目录为符号链接或非目录');
  }
  if (ownerCheck) {
    const res = await ownerCheck(resolvedRoot).catch(() => null);
    if (res?.isReparsePoint) {
      throw new Error('路径校验失败：受信任根目录为 NTFS 重解析点，已拒绝操作');
    }
  }

  const relFromRoot = relative(resolvedRoot, resolvedTarget);
  const segments = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
  let cursor = resolvedRoot;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '.' || seg === '..') {
      throw new Error('路径校验失败：检测到非法相对路径段');
    }
    cursor = join(cursor, seg);
    const isLeaf = i === segments.length - 1;
    const st = await lstat(cursor).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) {
      if (isLeaf && options.allowMissingLeaf) {
        break;
      }
      throw new Error('路径校验失败：目标路径节点不存在');
    }
    if (st.isSymbolicLink()) {
      throw new Error('路径校验失败：检测到符号链接，已拒绝操作');
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error('路径校验失败：父路径节点非目录');
    }
    if (isLeaf && options.requireRegularFile && !isRegularUserFile(st)) {
      throw new Error('路径校验失败：目标不是常规用户文件');
    }
    if (ownerCheck) {
      const res = await ownerCheck(cursor).catch(() => null);
      if (res?.isReparsePoint) {
        throw new Error('路径校验失败：检测到 NTFS 重解析点，已拒绝操作');
      }
    }
  }

  const realRoot = await realpath(resolvedRoot);
  const existingTarget = await lstat(resolvedTarget).catch(() => null);
  let realTarget: string;
  if (existingTarget) {
    realTarget = await realpath(resolvedTarget);
  } else {
    const realParent = await realpath(dirname(resolvedTarget));
    realTarget = join(realParent, resolvedTarget.slice(dirname(resolvedTarget).length).replace(/^[\\/]+/, ''));
  }

  const realWithinRoot = options.allowRootItself
    ? (pathsEqual(realTarget, realRoot) || isPathUnder(realTarget, realRoot))
    : isPathUnder(realTarget, realRoot);
  if (!realWithinRoot) {
    throw new Error('路径校验失败：目标真实路径逃逸出受信任根目录');
  }

  return { resolvedRoot, resolvedTarget, realTarget };
}

/** Best-effort language tag for the active user culture on Windows. */
export async function systemLocale(): Promise<string | undefined> {
  const env = process.env;
  for (const candidate of [env.ANTIGRAVITYBOX_LOCALE_OVERRIDE, env.LC_ALL, env.LANG]) {
    if (candidate) return candidate.split('.')[0];
  }
  try {
    const { requirePowerShell } = await import('./shell.js');
    const out = (await requirePowerShell('(Get-Culture).Name', { timeoutMs: 4_000 })).trim();
    if (out) return out;
  } catch { /* fall through to Intl */ }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || undefined;
  } catch {
    return undefined;
  }
}
