import { bt } from './i18n.js';
import { createProxyFetch } from './proxy.js';
import { APP_VERSION } from './version.js';
import { sanitizeErrorMessage } from './ipc/utils.js';
import { OWN_LATEST_RELEASE_API_URL, OWN_RELEASES_PAGE_URL } from './repo-config.js';

export const GITHUB_LATEST_RELEASE_URL = OWN_LATEST_RELEASE_API_URL;
export const GITHUB_RELEASES_PAGE_URL = OWN_RELEASES_PAGE_URL;

/** 统一的 Windows 安装包命名规范（与 package.json build.win.artifactName 及 electron/update-core.ts 对齐）。 */
export const WINDOWS_INSTALLER_ASSET_RE = /^AntigravityBox-Setup-[0-9A-Za-z._-]+-x64\.exe$/i;

export function expectedWindowsInstallerAssetName(version: string): string {
  const clean = normalizeReleaseVersion(version) || String(version ?? '').trim().replace(/^v/i, '');
  return `AntigravityBox-Setup-${clean}-x64.exe`;
}

export function isSafeWindowsInstallerAssetName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (!WINDOWS_INSTALLER_ASSET_RE.test(name)) return false;
  if (name.includes('..') || name.includes('/') || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name)) {
    return false;
  }
  return true;
}

export interface ReleaseUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt: string | null;
  changelog?: string | null;
  windowsAssetAvailable?: boolean;
  error: string | null;
}

function normalizeReleaseVersion(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim();
  if (/^v/i.test(cleaned)) cleaned = cleaned.slice(1).trim();
  const dashIdx = cleaned.indexOf('-');
  if (dashIdx >= 0) cleaned = cleaned.slice(0, dashIdx);
  return /^\d+(?:\.\d+){1,3}$/.test(cleaned) ? cleaned : '';
}

function isNewerSemver(remoteVer: string, currentVer: string): boolean {
  const r = remoteVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const c = currentVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(r.length, c.length, 3);
  for (let i = 0; i < len; i++) {
    const rv = r[i] ?? 0;
    const cv = c[i] ?? 0;
    if (rv !== cv) return rv > cv;
  }
  return false;
}

function sanitizeHttpsGitHubReleaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return GITHUB_RELEASES_PAGE_URL;
  const trimmed = raw.trim();
  if (!trimmed) return GITHUB_RELEASES_PAGE_URL;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      (parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com'))
    ) {
      return parsed.href;
    }
  } catch {}
  return GITHUB_RELEASES_PAGE_URL;
}

const GITHUB_RELEASE_ALLOWED_HOSTS = new Set(['api.github.com', 'github.com']);
const MAX_RELEASE_CHECK_REDIRECTS = 3;

function isAllowedHttpsGitHubReleaseEndpoint(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    GITHUB_RELEASE_ALLOWED_HOSTS.has(url.hostname.toLowerCase())
  );
}

function isRedirectStatusCode(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

const MAX_RELEASE_RESPONSE_BYTES = 512 * 1024;

async function readJsonResponseWithLimit(response: Response, maxBytes: number): Promise<unknown> {
  const rawContentLength = response.headers?.get?.('content-length');
  if (rawContentLength) {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel?.().catch(() => {});
      throw new Error('RESPONSE_TOO_LARGE');
    }
  }
  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new Error('RESPONSE_TOO_LARGE');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const merged = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
    return JSON.parse(merged.toString('utf8'));
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('RESPONSE_TOO_LARGE');
  }
  return JSON.parse(text);
}

/** 受控只读 GitHub Release 更新检查：严格 HTTPS-only、禁止降级重定向、超时 8s、零遥测、自动遵循受控代理配置。 */
export async function checkLatestGitHubRelease(options?: {
  currentVersion?: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}): Promise<ReleaseUpdateCheckResult> {
  const currentVersion = normalizeReleaseVersion(options?.currentVersion ?? APP_VERSION) || APP_VERSION;
  const timeoutMs = Math.max(500, Math.min(8_000, Math.floor(options?.timeoutMs ?? 8_000)));
  const buildFailure = (error: string): ReleaseUpdateCheckResult => ({
    ok: false,
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    releaseUrl: GITHUB_RELEASES_PAGE_URL,
    publishedAt: null,
    error,
  });

  let currentUrl = new URL(GITHUB_LATEST_RELEASE_URL);
  if (!isAllowedHttpsGitHubReleaseEndpoint(currentUrl)) {
    return buildFailure('HTTPS GitHub endpoint required');
  }
  const fetchFn = options?.fetchImpl ?? createProxyFetch({ timeoutMs, maxResponseBytes: MAX_RELEASE_RESPONSE_BYTES });
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_RELEASE_CHECK_REDIRECTS; hop++) {
      response = await fetchFn(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'GravityBox',
        },
        signal,
      });

      if (response.url) {
        let finalUrl: URL;
        try {
          finalUrl = new URL(response.url);
        } catch {
          void response.body?.cancel?.().catch(() => {});
          return buildFailure('HTTPS GitHub endpoint required');
        }
        if (!isAllowedHttpsGitHubReleaseEndpoint(finalUrl)) {
          void response.body?.cancel?.().catch(() => {});
          return buildFailure('HTTPS GitHub endpoint required');
        }
      }

      if (!isRedirectStatusCode(response.status)) {
        break;
      }

      const location = response.headers.get('location')?.trim() ?? '';
      void response.body?.cancel?.().catch(() => {});
      if (!location) {
        return buildFailure(`HTTP ${response.status}`);
      }
      if (hop >= MAX_RELEASE_CHECK_REDIRECTS) {
        return buildFailure('Too many redirects');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return buildFailure('Invalid redirect URL');
      }
      if (!isAllowedHttpsGitHubReleaseEndpoint(nextUrl)) {
        return buildFailure('HTTPS GitHub redirect required');
      }
      currentUrl = nextUrl;
    }

    if (!response) {
      return buildFailure('Too many redirects');
    }
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => {});
      return buildFailure(`HTTP ${response.status}`);
    }
    const body = (await readJsonResponseWithLimit(response, MAX_RELEASE_RESPONSE_BYTES)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.draft === true || body.prerelease === true) {
      return buildFailure(bt('main.response_invalid_format'));
    }
    const latestVersion = normalizeReleaseVersion(body.tag_name ?? body.name);
    if (!latestVersion) {
      return buildFailure(bt('main.response_invalid_format'));
    }
    const releaseUrl = sanitizeHttpsGitHubReleaseUrl(body.html_url);
    const publishedAt =
      typeof body.published_at === 'string' && body.published_at.trim() ? body.published_at.trim() : null;
    const rawChangelog = typeof body.body === 'string' ? body.body.trim() : '';
    const changelog = rawChangelog ? rawChangelog.slice(0, 32_768) : undefined;
    let windowsAssetAvailable: boolean | undefined;
    if (Array.isArray(body.assets)) {
      const assetNames = new Set(
        body.assets
          .map((item: unknown) => (item && typeof item === 'object' ? (item as { name?: unknown }).name : null))
          .filter((name): name is string => typeof name === 'string' && name.length > 0)
      );
      const expectedSetup = expectedWindowsInstallerAssetName(latestVersion);
      const matchedInstaller =
        (assetNames.has(expectedSetup) && isSafeWindowsInstallerAssetName(expectedSetup) ? expectedSetup : null)
        ?? [...assetNames].find((name) => isSafeWindowsInstallerAssetName(name))
        ?? null;
      windowsAssetAvailable = Boolean(matchedInstaller && assetNames.has(`${matchedInstaller}.sha256`));
    }
    return {
      ok: true,
      currentVersion,
      latestVersion,
      hasUpdate: isNewerSemver(latestVersion, currentVersion),
      releaseUrl,
      publishedAt,
      ...(changelog ? { changelog } : {}),
      ...(windowsAssetAvailable !== undefined ? { windowsAssetAvailable } : {}),
      error: null,
    };
  } catch (error) {
    return buildFailure(sanitizeErrorMessage(error));
  }
}

export interface ReleaseNoteLine {
  bullet: boolean;
  text: string;
}

function isBoilerplateHeading(heading: string): boolean {
  const lower = heading.toLowerCase();
  return (
    lower.includes('sha-256') ||
    lower.includes('sha256') ||
    lower.includes('checksum') ||
    lower.includes('verification') ||
    lower === 'installation' ||
    lower === 'install' ||
    lower.startsWith('installation ') ||
    lower.startsWith('install ') ||
    lower.includes('installation &') ||
    lower.includes('installation and') ||
    lower.includes('manual installation') ||
    lower.includes('manual install') ||
    lower.includes('first launch') ||
    heading.includes('附件校验') ||
    heading.includes('安装与校验') ||
    heading.includes('安装与首次打开') ||
    heading.includes('安装说明') ||
    heading.includes('手动安装') ||
    heading === '安装'
  );
}

function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)\s]+\)/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function isBoilerplateLine(line: string): boolean {
  const lower = line.toLowerCase();
  if (
    lower.startsWith('full changelog') ||
    lower.includes('com.apple.quarantine') ||
    lower.startsWith('sudo xattr') ||
    lower.startsWith('xattr ')
  ) {
    return true;
  }
  const firstToken = line.split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{64}$/i.test(firstToken);
}

function extractCommentBlock(source: string, tag: string): ReleaseNoteLine[] | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<!--\\s*${escaped}[ \\t]*\\n([\\s\\S]*?)-->`, 'i');
  const match = source.match(re);
  if (!match?.[1]) return null;
  const items: ReleaseNoteLine[] = [];
  for (const rawLine of match[1].split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const body = cleanInlineMarkdown(trimmed.replace(/^[-*•]\s+/, ''));
    if (body) {
      items.push({ bullet: true, text: body });
      if (items.length >= 12) break;
    }
  }
  return items.length > 0 ? items : null;
}

function extractChineseDetailsBody(source: string): string | null {
  const match = source.match(/<details[^>]*>\s*<summary[^>]*>[^<]*(?:简体中文|中文)[^<]*<\/summary>([\s\S]*?)<\/details>/i);
  return match?.[1] ?? null;
}

function stripHtmlBlocks(source: string, stripDetails: boolean): string {
  let s = source;
  const tags = stripDetails ? ['table', 'picture', 'div', 'details'] : ['table', 'picture', 'div'];
  for (const tag of tags) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '\n');
  }
  return s.replace(/<!--[\s\S]*?-->/g, '\n');
}

function extractGenericBullets(source: string, stripDetails: boolean): ReleaseNoteLine[] {
  const stripped = stripHtmlBlocks(source, stripDetails);
  const bullets: ReleaseNoteLine[] = [];
  const fallbackParagraphs: ReleaseNoteLine[] = [];
  let inCodeBlock = false;
  let skipSectionLevel: number | null = null;

  for (const rawLine of stripped.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !trimmed) continue;

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const title = headingMatch[2]!.trim();
      if (skipSectionLevel !== null) {
        if (level > skipSectionLevel) continue;
        skipSectionLevel = null;
      }
      if (isBoilerplateHeading(title)) skipSectionLevel = level;
      continue;
    }
    if (skipSectionLevel !== null) continue;
    if (trimmed.startsWith('>') || trimmed === '---' || trimmed === '***' || trimmed === '___') continue;
    if (trimmed.startsWith('<') && trimmed.endsWith('>')) continue;

    const isListItem = trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('• ');
    const body = cleanInlineMarkdown(isListItem ? trimmed.replace(/^[-*•]\s+/, '') : trimmed);
    if (!body || isBoilerplateLine(body)) continue;

    if (isListItem) {
      bullets.push({ bullet: true, text: body });
      if (bullets.length >= 12) break;
    } else if (fallbackParagraphs.length < 12) {
      fallbackParagraphs.push({ bullet: true, text: body });
    }
  }
  return bullets.length > 0 ? bullets : fallbackParagraphs;
}

/** 解析双语 GitHub Release 正文（优先中文区块，最多 12 条）。 */
export function formatReleaseNoteLines(
  raw: string | null | undefined,
  fallbackBullet: string,
  locale: 'en' | 'zh-Hans' = 'zh-Hans',
): ReleaseNoteLine[] {
  if (!raw || !raw.trim()) {
    return [{ bullet: true, text: fallbackBullet.replace(/^•\s*/, '') }];
  }
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (locale === 'en') {
    return extractCommentBlock(normalized, 'app-update-en')
      ?? (extractGenericBullets(normalized, true).length > 0 ? extractGenericBullets(normalized, true) : null)
      ?? [{ bullet: true, text: fallbackBullet.replace(/^•\s*/, '') }];
  }
  const zhItems = extractCommentBlock(normalized, 'app-update-zh');
  if (zhItems) return zhItems;
  const zhDetails = extractChineseDetailsBody(normalized);
  if (zhDetails) {
    const zhBullets = extractGenericBullets(zhDetails, false);
    if (zhBullets.length > 0) return zhBullets;
  }
  const enFallback = extractCommentBlock(normalized, 'app-update-en');
  if (enFallback) return enFallback;
  const generic = extractGenericBullets(normalized, true);
  if (generic.length > 0) return generic;
  return [{ bullet: true, text: fallbackBullet.replace(/^•\s*/, '') }];
}
