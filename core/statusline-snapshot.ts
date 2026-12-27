/**
 * AntigravityBox — P0-3 脱敏本地状态栏快照（Zero-PII Statusline Snapshot）。
 *
 * 设计约束：
 * 1. 严禁包含账号邮箱、OAuth 凭据、API Key、JWT 或敏感本机绝对路径；
 * 2. 顶层仅导入 Node 内置模块，确保 `cli-statusline.ts` 只读加载时保持毫秒级冷启动；
 * 3. 写入路径按需复用 `core/files.ts#atomicJson` 实现原子落盘，读取路径严格防御符号链接、超大文件与畸形 JSON。
 */
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const STATUSLINE_SNAPSHOT_VERSION = 1 as const;
export const STATUSLINE_SNAPSHOT_FILENAME = 'statusline-snapshot.json';
export const STATUSLINE_SNAPSHOT_ENV_VAR = 'ANTIGRAVITYBOX_STATUSLINE_SNAPSHOT';
export const STATUSLINE_STALE_MS_ENV_VAR = 'ANTIGRAVITYBOX_STATUSLINE_STALE_MS';
export const DEFAULT_STATUSLINE_STALE_MS = 10 * 60 * 1000; // 10 分钟
export const MAX_STATUSLINE_SNAPSHOT_BYTES = 32 * 1024; // 32 KB 硬上限
export const MAX_STATUSLINE_WARNINGS = 6;
export const MAX_STATUSLINE_WARNING_LEN = 48;
export const MAX_STATUSLINE_MODEL_SHORT_LEN = 40;
export const MAX_STATUSLINE_CACHE_TTL_SEC = 24 * 3600;

export interface StatuslineSnapshot {
  version: typeof STATUSLINE_SNAPSHOT_VERSION;
  updatedAtMs: number;
  quota5hPct: number | null;
  quota7dPct: number | null;
  resetAtMs: number | null;
  contextPct: number | null;
  cacheTtlSec: number | null;
  todayCostUsd: number | null;
  modelShort: string | null;
  activeWarnings: string[];
}

export interface StatuslineSnapshotInput {
  updatedAtMs?: number | null;
  quota5hPct?: number | null;
  quota7dPct?: number | null;
  resetAtMs?: number | null;
  contextPct?: number | null;
  cacheTtlSec?: number | null;
  todayCostUsd?: number | null;
  modelShort?: string | null;
  activeWarnings?: readonly string[] | null;
}

export interface StatuslineSnapshotPathOptions {
  snapshotPath?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface WriteStatuslineSnapshotOptions extends StatuslineSnapshotPathOptions {
  durability?: 'strict' | 'relaxed';
  signal?: AbortSignal;
}

export interface WriteStatuslineSnapshotResult {
  path: string;
  snapshot: StatuslineSnapshot;
}

export interface ReadStatuslineSnapshotOptions extends StatuslineSnapshotPathOptions {
  nowMs?: number;
  staleThresholdMs?: number;
  maxBytes?: number;
}

export type StatuslineSnapshotReadStatus = 'fresh' | 'stale' | 'missing' | 'invalid';

export interface StatuslineSnapshotReadResult {
  status: StatuslineSnapshotReadStatus;
  snapshot: StatuslineSnapshot | null;
  stale: boolean;
  ageMs: number | null;
  path: string;
  reason?: string;
}

// 隐私与凭据模式（与 core/conversation-export.ts 与 core/local-mcp-server.ts 保持一致，零外部依赖）
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const AUTH_HEADER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KNOWN_TOKEN_RE =
  /\b(?:agbox_mcp_[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|ya29\.[A-Za-z0-9._-]{16,}|AKIA[0-9A-Z]{16})\b/g;
const GOOGLE_REFRESH_TOKEN_RE = /\b1\/\/[A-Za-z0-9._-]{16,}\b/g;
const KV_SECRET_RE =
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|auth[_-]?token)\b(\s*[:=]\s*['"]?)([^\s'",;]{4,})(['"]?)/gi;
const FILE_URI_RE = /file:\/\/\/?[^\s'"`<>)\]]+/gi;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s'"`<>)\]]+/g;
const WIN_BSLASH_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n\s]*/g;
const WIN_SLASH_PATH_RE = /(?<![A-Za-z0-9_:/])[A-Za-z]:\/(?:[^/\r\n'"`<>|*?\s]+\/)*[^/\r\n'"`<>|*?\s]*/g;
const POSIX_SENSITIVE_PATH_RE =
  /(?<![A-Za-z0-9_])\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes|root)\/[^\s'"`<>)\r\n]+/g;

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  EMAIL_RE,
  AUTH_HEADER_RE,
  JWT_RE,
  KNOWN_TOKEN_RE,
  GOOGLE_REFRESH_TOKEN_RE,
  KV_SECRET_RE,
  FILE_URI_RE,
  UNC_PATH_RE,
  WIN_BSLASH_PATH_RE,
  WIN_SLASH_PATH_RE,
  POSIX_SENSITIVE_PATH_RE,
];

/** 判断字符串是否包含疑似邮箱、凭据、令牌或敏感本机路径。 */
export function containsSensitiveStatuslineData(input: string): boolean {
  if (!input) return false;
  for (const re of SENSITIVE_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(input)) return true;
  }
  return false;
}

/** 剥离 ANSI 控制码、邮箱、凭据与本机绝对路径，返回安全单行文本。 */
export function sanitizeStatuslineText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(AUTH_HEADER_RE, '')
    .replace(JWT_RE, '')
    .replace(KNOWN_TOKEN_RE, '')
    .replace(GOOGLE_REFRESH_TOKEN_RE, '')
    .replace(KV_SECRET_RE, '')
    .replace(EMAIL_RE, '')
    .replace(FILE_URI_RE, '')
    .replace(UNC_PATH_RE, '')
    .replace(WIN_BSLASH_PATH_RE, '')
    .replace(WIN_SLASH_PATH_RE, '')
    .replace(POSIX_SENSITIVE_PATH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return null;
  if (cleaned.length > maxLen) {
    cleaned = maxLen > 1 ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned.slice(0, maxLen);
  }
  return cleaned;
}

function clampPct(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(100, num));
  return Math.round(clamped * 10) / 10;
}

function sanitizeEpochMs(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  // 兼容误传 Unix 秒级时间戳的场景（< 1e11 视为秒）
  const ms = num < 1e11 ? Math.round(num * 1000) : Math.round(num);
  return ms > 0 ? ms : null;
}

function sanitizeNonNegativeUsd(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 10000) / 10000;
}

function sanitizeCacheTtlSec(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(MAX_STATUSLINE_CACHE_TTL_SEC, Math.round(num));
}

function sanitizeWarnings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_STATUSLINE_WARNINGS) break;
    const safe = sanitizeStatuslineText(item, MAX_STATUSLINE_WARNING_LEN);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    out.push(safe);
  }
  return out;
}

/**
 * 将任意输入规整为严格白名单、零 PII 的 `StatuslineSnapshot`。
 * 所有未知键（例如 email、token、apiKey、homePath 等）均会被彻底丢弃。
 */
export function sanitizeStatuslineSnapshot(
  input: StatuslineSnapshotInput | Record<string, unknown>,
  nowMs = Date.now(),
): StatuslineSnapshot {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const updatedAtMs = sanitizeEpochMs(src.updatedAtMs) ?? Math.max(1, Math.round(nowMs));
  return {
    version: STATUSLINE_SNAPSHOT_VERSION,
    updatedAtMs,
    quota5hPct: clampPct(src.quota5hPct),
    quota7dPct: clampPct(src.quota7dPct),
    resetAtMs: sanitizeEpochMs(src.resetAtMs),
    contextPct: clampPct(src.contextPct),
    cacheTtlSec: sanitizeCacheTtlSec(src.cacheTtlSec),
    todayCostUsd: sanitizeNonNegativeUsd(src.todayCostUsd),
    modelShort: sanitizeStatuslineText(src.modelShort, MAX_STATUSLINE_MODEL_SHORT_LEN),
    activeWarnings: sanitizeWarnings(src.activeWarnings),
  };
}

function resolveDefaultStateDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string {
  const override = env.ANTIGRAVITYBOX_STATE_DIR_OVERRIDE || env.AGRAVITYBOX_STATE_DIR_OVERRIDE;
  if (override && override.trim()) {
    return resolve(override.trim());
  }
  if (platform === 'win32') {
    const appData = env.APPDATA && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : join(home, 'AppData', 'Roaming');
    return join(appData, 'AntigravityBox');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'AntigravityBox');
  }
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : join(home, '.config');
  return join(xdg, 'AntigravityBox');
}

/**
 * 解析脱敏状态快照默认路径：
 * 优先级：`options.snapshotPath` > `options.stateDir` > `ANTIGRAVITYBOX_STATUSLINE_SNAPSHOT`
 * > `ANTIGRAVITYBOX_STATE_DIR_OVERRIDE` > AntigravityBox 用户数据目录。
 */
export function resolveStatuslineSnapshotPath(
  options: StatuslineSnapshotPathOptions = {},
): string {
  if (options.snapshotPath && options.snapshotPath.trim()) {
    return resolve(options.snapshotPath.trim());
  }
  if (options.stateDir && options.stateDir.trim()) {
    return join(resolve(options.stateDir.trim()), STATUSLINE_SNAPSHOT_FILENAME);
  }
  const env = options.env ?? process.env;
  const envSnapshotPath = env[STATUSLINE_SNAPSHOT_ENV_VAR];
  if (envSnapshotPath && envSnapshotPath.trim()) {
    return resolve(envSnapshotPath.trim());
  }
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  return join(resolveDefaultStateDir(env, platform, home), STATUSLINE_SNAPSHOT_FILENAME);
}

/** 解析陈旧过期阈值（毫秒），支持入参与环境变量覆盖。 */
export function resolveStatuslineStaleThresholdMs(options?: {
  staleThresholdMs?: number;
  env?: NodeJS.ProcessEnv;
}): number {
  if (
    typeof options?.staleThresholdMs === 'number' &&
    Number.isFinite(options.staleThresholdMs) &&
    options.staleThresholdMs > 0
  ) {
    return Math.round(options.staleThresholdMs);
  }
  const envRaw = (options?.env ?? process.env)[STATUSLINE_STALE_MS_ENV_VAR];
  if (envRaw && envRaw.trim()) {
    const parsed = Number(envRaw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return DEFAULT_STATUSLINE_STALE_MS;
}

/** 判定快照是否已超过陈旧过期阈值。 */
export function isStatuslineSnapshotStale(
  snapshot: Pick<StatuslineSnapshot, 'updatedAtMs'> | null | undefined,
  options?: { nowMs?: number; staleThresholdMs?: number; env?: NodeJS.ProcessEnv },
): boolean {
  if (!snapshot || typeof snapshot.updatedAtMs !== 'number' || !Number.isFinite(snapshot.updatedAtMs)) {
    return true;
  }
  const nowMs = options?.nowMs ?? Date.now();
  const thresholdMs = resolveStatuslineStaleThresholdMs(options);
  return nowMs - snapshot.updatedAtMs > thresholdMs;
}

/**
 * 原子写入脱敏状态栏快照。
 * 按需动态加载 `core/files.ts#atomicJson`，确保只读 CLI 进程零额外模块开销。
 */
export async function writeStatuslineSnapshot(
  input: StatuslineSnapshotInput,
  options: WriteStatuslineSnapshotOptions = {},
): Promise<WriteStatuslineSnapshotResult> {
  const targetPath = resolveStatuslineSnapshotPath(options);
  const parentStat = await lstat(dirname(targetPath)).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (parentStat && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
    throw new Error('状态栏快照父目录为符号链接或非目录，已拒绝写入');
  }

  const snapshot = sanitizeStatuslineSnapshot(input);
  const { atomicJson } = await import('./files.js');
  await atomicJson(targetPath, snapshot, options.signal, {
    durability: options.durability ?? 'strict',
  });
  return { path: targetPath, snapshot };
}

/**
 * 安全只读加载状态栏快照：
 * - 缺失返回 `status: 'missing'`；
 * - 符号链接、非普通文件、超出 32KB、畸形 JSON 或版本不匹配返回 `status: 'invalid'`；
 * - 过期返回 `status: 'stale'`（仍保留最后已知快照供状态栏优雅降级展示）。
 */
export async function readStatuslineSnapshot(
  options: ReadStatuslineSnapshotOptions = {},
): Promise<StatuslineSnapshotReadResult> {
  const targetPath = resolveStatuslineSnapshotPath(options);
  const nowMs = options.nowMs ?? Date.now();
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_STATUSLINE_SNAPSHOT_BYTES);

  let st;
  try {
    st = await lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        status: 'missing',
        snapshot: null,
        stale: false,
        ageMs: null,
        path: targetPath,
      };
    }
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'stat_failed',
    };
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'non_regular_or_symlink',
    };
  }

  if (st.size > maxBytes) {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'too_large',
    };
  }

  let rawText: string;
  try {
    rawText = await readFile(targetPath, 'utf8');
  } catch {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'read_failed',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'malformed_json',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'invalid_shape',
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.version !== STATUSLINE_SNAPSHOT_VERSION) {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'unsupported_version',
    };
  }
  const updatedAtMs = sanitizeEpochMs(obj.updatedAtMs);
  if (updatedAtMs === null) {
    return {
      status: 'invalid',
      snapshot: null,
      stale: false,
      ageMs: null,
      path: targetPath,
      reason: 'missing_updated_at',
    };
  }

  const snapshot = sanitizeStatuslineSnapshot({ ...obj, updatedAtMs }, nowMs);
  const ageMs = Math.max(0, nowMs - snapshot.updatedAtMs);
  const stale = isStatuslineSnapshotStale(snapshot, {
    nowMs,
    staleThresholdMs: options.staleThresholdMs,
    env: options.env,
  });

  return {
    status: stale ? 'stale' : 'fresh',
    snapshot,
    stale,
    ageMs,
    path: targetPath,
  };
}
