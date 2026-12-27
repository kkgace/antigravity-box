#!/usr/bin/env node
/**
 * AntigravityBox — P0-3 原生 `agy` CLI 零依赖状态栏（Zero-Dep CLI Statusline）。
 *
 * 硬约束：
 * 1. 零第三方依赖、严禁派生任何子进程（不调用 `git.exe`）、严禁发起任何网络请求；
 * 2. 宽容解析 `agy` stdin JSON（空 stdin、畸形 JSON 或超时均优雅降级）；
 * 3. 纯文件系统向上查找 `.git/HEAD`（完整兼容普通仓库目录与 git worktree `.git` 指针文件）；
 * 4. 内置 4 套紧凑 ANSI 主题（`minimal` / `compact` / `powerline` / `plain`），遵循 `NO_COLOR`；
 * 5. 输出严格单行，冷启动与渲染耗时控制在毫秒级。
 */
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  readStatuslineSnapshot,
  sanitizeStatuslineText,
  type StatuslineSnapshot,
  type StatuslineSnapshotReadStatus,
} from './statusline-snapshot.js';

export const STATUSLINE_THEMES = ['minimal', 'compact', 'powerline', 'plain'] as const;
export type StatuslineTheme = (typeof STATUSLINE_THEMES)[number];
export const DEFAULT_STATUSLINE_THEME: StatuslineTheme = 'minimal';
export const STATUSLINE_THEME_ENV_VAR = 'ANTIGRAVITYBOX_STATUSLINE_THEME';

const MAX_STDIN_BYTES = 64 * 1024;
const DEFAULT_STDIN_TIMEOUT_MS = 120;
const MAX_GIT_SEARCH_DEPTH = 20;
const MAX_GIT_FILE_BYTES = 4096;
const MAX_BRANCH_DISPLAY_LEN = 32;

// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export interface ParsedStdinContext {
  cwd: string | null;
  modelShort: string | null;
  contextPct: number | null;
  cacheTtlSec: number | null;
  costUsd: number | null;
  gitBranchHint: string | null;
}

export interface RenderCliStatuslineInput {
  snapshot?: StatuslineSnapshot | null;
  snapshotStatus?: StatuslineSnapshotReadStatus;
  stale?: boolean;
  ageMs?: number | null;
  stdin?: ParsedStdinContext | null;
  gitBranch?: string | null;
  theme?: StatuslineTheme | string;
  noColor?: boolean;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}

export interface ParsedCliArgs {
  theme?: StatuslineTheme;
  snapshotPath?: string;
  cwd?: string;
  staleThresholdMs?: number;
  noColor: boolean;
}

export interface RunCliStatuslineOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdin?: Readable & { isTTY?: boolean };
  stdout?: Writable;
  cwd?: string;
  snapshotPath?: string;
  stateDir?: string;
  nowMs?: number;
  stdinTimeoutMs?: number;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  brightWhite: '\x1b[97m',
  bgBlue: '\x1b[44m',
  bgCyan: '\x1b[46m',
  bgGreen: '\x1b[42m',
  bgYellow: '\x1b[43m',
  bgRed: '\x1b[41m',
  bgMagenta: '\x1b[45m',
  bgGray: '\x1b[100m',
  black: '\x1b[30m',
} as const;

/** 剥离字符串中的 ANSI 逃逸码（便于纯文本预览与测试断言）。 */
export function stripAnsi(text: string): string {
  return String(text ?? '').replace(ANSI_CSI_RE, '');
}

/** 规范化主题名，非法或空值回退为 `minimal`。 */
export function normalizeStatuslineTheme(raw: unknown): StatuslineTheme {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if ((STATUSLINE_THEMES as readonly string[]).includes(lower)) {
      return lower as StatuslineTheme;
    }
  }
  return DEFAULT_STATUSLINE_THEME;
}

/** 遵循 no-color.org 规范：存在且非空 `NO_COLOR` 时禁用 ANSI 颜色。 */
export function isNoColorEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env.NO_COLOR === 'string' && env.NO_COLOR.length > 0;
}

/** 解析 CLI 命令行参数。 */
export function parseCliStatuslineArgs(argv: readonly string[]): ParsedCliArgs {
  const result: ParsedCliArgs = { noColor: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--no-color') {
      result.noColor = true;
    } else if (arg.startsWith('--theme=')) {
      result.theme = normalizeStatuslineTheme(arg.slice('--theme='.length));
    } else if (arg === '--theme' && i + 1 < argv.length) {
      result.theme = normalizeStatuslineTheme(argv[++i]);
    } else if (arg.startsWith('--snapshot=')) {
      const val = arg.slice('--snapshot='.length).trim();
      if (val) result.snapshotPath = val;
    } else if (arg === '--snapshot' && i + 1 < argv.length) {
      const val = (argv[++i] ?? '').trim();
      if (val) result.snapshotPath = val;
    } else if (arg.startsWith('--cwd=')) {
      const val = arg.slice('--cwd='.length).trim();
      if (val) result.cwd = val;
    } else if (arg === '--cwd' && i + 1 < argv.length) {
      const val = (argv[++i] ?? '').trim();
      if (val) result.cwd = val;
    } else if (arg.startsWith('--stale-ms=')) {
      const n = Number(arg.slice('--stale-ms='.length));
      if (Number.isFinite(n) && n > 0) result.staleThresholdMs = Math.round(n);
    } else if (arg === '--stale-ms' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) result.staleThresholdMs = Math.round(n);
    }
  }
  return result;
}

function asFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function shortenModelName(raw: unknown): string | null {
  const safe = sanitizeStatuslineText(raw, 80);
  if (!safe) return null;
  let short = safe
    .replace(/^models\//i, '')
    .replace(/^anthropic\//i, '')
    .replace(/^google\//i, '')
    .replace(/^claude-/i, '')
    .replace(/^gemini-/i, 'gem-')
    .replace(/-\d{8}$/, '');
  if (short.length > 24) {
    short = `${short.slice(0, 23)}…`;
  }
  return short || null;
}

/**
 * 宽容解析 `agy` CLI 从 stdin 传入的 JSON 上下文。
 * 空字符串、非对象或畸形 JSON 均返回空上下文字段，绝不抛错。
 */
export function parseStdinContextJson(raw: string): ParsedStdinContext {
  const empty: ParsedStdinContext = {
    cwd: null,
    modelShort: null,
    contextPct: null,
    cacheTtlSec: null,
    costUsd: null,
    gitBranchHint: null,
  };
  const trimmed = String(raw ?? '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return empty;
  }
  const obj = parsed as Record<string, unknown>;

  // cwd（仅用于本地查找 .git/HEAD，绝不打印到状态栏输出中）
  const workspace =
    obj.workspace && typeof obj.workspace === 'object' && !Array.isArray(obj.workspace)
      ? (obj.workspace as Record<string, unknown>)
      : null;
  const rawCwd =
    (typeof obj.cwd === 'string' && obj.cwd.trim()) ||
    (typeof workspace?.current_dir === 'string' && workspace.current_dir.trim()) ||
    (typeof workspace?.project_dir === 'string' && workspace.project_dir.trim()) ||
    (typeof obj.project_dir === 'string' && obj.project_dir.trim()) ||
    (typeof obj.directory === 'string' && obj.directory.trim()) ||
    null;

  // model
  let rawModel: unknown = null;
  if (typeof obj.model === 'string') {
    rawModel = obj.model;
  } else if (obj.model && typeof obj.model === 'object' && !Array.isArray(obj.model)) {
    const m = obj.model as Record<string, unknown>;
    rawModel = m.display_name ?? m.displayName ?? m.short_name ?? m.name ?? m.id ?? null;
  } else if (typeof obj.modelShort === 'string') {
    rawModel = obj.modelShort;
  }

  // context percentage
  let contextPct: number | null = null;
  const ctxObj =
    obj.context_window && typeof obj.context_window === 'object' && !Array.isArray(obj.context_window)
      ? (obj.context_window as Record<string, unknown>)
      : null;
  const directPct =
    asFiniteNumber(ctxObj?.used_percentage) ??
    asFiniteNumber(ctxObj?.usedPercentage) ??
    asFiniteNumber(obj.contextPct) ??
    asFiniteNumber(obj.context_pct) ??
    asFiniteNumber(obj.context_percent);
  if (directPct !== null) {
    contextPct = Math.round(Math.max(0, Math.min(100, directPct)) * 10) / 10;
  } else if (ctxObj) {
    const total = asFiniteNumber(ctxObj.context_window_size) ?? asFiniteNumber(ctxObj.total_tokens);
    let used = asFiniteNumber(ctxObj.used_tokens);
    if (used === null && ctxObj.current_usage && typeof ctxObj.current_usage === 'object') {
      const cu = ctxObj.current_usage as Record<string, unknown>;
      const parts = [
        asFiniteNumber(cu.input_tokens) ?? 0,
        asFiniteNumber(cu.cache_read_input_tokens) ?? 0,
        asFiniteNumber(cu.cache_creation_input_tokens) ?? 0,
      ];
      const sum = parts[0]! + parts[1]! + parts[2]!;
      if (sum > 0) used = sum;
    }
    if (total && total > 0 && used !== null && used >= 0) {
      contextPct = Math.round(Math.max(0, Math.min(100, (used / total) * 100)) * 10) / 10;
    }
  }

  // cost
  const costObj =
    obj.cost && typeof obj.cost === 'object' && !Array.isArray(obj.cost)
      ? (obj.cost as Record<string, unknown>)
      : null;
  const rawCost =
    asFiniteNumber(costObj?.total_cost_usd) ??
    asFiniteNumber(costObj?.totalCostUsd) ??
    asFiniteNumber(obj.todayCostUsd) ??
    asFiniteNumber(obj.cost_usd);
  const costUsd = rawCost !== null && rawCost >= 0 ? Math.round(rawCost * 10000) / 10000 : null;

  // cache TTL
  const rawCacheTtl = asFiniteNumber(obj.cache_ttl_sec) ?? asFiniteNumber(obj.cacheTtlSec);
  const cacheTtlSec = rawCacheTtl !== null && rawCacheTtl >= 0 ? Math.round(rawCacheTtl) : null;

  // git branch hint
  const gitBranchHint = sanitizeStatuslineText(
    obj.git_branch ?? obj.gitBranch,
    MAX_BRANCH_DISPLAY_LEN,
  );

  return {
    cwd: rawCwd,
    modelShort: shortenModelName(rawModel),
    contextPct,
    cacheTtlSec,
    costUsd,
    gitBranchHint,
  };
}

/** 解析 `.git/HEAD` 原始文件内容为紧凑分支名或 detached HEAD 短哈希。 */
export function parseGitHeadContent(headRaw: string): string | null {
  const firstLine = String(headRaw ?? '')
    .split(/\r?\n/, 1)[0]
    ?.trim();
  if (!firstLine) return null;

  let branch: string | null = null;
  if (/^ref:\s*/i.test(firstLine)) {
    const refTarget = firstLine.replace(/^ref:\s*/i, '').trim();
    if (!refTarget) return null;
    if (refTarget.startsWith('refs/heads/')) {
      branch = refTarget.slice('refs/heads/'.length);
    } else if (refTarget.startsWith('refs/tags/')) {
      branch = `tag:${refTarget.slice('refs/tags/'.length)}`;
    } else {
      branch = refTarget;
    }
  } else if (/^[0-9a-f]{7,64}$/i.test(firstLine)) {
    branch = `@${firstLine.slice(0, 7)}`;
  }

  if (!branch) return null;
  return sanitizeStatuslineText(branch, MAX_BRANCH_DISPLAY_LEN);
}

async function readBoundedSmallFile(filePath: string, maxBytes = MAX_GIT_FILE_BYTES): Promise<string | null> {
  try {
    const st = await lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 纯文件系统向上查找 `.git/HEAD`（兼容普通仓库与 git worktree `.git` 指针文件）。
 * 严禁派生 `git.exe` 子进程；异常或非 Git 目录静默返回 `null`。
 */
export async function resolveGitBranchFromFs(
  startDir: string,
  options?: { maxDepth?: number },
): Promise<string | null> {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  const maxDepth = Math.max(1, Math.min(64, options?.maxDepth ?? MAX_GIT_SEARCH_DEPTH));
  let cursor = resolve(startDir.trim());

  for (let depth = 0; depth < maxDepth; depth++) {
    const dotGitPath = join(cursor, '.git');
    let st;
    try {
      st = await lstat(dotGitPath);
    } catch {
      st = null;
    }

    if (st) {
      if (st.isDirectory()) {
        const headRaw = await readBoundedSmallFile(join(dotGitPath, 'HEAD'));
        return headRaw ? parseGitHeadContent(headRaw) : null;
      }
      if (st.isFile() && !st.isSymbolicLink() && st.size <= MAX_GIT_FILE_BYTES) {
        const dotGitRaw = await readFile(dotGitPath, 'utf8').catch(() => null);
        if (!dotGitRaw) return null;
        const match = dotGitRaw.match(/^gitdir:\s*(.+)$/im);
        const rawGitDir = match?.[1]?.trim();
        if (!rawGitDir) return null;
        const resolvedGitDir = resolve(cursor, rawGitDir);
        const headRaw = await readBoundedSmallFile(join(resolvedGitDir, 'HEAD'));
        return headRaw ? parseGitHeadContent(headRaw) : null;
      }
      return null;
    }

    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatResetClock(resetAtMs: number | null | undefined, nowMs: number): string | null {
  if (typeof resetAtMs !== 'number' || !Number.isFinite(resetAtMs) || resetAtMs <= 0) return null;
  const d = new Date(resetAtMs);
  if (!Number.isFinite(d.getTime())) return null;
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const diffMs = resetAtMs - nowMs;
  if (diffMs > 24 * 3600 * 1000) {
    const days = Math.floor(diffMs / (24 * 3600 * 1000));
    return `+${days}d ${hhmm}`;
  }
  return hhmm;
}

function formatPctInt(pct: number): string {
  return `${Math.round(pct)}%`;
}

function formatUsd(usd: number): string {
  if (usd < 0.01 && usd > 0) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

function formatCacheTtl(sec: number): string {
  if (sec <= 0) return 'exp';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s >= 10 ? `${m}m${pad2(s)}s` : `${m}m`;
}

function formatStaleAge(ageMs: number | null | undefined): string {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 60_000) return 'stale';
  const mins = Math.floor(ageMs / 60_000);
  if (mins < 60) return `stale:${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `stale:${hrs}h`;
}

function quotaSeverity(pct: number): 'ok' | 'warn' | 'crit' {
  if (pct < 20) return 'crit';
  if (pct < 50) return 'warn';
  return 'ok';
}

function contextSeverity(pct: number): 'ok' | 'warn' | 'crit' {
  if (pct >= 80) return 'crit';
  if (pct >= 60) return 'warn';
  return 'ok';
}

function cacheSeverity(sec: number): 'ok' | 'warn' | 'crit' {
  if (sec <= 60) return 'crit';
  if (sec <= 120) return 'warn';
  return 'ok';
}

function fgForSeverity(sev: 'ok' | 'warn' | 'crit'): string {
  return sev === 'crit' ? ANSI.red : sev === 'warn' ? ANSI.yellow : ANSI.green;
}

function bgForSeverity(sev: 'ok' | 'warn' | 'crit'): string {
  return sev === 'crit'
    ? `${ANSI.bgRed}${ANSI.brightWhite}`
    : sev === 'warn'
      ? `${ANSI.bgYellow}${ANSI.black}`
      : `${ANSI.bgGreen}${ANSI.black}`;
}

interface ResolvedMetrics {
  hasSnapshot: boolean;
  snapshotStatus: StatuslineSnapshotReadStatus;
  stale: boolean;
  ageMs: number | null;
  quota5hPct: number | null;
  quota7dPct: number | null;
  resetLabel: string | null;
  contextPct: number | null;
  cacheTtlSec: number | null;
  todayCostUsd: number | null;
  modelShort: string | null;
  gitBranch: string | null;
  warnings: string[];
}

function resolveMetrics(input: RenderCliStatuslineInput): ResolvedMetrics {
  const nowMs = input.nowMs ?? Date.now();
  const snap = input.snapshot ?? null;
  const stdin = input.stdin ?? null;
  const snapshotStatus: StatuslineSnapshotReadStatus =
    input.snapshotStatus ?? (snap ? (input.stale ? 'stale' : 'fresh') : 'missing');
  const stale = input.stale ?? snapshotStatus === 'stale';
  const ageMs =
    input.ageMs !== undefined
      ? input.ageMs
      : snap
        ? Math.max(0, nowMs - snap.updatedAtMs)
        : null;

  // 若 cacheTtlSec 来自本地快照，按快照落盘至今耗时自动扣减，反映真实剩余倒计时
  let effectiveCacheTtlSec: number | null = null;
  if (stdin?.cacheTtlSec !== null && stdin?.cacheTtlSec !== undefined) {
    effectiveCacheTtlSec = stdin.cacheTtlSec;
  } else if (snap && snap.cacheTtlSec !== null) {
    const elapsedSec = Math.max(0, (nowMs - snap.updatedAtMs) / 1000);
    effectiveCacheTtlSec = Math.max(0, Math.round(snap.cacheTtlSec - elapsedSec));
  }

  const contextPct = stdin?.contextPct ?? snap?.contextPct ?? null;
  const todayCostUsd = snap?.todayCostUsd ?? stdin?.costUsd ?? null;
  const modelShort = shortenModelName(stdin?.modelShort ?? snap?.modelShort ?? null);
  const gitBranch = sanitizeStatuslineText(
    input.gitBranch ?? stdin?.gitBranchHint ?? null,
    MAX_BRANCH_DISPLAY_LEN,
  );
  const warnings = (snap?.activeWarnings ?? [])
    .map((w) => sanitizeStatuslineText(w, 32))
    .filter((w): w is string => Boolean(w));

  return {
    hasSnapshot: Boolean(snap),
    snapshotStatus,
    stale,
    ageMs,
    quota5hPct: snap?.quota5hPct ?? null,
    quota7dPct: snap?.quota7dPct ?? null,
    resetLabel: formatResetClock(snap?.resetAtMs, nowMs),
    contextPct,
    cacheTtlSec: effectiveCacheTtlSec,
    todayCostUsd,
    modelShort,
    gitBranch,
    warnings,
  };
}

/**
 * 纯函数渲染单行紧凑 CLI 状态栏（4 套主题 + `NO_COLOR` 支持）。
 * 绝不返回多行内容，绝不抛出未捕获异常。
 */
export function renderCliStatusline(input: RenderCliStatuslineInput = {}): string {
  const env = input.env ?? process.env;
  const theme = normalizeStatuslineTheme(input.theme ?? env[STATUSLINE_THEME_ENV_VAR]);
  const colorEnabled = theme !== 'plain' && !input.noColor && !isNoColorEnv(env);
  const m = resolveMetrics(input);

  const paint = (code: string, text: string): string =>
    colorEnabled ? `${code}${text}${ANSI.reset}` : text;

  let line: string;

  if (theme === 'plain' || !colorEnabled) {
    line = renderPlainLine(m, theme);
  } else if (theme === 'compact') {
    line = renderCompactLine(m, paint);
  } else if (theme === 'powerline') {
    line = renderPowerlineLine(m, paint);
  } else {
    line = renderMinimalLine(m, paint);
  }

  // 防御性保证严格单行输出；禁用颜色时强制清除任何残留 ANSI 序列
  const singleLine = line.replace(/[\r\n]+/g, ' ').trim();
  return colorEnabled ? singleLine : stripAnsi(singleLine);
}

function renderPlainLine(m: ResolvedMetrics, requestedTheme: StatuslineTheme): string {
  const isCompactStyle = requestedTheme === 'compact';
  const parts: string[] = [isCompactStyle ? 'AGB' : '[AGB]'];

  if (!m.hasSnapshot) {
    parts.push('quota:--');
  } else {
    if (m.quota5hPct !== null) {
      parts.push(
        m.resetLabel
          ? `5h:${formatPctInt(m.quota5hPct)} (${m.resetLabel})`
          : `5h:${formatPctInt(m.quota5hPct)}`,
      );
    }
    if (m.quota7dPct !== null) {
      parts.push(`7d:${formatPctInt(m.quota7dPct)}`);
    }
    if (m.quota5hPct === null && m.quota7dPct === null) {
      parts.push('quota:--');
    }
  }

  if (m.contextPct !== null) {
    parts.push(isCompactStyle ? `C:${formatPctInt(m.contextPct)}` : `ctx:${formatPctInt(m.contextPct)}`);
  }
  if (m.cacheTtlSec !== null) {
    parts.push(isCompactStyle ? `T:${formatCacheTtl(m.cacheTtlSec)}` : `cache:${formatCacheTtl(m.cacheTtlSec)}`);
  }
  if (m.todayCostUsd !== null) {
    parts.push(formatUsd(m.todayCostUsd));
  }
  if (m.modelShort) {
    parts.push(m.modelShort);
  }
  if (m.gitBranch) {
    parts.push(isCompactStyle ? `(${m.gitBranch})` : `git:${m.gitBranch}`);
  }
  if (m.stale) {
    parts.push(formatStaleAge(m.ageMs));
  }
  if (m.warnings.length > 0) {
    parts.push(m.warnings.length === 1 ? `!${m.warnings[0]}` : `!${m.warnings[0]}+${m.warnings.length - 1}`);
  }

  return parts.join(isCompactStyle ? ' ' : ' | ');
}

function renderMinimalLine(
  m: ResolvedMetrics,
  paint: (code: string, text: string) => string,
): string {
  const sep = paint(ANSI.dim, ' · ');
  const parts: string[] = [paint(`${ANSI.bold}${ANSI.cyan}`, 'AGB')];

  if (!m.hasSnapshot) {
    parts.push(paint(ANSI.dim, 'quota --'));
  } else {
    if (m.quota5hPct !== null) {
      const sev = quotaSeverity(m.quota5hPct);
      const resetSuffix = m.resetLabel ? ` ${paint(ANSI.dim, `(${m.resetLabel})`)}` : '';
      parts.push(`${paint(fgForSeverity(sev), `5h ${formatPctInt(m.quota5hPct)}`)}${resetSuffix}`);
    }
    if (m.quota7dPct !== null) {
      const sev = quotaSeverity(m.quota7dPct);
      parts.push(paint(fgForSeverity(sev), `7d ${formatPctInt(m.quota7dPct)}`));
    }
    if (m.quota5hPct === null && m.quota7dPct === null) {
      parts.push(paint(ANSI.dim, 'quota --'));
    }
  }

  if (m.contextPct !== null) {
    parts.push(paint(fgForSeverity(contextSeverity(m.contextPct)), `ctx ${formatPctInt(m.contextPct)}`));
  }
  if (m.cacheTtlSec !== null) {
    parts.push(paint(fgForSeverity(cacheSeverity(m.cacheTtlSec)), `ttl ${formatCacheTtl(m.cacheTtlSec)}`));
  }
  if (m.todayCostUsd !== null) {
    parts.push(paint(ANSI.white, formatUsd(m.todayCostUsd)));
  }
  if (m.modelShort) {
    parts.push(paint(ANSI.blue, m.modelShort));
  }
  if (m.gitBranch) {
    parts.push(paint(ANSI.magenta, m.gitBranch));
  }
  if (m.stale) {
    parts.push(paint(ANSI.yellow, formatStaleAge(m.ageMs)));
  }
  if (m.warnings.length > 0) {
    const label = m.warnings.length === 1 ? `!${m.warnings[0]}` : `!${m.warnings[0]}+${m.warnings.length - 1}`;
    parts.push(paint(`${ANSI.bold}${ANSI.red}`, label));
  }

  return parts.join(sep);
}

function renderCompactLine(
  m: ResolvedMetrics,
  paint: (code: string, text: string) => string,
): string {
  const parts: string[] = [paint(`${ANSI.bold}${ANSI.cyan}`, 'AGB')];

  if (!m.hasSnapshot) {
    parts.push(paint(ANSI.dim, 'Q:--'));
  } else {
    if (m.quota5hPct !== null) {
      const reset = m.resetLabel ? `@${m.resetLabel}` : '';
      parts.push(paint(fgForSeverity(quotaSeverity(m.quota5hPct)), `5h:${formatPctInt(m.quota5hPct)}${reset}`));
    }
    if (m.quota7dPct !== null) {
      parts.push(paint(fgForSeverity(quotaSeverity(m.quota7dPct)), `7d:${formatPctInt(m.quota7dPct)}`));
    }
    if (m.quota5hPct === null && m.quota7dPct === null) {
      parts.push(paint(ANSI.dim, 'Q:--'));
    }
  }

  if (m.contextPct !== null) {
    parts.push(paint(fgForSeverity(contextSeverity(m.contextPct)), `C:${formatPctInt(m.contextPct)}`));
  }
  if (m.cacheTtlSec !== null) {
    parts.push(paint(fgForSeverity(cacheSeverity(m.cacheTtlSec)), `T:${formatCacheTtl(m.cacheTtlSec)}`));
  }
  if (m.todayCostUsd !== null) {
    parts.push(paint(ANSI.dim, formatUsd(m.todayCostUsd)));
  }
  if (m.modelShort) {
    parts.push(paint(ANSI.blue, `[${m.modelShort}]`));
  }
  if (m.gitBranch) {
    parts.push(paint(ANSI.magenta, `(${m.gitBranch})`));
  }
  if (m.stale) {
    parts.push(paint(ANSI.yellow, `~${formatStaleAge(m.ageMs)}`));
  }
  if (m.warnings.length > 0) {
    const label = m.warnings.length === 1 ? `!${m.warnings[0]}` : `!${m.warnings[0]}+${m.warnings.length - 1}`;
    parts.push(paint(`${ANSI.bold}${ANSI.red}`, label));
  }

  return parts.join(' ');
}

function renderPowerlineLine(
  m: ResolvedMetrics,
  paint: (code: string, text: string) => string,
): string {
  const pills: string[] = [paint(`${ANSI.bold}${ANSI.bgBlue}${ANSI.brightWhite}`, ' AGB ')];

  if (!m.hasSnapshot) {
    pills.push(paint(`${ANSI.bgGray}${ANSI.brightWhite}`, ' quota -- '));
  } else {
    const quotaBits: string[] = [];
    let worstSev: 'ok' | 'warn' | 'crit' = 'ok';
    if (m.quota5hPct !== null) {
      const s = quotaSeverity(m.quota5hPct);
      worstSev = s;
      quotaBits.push(
        m.resetLabel
          ? `5h ${formatPctInt(m.quota5hPct)} (${m.resetLabel})`
          : `5h ${formatPctInt(m.quota5hPct)}`,
      );
    }
    if (m.quota7dPct !== null) {
      const s = quotaSeverity(m.quota7dPct);
      if (s === 'crit' || (s === 'warn' && worstSev === 'ok')) worstSev = s;
      quotaBits.push(`7d ${formatPctInt(m.quota7dPct)}`);
    }
    if (quotaBits.length > 0) {
      pills.push(paint(bgForSeverity(worstSev), ` ${quotaBits.join(' / ')} `));
    } else {
      pills.push(paint(`${ANSI.bgGray}${ANSI.brightWhite}`, ' quota -- '));
    }
  }

  if (m.contextPct !== null) {
    pills.push(paint(bgForSeverity(contextSeverity(m.contextPct)), ` ctx ${formatPctInt(m.contextPct)} `));
  }
  if (m.cacheTtlSec !== null) {
    pills.push(paint(bgForSeverity(cacheSeverity(m.cacheTtlSec)), ` ttl ${formatCacheTtl(m.cacheTtlSec)} `));
  }
  if (m.todayCostUsd !== null) {
    pills.push(paint(`${ANSI.bgGray}${ANSI.brightWhite}`, ` ${formatUsd(m.todayCostUsd)} `));
  }
  if (m.modelShort) {
    pills.push(paint(`${ANSI.bgCyan}${ANSI.black}`, ` ${m.modelShort} `));
  }
  if (m.gitBranch) {
    pills.push(paint(`${ANSI.bgMagenta}${ANSI.brightWhite}`, ` ${m.gitBranch} `));
  }
  if (m.stale) {
    pills.push(paint(`${ANSI.bgYellow}${ANSI.black}`, ` ${formatStaleAge(m.ageMs)} `));
  }
  if (m.warnings.length > 0) {
    const label = m.warnings.length === 1 ? `!${m.warnings[0]}` : `!${m.warnings[0]}+${m.warnings.length - 1}`;
    pills.push(paint(`${ANSI.bold}${ANSI.bgRed}${ANSI.brightWhite}`, ` ${label} `));
  }

  return pills.join(paint(ANSI.dim, '▸'));
}

/** 非阻塞有界读取 stdin（TTY 或超时均优雅返回，绝不挂起 CLI 进程）。 */
export async function readStdinBounded(
  input: Readable & { isTTY?: boolean },
  options?: { maxBytes?: number; timeoutMs?: number },
): Promise<string> {
  if (input.isTTY || input.readableEnded) return '';
  const maxBytes = Math.max(256, options?.maxBytes ?? MAX_STDIN_BYTES);
  const timeoutMs = Math.max(10, options?.timeoutMs ?? DEFAULT_STDIN_TIMEOUT_MS);

  return await new Promise<string>((resolveRead) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      input.pause();
      resolveRead(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
        total += Math.min(buf.byteLength, remaining);
      }
      if (total >= maxBytes) {
        finish();
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();

    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    input.resume();
  });
}

/** 执行一次完整 CLI 状态栏渲染并写入 stdout。 */
export async function runCliStatusline(options: RunCliStatuslineOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const parsedArgs = parseCliStatuslineArgs(argv);
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  const nowMs = options.nowMs ?? Date.now();

  const rawStdin = await readStdinBounded(input, { timeoutMs: options.stdinTimeoutMs });
  const stdinCtx = parseStdinContextJson(rawStdin);

  const effectiveCwd = parsedArgs.cwd ?? options.cwd ?? stdinCtx.cwd ?? process.cwd();
  const [snapResult, gitBranch] = await Promise.all([
    readStatuslineSnapshot({
      snapshotPath: parsedArgs.snapshotPath ?? options.snapshotPath,
      stateDir: options.stateDir,
      env,
      nowMs,
      staleThresholdMs: parsedArgs.staleThresholdMs,
    }),
    resolveGitBranchFromFs(effectiveCwd),
  ]);

  const line = renderCliStatusline({
    snapshot: snapResult.snapshot,
    snapshotStatus: snapResult.status,
    stale: snapResult.stale,
    ageMs: snapResult.ageMs,
    stdin: stdinCtx,
    gitBranch,
    theme: parsedArgs.theme,
    noColor: parsedArgs.noColor,
    env,
    nowMs,
  });

  output.write(`${line}\n`);
  return line;
}

const isDirectEntry = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return resolve(fileURLToPath(import.meta.url)) === resolve(argv1);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  void runCliStatusline().catch(() => {
    try {
      process.stdout.write('[AGB] quota:--\n');
    } catch {
      /* ignore */
    }
    process.exitCode = 0;
  });
}
