/**
 * AntigravityBox — P2-3: 按项目 / 工作区 / SSH 宿主的成本归因与周配额续航规划器。
 *
 * 设计约束：
 * - 纯 Node / 零第三方运行时依赖；
 * - Git Worktree 合并采用纯只读文件系统 `.git` 指针解析（绝不 spawn `git` 子进程）；
 * - 早期历史 `.db` 或纯终端 `agy` CLI 会话缺少工作区元信息时归入 `__unassigned__`（「未归属 / CLI」），绝不丢弃数据；
 * - 支持全局隐私掩码（确定性输出 `Project #1` / `Remote #1`，绝不泄露真实路径或主机名）；
 * - 复用 `core/csv.ts`、`core/quota-history.ts` 与 `core/pricing.ts`。
 */
import { lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { posix as posixPath, win32 as win32Path } from 'node:path';
import type { LedgerEvent } from './usage-ledger.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type GenerationEvent,
} from './usage-types.js';
import {
  DEFAULT_API_PRICES,
  calculateEstimatedUsd,
  lookupPricingEntry,
  resolveContextTierPricing,
  resolvePricingForTimestamp,
  type ApiPricing,
  type ApiPricingEntry,
} from './pricing.js';
import { cleanHostLabel } from './ssh-context.js';
import type { QuotaHistoryAccountPoint, QuotaHistoryPoint } from './quota-history.js';
import { escapeCsvFormulaCell, toCsv } from './csv.js';

export const UNASSIGNED_WORKSPACE_KEY = '__unassigned__';
export const LOCAL_HOST_LABEL = 'local';

export type ProjectAttributionPeriod = 'week' | 'month' | 'all';
export type ProjectAttributionSortBy = 'cost' | 'share' | 'cache_hit_rate' | 'turns' | 'tokens' | 'recent';
export type WeeklyRunwayStatus = 'safe' | 'tight' | 'critical' | 'insufficient_data';

export interface ProjectWorktreeDetail {
  workspace_key: string;
  label: string;
  turns: number;
  total_tokens: number;
  estimated_usd: number;
  share_pct: number;
  last_active_at: number;
}

export interface ProjectAttributionItem {
  project_id: string;
  project_key: string;
  project_name: string;
  project_path: string;
  is_unassigned: boolean;
  host_label: string;
  environment_kind: 'local' | 'ssh';
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  estimated_usd: number;
  cost_share_pct: number;
  token_share_pct: number;
  worktree_count: number;
  worktrees: ProjectWorktreeDetail[];
  models: string[];
  last_active_at: number;
  exceeds_share_alert?: boolean;
  exceeds_usd_alert?: boolean;
}

export interface HostAttributionItem {
  host_label: string;
  environment_kind: 'local' | 'ssh';
  project_count: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  estimated_usd: number;
  cost_share_pct: number;
  token_share_pct: number;
  last_active_at: number;
}

export interface WeeklyRunwayForecast {
  status: WeeklyRunwayStatus;
  dailyBurnPct: number | null;
  dailyBurnUsd: number | null;
  burn3dUsdPerDay: number | null;
  burn7dUsdPerDay: number | null;
  currentWeeklyRemainingPct: number | null;
  weeklyResetTime: string | null;
  hoursUntilReset: number | null;
  projectedExhaustAt: number | null;
  projectedExhaustAtIso: string | null;
  hoursBeforeReset: number | null;
  projectedRemainingAtResetPct: number | null;
  rateSource: 'quota_history' | 'equivalence' | 'cycle_elapsed' | 'none';
  sampleCount: number;
  recommendationKey: string;
  recommendationText: string;
  recommendationTextEn: string;
}

export interface ProjectWeeklyAlertTrigger {
  project_id: string;
  project_key: string;
  project_name: string;
  host_label: string;
  kind: 'share' | 'usd';
  actualValue: number;
  thresholdValue: number;
  cost_share_pct: number;
  estimated_usd: number;
}

export interface ProjectAttributionTotals {
  project_count: number;
  host_count: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  estimated_usd: number;
  unassigned_turns: number;
  unassigned_usd: number;
}

export interface ProjectAttributionReport {
  schemaVersion: 1;
  period: ProjectAttributionPeriod;
  mergeWorktrees: boolean;
  sortBy: ProjectAttributionSortBy;
  privacyMasked: boolean;
  generatedAt: number;
  thresholds: {
    projectWeeklyShareAlertPct: number;
    projectWeeklyUsdAlert: number;
  };
  totals: ProjectAttributionTotals;
  projects: ProjectAttributionItem[];
  hosts: HostAttributionItem[];
  runway: WeeklyRunwayForecast;
  alerts: ProjectWeeklyAlertTrigger[];
}

export interface WeeklyRunwayInput {
  events: ReadonlyArray<AttributionEventInput>;
  prices?: Record<string, ApiPricingEntry>;
  rateLocks?: Readonly<Record<string, { usd?: number; price?: ApiPricing }>>;
  quotaHistoryPoints?: ReadonlyArray<QuotaHistoryPoint>;
  accountEmail?: string | null;
  currentWeeklyRemainingPct?: number | null;
  weeklyResetTime?: string | number | null;
  impliedFullWeeklyUsd?: number | null;
  nowSec?: number;
}

export type AttributionEventInput = LedgerEvent & {
  estimated_usd?: number | null;
  workspace_path?: string;
  workspacePath?: string;
  workspace_root?: string;
  workspaceRoot?: string;
  workspace_uri?: string;
  workspaceUri?: string;
  cwd?: string;
  project_root?: string;
  projectRoot?: string;
  repo_root?: string;
  repoRoot?: string;
};

export interface BuildProjectAttributionOptions {
  period?: unknown;
  mergeWorktrees?: boolean;
  sortBy?: unknown;
  accountId?: string;
  environmentId?: string;
  knownAccounts?: ReadonlyArray<{ id?: string; email?: string | null }>;
  prices?: Record<string, ApiPricingEntry>;
  rateLocks?: Readonly<Record<string, { usd?: number; price?: ApiPricing }>>;
  repoRootOverrides?: Readonly<Record<string, string>>;
  disableFilesystemGitProbe?: boolean;
  quotaHistoryPoints?: ReadonlyArray<QuotaHistoryPoint>;
  activeAccountEmail?: string | null;
  currentWeeklyRemainingPct?: number | null;
  weeklyResetTime?: string | number | null;
  impliedFullWeeklyUsd?: number | null;
  projectWeeklyShareAlertPct?: number;
  projectWeeklyUsdAlert?: number;
  privacyMasked?: boolean;
  nowSec?: number;
}

const MAX_GIT_FILE_BYTES = 4096;
const MAX_GIT_WALK_UP_DEPTH = 8;
const WINDOWS_DRIVE_PATH_RE = /^([A-Za-z]):[\\/](.*)$/;
const WINDOWS_DRIVE_ONLY_RE = /^([A-Za-z]):[\\/]?$/;
const POSIX_ABS_PATH_RE = /^\/[^\0]*$/;
const WORKTREE_GITDIR_RE = /^(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/i;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function roundUsd(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1e6) / 1e6;
}

function safeNonNegInt(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

export function normalizeAttributionPeriod(raw: unknown): ProjectAttributionPeriod {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'week' || s === '7d') return 'week';
  if (s === 'month' || s === '30d') return 'month';
  if (s === 'all') return 'all';
  return 'week';
}

export function normalizeAttributionSortBy(raw: unknown): ProjectAttributionSortBy {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'cost' || s === 'share' || s === 'cache_hit_rate' || s === 'turns' || s === 'tokens' || s === 'recent') {
    return s;
  }
  return 'cost';
}

function decodeFileUriToPath(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'file:') return null;
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      // Reject UNC / remote file://server/share
      return null;
    }
    let decoded = decodeURIComponent(parsed.pathname || '');
    if (!decoded) return null;
    // Windows file:///D:/work/repo -> D:/work/repo
    if (/^\/[A-Za-z]:(?:\/|$)/.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded;
  } catch {
    return null;
  }
}

/**
 * 归一化本地 Windows / 远端 POSIX 工作区路径与 file:// URI。
 * 非法、控制字符、UNC/设备路径或相对路径返回 null。
 */
export function normalizeWorkspaceKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 1024 || /[\x00-\x1f\x7f]/.test(s)) return null;
  if (s === UNASSIGNED_WORKSPACE_KEY) return UNASSIGNED_WORKSPACE_KEY;

  if (/^file:\/\//i.test(s)) {
    const decoded = decodeFileUriToPath(s);
    if (!decoded) return null;
    s = decoded.trim();
  }

  // Reject UNC or Windows device namespace paths
  if (s.startsWith('\\\\') || s.startsWith('//') || s.startsWith('\\??\\') || /^\/\/[?.]\//.test(s)) {
    return null;
  }

  const winOnly = s.match(WINDOWS_DRIVE_ONLY_RE);
  if (winOnly) {
    return `${winOnly[1]!.toUpperCase()}:/`;
  }

  const winMatch = s.match(WINDOWS_DRIVE_PATH_RE);
  if (winMatch) {
    const drive = winMatch[1]!.toUpperCase();
    const rest = winMatch[2]!.replace(/\\/g, '/');
    const normalizedRest = posixPath.normalize('/' + rest).replace(/\/+$/, '');
    return normalizedRest && normalizedRest !== '/' ? `${drive}:${normalizedRest}` : `${drive}:/`;
  }

  if (POSIX_ABS_PATH_RE.test(s)) {
    const normalized = posixPath.normalize(s).replace(/\/+$/, '');
    return normalized || '/';
  }

  return null;
}

/** 用于 Windows 大小写不敏感 / POSIX 大小写敏感去重的比较键。 */
export function workspaceCompareKey(normalizedKey: string): string {
  if (normalizedKey === UNASSIGNED_WORKSPACE_KEY) return UNASSIGNED_WORKSPACE_KEY;
  if (/^[A-Za-z]:\//.test(normalizedKey)) {
    return normalizedKey.toLowerCase();
  }
  return normalizedKey;
}

/** 从归一化路径提取可读项目目录名。 */
export function extractWorkspaceDisplayName(normalizedKey: string, locale = 'zh-Hans'): string {
  if (!normalizedKey || normalizedKey === UNASSIGNED_WORKSPACE_KEY) {
    return locale === 'en' ? 'Unassigned / CLI' : '未归属 / CLI';
  }
  const clean = normalizedKey.replace(/\/+$/, '');
  if (!clean || /^[A-Za-z]:$/.test(clean)) return normalizedKey;
  const idx = clean.lastIndexOf('/');
  const base = idx >= 0 ? clean.slice(idx + 1) : clean;
  return base || normalizedKey;
}

export function normalizeEventWorkspaceKey(ev: Partial<AttributionEventInput> | null | undefined): string {
  if (!ev || typeof ev !== 'object') return UNASSIGNED_WORKSPACE_KEY;
  const candidates = [
    ev.workspace_key,
    ev.workspace_path,
    ev.workspacePath,
    ev.workspace_root,
    ev.workspaceRoot,
    ev.workspace_uri,
    ev.workspaceUri,
    ev.project_root,
    ev.projectRoot,
    ev.repo_root,
    ev.repoRoot,
    ev.cwd,
  ];
  for (const c of candidates) {
    const norm = normalizeWorkspaceKey(c);
    if (norm && norm !== UNASSIGNED_WORKSPACE_KEY) return norm;
  }
  return UNASSIGNED_WORKSPACE_KEY;
}

export function normalizeEventHostLabel(
  ev: Partial<Pick<GenerationEvent, 'host_label' | 'environment_kind' | 'environment_label' | 'environment_id'>> | null | undefined,
): string {
  if (!ev || typeof ev !== 'object') return LOCAL_HOST_LABEL;
  const env = normalizeEventEnvironment(ev);
  if (env.kind === 'ssh') {
    const rawHost =
      (typeof ev.host_label === 'string' && ev.host_label.trim()) ||
      (typeof ev.environment_label === 'string' && ev.environment_label.trim()) ||
      env.label ||
      env.id.replace(/^ssh:/i, '');
    return cleanHostLabel(rawHost) || 'ssh-host';
  }
  if (typeof ev.host_label === 'string') {
    const trimmed = ev.host_label.trim();
    if (trimmed && trimmed.toLowerCase() !== LOCAL_HOST_LABEL) {
      return cleanHostLabel(trimmed) || LOCAL_HOST_LABEL;
    }
  }
  return LOCAL_HOST_LABEL;
}

function toFsPath(normalizedKey: string): string {
  if (/^[A-Za-z]:\//.test(normalizedKey) && process.platform === 'win32') {
    return normalizedKey.replace(/\//g, '\\');
  }
  return normalizedKey;
}

function resolveRelativeToDir(baseNormalizedDir: string, targetRaw: string): string | null {
  const target = targetRaw.trim();
  if (!target || /[\x00-\x1f\x7f]/.test(target)) return null;
  const direct = normalizeWorkspaceKey(target);
  if (direct && direct !== UNASSIGNED_WORKSPACE_KEY) return direct;
  // Relative path against baseNormalizedDir
  const isWin = /^[A-Za-z]:\//.test(baseNormalizedDir);
  if (isWin) {
    const joined = win32Path.resolve(baseNormalizedDir.replace(/\//g, '\\'), target);
    return normalizeWorkspaceKey(joined);
  }
  const joined = posixPath.resolve(baseNormalizedDir, target.replace(/\\/g, '/'));
  return normalizeWorkspaceKey(joined);
}

/**
 * 纯只读解析 `.git` 文件内容中的 `gitdir:` 指向（绝不执行子进程）。
 */
export function parseGitdirPointer(content: string, gitFileDirNormalized: string): string | null {
  if (typeof content !== 'string' || !content.trim()) return null;
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*gitdir\s*:\s*(.+?)\s*$/i);
    if (m?.[1]) {
      return resolveRelativeToDir(gitFileDirNormalized, m[1]);
    }
  }
  return null;
}

function resolveMainRepoRootFromGitdir(gitdirNormalized: string, allowCommondirRead: boolean): string | null {
  // Pattern 1: <mainRepo>/.git/worktrees/<wtName>
  const wtMatch = gitdirNormalized.match(WORKTREE_GITDIR_RE);
  if (wtMatch?.[1]) {
    return normalizeWorkspaceKey(wtMatch[1]);
  }
  // Pattern 2: gitdir contains a `commondir` file pointing back to `<mainRepo>/.git`
  if (allowCommondirRead) {
    try {
      const commonDirFile = toFsPath(`${gitdirNormalized.replace(/\/+$/, '')}/commondir`);
      const st = lstatSync(commonDirFile);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 1024) {
        const rawCommon = readFileSync(commonDirFile, 'utf8').trim();
        if (rawCommon) {
          const resolvedCommon = resolveRelativeToDir(gitdirNormalized, rawCommon);
          if (resolvedCommon && /\/\.git$/i.test(resolvedCommon)) {
            const parent = resolvedCommon.slice(0, -5);
            return normalizeWorkspaceKey(parent);
          }
        }
      }
    } catch {
      // ignore missing/unreadable commondir
    }
  }
  // Pattern 3: gitdir itself ends with /.git (e.g., submodule or direct pointer)
  if (/\/\.git$/i.test(gitdirNormalized)) {
    return normalizeWorkspaceKey(gitdirNormalized.slice(0, -5));
  }
  return null;
}

function parentNormalizedDir(dir: string): string | null {
  if (/^[A-Za-z]:\/$/.test(dir) || dir === '/') return null;
  const trimmed = dir.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) return null;
  const parent = trimmed.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}/`;
  return parent || '/';
}

/**
 * 纯只读识别指定工作区所属的 Git 主仓库根目录：
 * - 先查显式映射 `repoRootOverrides`；
 * - 再沿父目录只读探测 `.git`（目录即主仓，常规文件则解析 `gitdir:` 与 `commondir` 回溯主仓根）；
 * - 绝不 spawn 任何 `git` 子进程，避免卡顿或命令注入风险。
 */
export function resolveGitMainRepoRootFromPath(
  workspaceKey: string,
  options?: {
    repoRootOverrides?: Readonly<Record<string, string>>;
    fsCache?: Map<string, string | null>;
    disableFilesystemGitProbe?: boolean;
  },
): string | null {
  const norm = normalizeWorkspaceKey(workspaceKey);
  if (!norm || norm === UNASSIGNED_WORKSPACE_KEY) return null;
  const cmpKey = workspaceCompareKey(norm);

  if (options?.repoRootOverrides) {
    for (const [k, v] of Object.entries(options.repoRootOverrides)) {
      const nk = normalizeWorkspaceKey(k);
      if (nk && workspaceCompareKey(nk) === cmpKey) {
        return normalizeWorkspaceKey(v);
      }
    }
  }

  if (options?.fsCache?.has(cmpKey)) {
    return options.fsCache.get(cmpKey) ?? null;
  }

  if (options?.disableFilesystemGitProbe) {
    options?.fsCache?.set(cmpKey, null);
    return null;
  }

  let cur: string | null = norm;
  let resolvedRoot: string | null = null;

  for (let depth = 0; depth <= MAX_GIT_WALK_UP_DEPTH && cur; depth++) {
    const gitEntryPath = toFsPath(cur.endsWith('/') ? `${cur}.git` : `${cur}/.git`);
    try {
      const st = lstatSync(gitEntryPath);
      if (st.isSymbolicLink()) {
        // Skip symlinks for safety
        break;
      }
      if (st.isDirectory()) {
        resolvedRoot = cur;
        break;
      }
      if (st.isFile() && st.size > 0 && st.size <= MAX_GIT_FILE_BYTES) {
        const content = readFileSync(gitEntryPath, 'utf8');
        const gitdir = parseGitdirPointer(content, cur);
        if (gitdir) {
          resolvedRoot = resolveMainRepoRootFromGitdir(gitdir, true) ?? cur;
          break;
        }
      }
    } catch {
      // .git does not exist at this level; walk up
    }
    cur = parentNormalizedDir(cur);
  }

  options?.fsCache?.set(cmpKey, resolvedRoot);
  return resolvedRoot;
}

function estimateEventUsd(
  ev: AttributionEventInput,
  prices: Record<string, ApiPricingEntry>,
  rateLocks?: Readonly<Record<string, { usd?: number; price?: ApiPricing }>>,
): number {
  if (typeof ev.estimated_usd === 'number' && Number.isFinite(ev.estimated_usd) && ev.estimated_usd >= 0) {
    return ev.estimated_usd;
  }
  const locked = ev.event_key ? rateLocks?.[ev.event_key] : undefined;
  if (locked && typeof locked.usd === 'number' && Number.isFinite(locked.usd) && locked.usd >= 0) {
    return locked.usd;
  }
  const input = safeNonNegInt(ev.input_tokens);
  const output = safeNonNegInt(ev.output_tokens);
  const cached = safeNonNegInt(ev.cached_tokens);
  const cw = safeNonNegInt(ev.cache_write_tokens);
  const ts = typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds) ? ev.timestamp_seconds : 0;
  const normalizedModel = resolveDatabaseModelFullName(ev.model, null);
  const entry = lookupPricingEntry(prices, normalizedModel)?.entry;
  const resolved = resolvePricingForTimestamp(entry, ts, normalizedModel);
  if (!resolved) return 0;
  const eff = resolveContextTierPricing(resolved, input + cached + cw);
  if (cw > 0 && (!Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0)) {
    return 0;
  }
  try {
    return calculateEstimatedUsd(input, output, cached, eff, cw);
  } catch {
    return 0;
  }
}

function parseTimestampToSec(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed / 1000) : null;
}

function computeQuotaHistoryWeeklyBurnRate(
  points: ReadonlyArray<QuotaHistoryPoint>,
  accountEmail: string | null | undefined,
  nowSec: number,
): { dailyBurnPct: number | null; sampleCount: number } {
  if (points.length < 2) {
    return { dailyBurnPct: null, sampleCount: 0 };
  }
  const targetLower = typeof accountEmail === 'string' && accountEmail.trim() ? accountEmail.trim().toLowerCase() : null;
  const minTs7d = nowSec - 7 * 86_400;
  const series: Array<{ ts: number; val: number }> = [];
  for (const p of points) {
    if (!p || !Number.isFinite(p.ts) || p.ts < minTs7d || p.ts > nowSec + 120) continue;
    const acct = targetLower
      ? p.accounts.find((a: QuotaHistoryAccountPoint) => a.email.toLowerCase() === targetLower)
      : p.accounts[0];
    const val = acct?.weekly;
    if (typeof val === 'number' && Number.isFinite(val)) {
      series.push({ ts: p.ts, val });
    }
  }
  if (series.length < 2) {
    return { dailyBurnPct: null, sampleCount: series.length };
  }
  series.sort((a, b) => a.ts - b.ts);

  // Skip across weekly quota resets (remaining jumps up by > 5%)
  let startIdx = series.length - 1;
  while (startIdx > 0) {
    const prev = series[startIdx - 1]!;
    const curr = series[startIdx]!;
    if (curr.val - prev.val > 5) break;
    startIdx--;
  }
  const seg = series.slice(startIdx);
  if (seg.length < 2) {
    return { dailyBurnPct: null, sampleCount: seg.length };
  }

  const rateForSegment = (slice: Array<{ ts: number; val: number }>): number | null => {
    if (slice.length < 2) return null;
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    const elapsedDays = (last.ts - first.ts) / 86_400;
    if (elapsedDays < 1 / 24) return null; // at least 1 hour span for weekly runway stability
    const dropped = first.val - last.val;
    if (dropped <= 0.05) return 0;
    return dropped / elapsedDays;
  };

  const rate7d = rateForSegment(seg);
  const cutoff3d = nowSec - 3 * 86_400;
  const seg3d = seg.filter((pt) => pt.ts >= cutoff3d);
  const rate3d = rateForSegment(seg3d);

  if (rate3d !== null && rate7d !== null) {
    return {
      dailyBurnPct: round2(0.6 * rate3d + 0.4 * rate7d),
      sampleCount: seg.length,
    };
  }
  const chosen = rate3d ?? rate7d;
  return {
    dailyBurnPct: chosen !== null ? round2(chosen) : null,
    sampleCount: seg.length,
  };
}

/**
 * 周配额续航规划器（Weekly Runway Planner）：
 * 融合近 3 日加权与近 7 日日均真实消耗速率、当前周配额剩余比例及下次周重置时间，
 * 推算预计触顶时间、早于重置触顶小时数（或重置前安全余量）与分级可执行建议。
 */
export function computeWeeklyRunway(input: WeeklyRunwayInput): WeeklyRunwayForecast {
  const nowSec = typeof input.nowSec === 'number' && Number.isFinite(input.nowSec) && input.nowSec > 0
    ? Math.floor(input.nowSec)
    : Math.floor(Date.now() / 1000);
  const prices = input.prices ?? DEFAULT_API_PRICES;
  const events = Array.isArray(input.events) ? input.events : [];

  const cutoff7d = nowSec - 7 * 86_400;
  const cutoff3d = nowSec - 3 * 86_400;
  let usd7d = 0;
  let usd3d = 0;
  let earliest7dTs = Number.POSITIVE_INFINITY;
  let earliest3dTs = Number.POSITIVE_INFINITY;
  let eventCount7d = 0;

  for (const ev of events) {
    const ts = typeof ev?.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds) ? ev.timestamp_seconds : 0;
    if (ts < cutoff7d || ts > nowSec + 120) continue;
    const usd = estimateEventUsd(ev, prices, input.rateLocks);
    eventCount7d += 1;
    usd7d += usd;
    if (ts < earliest7dTs) earliest7dTs = ts;
    if (ts >= cutoff3d) {
      usd3d += usd;
      if (ts < earliest3dTs) earliest3dTs = ts;
    }
  }

  const effectiveDays7d = eventCount7d > 0
    ? Math.max(1, Math.min(7, (nowSec - earliest7dTs) / 86_400))
    : 7;
  const effectiveDays3d = earliest3dTs < Number.POSITIVE_INFINITY
    ? Math.max(1, Math.min(3, (nowSec - earliest3dTs) / 86_400))
    : 3;

  const burn7dUsdPerDay = eventCount7d > 0 ? roundUsd(usd7d / effectiveDays7d) : null;
  const burn3dUsdPerDay = earliest3dTs < Number.POSITIVE_INFINITY ? roundUsd(usd3d / effectiveDays3d) : null;
  const dailyBurnUsd =
    burn3dUsdPerDay !== null && burn7dUsdPerDay !== null
      ? roundUsd(0.6 * burn3dUsdPerDay + 0.4 * burn7dUsdPerDay)
      : (burn3dUsdPerDay ?? burn7dUsdPerDay);

  const currentRemaining =
    typeof input.currentWeeklyRemainingPct === 'number' && Number.isFinite(input.currentWeeklyRemainingPct)
      ? Math.min(100, Math.max(0, round1(input.currentWeeklyRemainingPct)))
      : null;

  const resetSec = parseTimestampToSec(input.weeklyResetTime);
  const weeklyResetTime = resetSec !== null ? new Date(resetSec * 1000).toISOString() : null;
  const hoursUntilReset = resetSec !== null && resetSec > nowSec
    ? round1((resetSec - nowSec) / 3600)
    : null;

  // Source 1: quota-history.jsonl weekly trajectory (3d weighted + 7d smoothed)
  const histBurn = computeQuotaHistoryWeeklyBurnRate(
    input.quotaHistoryPoints ?? [],
    input.accountEmail,
    nowSec,
  );
  let dailyBurnPct: number | null = histBurn.dailyBurnPct;
  let rateSource: WeeklyRunwayForecast['rateSource'] = histBurn.dailyBurnPct !== null ? 'quota_history' : 'none';
  let sampleCount = histBurn.sampleCount;

  // Source 2: quota-equivalence implied full weekly USD
  if (
    dailyBurnPct === null &&
    typeof input.impliedFullWeeklyUsd === 'number' &&
    Number.isFinite(input.impliedFullWeeklyUsd) &&
    input.impliedFullWeeklyUsd > 0 &&
    dailyBurnUsd !== null &&
    dailyBurnUsd > 0
  ) {
    dailyBurnPct = round2((dailyBurnUsd / input.impliedFullWeeklyUsd) * 100);
    rateSource = 'equivalence';
    sampleCount = eventCount7d;
  }

  // Source 3: elapsed weekly cycle remaining % progression
  if (
    dailyBurnPct === null &&
    currentRemaining !== null &&
    resetSec !== null &&
    resetSec > nowSec
  ) {
    const cycleStartSec = resetSec - 7 * 86_400;
    const elapsedDays = (nowSec - cycleStartSec) / 86_400;
    const usedPct = Math.max(0, 100 - currentRemaining);
    if (elapsedDays >= 0.25 && usedPct > 0) {
      let baseRate = usedPct / elapsedDays;
      if (burn3dUsdPerDay !== null && burn7dUsdPerDay !== null && burn7dUsdPerDay > 0) {
        const paceRatio = Math.max(0.6, Math.min(1.8, (0.6 * burn3dUsdPerDay + 0.4 * burn7dUsdPerDay) / burn7dUsdPerDay));
        baseRate *= paceRatio;
      }
      dailyBurnPct = round2(baseRate);
      rateSource = 'cycle_elapsed';
      sampleCount = Math.max(1, eventCount7d);
    }
  }

  const buildRecommendation = (
    status: WeeklyRunwayStatus,
    hoursBeforeResetVal: number | null,
    remAtResetVal: number | null,
  ): { key: string; zh: string; en: string } => {
    if (status === 'critical') {
      if (currentRemaining !== null && currentRemaining <= 0) {
        return {
          key: 'runway.rec.exhausted',
          zh: '本周配额已耗尽，建议立即切换备用账号或等待周配额重置。',
          en: 'Weekly quota is exhausted. Switch to a standby account or wait for the weekly reset.',
        };
      }
      const hTxt = hoursBeforeResetVal !== null && hoursBeforeResetVal > 0 ? `${hoursBeforeResetVal}h` : '';
      return {
        key: 'runway.rec.critical',
        zh: hTxt
          ? `按当前速率预计将在重置前约 ${hTxt} 触顶，建议辅助任务切换低思考档（Medium/Low）或提前准备备用账号。`
          : '当前周配额消耗过快即将触顶，建议辅助任务切换低思考档（Medium/Low）或准备备用账号。',
        en: hTxt
          ? `Projected to hit the cap ~${hTxt} before reset. Move auxiliary tasks to lower thinking effort (Medium/Low) or prepare a standby account.`
          : 'Weekly quota is burning rapidly. Move auxiliary tasks to Medium/Low effort or switch to a standby account.',
      };
    }
    if (status === 'tight') {
      if (hoursBeforeResetVal !== null && hoursBeforeResetVal > 0) {
        return {
          key: 'runway.rec.tight_early',
          zh: `按当前速率预计略早于重置触顶（提前约 ${hoursBeforeResetVal}h），建议对高耗项目启用缓存优化或降低非核心任务思考档位。`,
          en: `Projected to reach the cap ~${hoursBeforeResetVal}h before reset. Optimize prompt cache or lower thinking effort on routine tasks.`,
        };
      }
      return {
        key: 'runway.rec.tight_margin',
        zh: `预计重置前仅余约 ${remAtResetVal ?? 0}% 缓冲空间，建议控制高耗项目节奏，避免在重置前突增。`,
        en: `Tight margin (~${remAtResetVal ?? 0}% left at reset). Keep high-cost projects steady to avoid capping out early.`,
      };
    }
    if (status === 'safe') {
      const remTxt = remAtResetVal !== null ? `（预计重置前剩余约 ${remAtResetVal}%）` : '';
      const remTxtEn = remAtResetVal !== null ? ` (~${remAtResetVal}% estimated remaining at reset)` : '';
      return {
        key: 'runway.rec.safe',
        zh: `当前周配额消耗节奏稳健，预计可安全续航至下次重置${remTxt}。`,
        en: `Weekly burn pace is healthy and projected to last comfortably until reset${remTxtEn}.`,
      };
    }
    return {
      key: 'runway.rec.insufficient_data',
      zh: '暂无足够周配额历史或重置时间样本，刷新配额并积累使用记录后将自动生成续航预测。',
      en: 'Not enough weekly quota samples or reset timing yet. Refresh quota and accumulate usage to enable runway forecasting.',
    };
  };

  // Exhausted immediately
  if (currentRemaining !== null && currentRemaining <= 0) {
    const hBefore = hoursUntilReset !== null ? hoursUntilReset : 0;
    const rec = buildRecommendation('critical', hBefore, 0);
    return {
      status: 'critical',
      dailyBurnPct,
      dailyBurnUsd,
      burn3dUsdPerDay,
      burn7dUsdPerDay,
      currentWeeklyRemainingPct: 0,
      weeklyResetTime,
      hoursUntilReset,
      projectedExhaustAt: nowSec,
      projectedExhaustAtIso: new Date(nowSec * 1000).toISOString(),
      hoursBeforeReset: hBefore,
      projectedRemainingAtResetPct: 0,
      rateSource,
      sampleCount,
      recommendationKey: rec.key,
      recommendationText: rec.zh,
      recommendationTextEn: rec.en,
    };
  }

  // Insufficient data when we have neither remaining % nor a usable burn rate
  if (currentRemaining === null || dailyBurnPct === null) {
    const rec = buildRecommendation('insufficient_data', null, null);
    return {
      status: 'insufficient_data',
      dailyBurnPct,
      dailyBurnUsd,
      burn3dUsdPerDay,
      burn7dUsdPerDay,
      currentWeeklyRemainingPct: currentRemaining,
      weeklyResetTime,
      hoursUntilReset,
      projectedExhaustAt: null,
      projectedExhaustAtIso: null,
      hoursBeforeReset: null,
      projectedRemainingAtResetPct: null,
      rateSource,
      sampleCount,
      recommendationKey: rec.key,
      recommendationText: rec.zh,
      recommendationTextEn: rec.en,
    };
  }

  // Zero burn rate (idle)
  if (dailyBurnPct <= 0) {
    const rec = buildRecommendation('safe', null, currentRemaining);
    return {
      status: 'safe',
      dailyBurnPct: 0,
      dailyBurnUsd,
      burn3dUsdPerDay,
      burn7dUsdPerDay,
      currentWeeklyRemainingPct: currentRemaining,
      weeklyResetTime,
      hoursUntilReset,
      projectedExhaustAt: null,
      projectedExhaustAtIso: null,
      hoursBeforeReset: null,
      projectedRemainingAtResetPct: currentRemaining,
      rateSource,
      sampleCount,
      recommendationKey: rec.key,
      recommendationText: rec.zh,
      recommendationTextEn: rec.en,
    };
  }

  const hoursToExhaust = (currentRemaining / dailyBurnPct) * 24;
  const projectedExhaustAt = Math.round(nowSec + hoursToExhaust * 3600);
  const projectedExhaustAtIso = new Date(projectedExhaustAt * 1000).toISOString();

  let status: WeeklyRunwayStatus;
  let hoursBeforeReset: number | null = null;
  let projectedRemainingAtResetPct: number | null = null;

  if (hoursUntilReset !== null) {
    const consumedBeforeReset = (dailyBurnPct * hoursUntilReset) / 24;
    projectedRemainingAtResetPct = Math.max(0, round1(currentRemaining - consumedBeforeReset));
    if (hoursToExhaust < hoursUntilReset) {
      hoursBeforeReset = round1(hoursUntilReset - hoursToExhaust);
      status = hoursBeforeReset >= 12 || hoursToExhaust <= 24 || currentRemaining <= 10 ? 'critical' : 'tight';
    } else {
      hoursBeforeReset = null;
      status = projectedRemainingAtResetPct < 15 ? 'tight' : 'safe';
    }
  } else {
    status = hoursToExhaust <= 24 || currentRemaining <= 10
      ? 'critical'
      : hoursToExhaust <= 72
      ? 'tight'
      : 'safe';
  }

  const rec = buildRecommendation(status, hoursBeforeReset, projectedRemainingAtResetPct);
  return {
    status,
    dailyBurnPct,
    dailyBurnUsd,
    burn3dUsdPerDay,
    burn7dUsdPerDay,
    currentWeeklyRemainingPct: currentRemaining,
    weeklyResetTime,
    hoursUntilReset,
    projectedExhaustAt,
    projectedExhaustAtIso,
    hoursBeforeReset,
    projectedRemainingAtResetPct,
    rateSource,
    sampleCount,
    recommendationKey: rec.key,
    recommendationText: rec.zh,
    recommendationTextEn: rec.en,
  };
}

function stableProjectId(hostLabel: string, projectCompareKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([hostLabel.toLowerCase(), projectCompareKey]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * 构建按项目 / 工作区 / SSH 宿主的成本归因报告与周配额续航预测。
 */
export function buildProjectAttributionReport(
  events: ReadonlyArray<AttributionEventInput>,
  options: BuildProjectAttributionOptions = {},
): ProjectAttributionReport {
  const period = normalizeAttributionPeriod(options.period);
  const mergeWorktrees = options.mergeWorktrees !== false;
  const sortBy = normalizeAttributionSortBy(options.sortBy);
  const nowSec = typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
    ? Math.floor(options.nowSec)
    : Math.floor(Date.now() / 1000);
  const prices = options.prices ?? DEFAULT_API_PRICES;
  const shareAlertPct = typeof options.projectWeeklyShareAlertPct === 'number' && Number.isFinite(options.projectWeeklyShareAlertPct) && options.projectWeeklyShareAlertPct > 0
    ? Math.min(100, Math.round(options.projectWeeklyShareAlertPct))
    : 0;
  const usdAlert = typeof options.projectWeeklyUsdAlert === 'number' && Number.isFinite(options.projectWeeklyUsdAlert) && options.projectWeeklyUsdAlert > 0
    ? round2(options.projectWeeklyUsdAlert)
    : 0;

  const cutoffSec =
    period === 'week'
      ? nowSec - 7 * 86_400
      : period === 'month'
      ? nowSec - 30 * 86_400
      : 0;

  const effectiveAccountId = options.accountId ?? 'all';
  const effectiveEnvId = options.environmentId ?? 'all';
  const filterByAccount = Boolean(effectiveAccountId && effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed');
  let targetEmailLower: string | null = null;
  if (filterByAccount) {
    const matched = (options.knownAccounts ?? []).find(
      (a) => a.id === effectiveAccountId || (a.email && a.email.toLowerCase() === effectiveAccountId.toLowerCase()),
    );
    targetEmailLower = matched?.email?.toLowerCase() ?? (effectiveAccountId.includes('@') ? effectiveAccountId.toLowerCase() : null);
  }
  const filterByEnv = Boolean(effectiveEnvId && effectiveEnvId !== 'all');

  const fsCache = new Map<string, string | null>();

  interface WorktreeAcc {
    workspaceKey: string;
    turns: number;
    totalTokens: number;
    estimatedUsd: number;
    lastActiveAt: number;
  }

  interface ProjectAcc {
    projectId: string;
    projectKey: string;
    isUnassigned: boolean;
    hostLabel: string;
    envKind: 'local' | 'ssh';
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    estimatedUsd: number;
    lastActiveAt: number;
    models: Map<string, number>;
    worktrees: Map<string, WorktreeAcc>;
  }

  interface HostAcc {
    hostLabel: string;
    envKind: 'local' | 'ssh';
    projectKeys: Set<string>;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    estimatedUsd: number;
    lastActiveAt: number;
  }

  const projectMap = new Map<string, ProjectAcc>();
  const hostMap = new Map<string, HostAcc>();

  let grandTurns = 0;
  let grandInput = 0;
  let grandOutput = 0;
  let grandCached = 0;
  let grandCacheWrite = 0;
  let grandTotal = 0;
  let grandUsd = 0;
  let unassignedTurns = 0;
  let unassignedUsd = 0;

  const filteredForRunway: AttributionEventInput[] = [];

  for (const ev of events) {
    if (!ev) continue;
    // Account filter
    if (effectiveAccountId === 'unattributed') {
      if (ev.account_id || ev.account_email) continue;
    } else if (filterByAccount) {
      const idMatch = Boolean(ev.account_id && ev.account_id === effectiveAccountId);
      const emailMatch = Boolean(targetEmailLower && ev.account_email && ev.account_email.toLowerCase() === targetEmailLower);
      if (!idMatch && !emailMatch) continue;
    }
    // Environment filter
    const evEnv = normalizeEventEnvironment(ev);
    if (filterByEnv && evEnv.id !== effectiveEnvId) continue;

    filteredForRunway.push(ev);

    const ts = typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds) ? ev.timestamp_seconds : 0;
    if (period !== 'all' && ts < cutoffSec) continue;

    const rawWorkspaceKey = normalizeEventWorkspaceKey(ev);
    const hostLabel = normalizeEventHostLabel(ev);
    const envKind: 'local' | 'ssh' = evEnv.kind === 'ssh' || hostLabel !== LOCAL_HOST_LABEL ? 'ssh' : 'local';

    let logicalProjectKey = rawWorkspaceKey;
    if (mergeWorktrees && rawWorkspaceKey !== UNASSIGNED_WORKSPACE_KEY) {
      const resolvedRoot = resolveGitMainRepoRootFromPath(rawWorkspaceKey, {
        repoRootOverrides: options.repoRootOverrides,
        fsCache,
        // Remote SSH paths shouldn't probe local disk unless overridden
        disableFilesystemGitProbe: options.disableFilesystemGitProbe || envKind === 'ssh',
      });
      if (resolvedRoot) {
        logicalProjectKey = resolvedRoot;
      }
    }

    const isUnassigned = logicalProjectKey === UNASSIGNED_WORKSPACE_KEY;
    const projCmpKey = workspaceCompareKey(logicalProjectKey);
    const bucketKey = `${hostLabel.toLowerCase()}|${projCmpKey}`;

    const inputTokens = safeNonNegInt(ev.input_tokens);
    const outputTokens = safeNonNegInt(ev.output_tokens);
    const cachedTokens = safeNonNegInt(ev.cached_tokens);
    const cacheWriteTokens = safeNonNegInt(ev.cache_write_tokens);
    const totalTokens = safeNonNegInt(ev.total_tokens) || (inputTokens + outputTokens + cachedTokens + cacheWriteTokens);
    const usd = estimateEventUsd(ev, prices, options.rateLocks);

    grandTurns += 1;
    grandInput += inputTokens;
    grandOutput += outputTokens;
    grandCached += cachedTokens;
    grandCacheWrite += cacheWriteTokens;
    grandTotal += totalTokens;
    grandUsd += usd;
    if (isUnassigned) {
      unassignedTurns += 1;
      unassignedUsd += usd;
    }

    let proj = projectMap.get(bucketKey);
    if (!proj) {
      proj = {
        projectId: stableProjectId(hostLabel, projCmpKey),
        projectKey: logicalProjectKey,
        isUnassigned,
        hostLabel,
        envKind,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        lastActiveAt: 0,
        models: new Map(),
        worktrees: new Map(),
      };
      projectMap.set(bucketKey, proj);
    }
    proj.turns += 1;
    proj.inputTokens += inputTokens;
    proj.outputTokens += outputTokens;
    proj.cachedTokens += cachedTokens;
    proj.cacheWriteTokens += cacheWriteTokens;
    proj.totalTokens += totalTokens;
    proj.estimatedUsd += usd;
    if (ts > proj.lastActiveAt) proj.lastActiveAt = ts;
    const modelName = resolveDatabaseModelFullName(ev.model, null);
    if (modelName) {
      proj.models.set(modelName, (proj.models.get(modelName) ?? 0) + 1);
    }

    const wtCmpKey = workspaceCompareKey(rawWorkspaceKey);
    let wt = proj.worktrees.get(wtCmpKey);
    if (!wt) {
      wt = {
        workspaceKey: rawWorkspaceKey,
        turns: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        lastActiveAt: 0,
      };
      proj.worktrees.set(wtCmpKey, wt);
    }
    wt.turns += 1;
    wt.totalTokens += totalTokens;
    wt.estimatedUsd += usd;
    if (ts > wt.lastActiveAt) wt.lastActiveAt = ts;

    const hostKey = hostLabel.toLowerCase();
    let host = hostMap.get(hostKey);
    if (!host) {
      host = {
        hostLabel,
        envKind,
        projectKeys: new Set(),
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        lastActiveAt: 0,
      };
      hostMap.set(hostKey, host);
    }
    host.projectKeys.add(projCmpKey);
    host.turns += 1;
    host.inputTokens += inputTokens;
    host.outputTokens += outputTokens;
    host.cachedTokens += cachedTokens;
    host.cacheWriteTokens += cacheWriteTokens;
    host.totalTokens += totalTokens;
    host.estimatedUsd += usd;
    if (ts > host.lastActiveAt) host.lastActiveAt = ts;
  }

  const calcCacheHitRate = (input: number, cached: number, cw: number): number => {
    const denom = input + cached + cw;
    return denom > 0 ? round1((cached / denom) * 100) : 0;
  };

  const projects: ProjectAttributionItem[] = [];
  const alerts: ProjectWeeklyAlertTrigger[] = [];

  for (const proj of projectMap.values()) {
    const estUsd = roundUsd(proj.estimatedUsd);
    const costSharePct = grandUsd > 0
      ? round1((proj.estimatedUsd / grandUsd) * 100)
      : (grandTotal > 0 ? round1((proj.totalTokens / grandTotal) * 100) : 0);
    const tokenSharePct = grandTotal > 0 ? round1((proj.totalTokens / grandTotal) * 100) : 0;
    const cacheHitRatePct = calcCacheHitRate(proj.inputTokens, proj.cachedTokens, proj.cacheWriteTokens);

    const worktrees: ProjectWorktreeDetail[] = [...proj.worktrees.values()]
      .map((w) => ({
        workspace_key: w.workspaceKey,
        label: extractWorkspaceDisplayName(w.workspaceKey),
        turns: w.turns,
        total_tokens: w.totalTokens,
        estimated_usd: roundUsd(w.estimatedUsd),
        share_pct: proj.estimatedUsd > 0
          ? round1((w.estimatedUsd / proj.estimatedUsd) * 100)
          : (proj.totalTokens > 0 ? round1((w.totalTokens / proj.totalTokens) * 100) : 0),
        last_active_at: w.lastActiveAt,
      }))
      .sort((a, b) => b.estimated_usd - a.estimated_usd || b.total_tokens - a.total_tokens || a.workspace_key.localeCompare(b.workspace_key));

    const topModels = [...proj.models.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([m]) => m);

    const exceedsShare = shareAlertPct > 0 && grandTurns > 0 && costSharePct >= shareAlertPct;
    const exceedsUsd = usdAlert > 0 && estUsd >= usdAlert;

    const item: ProjectAttributionItem = {
      project_id: proj.projectId,
      project_key: proj.projectKey,
      project_name: extractWorkspaceDisplayName(proj.projectKey),
      project_path: proj.isUnassigned ? '' : proj.projectKey,
      is_unassigned: proj.isUnassigned,
      host_label: proj.hostLabel,
      environment_kind: proj.envKind,
      turns: proj.turns,
      input_tokens: proj.inputTokens,
      output_tokens: proj.outputTokens,
      cached_tokens: proj.cachedTokens,
      cache_write_tokens: proj.cacheWriteTokens,
      total_tokens: proj.totalTokens,
      cache_hit_rate_pct: cacheHitRatePct,
      estimated_usd: estUsd,
      cost_share_pct: costSharePct,
      token_share_pct: tokenSharePct,
      worktree_count: worktrees.length,
      worktrees,
      models: topModels,
      last_active_at: proj.lastActiveAt,
      ...(exceedsShare ? { exceeds_share_alert: true } : {}),
      ...(exceedsUsd ? { exceeds_usd_alert: true } : {}),
    };
    projects.push(item);

    if (exceedsShare) {
      alerts.push({
        project_id: item.project_id,
        project_key: item.project_key,
        project_name: item.project_name,
        host_label: item.host_label,
        kind: 'share',
        actualValue: costSharePct,
        thresholdValue: shareAlertPct,
        cost_share_pct: costSharePct,
        estimated_usd: estUsd,
      });
    }
    if (exceedsUsd) {
      alerts.push({
        project_id: item.project_id,
        project_key: item.project_key,
        project_name: item.project_name,
        host_label: item.host_label,
        kind: 'usd',
        actualValue: estUsd,
        thresholdValue: usdAlert,
        cost_share_pct: costSharePct,
        estimated_usd: estUsd,
      });
    }
  }

  projects.sort((a, b) => {
    switch (sortBy) {
      case 'share':
        return b.cost_share_pct - a.cost_share_pct || b.estimated_usd - a.estimated_usd || a.project_key.localeCompare(b.project_key);
      case 'cache_hit_rate':
        return b.cache_hit_rate_pct - a.cache_hit_rate_pct || b.estimated_usd - a.estimated_usd || a.project_key.localeCompare(b.project_key);
      case 'turns':
        return b.turns - a.turns || b.estimated_usd - a.estimated_usd || a.project_key.localeCompare(b.project_key);
      case 'tokens':
        return b.total_tokens - a.total_tokens || b.estimated_usd - a.estimated_usd || a.project_key.localeCompare(b.project_key);
      case 'recent':
        return b.last_active_at - a.last_active_at || b.estimated_usd - a.estimated_usd || a.project_key.localeCompare(b.project_key);
      case 'cost':
      default:
        return b.estimated_usd - a.estimated_usd || b.total_tokens - a.total_tokens || a.project_key.localeCompare(b.project_key);
    }
  });

  const hosts: HostAttributionItem[] = [...hostMap.values()]
    .map((h) => ({
      host_label: h.hostLabel,
      environment_kind: h.envKind,
      project_count: h.projectKeys.size,
      turns: h.turns,
      input_tokens: h.inputTokens,
      output_tokens: h.outputTokens,
      cached_tokens: h.cachedTokens,
      cache_write_tokens: h.cacheWriteTokens,
      total_tokens: h.totalTokens,
      cache_hit_rate_pct: calcCacheHitRate(h.inputTokens, h.cachedTokens, h.cacheWriteTokens),
      estimated_usd: roundUsd(h.estimatedUsd),
      cost_share_pct: grandUsd > 0
        ? round1((h.estimatedUsd / grandUsd) * 100)
        : (grandTotal > 0 ? round1((h.totalTokens / grandTotal) * 100) : 0),
      token_share_pct: grandTotal > 0 ? round1((h.totalTokens / grandTotal) * 100) : 0,
      last_active_at: h.lastActiveAt,
    }))
    .sort((a, b) => b.estimated_usd - a.estimated_usd || b.total_tokens - a.total_tokens || a.host_label.localeCompare(b.host_label));

  const runway = computeWeeklyRunway({
    events: filteredForRunway,
    prices,
    rateLocks: options.rateLocks,
    quotaHistoryPoints: options.quotaHistoryPoints,
    accountEmail: options.activeAccountEmail,
    currentWeeklyRemainingPct: options.currentWeeklyRemainingPct,
    weeklyResetTime: options.weeklyResetTime,
    impliedFullWeeklyUsd: options.impliedFullWeeklyUsd,
    nowSec,
  });

  const report: ProjectAttributionReport = {
    schemaVersion: 1,
    period,
    mergeWorktrees,
    sortBy,
    privacyMasked: false,
    generatedAt: nowSec,
    thresholds: {
      projectWeeklyShareAlertPct: shareAlertPct,
      projectWeeklyUsdAlert: usdAlert,
    },
    totals: {
      project_count: projects.length,
      host_count: hosts.length,
      turns: grandTurns,
      input_tokens: grandInput,
      output_tokens: grandOutput,
      cached_tokens: grandCached,
      cache_write_tokens: grandCacheWrite,
      total_tokens: grandTotal,
      cache_hit_rate_pct: calcCacheHitRate(grandInput, grandCached, grandCacheWrite),
      estimated_usd: roundUsd(grandUsd),
      unassigned_turns: unassignedTurns,
      unassigned_usd: roundUsd(unassignedUsd),
    },
    projects,
    hosts,
    runway,
    alerts,
  };

  return options.privacyMasked ? applyPrivacyMaskToAttributionReport(report, true) : report;
}

/**
 * 确定性全局隐私脱敏映射（联动 Ctrl+Shift+M）：
 * 将真实工作区路径与 SSH 主机名确定性掩码为 `Project #1` / `Project #2` 与 `Remote #1` / `Remote #2`，
 * 彻底抹除 IPC 投影、页面渲染与导出报表中的目录名、真实路径与内网主机名。
 */
export function applyPrivacyMaskToAttributionReport(
  report: ProjectAttributionReport,
  enabled: boolean,
): ProjectAttributionReport {
  if (!enabled) {
    return report;
  }
  // Idempotency guard: if already masked, return cloned structure without double-renaming
  if (report.privacyMasked) {
    return {
      ...report,
      projects: report.projects.map((p) => ({ ...p, worktrees: p.worktrees.map((w) => ({ ...w })), models: [...p.models] })),
      hosts: report.hosts.map((h) => ({ ...h })),
      alerts: report.alerts.map((a) => ({ ...a })),
      runway: { ...report.runway },
      totals: { ...report.totals },
      thresholds: { ...report.thresholds },
    };
  }

  // Deterministic ordering by canonical key so Project #N and Remote #N are stable regardless of sort mode
  const sshHostKeys = [...new Set(
    [
      ...report.hosts.filter((h) => h.environment_kind === 'ssh' || h.host_label !== LOCAL_HOST_LABEL).map((h) => h.host_label),
      ...report.projects.filter((p) => p.environment_kind === 'ssh' || p.host_label !== LOCAL_HOST_LABEL).map((p) => p.host_label),
    ].filter(Boolean),
  )].sort((a, b) => a.localeCompare(b));

  const hostAliasByRaw = new Map<string, string>();
  sshHostKeys.forEach((rawHost, idx) => {
    hostAliasByRaw.set(rawHost, `Remote #${idx + 1}`);
  });
  const maskHost = (host: string, kind: 'local' | 'ssh'): string => {
    if (kind === 'local' && host === LOCAL_HOST_LABEL) return LOCAL_HOST_LABEL;
    return hostAliasByRaw.get(host) ?? (host === LOCAL_HOST_LABEL ? LOCAL_HOST_LABEL : 'Remote #1');
  };

  const nonUnassignedKeys = [...new Set(
    report.projects
      .filter((p) => !p.is_unassigned && p.project_key !== UNASSIGNED_WORKSPACE_KEY)
      .map((p) => p.project_key),
  )].sort((a, b) => a.localeCompare(b));

  const projectAliasByRaw = new Map<string, { index: number; label: string; maskedKey: string }>();
  nonUnassignedKeys.forEach((rawKey, idx) => {
    const index = idx + 1;
    projectAliasByRaw.set(rawKey, {
      index,
      label: `Project #${index}`,
      maskedKey: `masked:project-${index}`,
    });
  });

  const maskedProjects: ProjectAttributionItem[] = report.projects.map((p) => {
    const maskedHost = maskHost(p.host_label, p.environment_kind);
    if (p.is_unassigned || p.project_key === UNASSIGNED_WORKSPACE_KEY) {
      return {
        ...p,
        project_key: UNASSIGNED_WORKSPACE_KEY,
        project_name: '未归属 / CLI',
        project_path: '',
        host_label: maskedHost,
        worktrees: p.worktrees.map((w, idx) => ({
          ...w,
          workspace_key: UNASSIGNED_WORKSPACE_KEY,
          label: idx === 0 ? '未归属 / CLI' : `未归属 / CLI #${idx + 1}`,
        })),
        models: [...p.models],
      };
    }
    const alias = projectAliasByRaw.get(p.project_key) ?? { index: 1, label: 'Project #1', maskedKey: 'masked:project-1' };
    const sortedWorktrees = [...p.worktrees].sort((a, b) => a.workspace_key.localeCompare(b.workspace_key));
    const wtAliasMap = new Map<string, { key: string; label: string }>();
    sortedWorktrees.forEach((w, idx) => {
      wtAliasMap.set(w.workspace_key, {
        key: `${alias.maskedKey}:wt-${idx + 1}`,
        label: sortedWorktrees.length > 1 ? `${alias.label} / Worktree #${idx + 1}` : alias.label,
      });
    });
    return {
      ...p,
      project_key: alias.maskedKey,
      project_name: alias.label,
      project_path: alias.label,
      host_label: maskedHost,
      worktrees: p.worktrees.map((w) => {
        const wa = wtAliasMap.get(w.workspace_key) ?? { key: `${alias.maskedKey}:wt-1`, label: alias.label };
        return {
          ...w,
          workspace_key: wa.key,
          label: wa.label,
        };
      }),
      models: [...p.models],
    };
  });

  const maskedHosts: HostAttributionItem[] = report.hosts.map((h) => ({
    ...h,
    host_label: maskHost(h.host_label, h.environment_kind),
  }));

  const maskedAlerts: ProjectWeeklyAlertTrigger[] = report.alerts.map((a) => {
    const maskedHost = a.host_label === LOCAL_HOST_LABEL ? LOCAL_HOST_LABEL : (hostAliasByRaw.get(a.host_label) ?? 'Remote #1');
    const alias = a.project_key === UNASSIGNED_WORKSPACE_KEY
      ? { label: '未归属 / CLI', maskedKey: UNASSIGNED_WORKSPACE_KEY }
      : (projectAliasByRaw.get(a.project_key) ?? { label: 'Project #1', maskedKey: 'masked:project-1' });
    return {
      ...a,
      project_key: alias.maskedKey,
      project_name: alias.label,
      host_label: maskedHost,
    };
  });

  return {
    ...report,
    privacyMasked: true,
    totals: { ...report.totals },
    thresholds: { ...report.thresholds },
    runway: { ...report.runway },
    projects: maskedProjects,
    hosts: maskedHosts,
    alerts: maskedAlerts,
  };
}

function escapeMarkdownCell(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function hostDisplayForReport(hostLabel: string, envKind: 'local' | 'ssh', isEn: boolean): string {
  if (envKind === 'local' && hostLabel === LOCAL_HOST_LABEL) {
    return isEn ? 'Local' : '本机';
  }
  return hostLabel;
}

function projectNameForReport(p: ProjectAttributionItem, isEn: boolean): string {
  if (p.is_unassigned) {
    return isEn ? 'Unassigned / CLI' : '未归属 / CLI';
  }
  return p.project_name;
}

/**
 * 导出项目 / 环境成本 CSV 报表（含 UTF-8 BOM、复用 `core/csv.ts` 与公式注入转义、严格遵循隐私脱敏开关）。
 */
export function formatProjectAttributionCsv(
  report: ProjectAttributionReport,
  options?: { locale?: string; privacyMasked?: boolean },
): string {
  const isEn = options?.locale === 'en';
  const effective = options?.privacyMasked === true
    ? applyPrivacyMaskToAttributionReport(report, true)
    : report;

  const headers = isEn
    ? [
        'Scope',
        'Name',
        'Host',
        'Worktrees',
        'Turns',
        'Input Tokens',
        'Cache Read Tokens',
        'Output Tokens',
        'Total Tokens',
        'Cache Hit Rate (%)',
        'Est. Cost (USD)',
        'Cost Share (%)',
      ]
    : [
        '维度',
        '项目 / 环境',
        '宿主',
        'Worktree 数',
        '轮次数',
        '输入 Token',
        '缓存读取 Token',
        '输出 Token',
        '总 Token',
        '缓存命中率(%)',
        '估算费用(USD)',
        '周期占比(%)',
      ];

  const rows: Array<Array<string | number>> = [];

  for (const p of effective.projects) {
    rows.push([
      escapeCsvFormulaCell(isEn ? 'Project' : '项目'),
      escapeCsvFormulaCell(projectNameForReport(p, isEn)),
      escapeCsvFormulaCell(hostDisplayForReport(p.host_label, p.environment_kind, isEn)),
      p.worktree_count,
      p.turns,
      p.input_tokens,
      p.cached_tokens,
      p.output_tokens,
      p.total_tokens,
      p.cache_hit_rate_pct,
      round2(p.estimated_usd),
      p.cost_share_pct,
    ]);
  }

  for (const h of effective.hosts) {
    rows.push([
      escapeCsvFormulaCell(isEn ? 'Host' : '宿主'),
      escapeCsvFormulaCell(hostDisplayForReport(h.host_label, h.environment_kind, isEn)),
      escapeCsvFormulaCell(h.environment_kind === 'ssh' ? 'SSH' : (isEn ? 'Local' : '本机')),
      h.project_count,
      h.turns,
      h.input_tokens,
      h.cached_tokens,
      h.output_tokens,
      h.total_tokens,
      h.cache_hit_rate_pct,
      round2(h.estimated_usd),
      h.cost_share_pct,
    ]);
  }

  return '\uFEFF' + toCsv(headers, rows);
}

/**
 * 导出项目 / 环境成本与周配额续航 Markdown 报表（严格遵循隐私脱敏开关）。
 */
export function formatProjectAttributionMarkdown(
  report: ProjectAttributionReport,
  options?: { locale?: string; privacyMasked?: boolean },
): string {
  const isEn = options?.locale === 'en';
  const effective = options?.privacyMasked === true
    ? applyPrivacyMaskToAttributionReport(report, true)
    : report;

  const periodLabel = isEn
    ? (effective.period === 'week' ? 'Last 7 Days' : effective.period === 'month' ? 'Last 30 Days' : 'All Time')
    : (effective.period === 'week' ? '近 7 天（本周）' : effective.period === 'month' ? '近 30 天（本月）' : '全部历史');

  const lines: string[] = [];
  lines.push(isEn ? '# AntigravityBox Project & Environment Cost Attribution' : '# AntigravityBox 项目与环境成本归因报表');
  lines.push('');
  lines.push(`- ${isEn ? 'Period' : '统计周期'}: ${periodLabel}`);
  lines.push(`- ${isEn ? 'Generated At' : '生成时间'}: ${new Date(effective.generatedAt * 1000).toISOString()}`);
  lines.push(`- ${isEn ? 'Git Worktree Merge' : 'Git Worktree 自动合并'}: ${effective.mergeWorktrees ? (isEn ? 'Enabled' : '已开启') : (isEn ? 'Disabled' : '已关闭')}`);
  lines.push(`- ${isEn ? 'Privacy Mask' : '隐私脱敏模式'}: ${effective.privacyMasked ? (isEn ? 'Enabled' : '已开启') : (isEn ? 'Off' : '关闭')}`);
  lines.push(`- ${isEn ? 'Total Est. Cost' : '周期总估算费用'}: $${round2(effective.totals.estimated_usd).toFixed(2)} (${effective.totals.turns} ${isEn ? 'turns' : '轮'}, ${effective.totals.total_tokens} tokens, ${isEn ? 'Cache Hit' : '缓存命中'} ${effective.totals.cache_hit_rate_pct}%)`);
  lines.push('');

  // Weekly Runway Planner
  const r = effective.runway;
  lines.push(isEn ? '## Weekly Quota Runway Planner' : '## 周配额续航规划器');
  lines.push('');
  const statusMapZh: Record<WeeklyRunwayStatus, string> = {
    safe: '安全',
    tight: '偏紧',
    critical: '高危',
    insufficient_data: '数据不足',
  };
  const statusMapEn: Record<WeeklyRunwayStatus, string> = {
    safe: 'Safe',
    tight: 'Tight',
    critical: 'Critical',
    insufficient_data: 'Insufficient Data',
  };
  lines.push(`- ${isEn ? 'Risk Status' : '风险状态'}: **${isEn ? statusMapEn[r.status] : statusMapZh[r.status]}**`);
  if (r.currentWeeklyRemainingPct !== null) {
    lines.push(`- ${isEn ? 'Current Weekly Remaining' : '当前周配额余量'}: ${r.currentWeeklyRemainingPct}%`);
  }
  if (r.dailyBurnPct !== null || r.dailyBurnUsd !== null) {
    const parts: string[] = [];
    if (r.dailyBurnPct !== null) parts.push(`${r.dailyBurnPct}%/${isEn ? 'day' : '天'}`);
    if (r.dailyBurnUsd !== null) parts.push(`$${round2(r.dailyBurnUsd).toFixed(2)}/${isEn ? 'day' : '天'}`);
    lines.push(`- ${isEn ? 'Smoothed Daily Burn' : '平滑日均消耗'}: ${parts.join(' · ')}`);
  }
  if (r.hoursBeforeReset !== null && r.hoursBeforeReset > 0) {
    lines.push(`- ${isEn ? 'Projected Cap Hit' : '预计触顶时间'}: ${r.projectedExhaustAtIso ?? '—'} (${isEn ? `${r.hoursBeforeReset}h before reset` : `早于重置约 ${r.hoursBeforeReset} 小时`})`);
  } else if (r.projectedRemainingAtResetPct !== null) {
    lines.push(`- ${isEn ? 'Projected Remaining at Reset' : '预计重置前剩余配额'}: ${r.projectedRemainingAtResetPct}%`);
  }
  lines.push(`- ${isEn ? 'Recommendation' : '行动建议'}: ${isEn ? r.recommendationTextEn : r.recommendationText}`);
  lines.push('');

  // Projects table
  lines.push(isEn ? '## Cost Attribution by Project' : '## 按项目成本归因');
  lines.push('');
  if (effective.projects.length === 0) {
    lines.push(isEn ? '_No project usage records in this period._' : '_当前周期暂无项目用量记录。_');
  } else {
    lines.push(isEn
      ? '| Project | Host | Worktrees | Turns | Input | Cache Read | Output | Cache Hit | Est. USD | Share |'
      : '| 项目 | 宿主 | Worktree | 轮次 | 输入 | 缓存读取 | 输出 | 缓存命中 | 估算费用 | 占比 |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const p of effective.projects) {
      lines.push(
        `| ${escapeMarkdownCell(projectNameForReport(p, isEn))} | ${escapeMarkdownCell(hostDisplayForReport(p.host_label, p.environment_kind, isEn))} | ${p.worktree_count} | ${p.turns} | ${p.input_tokens} | ${p.cached_tokens} | ${p.output_tokens} | ${p.cache_hit_rate_pct}% | $${round2(p.estimated_usd).toFixed(2)} | ${p.cost_share_pct}% |`,
      );
    }
  }
  lines.push('');

  // Hosts table
  lines.push(isEn ? '## Cost Attribution by Host / Environment' : '## 按宿主 / 环境成本归因');
  lines.push('');
  if (effective.hosts.length === 0) {
    lines.push(isEn ? '_No host records in this period._' : '_当前周期暂无宿主记录。_');
  } else {
    lines.push(isEn
      ? '| Host | Type | Projects | Turns | Total Tokens | Cache Hit | Est. USD | Share |'
      : '| 宿主 | 类型 | 项目数 | 轮次 | 总 Token | 缓存命中 | 估算费用 | 占比 |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const h of effective.hosts) {
      lines.push(
        `| ${escapeMarkdownCell(hostDisplayForReport(h.host_label, h.environment_kind, isEn))} | ${h.environment_kind === 'ssh' ? 'SSH' : (isEn ? 'Local' : '本机')} | ${h.project_count} | ${h.turns} | ${h.total_tokens} | ${h.cache_hit_rate_pct}% | $${round2(h.estimated_usd).toFixed(2)} | ${h.cost_share_pct}% |`,
      );
    }
  }
  lines.push('');

  return lines.join('\n');
}
