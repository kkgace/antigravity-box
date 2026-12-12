/**
 * AntigravityBox — 更新检查与校验安装模块。
 * 支持通过已配置的代理访问 GitHub Releases API、解析双语 Release 说明
 * （`<!-- app-update-zh ... -->` / `<!-- app-update-en ... -->` 或正文条目），
 * 下载 Windows NSIS 安装包并强制验证 `.sha256` 校验文件后再移交用户安装。
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { app } from 'electron';
import { resolveOutboundFetch } from '../core/proxy.js';
import { formatReleaseNoteLines, type ReleaseNoteLine } from '../core/release-update-checker.js';

export { formatReleaseNoteLines, type ReleaseNoteLine };

const GITHUB_API = 'https://api.github.com/repos';
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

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

function compareVersions(a: string, b: string): number {
  const pa = String(a).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function fetchJson(url: string): Promise<any> {
  const fetcher = resolveOutboundFetch();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 15_000);
  try {
    const res = await fetcher(url, {
      headers: { 'User-Agent': 'AntigravityBox-Update', Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function downloadTo(url: string, dest: string): Promise<void> {
  const fetcher = resolveOutboundFetch();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetcher(url, {
      headers: { 'User-Agent': 'AntigravityBox-Update' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
    await pipeline(nodeStream, createWriteStream(dest));
  } catch (error) {
    await rm(dest, { force: true }).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function sha256OfFile(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

function parseExpectedDigest(text: string): string | null {
  const match = String(text).match(/\b([a-fA-F0-9]{64})\b/);
  return match ? match[1]!.toLowerCase() : null;
}

let lastCheck: { at: number; result: UpdateCheckResult } | null = null;
let pendingInstaller: string | null = null;

export async function checkForUpdate(repo: string, currentVersion: string, force = false): Promise<UpdateCheckResult> {
  const trimmedRepo = String(repo ?? '').trim();
  const current = String(currentVersion ?? '').trim();
  if (!trimmedRepo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmedRepo)) {
    return {
      status: 'no-repo',
      currentVersion: current,
      notes: '未配置更新源。在设置中把 updateRepo 配置为 GitHub 仓库（如 owner/repo）后即可检查更新。',
    };
  }
  if (!force && lastCheck && Date.now() - lastCheck.at < 10 * 60 * 1000) return lastCheck.result;
  try {
    const release = await fetchJson(`${GITHUB_API}/${trimmedRepo}/releases/latest`);
    const latestVersion = String(release?.tag_name ?? '').trim();
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const asset = assets.find((a: any) => typeof a?.name === 'string' && /^AntigravityBox-Setup-.*-x64\.exe$/i.test(a.name));
    const shaAsset = assets.find((a: any) => typeof a?.name === 'string' && /^AntigravityBox-Setup-.*-x64\.exe\.sha256$/i.test(a.name));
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
      result.notes = '最新 Release 中没有找到 Windows 安装包（AntigravityBox-Setup-*-x64.exe）。';
    } else if (result.status === 'available') {
      const summaryLine = noteLines?.[0]?.text ? `：${noteLines[0].text}` : '';
      result.notes = asset && shaAsset
        ? `发现新版本 ${latestVersion}，可在本页下载并校验后安装${summaryLine}`
        : `发现新版本 ${latestVersion}，请前往 Release 页面手动下载${summaryLine}`;
    }
    lastCheck = { at: Date.now(), result };
    return result;
  } catch (error) {
    return {
      status: 'error',
      currentVersion: current,
      notes: `检查更新失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface DownloadedUpdate {
  ok: boolean;
  installerPath?: string;
  sha256?: string;
  error?: string;
}

/** 下载安装包和 .sha256 校验文件并核对摘要，保存到临时目录等待安装。 */
export async function downloadAndVerifyUpdate(repo: string): Promise<DownloadedUpdate> {
  try {
    const check = await checkForUpdate(repo, app.getVersion(), true);
    if (check.status !== 'available' || !check.assetName) return { ok: false, error: check.notes ?? '当前已是最新版本' };
    const baseName = check.assetName;
    const dir = join(tmpdir(), 'AntigravityBox-update');
    mkdirSync(dir, { recursive: true });
    const installerPath = join(dir, baseName);
    const shaPath = `${installerPath}.sha256`;
    const release = await fetchJson(`${GITHUB_API}/${repo}/releases/latest`);
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const asset = assets.find((a: any) => a?.name === baseName);
    const shaAsset = assets.find((a: any) => a?.name === `${baseName}.sha256`);
    if (!asset?.browser_download_url) return { ok: false, error: '未找到安装包下载地址' };
    if (!shaAsset?.browser_download_url) return { ok: false, error: '未找到 SHA-256 校验文件（拒绝安装未校验的更新）' };
    await downloadTo(asset.browser_download_url, installerPath);
    await downloadTo(shaAsset.browser_download_url, shaPath);
    const expected = parseExpectedDigest(await readFile(shaPath, 'utf8'));
    const actual = await sha256OfFile(installerPath);
    if (!expected || expected !== actual.toLowerCase()) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: 'SHA-256 校验失败 — 安装包与校验文件不匹配，已丢弃下载内容。' };
    }
    pendingInstaller = installerPath;
    return { ok: true, installerPath, sha256: actual };
  } catch (error) {
    return { ok: false, error: `下载更新失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 以分离进程启动已校验的安装程序并退出当前应用以便 NSIS 替换文件。 */
export async function installPendingUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (!pendingInstaller || !existsSync(pendingInstaller)) return { ok: false, error: '没有已校验待安装的更新，请先检查并下载更新。' };
  const installer = pendingInstaller;
  try {
    const child = spawn(installer, ['/SILENT'], { detached: true, stdio: 'ignore' });
    child.unref();
    setTimeout(() => app.quit(), 500);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `无法启动安装程序：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 自动检查更新入口（24 小时周期，仅在用户开启时触发）。 */
export async function autoCheckIfDue(repo: string, currentVersion: string, enabled: boolean): Promise<UpdateCheckResult | null> {
  if (!enabled) return null;
  return checkForUpdate(repo, currentVersion);
}

export const UPDATE_DOWNLOAD_TIMEOUT_MS = DOWNLOAD_TIMEOUT_MS;
