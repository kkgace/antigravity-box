/**
 * AntigravityBox — Electron 主进程安全边界辅助函数（纯 Node，无顶层 electron 依赖便于单测）。
 * 提供：
 * 1. C-01 `agbox:revealPath` 严格本地路径白名单、可执行/脚本后缀黑名单、UNC/设备路径与符号链接拦截；
 * 2. IPC 来源帧（senderFrame.url）必须位于本应用 renderer 目录的校验。
 */
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathUnder, pathsEqual } from '../core/platform/paths.js';

export const WINDOWS_PATH_RE = /[A-Za-z]:\\(?:[^\\\s'"]+\\)*[^\\\s'"]+/g;
export const MAX_EXPORT_CONTENT_BYTES = 20 * 1024 * 1024;

/** 脱敏错误消息中的 Windows 绝对路径（正确排除反斜杠与空白字符，避免在 Users 中的字母 s 处截断）。 */
export function redactWindowsPaths(message: string, replacement = '[路径]'): string {
  return String(message ?? '').replace(WINDOWS_PATH_RE, replacement);
}

export const BLOCKED_REVEAL_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msc',
  '.msi', '.msp', '.scr', '.hta', '.cpl', '.lnk', '.url',
  '.pif', '.reg', '.inf', '.dll', '.ocx', '.sys', '.jar',
  '.py', '.sh', '.appref-ms', '.gadget', '.vb', '.ws',
]);

export type RevealPathValidationResult =
  | { ok: true; realPath: string; isDirectory: boolean }
  | { ok: false; error: string };

function isUncOrDevicePath(raw: string): boolean {
  return (
    raw.startsWith('\\\\') ||
    raw.startsWith('//') ||
    raw.startsWith('\\??\\') ||
    /^\/\/[?.]\//.test(raw)
  );
}

async function hasSymlinkBetween(rootDir: string, targetPath: string): Promise<boolean> {
  let cur = resolve(targetPath);
  const stop = resolve(rootDir);
  for (let depth = 0; depth < 64; depth++) {
    const st = await lstat(cur).catch(() => null);
    if (!st || st.isSymbolicLink()) return true;
    if (pathsEqual(cur, stop)) return false;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return true;
}

/**
 * 校验 `agbox:revealPath` 目标路径：
 * - 拒绝非字符串、空字符串、控制字符、相对路径、UNC/设备路径；
 * - 拒绝可执行文件、脚本与快捷方式扩展名；
 * - 拒绝符号链接/重解析点（含目标与祖先链）；
 * - 强制路径（逻辑路径与 realpath 规范化路径）均位于受信任目录根白名单内。
 */
export async function validateRevealPath(
  rawPath: unknown,
  allowedRoots: readonly string[],
): Promise<RevealPathValidationResult> {
  if (typeof rawPath !== 'string') {
    return { ok: false, error: '路径参数无效' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: '路径包含非法字符' };
  }
  if (isUncOrDevicePath(trimmed)) {
    return { ok: false, error: '拒绝打开 UNC 网络路径或设备路径' };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, error: '仅允许绝对本地路径' };
  }

  const resolved = resolve(trimmed);
  if (isUncOrDevicePath(resolved)) {
    return { ok: false, error: '拒绝打开 UNC 网络路径或设备路径' };
  }

  const ext = extname(resolved).toLowerCase();
  if (ext && BLOCKED_REVEAL_EXTENSIONS.has(ext)) {
    return { ok: false, error: `拒绝打开可执行或脚本文件（${ext}）` };
  }

  const validRoots: Array<{ resolved: string; real: string }> = [];
  for (const r of allowedRoots) {
    if (typeof r !== 'string' || !r.trim() || isUncOrDevicePath(r.trim()) || !isAbsolute(r.trim())) continue;
    const rResolved = resolve(r.trim());
    const rReal = await realpath(rResolved).catch(() => rResolved);
    validRoots.push({ resolved: rResolved, real: rReal });
  }
  if (validRoots.length === 0) {
    return { ok: false, error: '未配置受信任目录边界' };
  }

  const matchedLogicalRoot = validRoots.find(
    (r) => pathsEqual(resolved, r.resolved) || isPathUnder(resolved, r.resolved),
  );
  if (!matchedLogicalRoot) {
    return { ok: false, error: '目标路径超出受信任目录范围' };
  }

  const st = await lstat(resolved).catch(() => null);
  if (!st) {
    return { ok: false, error: '目标路径不存在' };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, error: '拒绝打开符号链接或重解析点' };
  }
  if (!st.isDirectory() && !st.isFile()) {
    return { ok: false, error: '仅允许定位常规文件或目录' };
  }

  // Check ancestor chain from resolved up to matchedLogicalRoot for symlinks/reparse points.
  if (await hasSymlinkBetween(matchedLogicalRoot.resolved, resolved)) {
    return { ok: false, error: '路径链包含符号链接或不可访问节点' };
  }

  const realTarget = await realpath(resolved).catch(() => null);
  if (!realTarget || isUncOrDevicePath(realTarget)) {
    return { ok: false, error: '无法解析目标真实路径' };
  }
  const realExt = extname(realTarget).toLowerCase();
  if (realExt && BLOCKED_REVEAL_EXTENSIONS.has(realExt)) {
    return { ok: false, error: `拒绝打开可执行或脚本文件（${realExt}）` };
  }

  const matchedRealRoot = validRoots.find(
    (r) => pathsEqual(realTarget, r.real) || isPathUnder(realTarget, r.real),
  );
  if (!matchedRealRoot) {
    return { ok: false, error: '目标真实路径逃逸出受信任目录范围' };
  }

  // Guard against root drive reveals like `C:\` even if misconfigured.
  const parsed = parse(realTarget);
  if (pathsEqual(realTarget, parsed.root)) {
    return { ok: false, error: '拒绝直接定位磁盘根目录' };
  }

  return { ok: true, realPath: realTarget, isDirectory: st.isDirectory() };
}

/** 校验 Electron IPC 调用来源帧是否位于本应用本地 renderer 目录下。 */
export function isTrustedRendererUrl(frameUrl: string | undefined, rendererRoot: string): boolean {
  if (typeof frameUrl !== 'string' || !frameUrl.trim()) return false;
  try {
    const parsed = new URL(frameUrl);
    if (parsed.protocol !== 'file:') return false;
    // Strip query/hash before converting to local filesystem path (e.g. splash.html?replay=1#dark-zh).
    parsed.search = '';
    parsed.hash = '';
    const localPath = resolve(fileURLToPath(parsed));
    const rootResolved = resolve(rendererRoot);
    return isPathUnder(localPath, rootResolved);
  } catch {
    return false;
  }
}

/** 强制校验 Electron IPC 事件来源帧必须来自受信任的本地 renderer 目录，否则抛错拒绝。 */
export function assertTrustedSender(
  event: { senderFrame?: { url?: string } | null } | null | undefined,
  rendererRoot: string,
): void {
  if (!isTrustedRendererUrl(event?.senderFrame?.url, rendererRoot)) {
    throw new Error('未受信任的调用来源');
  }
}

/** 严格校验外部链接：仅允许无用户名/密码且具合法主机的 https:// URL。 */
export function validateExternalHttpsUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** 校验并清洗 `agbox:exportJson` 载荷：对默认文件名执行 basename() 防路径穿越，并限制内容体积上限。 */
export function sanitizeExportPayload(
  defaultName: unknown,
  content: unknown,
  maxBytes = MAX_EXPORT_CONTENT_BYTES,
): { ok: true; fileName: string; content: string } | { ok: false; error: string } {
  if (typeof defaultName !== 'string' || typeof content !== 'string') {
    return { ok: false, error: 'invalid export payload' };
  }
  const byteLength = Buffer.byteLength(content, 'utf8');
  if (byteLength > maxBytes) {
    return { ok: false, error: `导出内容超过体积上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）` };
  }
  const rawBase = basename(defaultName.replace(/\\/g, '/').trim());
  const cleaned = rawBase.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_').replace(/^\.+/, '');
  const fileName = !cleaned || cleaned === '.' || cleaned === '..' ? 'export.json' : cleaned.slice(0, 180);
  return { ok: true, fileName, content };
}
