/**
 * AntigravityBox — 自动更新核心引擎（纯 Node，无顶层 electron 依赖便于单测）。
 * 安全基线（C-02）：
 * 1. 更新源仓库强制白名单锁定为官方仓库 `kkgace/antigravity-box`；
 * 2. 严格校验 Release 资产名（仅允许 `AntigravityBox-Setup-[0-9A-Za-z._-]+-x64.exe` 且无路径分隔符/`..`）；
 * 3. 下载强制 `redirect: 'manual'`，逐跳校验 HTTPS 与 GitHub 官方下载域，并实施严格体积上限；
 * 4. 写入用户私有状态目录 `stateDir/updates/<uuid>`（加 NTFS 当前用户 ACL），绝不落盘共享 `%TEMP%` 固定路径；
 * 5. 下载后与安装 `spawn` 前双重核验 SHA-256 及 Windows Authenticode 签名完整性（防 TOCTOU 与签名篡改；未签名官方包经仓库白名单与双重 SHA-256 后放行并记录日志）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { lstat, readFile, rm } from 'node:fs/promises';
import { basename, join, resolve, win32 as win32Path } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { resolveOutboundFetch } from '../core/proxy.js';
import {
  formatReleaseNoteLines,
  isSafeWindowsInstallerAssetName,
  WINDOWS_INSTALLER_ASSET_RE,
  type ReleaseNoteLine,
} from '../core/release-update-checker.js';
import { OWN_REPO_SLUG } from '../core/repo-config.js';
import { isPathUnder } from '../core/platform/paths.js';
import { stateDir } from '../windows/paths.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  checkWin32FileOwner,
  verifyWin32Authenticode,
  type AuthenticodeVerifyResult,
} from '../windows/peb-env.js';

export { formatReleaseNoteLines, type ReleaseNoteLine };

const GITHUB_API = 'https://api.github.com/repos';
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_RELEASE_JSON_BYTES = 1 * 1024 * 1024;
export const MAX_SHA256_BYTES = 64 * 1024;
export const MAX_INSTALLER_BYTES = 300 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;

export const ALLOWED_UPDATE_REPOS: ReadonlySet<string> = new Set([
  OWN_REPO_SLUG.toLowerCase(),
]);

const ALLOWED_API_HOSTS = new Set(['api.github.com']);
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
]);

export const SAFE_INSTALLER_ASSET_RE = WINDOWS_INSTALLER_ASSET_RE;

export interface UpdateCheckResult {
  status: 'up-to-date' | 'available' | 'no-repo' | 'no-asset' | 'error';
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  publishedAt?: string;
  assetName?: string;
  notes?: string;
  noteLines?: ReleaseNoteLine[];
}

export interface DownloadedUpdate {
  ok: boolean;
  installerPath?: string;
  sha256?: string;
  error?: string;
}

export interface UpdateRuntimeDeps {
  fetchImpl?: typeof globalThis.fetch;
  currentVersion?: string;
  updatesRootDir?: string;
  verifySignature?: (filePath: string) => Promise<AuthenticodeVerifyResult>;
  verifyFileOwner?: (filePath: string) => Promise<{ ownedByCurrentUser: boolean; isReparsePoint: boolean }>;
  requireAuthenticode?: boolean;
  maxInstallerBytes?: number;
  spawnImpl?: (command: string, args: string[]) => void;
  quitApp?: () => void;
  warn?: (message: string) => void;
  now?: () => number;
}

/** 校验更新源仓库是否属于官方白名单（默认仅允许 `kkgace/antigravity-box`）。 */
export function resolveAllowedUpdateRepo(repo: unknown): string | null {
  const trimmed = String(repo ?? '').trim();
  if (!trimmed || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return null;
  if (!ALLOWED_UPDATE_REPOS.has(trimmed.toLowerCase())) return null;
  return OWN_REPO_SLUG;
}

/** 严格校验 Windows 安装包资产名，统一复用 release-update-checker 规则并阻断路径分隔符与 `..` 穿越。 */
export function isSafeInstallerAssetName(name: unknown): name is string {
  if (!isSafeWindowsInstallerAssetName(name)) return false;
  return basename(name) === name && win32Path.basename(name) === name;
}

/** 校验 URL 是否为合法 HTTPS 且属于允许的 GitHub 域名白名单。 */
export function validateGitHubHttpsUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('更新地址格式无效');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`拒绝非 HTTPS 更新地址（${parsed.protocol}）`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('拒绝携带凭据的更新地址');
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new Error(`拒绝非官方 GitHub 域名（${host}）`);
  }
  return parsed;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function compareVersions(a: string, b: string): number {
  const pa = String(a).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function fetchValidatedResponse(
  initialUrl: string,
  allowedHosts: ReadonlySet<string>,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetcher: typeof globalThis.fetch,
): Promise<Response> {
  let currentUrl = validateGitHubHttpsUrl(initialUrl, allowedHosts);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetcher(currentUrl.href, {
      headers,
      signal,
      redirect: 'manual',
    });
    if (isRedirectStatus(res.status)) {
      const location = res.headers.get('location');
      void res.body?.cancel?.().catch(() => {});
      if (!location) throw new Error('重定向缺少目标地址');
      if (hop === MAX_REDIRECT_HOPS) throw new Error('更新下载重定向次数过多');
      const nextUrl = new URL(location, currentUrl);
      currentUrl = validateGitHubHttpsUrl(nextUrl.href, allowedHosts);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }
  throw new Error('更新请求未能完成');
}

async function fetchReleaseJson(url: string, fetcher: typeof globalThis.fetch): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 15_000);
  try {
    const res = await fetchValidatedResponse(
      url,
      ALLOWED_API_HOSTS,
      { 'User-Agent': 'AntigravityBox-Update', Accept: 'application/vnd.github+json' },
      controller.signal,
      fetcher,
    );
    const contentLength = Number(res.headers.get('content-length') ?? NaN);
    if (Number.isFinite(contentLength) && contentLength > MAX_RELEASE_JSON_BYTES) {
      void res.body?.cancel?.().catch(() => {});
      throw new Error('Release 元数据体积超限');
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RELEASE_JSON_BYTES) {
      throw new Error('Release 元数据体积超限');
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

async function downloadTo(
  url: string,
  dest: string,
  maxBytes: number,
  fetcher: typeof globalThis.fetch,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), UPDATE_DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetchValidatedResponse(
      url,
      ALLOWED_DOWNLOAD_HOSTS,
      { 'User-Agent': 'AntigravityBox-Update' },
      controller.signal,
      fetcher,
    );
    const declaredLength = Number(res.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      void res.body?.cancel?.().catch(() => {});
      throw new Error(`下载文件体积超限（>${Math.round(maxBytes / (1024 * 1024))}MB）`);
    }
    if (!res.body) throw new Error('下载响应体为空');

    let received = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.byteLength;
        if (received > maxBytes) {
          callback(new Error(`下载文件体积超限（>${maxBytes} 字节）`));
          return;
        }
        callback(null, chunk);
      },
    });

    const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
    await pipeline(nodeStream, limiter, createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
  } catch (error) {
    await rm(dest, { force: true }).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function sha256OfFile(filePath: string): Promise<string> {
  return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

function parseExpectedDigest(text: string): string | null {
  const match = String(text).match(/\b([a-fA-F0-9]{64})\b/);
  return match ? match[1]!.toLowerCase() : null;
}

interface PendingUpdateState {
  installerPath: string;
  expectedSha256: string;
  assetName: string;
  dir: string;
}

const MAX_CHECK_CACHE_ENTRIES = 16;
const lastCheckCache = new Map<string, { at: number; repo: string; currentVersion: string; result: UpdateCheckResult }>();
let pendingUpdate: PendingUpdateState | null = null;

export function buildUpdateCheckCacheKey(repo: string, currentVersion: string): string {
  return `${String(repo ?? '').trim().toLowerCase()}::${String(currentVersion ?? '').trim()}`;
}

export function resetUpdateStateForTest(): void {
  lastCheckCache.clear();
  pendingUpdate = null;
}

export function getPendingUpdateForTest(): PendingUpdateState | null {
  return pendingUpdate ? { ...pendingUpdate } : null;
}

async function verifyInstallerAuthenticode(
  installerPath: string,
  deps?: UpdateRuntimeDeps,
): Promise<{ ok: boolean; unsignedAllowed?: boolean; error?: string }> {
  const shouldVerify = deps?.requireAuthenticode ?? (process.platform === 'win32');
  if (!shouldVerify) return { ok: true };
  const verifier = deps?.verifySignature ?? verifyWin32Authenticode;
  const sig = await verifier(installerPath);
  if (sig.valid) {
    return { ok: true };
  }
  // C-02: 当前官方 Release 暂无商业代码签名证书；未签名安装包（NotSigned 且无内嵌证书）
  // 在通过官方仓库白名单与双重严格 SHA-256 校验后允许安装并记录日志；
  // 若安装包带有签名但校验失败/被篡改/吊销/不可信（非 NotSigned），必须立即阻断并清理。
  if (sig.status === 'NotSigned' && !sig.thumbprint) {
    const warn = deps?.warn ?? ((msg: string) => console.warn(msg));
    warn(`[update] 安装包无 Windows Authenticode 数字签名（NotSigned），已通过官方仓库白名单与 SHA-256 校验，继续放行：${basename(installerPath)}`);
    return { ok: true, unsignedAllowed: true };
  }
  return {
    ok: false,
    error: `安装包 Windows Authenticode 数字签名校验失败（状态：${sig.status}），文件可能已被篡改或证书无效，已阻断安装并清理。`,
  };
}

export async function checkForUpdateCore(
  repo: string,
  currentVersion: string,
  force = false,
  deps?: UpdateRuntimeDeps,
): Promise<UpdateCheckResult> {
  const current = String(currentVersion ?? '').trim();
  const allowedRepo = resolveAllowedUpdateRepo(repo);
  if (!allowedRepo) {
    return {
      status: 'no-repo',
      currentVersion: current,
      notes: `更新源不在官方白名单内，仅允许官方仓库 ${OWN_REPO_SLUG}。`,
    };
  }
  const nowMs = deps?.now ? deps.now() : Date.now();
  const cacheKey = buildUpdateCheckCacheKey(allowedRepo, current);
  const cached = lastCheckCache.get(cacheKey);
  if (
    !force &&
    cached &&
    cached.repo === allowedRepo &&
    cached.currentVersion === current &&
    nowMs - cached.at < 10 * 60 * 1000
  ) {
    return cached.result;
  }
  const fetcher = deps?.fetchImpl ?? resolveOutboundFetch();
  try {
    const release = await fetchReleaseJson(`${GITHUB_API}/${allowedRepo}/releases/latest`, fetcher);
    const latestVersion = String(release?.tag_name ?? '').trim();
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const asset = assets.find((a: any) => isSafeInstallerAssetName(a?.name));
    const shaAsset = asset
      ? assets.find((a: any) => typeof a?.name === 'string' && a.name === `${asset.name}.sha256`)
      : undefined;
    const noteLines = typeof release?.body === 'string' && release.body.trim()
      ? formatReleaseNoteLines(release.body, latestVersion ? `发现新版本 ${latestVersion}` : '检查完成', 'zh-Hans')
      : undefined;
    const result: UpdateCheckResult = {
      status: latestVersion && asset && compareVersions(current || '0.0.0', latestVersion) < 0 ? 'available' : 'up-to-date',
      currentVersion: current,
      latestVersion,
      releaseUrl: release?.html_url,
      publishedAt: release?.published_at,
      assetName: asset?.name,
      noteLines,
    };
    if (latestVersion && !asset) {
      result.status = 'no-asset';
      result.notes = '最新 Release 中没有找到合规的 Windows 安装包（AntigravityBox-Setup-*-x64.exe）。';
    } else if (result.status === 'available') {
      const summaryLine = noteLines?.[0]?.text ? `：${noteLines[0].text}` : '';
      result.notes = asset && shaAsset
        ? `发现新版本 ${latestVersion}，可在本页下载并校验后安装${summaryLine}`
        : `发现新版本 ${latestVersion}，请前往 Release 页面手动下载${summaryLine}`;
    }
    if (lastCheckCache.size >= MAX_CHECK_CACHE_ENTRIES && !lastCheckCache.has(cacheKey)) {
      const oldestKey = lastCheckCache.keys().next().value;
      if (oldestKey !== undefined) lastCheckCache.delete(oldestKey);
    }
    lastCheckCache.set(cacheKey, { at: nowMs, repo: allowedRepo, currentVersion: current, result });
    return result;
  } catch (error) {
    return {
      status: 'error',
      currentVersion: current,
      notes: `检查更新失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 下载安装包和 .sha256 校验文件，核对 SHA-256 与 Windows Authenticode 签名，保存至私有随机子目录等待安装。 */
export async function downloadAndVerifyUpdateCore(
  repo: string,
  deps: UpdateRuntimeDeps = {},
): Promise<DownloadedUpdate> {
  const allowedRepo = resolveAllowedUpdateRepo(repo);
  if (!allowedRepo) {
    return { ok: false, error: `更新源不在官方白名单内，仅允许官方仓库 ${OWN_REPO_SLUG}。` };
  }
  const currentVersion = deps.currentVersion ?? '0.0.0';
  const fetcher = deps.fetchImpl ?? resolveOutboundFetch();
  const maxInstallerBytes = deps.maxInstallerBytes ?? MAX_INSTALLER_BYTES;

  let dir = '';
  try {
    const check = await checkForUpdateCore(allowedRepo, currentVersion, true, deps);
    if (check.status !== 'available' || !check.assetName) {
      return { ok: false, error: check.notes ?? '当前已是最新版本' };
    }
    const baseName = check.assetName;
    if (!isSafeInstallerAssetName(baseName)) {
      return { ok: false, error: '拒绝非法安装包文件名' };
    }

    const release = await fetchReleaseJson(`${GITHUB_API}/${allowedRepo}/releases/latest`, fetcher);
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const asset = assets.find((a: any) => a?.name === baseName);
    const shaAsset = assets.find((a: any) => a?.name === `${baseName}.sha256`);
    if (typeof asset?.browser_download_url !== 'string' || !asset.browser_download_url) {
      return { ok: false, error: '未找到安装包下载地址' };
    }
    if (typeof shaAsset?.browser_download_url !== 'string' || !shaAsset.browser_download_url) {
      return { ok: false, error: '未找到 SHA-256 校验文件（拒绝安装未校验的更新）' };
    }

    const updatesRoot = resolve(deps.updatesRootDir ?? join(stateDir(), 'updates'));
    mkdirSync(updatesRoot, { recursive: true, mode: 0o700 });
    await ensurePrivateDirAcl(updatesRoot);

    dir = join(updatesRoot, randomUUID());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await ensurePrivateDirAcl(dir);

    const installerPath = resolve(join(dir, baseName));
    const shaPath = resolve(join(dir, `${baseName}.sha256`));
    if (!isPathUnder(installerPath, dir) || !isPathUnder(shaPath, dir)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: '安装包目标路径校验失败' };
    }

    await downloadTo(asset.browser_download_url, installerPath, maxInstallerBytes, fetcher);
    await downloadTo(shaAsset.browser_download_url, shaPath, MAX_SHA256_BYTES, fetcher);

    const expected = parseExpectedDigest(await readFile(shaPath, 'utf8'));
    const actual = (await sha256OfFile(installerPath)).toLowerCase();
    if (!expected || expected !== actual) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: 'SHA-256 校验失败 — 安装包与校验文件不匹配，已丢弃下载内容。' };
    }

    const sigCheck = await verifyInstallerAuthenticode(installerPath, deps);
    if (!sigCheck.ok) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: sigCheck.error };
    }

    const prevDir = pendingUpdate?.dir;
    pendingUpdate = {
      installerPath,
      expectedSha256: actual,
      assetName: baseName,
      dir,
    };
    if (prevDir && prevDir !== dir) {
      await rm(prevDir, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true, installerPath, sha256: actual };
  } catch (error) {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: false, error: `下载更新失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 安装执行前复核文件身份、SHA-256 摘要与 Windows Authenticode 签名（阻断 TOCTOU），随后以分离进程启动安装程序。 */
export async function installPendingUpdateCore(
  deps: UpdateRuntimeDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  const current = pendingUpdate;
  if (!current || !existsSync(current.installerPath)) {
    return { ok: false, error: '没有已校验待安装的更新，请先检查并下载更新。' };
  }

  const abortPending = async (errorMsg: string) => {
    pendingUpdate = null;
    await rm(current.dir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: errorMsg };
  };

  try {
    if (!isSafeInstallerAssetName(current.assetName) || !isPathUnder(current.installerPath, current.dir)) {
      return await abortPending('待安装文件路径异常，已中止安装并清理。');
    }

    const st = await lstat(current.installerPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return await abortPending('待安装文件不是常规文件或包含符号链接，已中止安装。');
    }

    if (deps.verifyFileOwner) {
      const ownerRes = await deps.verifyFileOwner(current.installerPath);
      if (!ownerRes.ownedByCurrentUser || ownerRes.isReparsePoint) {
        return await abortPending('待安装文件属主校验失败，已中止安装。');
      }
    } else if (process.platform === 'win32' && !deps.verifySignature) {
      const ownerRes = await checkWin32FileOwner(current.installerPath);
      if (!ownerRes.ownedByCurrentUser || ownerRes.isReparsePoint) {
        return await abortPending('待安装文件属主校验失败或为重解析点，已中止安装。');
      }
    }

    const actualSha = (await sha256OfFile(current.installerPath)).toLowerCase();
    if (actualSha !== current.expectedSha256) {
      return await abortPending('安装前复核 SHA-256 失败：安装包已被篡改或损坏，已中止安装并清理。');
    }

    const sigCheck = await verifyInstallerAuthenticode(current.installerPath, deps);
    if (!sigCheck.ok) {
      return await abortPending(sigCheck.error ?? '安装前数字签名校验失败，已中止安装。');
    }

    pendingUpdate = null;
    if (deps.spawnImpl) {
      deps.spawnImpl(current.installerPath, ['/SILENT']);
    } else {
      const child = spawn(current.installerPath, ['/SILENT'], { detached: true, stdio: 'ignore' });
      child.unref();
    }
    if (deps.quitApp) {
      deps.quitApp();
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `无法启动安装程序：${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function autoCheckIfDueCore(
  repo: string,
  currentVersion: string,
  enabled: boolean,
  deps?: UpdateRuntimeDeps,
): Promise<UpdateCheckResult | null> {
  if (!enabled) return null;
  return checkForUpdateCore(repo, currentVersion, false, deps);
}
