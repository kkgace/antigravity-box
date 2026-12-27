/**
 * AntigravityBox — P0-4 会话与本地配置一致性快照备份 / 换机迁移核心模块。
 *
 * 安全与隐私硬边界：
 * 1. 绝不包含任何 Google 登录凭据、OAuth token、state.vscdb 凭据表或本机 DPAPI 密文；
 * 2. 所有 SQLite 数据库（对话 `.db` 与 `usage-ledger-v2.sqlite`）均通过 Node 22 内置 `node:sqlite`
 *    只读连接 + 参数化 `VACUUM INTO` 导出为单文件一致性快照，彻底杜绝 WAL 脏拷贝；
 * 3. `mcp_config.json` 默认采用「密钥脱敏模板」模式替换 `headers`/`env` 敏感值为 `<REDACTED_ENV_*>`，
 *    完整保留模式必须显式二次确认；
 * 4. 严禁备份输出路径位于 `~/.gemini/`（或状态目录）内部，防递归打包，并执行重解析点/符号链接校验；
 * 5. 恢复前强制验证 ZIP 完整性、`manifest.json` 与全部条目 SHA-256；涉及官方对话或运行期配置前
 *    强制进程探测校验 Antigravity 已完全退出；`overwrite` 覆盖前自动将旧文件送入回收站快照可撤回。
 */
import { createHash, randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  checkFileOwner as defaultCheckFileOwner,
  defaultAntigravityAppPath,
  defaultGravityBoxCacheDir,
  defaultGravityBoxStateDir,
  isPathUnder,
  isWindows,
  moveToSystemTrash as defaultMoveToSystemTrash,
  pathsEqual,
  atomicRenameWithRetry,
  unlinkWithRetry,
} from './platform/index.js';
import { defaultGeminiDir } from '../windows/paths.js';
import {
  normalizeProcessProbeState,
  probeAntigravityRunning,
  readProcessCommands,
  type ProcessProbeState,
} from './maintenance-catalog.js';
import { isDpapiEnvelope } from '../windows/dpapi.js';
import { proxyUrlHasCredentials } from './proxy.js';
import {
  createZipBuffer,
  parseZipBuffer,
  readZipFile,
  validateZipEntryPath,
  writeZipFile,
  type ZipInputEntry,
  type ZipReadLimits,
} from './zip-archive.js';

export type BackupScope = 'conversations' | 'global_config' | 'box_data';
export type McpSecretMode = 'redacted_template' | 'full_local';
export type RestoreConflictStrategy = 'skip' | 'keep_copy' | 'overwrite';

export const ALL_BACKUP_SCOPES: readonly BackupScope[] = ['conversations', 'global_config', 'box_data'] as const;
export const BACKUP_MANIFEST_FILENAME = 'manifest.json';
export const BACKUP_FORMAT_ID = 'antigravitybox-backup-v1' as const;

export interface BackupManifestEntry {
  archivePath: string;
  scope: BackupScope;
  targetRoot: 'gemini' | 'state';
  relativeTargetPath: string;
  kind: 'sqlite' | 'config' | 'data';
  sizeBytes: number;
  sha256: string;
  mtimeMs: number;
  redacted?: boolean;
}

export interface BackupManifest {
  schema: 1;
  format: typeof BACKUP_FORMAT_ID;
  appVersion: string;
  createdAt: string;
  platform: string;
  scopes: BackupScope[];
  mcpSecretMode: McpSecretMode;
  redactedMcpFieldCount: number;
  conversationTimeFilter?: {
    sinceMs: number | null;
    untilMs: number | null;
  };
  excludesCredentials: true;
  entryCount: number;
  totalBytes: number;
  entries: BackupManifestEntry[];
}

export type FileOwnerChecker = (filePath: string) => Promise<{
  ownedByCurrentUser: boolean;
  isReparsePoint: boolean;
  reason?: string | null;
}>;

export interface BackupCreateOptions {
  targetZipPath: string;
  scopes: BackupScope[];
  conversationSinceMs?: number | null;
  conversationUntilMs?: number | null;
  mcpSecretMode?: McpSecretMode;
  confirmFullMcpSecrets?: boolean;
  geminiDir?: string;
  stateDir?: string;
  appVersion?: string;
  checkFileOwner?: FileOwnerChecker;
}

export interface BackupCreateResult {
  ok: true;
  zipPath: string;
  zipBytes: number;
  entryCount: number;
  totalUncompressedBytes: number;
  scopes: BackupScope[];
  mcpSecretMode: McpSecretMode;
  redactedMcpFieldCount: number;
  skippedEntries: Array<{ path: string; reason: string }>;
  manifest: BackupManifest;
}

export interface RestorePreviewItem {
  archivePath: string;
  scope: BackupScope;
  targetRoot: 'gemini' | 'state';
  relativeTargetPath: string;
  kind: 'sqlite' | 'config' | 'data';
  sizeBytes: number;
  existingSizeBytes: number | null;
  status: 'new' | 'conflict' | 'skip';
  reason?: string;
  redacted?: boolean;
}

export interface RestorePreviewResult {
  ok: true;
  manifest: {
    schema: number;
    format: string;
    appVersion: string;
    createdAt: string;
    platform: string;
    scopes: BackupScope[];
    mcpSecretMode: McpSecretMode;
    redactedMcpFieldCount: number;
    entryCount: number;
    totalBytes: number;
  };
  newItems: RestorePreviewItem[];
  conflictItems: RestorePreviewItem[];
  skipItems: RestorePreviewItem[];
  counts: {
    total: number;
    newCount: number;
    conflictCount: number;
    skipCount: number;
  };
  totalBytes: number;
  requiresAntigravityStopped: boolean;
  antigravityRunning: boolean;
  processProbeUnknown: boolean;
  archiveSha256: string;
}

export interface RestoreOptions {
  zipPath: string;
  conflictStrategy: RestoreConflictStrategy;
  selectedScopes?: BackupScope[];
  expectedArchiveSha256?: string;
  geminiDir?: string;
  stateDir?: string;
  appPath?: string;
  fallbackTrashDir?: string;
  useSystemTrash?: boolean;
  zipLimits?: ZipReadLimits;
  processProbe?: () => Promise<string[] | null>;
  isAntigravityRunning?: () => Promise<boolean | ProcessProbeState>;
  moveToSystemTrash?: (paths: string[]) => Promise<unknown>;
  checkFileOwner?: FileOwnerChecker;
  onBeforeBoxLedgerOverwrite?: () => Promise<void>;
  onAfterRestore?: () => Promise<void>;
}

export interface RestoreExecutionResult {
  ok: true;
  conflictStrategy: RestoreConflictStrategy;
  writtenCount: number;
  newCount: number;
  overwrittenCount: number;
  copiedCount: number;
  skippedCount: number;
  writtenBytes: number;
  copiedFiles: Array<{ originalRelativePath: string; copyRelativePath: string }>;
  trashSnapshotId: string | null;
  trashSnapshotPath: string | null;
  movedToSystemTrash: boolean;
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

const FORBIDDEN_EXACT_NAMES_LOWER = new Set([
  'state.vscdb',
  'state.vscdb.backup',
  'state.vscdb-wal',
  'state.vscdb-shm',
  'state.vscdb-journal',
  'jetski-standalone-oauth-token',
  'antigravity-oauth-token',
  'oauth_creds.json',
  'google_accounts.json',
  'accounts.json',
  'accounts-deleted.json',
  'account-delete-commit.json',
  'account-import-commit.json',
  'cookies',
  'cookies-journal',
  'login data',
  'login data-journal',
  'network persistent state',
]);

const FORBIDDEN_DIR_SEGMENTS_LOWER = new Set([
  'accounts',
  'accounts-removed',
  'account-switch-backups',
  'updates',
  'maintenance-trash',
  'local storage',
  'session storage',
  'webstorage',
]);

const FORBIDDEN_FILENAME_RE = /(?:^account-switch-journal|oauth|refresh[_-]?token|id[_-]?token|credential|\.pem$|\.p12$|\.pfx$|\.key$|^\.env(?:\.|$)|\.(?:db|sqlite)-(?:wal|shm|journal)$|\.lock$)/i;

/** 严格拒绝任何 Google 登录凭据、OAuth token、state.vscdb、私钥、锁文件或 WAL/SHM 旁路文件。 */
export function isForbiddenCredentialPath(relPath: string): boolean {
  const normalized = String(relPath ?? '').replace(/\\/g, '/').trim();
  if (!normalized) return true;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  const lastLower = segments[segments.length - 1]!.toLowerCase();
  if (FORBIDDEN_EXACT_NAMES_LOWER.has(lastLower)) return true;
  if (FORBIDDEN_FILENAME_RE.test(lastLower)) return true;
  for (let i = 0; i < segments.length - 1; i++) {
    const segLower = segments[i]!.toLowerCase();
    if (FORBIDDEN_DIR_SEGMENTS_LOWER.has(segLower)) return true;
  }
  return false;
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function isUncOrDevicePath(raw: string): boolean {
  return (
    raw.startsWith('\\\\') ||
    raw.startsWith('//') ||
    raw.startsWith('\\??\\') ||
    /^\/\/[?.]\//.test(raw)
  );
}

function normalizeScopes(raw: unknown): BackupScope[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('请至少勾选一个需要备份或恢复的模块');
  }
  const allowed = new Set<string>(ALL_BACKUP_SCOPES);
  const picked = new Set<BackupScope>();
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item)) {
      throw new Error(`无效的备份模块: ${String(item)}`);
    }
    picked.add(item as BackupScope);
  }
  return ALL_BACKUP_SCOPES.filter((s) => picked.has(s));
}

function normalizeMcpSecretMode(raw: unknown): McpSecretMode {
  if (raw === undefined || raw === null || raw === '') return 'redacted_template';
  if (raw === 'redacted_template' || raw === 'full_local') return raw;
  throw new Error(`无效的 MCP 密钥备份模式: ${String(raw)}`);
}

function normalizeConflictStrategy(raw: unknown): RestoreConflictStrategy {
  if (raw === 'skip' || raw === 'keep_copy' || raw === 'overwrite') return raw;
  throw new Error(`无效的冲突处理策略: ${String(raw)}`);
}

const SAFE_MCP_HEADERS_LOWER = new Set([
  'content-type',
  'accept',
  'accept-language',
  'accept-encoding',
  'user-agent',
  'cache-control',
  'x-client-name',
  'x-client-version',
]);

const SENSITIVE_KEY_NAME_RE = /(?:key|token|secret|auth|pass|pwd|cred|private|bearer|cookie|session|dsn|cert|webhook|signature|signing|access|api)/i;
const SENSITIVE_VALUE_RE = /(?:^\s*(?:bearer|basic|token|digest)\s+\S+|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]+|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:https?|socks[45]h?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s:@]+:[^@\s/]+@)/i;

function formatRedactedEnvPlaceholder(keyName: string): string {
  const cleaned = keyName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned === 'KEY') return '<REDACTED_ENV_KEY>';
  return `<REDACTED_ENV_${cleaned}>`;
}

function isAlreadyRedactedPlaceholder(val: string): boolean {
  return /^<REDACTED_ENV_[A-Z0-9_]+>$/.test(val.trim());
}

/**
 * 对 `mcp_config.json` 执行密钥脱敏模板处理（默认）或完整保留。
 * 在 `redacted_template` 模式下将 `headers` 与 `env` 中的敏感值替换为 `<REDACTED_ENV_*>` 占位符。
 */
export function processMcpConfigContent(
  rawText: string,
  mode: McpSecretMode,
): { text: string; redactedCount: number; redacted: boolean } {
  if (mode === 'full_local') {
    return { text: rawText, redactedCount: 0, redacted: false };
  }

  let redactedCount = 0;

  const sanitizeMapObject = (obj: Record<string, unknown>, section: 'headers' | 'env'): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (!trimmed || isAlreadyRedactedPlaceholder(trimmed)) {
          out[k] = v;
          continue;
        }
        const keyLower = k.toLowerCase();
        const isSensitive = section === 'headers'
          ? (!SAFE_MCP_HEADERS_LOWER.has(keyLower) || SENSITIVE_VALUE_RE.test(trimmed))
          : (SENSITIVE_KEY_NAME_RE.test(k) || SENSITIVE_VALUE_RE.test(trimmed));
        if (isSensitive) {
          out[k] = formatRedactedEnvPlaceholder(k);
          redactedCount += 1;
        } else {
          out[k] = v;
        }
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const rec = node as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if ((k === 'headers' || k === 'env') && v && typeof v === 'object' && !Array.isArray(v)) {
        copy[k] = sanitizeMapObject(v as Record<string, unknown>, k);
      } else {
        copy[k] = walk(v);
      }
    }
    return copy;
  };

  try {
    const parsed = JSON.parse(rawText);
    const transformed = walk(parsed);
    return {
      text: JSON.stringify(transformed, null, 2) + '\n',
      redactedCount,
      redacted: redactedCount > 0,
    };
  } catch {
    // 畸形 JSON 降级：用正则替换疑似密钥字符串，避免明文泄露
    let fallbackCount = 0;
    const redactedText = rawText.replace(
      /("[^"]*(?:key|token|secret|auth|pass|cookie|bearer)[^"]*"\s*:\s*)"([^"\\]*(?:\\.[^"\\]*)*)"/gi,
      (_match, prefix: string, val: string) => {
        if (!val.trim() || isAlreadyRedactedPlaceholder(val)) return `${prefix}"${val}"`;
        fallbackCount += 1;
        return `${prefix}"<REDACTED_ENV_KEY>"`;
      },
    );
    return {
      text: redactedText,
      redactedCount: fallbackCount,
      redacted: fallbackCount > 0,
    };
  }
}

/** 净化 AntigravityBox 自身的 config.json：剔除任何带账密或 DPAPI 密文的代理地址。 */
export function sanitizeBoxConfigForBackup(rawText: string): { text: string; redacted: boolean } {
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { text: '{}\n', redacted: false };
    }
    const rec = parsed as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    let redacted = false;
    const allowedPlainKeys = [
      'schema',
      'appLanguage',
      'hudEnabled',
      'skinEnhance',
      'quotaRefreshMinutes',
      'antigravityProxyMode',
    ];
    for (const k of allowedPlainKeys) {
      if (rec[k] !== undefined) clean[k] = rec[k];
    }
    if (typeof rec.antigravityProxyManualUrl === 'string' && rec.antigravityProxyManualUrl.trim()) {
      const rawProxy = rec.antigravityProxyManualUrl.trim();
      if (isDpapiEnvelope(rawProxy) || proxyUrlHasCredentials(rawProxy)) {
        redacted = true;
      } else {
        clean.antigravityProxyManualUrl = rawProxy;
      }
    }
    return { text: JSON.stringify(clean, null, 2) + '\n', redacted };
  } catch {
    return { text: '{}\n', redacted: true };
  }
}

/** 校验目标备份 `.zip` 路径：拒绝相对/UNC/设备路径、符号链接与重解析点、以及位于 `~/.gemini/` 或状态目录内防递归打包。 */
export async function validateBackupTargetPath(
  rawPath: unknown,
  options: {
    geminiDir: string;
    stateDir?: string;
    checkFileOwner?: FileOwnerChecker;
  },
): Promise<string> {
  if (typeof rawPath !== 'string') {
    throw new Error('备份目标路径无效');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('备份目标路径包含非法字符');
  }
  if (isUncOrDevicePath(trimmed)) {
    throw new Error('拒绝写入 UNC 网络路径或设备路径');
  }
  if (!isAbsolute(trimmed)) {
    throw new Error('备份目标路径必须为绝对路径');
  }
  const resolvedTarget = resolve(trimmed);
  if (isUncOrDevicePath(resolvedTarget)) {
    throw new Error('拒绝写入 UNC 网络路径或设备路径');
  }
  if (!resolvedTarget.toLowerCase().endsWith('.zip')) {
    throw new Error('备份目标文件必须使用 .zip 扩展名');
  }

  const parsedRoot = parse(resolvedTarget).root;
  if (pathsEqual(resolvedTarget, parsedRoot)) {
    throw new Error('备份目标路径不能为磁盘根目录');
  }

  // 检查现有祖先链（从目标路径向上）禁止任何符号链接或目录联接
  const existingAncestors: string[] = [];
  let cursor = resolvedTarget;
  for (let depth = 0; depth < 96; depth++) {
    const st = await lstat(cursor).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error('备份目标路径或其父目录包含符号链接 / 重解析点，已拒绝写入');
      }
      if (cursor === resolvedTarget && !st.isFile()) {
        throw new Error('备份目标路径已存在且不是常规文件');
      }
      if (cursor !== resolvedTarget && !st.isDirectory()) {
        throw new Error('备份目标路径的父路径不是目录');
      }
      existingAncestors.push(cursor);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // Windows 下额外调用 Win32 FILE_FLAG_OPEN_REPARSE_POINT 核验最近已存在目录与目标文件
  const ownerCheck = options.checkFileOwner ?? (isWindows() ? defaultCheckFileOwner : undefined);
  const nearestExisting = existingAncestors[0];
  if (ownerCheck && nearestExisting) {
    const res = await ownerCheck(nearestExisting).catch(() => null);
    if (res?.isReparsePoint) {
      throw new Error('备份目标目录为 NTFS 重解析点 / 目录联接，已拒绝写入');
    }
  }

  // 计算目标的真实解析路径（经最近已存在祖先 realpath 规范化，防止通过外部联接拐进 ~/.gemini/）
  let realTarget = resolvedTarget;
  if (nearestExisting) {
    const realNearest = await realpath(nearestExisting).catch(() => nearestExisting);
    const tail = relative(nearestExisting, resolvedTarget);
    realTarget = tail ? resolve(realNearest, tail) : realNearest;
  }

  const forbiddenRoots: Array<{ dir: string; label: string }> = [
    { dir: options.geminiDir, label: '~/.gemini' },
  ];
  if (options.stateDir) {
    forbiddenRoots.push({ dir: options.stateDir, label: 'AntigravityBox 数据目录' });
  }

  for (const { dir, label } of forbiddenRoots) {
    const resolvedForbidden = resolve(dir);
    const realForbidden = await realpath(resolvedForbidden).catch(() => resolvedForbidden);
    for (const candidate of [resolvedTarget, realTarget]) {
      for (const root of [resolvedForbidden, realForbidden]) {
        if (pathsEqual(candidate, root) || isPathUnder(candidate, root)) {
          throw new Error(`禁止将备份文件保存到 ${label} 目录或其子目录内部（防止递归打包）`);
        }
      }
    }
  }

  return resolvedTarget;
}

/**
 * 使用 Node 22 内置 `node:sqlite` 以只读模式打开源 SQLite 数据库，并通过参数化 `VACUUM INTO`
 * 导出独立单文件一致性快照（自动合并当前活跃 WAL 事务，绝不修改官方 `.db` 源文件）。
 */
export async function exportSqliteConsistentBuffer(sourceDbPath: string, stagingDir: string): Promise<Buffer> {
  const st = await lstat(sourceDbPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`拒绝导出非常规文件或符号链接数据库: ${basename(sourceDbPath)}`);
  }
  const outPath = join(stagingDir, `vac-${randomUUID()}.db`);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(sourceDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    db.prepare('VACUUM INTO ?').run(outPath);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  try {
    const buf = await readFile(outPath);
    if (buf.byteLength < SQLITE_MAGIC.byteLength || !buf.subarray(0, SQLITE_MAGIC.byteLength).equals(SQLITE_MAGIC)) {
      throw new Error(`SQLite 快照头校验失败: ${basename(sourceDbPath)}`);
    }
    return buf;
  } finally {
    await unlinkWithRetry(outPath).catch(() => {});
  }
}

async function collectRegularFilesRecursive(
  baseDir: string,
  subDir: string,
  onFile: (fullPath: string, relPosixFromBase: string, mtimeMs: number) => Promise<void>,
  skipped: Array<{ path: string; reason: string }>,
  maxDepth = 12,
): Promise<void> {
  const walk = async (curDir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    const dirStat = await lstat(curDir).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });
    if (!dirStat) return;
    if (dirStat.isSymbolicLink()) {
      skipped.push({ path: relative(baseDir, curDir).replace(/\\/g, '/'), reason: 'symlink_skipped' });
      return;
    }
    if (!dirStat.isDirectory()) return;

    const names = (await readdir(curDir)).sort();
    for (const name of names) {
      const full = join(curDir, name);
      const relPosix = relative(baseDir, full).replace(/\\/g, '/');
      if (isForbiddenCredentialPath(relPosix)) {
        skipped.push({ path: relPosix, reason: 'credential_excluded' });
        continue;
      }
      const st = await lstat(full).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        skipped.push({ path: relPosix, reason: 'symlink_skipped' });
        continue;
      }
      if (st.isDirectory()) {
        await walk(full, depth + 1);
      } else if (st.isFile()) {
        await onFile(full, relPosix, st.mtimeMs);
      }
    }
  };

  await walk(join(baseDir, subDir), 0);
}

/**
 * 创建一致性快照备份 `.zip` 归档（带 `manifest.json` 与逐文件 SHA-256 校验）。
 */
export async function createBackupArchive(options: BackupCreateOptions): Promise<BackupCreateResult> {
  const scopes = normalizeScopes(options.scopes);
  const mcpSecretMode = normalizeMcpSecretMode(options.mcpSecretMode);
  if (mcpSecretMode === 'full_local' && options.confirmFullMcpSecrets !== true) {
    throw new Error('选择「本机完整保留」MCP 密钥模式前必须经过显式二次确认');
  }

  const geminiDir = resolve(options.geminiDir ?? defaultGeminiDir());
  const stateDir = resolve(options.stateDir ?? defaultGravityBoxStateDir());
  const targetZipPath = await validateBackupTargetPath(options.targetZipPath, {
    geminiDir,
    stateDir,
    checkFileOwner: options.checkFileOwner,
  });

  const sinceMs = typeof options.conversationSinceMs === 'number' && Number.isFinite(options.conversationSinceMs)
    ? options.conversationSinceMs
    : null;
  const untilMs = typeof options.conversationUntilMs === 'number' && Number.isFinite(options.conversationUntilMs)
    ? options.conversationUntilMs
    : null;
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    throw new Error('对话时间范围无效：起始时间不能晚于结束时间');
  }

  const stagingDir = await mkdtemp(join(tmpdir(), 'agbox-backup-stage-'));
  const skippedEntries: Array<{ path: string; reason: string }> = [];
  const manifestEntries: BackupManifestEntry[] = [];
  const zipEntries: ZipInputEntry[] = [];
  const seenArchivePaths = new Set<string>();
  let redactedMcpFieldCount = 0;

  const pushEntry = (
    item: Omit<BackupManifestEntry, 'sizeBytes' | 'sha256'>,
    data: Buffer,
  ) => {
    const cleanArchivePath = validateZipEntryPath(item.archivePath);
    if (isForbiddenCredentialPath(item.relativeTargetPath) || isForbiddenCredentialPath(cleanArchivePath)) {
      skippedEntries.push({ path: item.relativeTargetPath, reason: 'credential_excluded' });
      return;
    }
    const lowerKey = cleanArchivePath.toLowerCase();
    if (seenArchivePaths.has(lowerKey)) return;
    seenArchivePaths.add(lowerKey);

    manifestEntries.push({
      ...item,
      archivePath: cleanArchivePath,
      sizeBytes: data.byteLength,
      sha256: sha256Hex(data),
    });
    zipEntries.push({
      path: cleanArchivePath,
      data,
      mtime: item.mtimeMs,
    });
  };

  try {
    // 1. 对话历史：使用 node:sqlite VACUUM INTO 一致性导出
    if (scopes.includes('conversations')) {
      for (const productDir of ['antigravity', 'antigravity-cli']) {
        const convDir = join(geminiDir, productDir, 'conversations');
        const dirStat = await lstat(convDir).catch(() => null);
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

        const names = (await readdir(convDir)).filter((f) => f.toLowerCase().endsWith('.db')).sort();
        for (const fileName of names) {
          const relFromGemini = `${productDir}/conversations/${fileName}`;
          if (isForbiddenCredentialPath(relFromGemini)) {
            skippedEntries.push({ path: relFromGemini, reason: 'credential_excluded' });
            continue;
          }
          const fullPath = join(convDir, fileName);
          const st = await lstat(fullPath).catch(() => null);
          if (!st) continue;
          if (st.isSymbolicLink()) {
            skippedEntries.push({ path: relFromGemini, reason: 'symlink_skipped' });
            continue;
          }
          if (!st.isFile()) continue;
          if (st.size === 0) {
            skippedEntries.push({ path: relFromGemini, reason: 'empty_db_skipped' });
            continue;
          }

          const walStat = await lstat(`${fullPath}-wal`).catch(() => null);
          const effectiveMtimeMs = Math.max(st.mtimeMs, walStat?.isFile() ? walStat.mtimeMs : 0);
          if (sinceMs !== null && effectiveMtimeMs < sinceMs) continue;
          if (untilMs !== null && effectiveMtimeMs > untilMs) continue;

          const dbBuf = await exportSqliteConsistentBuffer(fullPath, stagingDir);
          pushEntry(
            {
              archivePath: `conversations/${productDir}/${fileName}`,
              scope: 'conversations',
              targetRoot: 'gemini',
              relativeTargetPath: relFromGemini,
              kind: 'sqlite',
              mtimeMs: effectiveMtimeMs,
            },
            dbBuf,
          );
        }
      }
    }

    // 2. 全局配置：~/.gemini/config/ 下 Rules / Skills / Agents / Hooks / mcp_config.json / agy 设置
    if (scopes.includes('global_config')) {
      const configSubdirs = ['config/rules', 'config/skills', 'config/agents', 'config/hooks', 'config/agy'];
      for (const sub of configSubdirs) {
        await collectRegularFilesRecursive(
          geminiDir,
          sub,
          async (fullPath, relFromGemini, mtimeMs) => {
            const baseLower = basename(fullPath).toLowerCase();
            if (baseLower === 'mcp_config.json') {
              const rawText = await readFile(fullPath, 'utf8');
              const processed = processMcpConfigContent(rawText, mcpSecretMode);
              redactedMcpFieldCount += processed.redactedCount;
              pushEntry(
                {
                  archivePath: `global_config/${relFromGemini}`,
                  scope: 'global_config',
                  targetRoot: 'gemini',
                  relativeTargetPath: relFromGemini,
                  kind: 'config',
                  mtimeMs,
                  ...(processed.redacted ? { redacted: true } : {}),
                },
                Buffer.from(processed.text, 'utf8'),
              );
              return;
            }
            const buf = await readFile(fullPath);
            pushEntry(
              {
                archivePath: `global_config/${relFromGemini}`,
                scope: 'global_config',
                targetRoot: 'gemini',
                relativeTargetPath: relFromGemini,
                kind: 'config',
                mtimeMs,
              },
              buf,
            );
          },
          skippedEntries,
        );
      }

      // 单文件白名单：mcp_config.json、agy/gemini 设置与全局规则文档（严格排除任何凭据文件）
      const singleConfigFiles = [
        'config/mcp_config.json',
        'config/settings.json',
        'config/agy.json',
        'config/agy_settings.json',
        'antigravity/mcp_config.json',
        'antigravity-cli/settings.json',
        'settings.json',
        'GEMINI.md',
      ];
      for (const relFromGemini of singleConfigFiles) {
        if (isForbiddenCredentialPath(relFromGemini)) continue;
        const fullPath = join(geminiDir, ...relFromGemini.split('/'));
        const st = await lstat(fullPath).catch(() => null);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          skippedEntries.push({ path: relFromGemini, reason: 'symlink_skipped' });
          continue;
        }
        if (!st.isFile()) continue;

        const isMcp = basename(relFromGemini).toLowerCase() === 'mcp_config.json';
        if (isMcp) {
          const rawText = await readFile(fullPath, 'utf8');
          const processed = processMcpConfigContent(rawText, mcpSecretMode);
          redactedMcpFieldCount += processed.redactedCount;
          pushEntry(
            {
              archivePath: `global_config/${relFromGemini}`,
              scope: 'global_config',
              targetRoot: 'gemini',
              relativeTargetPath: relFromGemini,
              kind: 'config',
              mtimeMs: st.mtimeMs,
              ...(processed.redacted ? { redacted: true } : {}),
            },
            Buffer.from(processed.text, 'utf8'),
          );
        } else {
          const buf = await readFile(fullPath);
          pushEntry(
            {
              archivePath: `global_config/${relFromGemini}`,
              scope: 'global_config',
              targetRoot: 'gemini',
              relativeTargetPath: relFromGemini,
              kind: 'config',
              mtimeMs: st.mtimeMs,
            },
            buf,
          );
        }
      }
    }

    // 3. AntigravityBox 自身用量总账（一致性快照）与偏好（不含明文凭据）
    if (scopes.includes('box_data')) {
      const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
      const ledgerStat = await lstat(ledgerPath).catch(() => null);
      if (ledgerStat && !ledgerStat.isSymbolicLink() && ledgerStat.isFile() && ledgerStat.size > 0) {
        const walStat = await lstat(`${ledgerPath}-wal`).catch(() => null);
        const effectiveMtimeMs = Math.max(ledgerStat.mtimeMs, walStat?.isFile() ? walStat.mtimeMs : 0);
        const ledgerBuf = await exportSqliteConsistentBuffer(ledgerPath, stagingDir);
        pushEntry(
          {
            archivePath: 'box_data/usage-ledger-v2.sqlite',
            scope: 'box_data',
            targetRoot: 'state',
            relativeTargetPath: 'usage-ledger-v2.sqlite',
            kind: 'sqlite',
            mtimeMs: effectiveMtimeMs,
          },
          ledgerBuf,
        );
      } else if (ledgerStat?.isSymbolicLink()) {
        skippedEntries.push({ path: 'usage-ledger-v2.sqlite', reason: 'symlink_skipped' });
      }

      const boxPrefFiles = [
        'runtime-preferences.json',
        'config.json',
        'pricing-preferences.json',
        'auto_switch.json',
        'quota-history.jsonl',
        'usage-rate-locks.json',
        'prompts.json',
        'scene-presets.json',
        'work-summary-notes.json',
      ];
      for (const fileName of boxPrefFiles) {
        if (isForbiddenCredentialPath(fileName)) continue;
        const fullPath = join(stateDir, fileName);
        const st = await lstat(fullPath).catch(() => null);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          skippedEntries.push({ path: fileName, reason: 'symlink_skipped' });
          continue;
        }
        if (!st.isFile()) continue;

        if (fileName === 'config.json') {
          const rawText = await readFile(fullPath, 'utf8');
          const sanitized = sanitizeBoxConfigForBackup(rawText);
          pushEntry(
            {
              archivePath: `box_data/${fileName}`,
              scope: 'box_data',
              targetRoot: 'state',
              relativeTargetPath: fileName,
              kind: 'config',
              mtimeMs: st.mtimeMs,
              ...(sanitized.redacted ? { redacted: true } : {}),
            },
            Buffer.from(sanitized.text, 'utf8'),
          );
        } else {
          const buf = await readFile(fullPath);
          pushEntry(
            {
              archivePath: `box_data/${fileName}`,
              scope: 'box_data',
              targetRoot: 'state',
              relativeTargetPath: fileName,
              kind: fileName.endsWith('.json') ? 'config' : 'data',
              mtimeMs: st.mtimeMs,
            },
            buf,
          );
        }
      }
    }

    const totalBytes = manifestEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    const manifest: BackupManifest = {
      schema: 1,
      format: BACKUP_FORMAT_ID,
      appVersion: options.appVersion ?? '0.4.0',
      createdAt: new Date().toISOString(),
      platform: process.platform,
      scopes,
      mcpSecretMode,
      redactedMcpFieldCount,
      ...(sinceMs !== null || untilMs !== null
        ? { conversationTimeFilter: { sinceMs, untilMs } }
        : {}),
      excludesCredentials: true,
      entryCount: manifestEntries.length,
      totalBytes,
      entries: manifestEntries,
    };

    const allZipEntries: ZipInputEntry[] = [
      {
        path: BACKUP_MANIFEST_FILENAME,
        data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'),
        mtime: Date.now(),
      },
      ...zipEntries,
    ];

    const written = await writeZipFile(targetZipPath, allZipEntries);
    return {
      ok: true,
      zipPath: targetZipPath,
      zipBytes: written.bytes,
      entryCount: manifest.entryCount,
      totalUncompressedBytes: totalBytes,
      scopes,
      mcpSecretMode,
      redactedMcpFieldCount,
      skippedEntries,
      manifest,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface VerifiedArchiveBundle {
  archiveSha256: string;
  manifest: BackupManifest;
  payloadByArchivePath: Map<string, Buffer>;
}

/** 校验并加载备份 `.zip`：严格校验 ZIP 完整性、`manifest.json` 结构、越界/凭据拦截及逐文件 SHA-256。 */
export async function verifyBackupArchive(
  zipPath: string,
  limits?: ZipReadLimits,
  expectedArchiveSha256?: string,
): Promise<VerifiedArchiveBundle> {
  if (typeof zipPath !== 'string' || !zipPath.trim() || !isAbsolute(zipPath.trim()) || isUncOrDevicePath(zipPath.trim())) {
    throw new Error('备份归档路径无效');
  }
  const resolvedZip = resolve(zipPath.trim());
  const st = await lstat(resolvedZip).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error('备份归档文件不存在或不是受信任的常规文件');
  }

  const rawZipBytes = await readFile(resolvedZip);
  const archiveSha256 = sha256Hex(rawZipBytes);
  if (expectedArchiveSha256 && archiveSha256 !== expectedArchiveSha256) {
    throw new Error('备份归档在预览后发生变化，已中止恢复；请重新选择文件预览后再试');
  }

  const entries = parseZipBuffer(rawZipBytes, limits);
  const byPath = new Map<string, Buffer>();
  for (const entry of entries) {
    byPath.set(entry.path, entry.data);
  }

  const manifestBuf = byPath.get(BACKUP_MANIFEST_FILENAME);
  if (!manifestBuf) {
    throw new Error('备份归档缺少 manifest.json，无法校验完整性');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw new Error('备份归档 manifest.json 解析失败（格式损坏）');
  }

  const m = parsed as Partial<BackupManifest> | null;
  if (
    !m ||
    typeof m !== 'object' ||
    m.schema !== 1 ||
    m.format !== BACKUP_FORMAT_ID ||
    m.excludesCredentials !== true ||
    !Array.isArray(m.entries) ||
    !Array.isArray(m.scopes)
  ) {
    throw new Error('备份归档 manifest.json 版本或结构不受支持');
  }

  const validScopes = new Set<string>(ALL_BACKUP_SCOPES);
  if (m.scopes.some((s) => typeof s !== 'string' || !validScopes.has(s))) {
    throw new Error('manifest.json 包含未知备份模块');
  }
  if (m.mcpSecretMode !== 'redacted_template' && m.mcpSecretMode !== 'full_local') {
    throw new Error('manifest.json 的 mcpSecretMode 字段无效');
  }

  const expectedArchivePaths = new Set<string>([BACKUP_MANIFEST_FILENAME]);
  const payloadByArchivePath = new Map<string, Buffer>();

  for (const entry of m.entries) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.archivePath !== 'string' ||
      typeof entry.relativeTargetPath !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
      typeof entry.sizeBytes !== 'number' ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0 ||
      (entry.targetRoot !== 'gemini' && entry.targetRoot !== 'state') ||
      !validScopes.has(entry.scope)
    ) {
      throw new Error('manifest.json 条目元数据损坏或非法');
    }

    const cleanArchivePath = validateZipEntryPath(entry.archivePath);
    const cleanRelTarget = validateZipEntryPath(entry.relativeTargetPath);

    if (isForbiddenCredentialPath(cleanRelTarget) || isForbiddenCredentialPath(cleanArchivePath)) {
      throw new Error(`备份归档包含禁止恢复的敏感凭据条目: ${cleanRelTarget}`);
    }

    if (expectedArchivePaths.has(cleanArchivePath)) {
      throw new Error(`manifest.json 存在重复条目: ${cleanArchivePath}`);
    }
    expectedArchivePaths.add(cleanArchivePath);

    const payload = byPath.get(cleanArchivePath);
    if (!payload) {
      throw new Error(`备份归档缺少清单声明的文件: ${cleanArchivePath}`);
    }
    if (payload.byteLength !== entry.sizeBytes) {
      throw new Error(`条目体积校验失败 (${cleanArchivePath}): 预期 ${entry.sizeBytes} 字节，实际 ${payload.byteLength} 字节`);
    }
    const actualHash = sha256Hex(payload);
    if (actualHash !== entry.sha256.toLowerCase()) {
      throw new Error(`条目 SHA-256 完整性校验失败 (${cleanArchivePath})，文件可能已损坏或被篡改`);
    }

    payloadByArchivePath.set(cleanArchivePath, payload);
  }

  // 严禁归档内夹带未在 manifest.json 中登记并校验的额外文件
  for (const actualPath of byPath.keys()) {
    if (!expectedArchivePaths.has(actualPath)) {
      throw new Error(`备份归档包含未在 manifest.json 登记的未知条目: ${actualPath}`);
    }
  }

  return {
    archiveSha256,
    manifest: m as BackupManifest,
    payloadByArchivePath,
  };
}

function resolveEntryTargetPath(
  entry: BackupManifestEntry,
  geminiDir: string,
  stateDir: string,
): { rootDir: string; fullPath: string } {
  const rootDir = resolve(entry.targetRoot === 'gemini' ? geminiDir : stateDir);
  const cleanRel = validateZipEntryPath(entry.relativeTargetPath);
  const fullPath = resolve(rootDir, ...cleanRel.split('/'));
  if (!isPathUnder(fullPath, rootDir)) {
    throw new Error(`恢复目标路径逃逸受信任根目录: ${cleanRel}`);
  }
  return { rootDir, fullPath };
}

async function assertSafeRestoreChain(
  rootDir: string,
  targetPath: string,
  checkFileOwnerFn?: FileOwnerChecker,
): Promise<void> {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  if (!isPathUnder(resolvedTarget, resolvedRoot)) {
    throw new Error('恢复目标路径超出允许根目录边界');
  }
  const rootStat = await lstat(resolvedRoot).catch((err) => {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error('恢复根目录为符号链接或非目录，已拒绝操作');
    }
    if (checkFileOwnerFn) {
      const res = await checkFileOwnerFn(resolvedRoot).catch(() => null);
      if (res?.isReparsePoint) {
        throw new Error('恢复根目录为 NTFS 重解析点，已拒绝操作');
      }
    }
  }

  const relDir = relative(resolvedRoot, dirname(resolvedTarget));
  let cursor = resolvedRoot;
  for (const seg of relDir.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    const st = await lstat(cursor).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('恢复目标父目录链包含符号链接或非目录节点，已拒绝写入');
    }
    if (checkFileOwnerFn) {
      const res = await checkFileOwnerFn(cursor).catch(() => null);
      if (res?.isReparsePoint) {
        throw new Error('恢复目标父目录链包含 NTFS 重解析点，已拒绝写入');
      }
    }
  }

  const leafStat = await lstat(resolvedTarget).catch((err) => {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  });
  if (leafStat && (leafStat.isSymbolicLink() || !leafStat.isFile())) {
    throw new Error('恢复目标位置存在符号链接或目录，已拒绝写入');
  }
}

async function probeAntigravityState(options: {
  appPath?: string;
  processProbe?: () => Promise<string[] | null>;
  isAntigravityRunning?: () => Promise<boolean | ProcessProbeState>;
}): Promise<ProcessProbeState> {
  if (options.isAntigravityRunning) {
    try {
      return normalizeProcessProbeState(await options.isAntigravityRunning());
    } catch {
      return 'unknown';
    }
  }
  return probeAntigravityRunning(
    options.appPath ?? defaultAntigravityAppPath(),
    options.processProbe ?? readProcessCommands,
  );
}

/**
 * 导入前差异预览：先完整校验 ZIP + manifest + SHA-256，再按新增 / 冲突 / 跳过分组列出条目与体积。
 */
export async function previewBackupRestore(options: {
  zipPath: string;
  selectedScopes?: BackupScope[];
  geminiDir?: string;
  stateDir?: string;
  appPath?: string;
  zipLimits?: ZipReadLimits;
  processProbe?: () => Promise<string[] | null>;
  isAntigravityRunning?: () => Promise<boolean | ProcessProbeState>;
  checkFileOwner?: FileOwnerChecker;
}): Promise<RestorePreviewResult> {
  const verified = await verifyBackupArchive(options.zipPath, options.zipLimits);
  const geminiDir = resolve(options.geminiDir ?? defaultGeminiDir());
  const stateDir = resolve(options.stateDir ?? defaultGravityBoxStateDir());
  const ownerCheck = options.checkFileOwner ?? (isWindows() ? defaultCheckFileOwner : undefined);

  const scopeFilter = options.selectedScopes && options.selectedScopes.length > 0
    ? new Set<BackupScope>(normalizeScopes(options.selectedScopes))
    : null;

  const newItems: RestorePreviewItem[] = [];
  const conflictItems: RestorePreviewItem[] = [];
  const skipItems: RestorePreviewItem[] = [];
  let requiresAntigravityStopped = false;
  let totalBytes = 0;

  for (const entry of verified.manifest.entries) {
    if (scopeFilter && !scopeFilter.has(entry.scope)) continue;
    const { rootDir, fullPath } = resolveEntryTargetPath(entry, geminiDir, stateDir);
    await assertSafeRestoreChain(rootDir, fullPath, ownerCheck);
    totalBytes += entry.sizeBytes;

    const existingStat = await lstat(fullPath).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });

    if (!existingStat) {
      if (entry.targetRoot === 'gemini') requiresAntigravityStopped = true;
      newItems.push({
        archivePath: entry.archivePath,
        scope: entry.scope,
        targetRoot: entry.targetRoot,
        relativeTargetPath: entry.relativeTargetPath,
        kind: entry.kind,
        sizeBytes: entry.sizeBytes,
        existingSizeBytes: null,
        status: 'new',
        ...(entry.redacted ? { redacted: true } : {}),
      });
      continue;
    }

    const existingBuf = await readFile(fullPath);
    const existingSha = sha256Hex(existingBuf);
    if (existingSha === entry.sha256.toLowerCase()) {
      skipItems.push({
        archivePath: entry.archivePath,
        scope: entry.scope,
        targetRoot: entry.targetRoot,
        relativeTargetPath: entry.relativeTargetPath,
        kind: entry.kind,
        sizeBytes: entry.sizeBytes,
        existingSizeBytes: existingStat.size,
        status: 'skip',
        reason: 'identical',
        ...(entry.redacted ? { redacted: true } : {}),
      });
    } else {
      if (entry.targetRoot === 'gemini') requiresAntigravityStopped = true;
      conflictItems.push({
        archivePath: entry.archivePath,
        scope: entry.scope,
        targetRoot: entry.targetRoot,
        relativeTargetPath: entry.relativeTargetPath,
        kind: entry.kind,
        sizeBytes: entry.sizeBytes,
        existingSizeBytes: existingStat.size,
        status: 'conflict',
        ...(entry.redacted ? { redacted: true } : {}),
      });
    }
  }

  const procState = await probeAntigravityState({
    appPath: options.appPath,
    processProbe: options.processProbe,
    isAntigravityRunning: options.isAntigravityRunning,
  });

  return {
    ok: true,
    manifest: {
      schema: verified.manifest.schema,
      format: verified.manifest.format,
      appVersion: verified.manifest.appVersion,
      createdAt: verified.manifest.createdAt,
      platform: verified.manifest.platform,
      scopes: verified.manifest.scopes,
      mcpSecretMode: verified.manifest.mcpSecretMode,
      redactedMcpFieldCount: verified.manifest.redactedMcpFieldCount,
      entryCount: verified.manifest.entryCount,
      totalBytes: verified.manifest.totalBytes,
    },
    newItems,
    conflictItems,
    skipItems,
    counts: {
      total: newItems.length + conflictItems.length + skipItems.length,
      newCount: newItems.length,
      conflictCount: conflictItems.length,
      skipCount: skipItems.length,
    },
    totalBytes,
    requiresAntigravityStopped,
    antigravityRunning: procState === 'running',
    processProbeUnknown: procState === 'unknown',
    archiveSha256: verified.archiveSha256,
  };
}

async function allocateKeepCopyPath(destPath: string): Promise<string> {
  const dir = dirname(destPath);
  const ext = extname(destPath);
  const stem = ext ? basename(destPath, ext) : basename(destPath);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');

  for (let i = 0; i < 1000; i++) {
    const suffix = i === 0 ? `.restored-${stamp}` : `.restored-${stamp}-${i}`;
    const candidate = join(dir, `${stem}${suffix}${ext}`);
    const exists = await lstat(candidate).then(() => true).catch(() => false);
    if (!exists) return candidate;
  }
  return join(dir, `${stem}.restored-${randomUUID().slice(0, 8)}${ext}`);
}

async function writeBufferAtomic(targetPath: string, data: Buffer): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (isWindows()) {
      await atomicRenameWithRetry(tempPath, targetPath);
    } else {
      renameSync(tempPath, targetPath);
    }
  } finally {
    await unlinkWithRetry(tempPath).catch(() => {});
  }
}

async function createUniqueTrashSnapshotDir(trashRoot: string): Promise<{ id: string; dirPath: string }> {
  await mkdir(trashRoot, { recursive: true, mode: 0o700 });
  let stamp = Date.now();
  for (let attempt = 0; attempt < 1000; attempt++) {
    const id = `AntigravityBox-恢复前快照-${stamp}`;
    const dirPath = join(trashRoot, id);
    try {
      await mkdir(dirPath, { mode: 0o700 });
      return { id, dirPath };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        stamp += 1;
        continue;
      }
      throw err;
    }
  }
  throw new Error('无法创建恢复前快照目录');
}

/**
 * 执行安全恢复：
 * - 完整校验 ZIP + manifest + SHA-256；
 * - 涉及官方对话或运行期配置前强制探测 Antigravity 已完全退出；
 * - 支持 skip / keep_copy / overwrite（覆盖前自动把旧文件及 SQLite WAL/SHM 送入回收站快照可撤回）。
 */
export async function restoreBackupArchive(options: RestoreOptions): Promise<RestoreExecutionResult> {
  const conflictStrategy = normalizeConflictStrategy(options.conflictStrategy);
  const verified = await verifyBackupArchive(options.zipPath, options.zipLimits, options.expectedArchiveSha256);
  const geminiDir = resolve(options.geminiDir ?? defaultGeminiDir());
  const stateDir = resolve(options.stateDir ?? defaultGravityBoxStateDir());
  const ownerCheck = options.checkFileOwner ?? (isWindows() ? defaultCheckFileOwner : undefined);

  const scopeFilter = options.selectedScopes && options.selectedScopes.length > 0
    ? new Set<BackupScope>(normalizeScopes(options.selectedScopes))
    : null;

  interface PlannedAction {
    entry: BackupManifestEntry;
    payload: Buffer;
    rootDir: string;
    destPath: string;
    action: 'write_new' | 'write_copy' | 'overwrite' | 'skip';
  }

  const plans: PlannedAction[] = [];

  for (const entry of verified.manifest.entries) {
    if (scopeFilter && !scopeFilter.has(entry.scope)) continue;
    const payload = verified.payloadByArchivePath.get(entry.archivePath)!;
    const { rootDir, fullPath } = resolveEntryTargetPath(entry, geminiDir, stateDir);
    await assertSafeRestoreChain(rootDir, fullPath, ownerCheck);

    const existingStat = await lstat(fullPath).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });

    if (!existingStat) {
      plans.push({ entry, payload, rootDir, destPath: fullPath, action: 'write_new' });
      continue;
    }

    const existingSha = sha256Hex(await readFile(fullPath));
    if (existingSha === entry.sha256.toLowerCase()) {
      plans.push({ entry, payload, rootDir, destPath: fullPath, action: 'skip' });
      continue;
    }

    if (conflictStrategy === 'skip') {
      plans.push({ entry, payload, rootDir, destPath: fullPath, action: 'skip' });
    } else if (conflictStrategy === 'keep_copy') {
      plans.push({ entry, payload, rootDir, destPath: fullPath, action: 'write_copy' });
    } else {
      plans.push({ entry, payload, rootDir, destPath: fullPath, action: 'overwrite' });
    }
  }

  // 强制进程探测：任何写入官方 ~/.gemini 目录（对话 .db 或官方配置）前，Antigravity 必须完全退出
  const writesOfficialGemini = plans.some((p) => p.action !== 'skip' && p.entry.targetRoot === 'gemini');
  if (writesOfficialGemini) {
    const procState = await probeAntigravityState({
      appPath: options.appPath,
      processProbe: options.processProbe,
      isAntigravityRunning: options.isAntigravityRunning,
    });
    if (procState === 'running') {
      throw new Error('检测到 Antigravity 正在运行，已拒绝覆写官方对话或配置；请先完全退出 Antigravity 后再试');
    }
    if (procState === 'unknown') {
      throw new Error('无法确认 Antigravity 是否已完全退出，出于安全保护暂不允许恢复官方对话或配置');
    }
  }

  // 如需覆盖 AntigravityBox 自身用量总账，先通知上层释放 SQLite Worker 句柄
  const overwritesBoxLedger = plans.some(
    (p) =>
      (p.action === 'overwrite' || p.action === 'write_new') &&
      p.entry.targetRoot === 'state' &&
      p.entry.relativeTargetPath.toLowerCase() === 'usage-ledger-v2.sqlite',
  );
  if (overwritesBoxLedger && options.onBeforeBoxLedgerOverwrite) {
    await options.onBeforeBoxLedgerOverwrite();
  }

  // overwrite 策略：覆盖前先将全部将被覆写的旧文件（含 SQLite WAL/SHM 旁路）收入可撤回回收站快照
  const overwritePlans = plans.filter((p) => p.action === 'overwrite');
  let trashSnapshotId: string | null = null;
  let trashSnapshotPath: string | null = null;
  let movedToSystemTrash = false;

  if (overwritePlans.length > 0) {
    const trashRoot = resolve(
      options.fallbackTrashDir ?? join(defaultGravityBoxCacheDir(), 'maintenance-trash'),
    );
    const created = await createUniqueTrashSnapshotDir(trashRoot);
    trashSnapshotId = created.id;
    trashSnapshotPath = created.dirPath;
    const itemsDir = join(created.dirPath, 'items');
    await mkdir(itemsDir, { recursive: true, mode: 0o700 });

    const displacedRecords: Array<{ from: string; to: string; sha256: string; isSidecar?: boolean }> = [];
    let seq = 0;

    for (const plan of overwritePlans) {
      const oldBuf = await readFile(plan.destPath);
      const savedPath = join(itemsDir, `${++seq}-${basename(plan.destPath)}`);
      await copyFile(plan.destPath, savedPath);
      displacedRecords.push({
        from: plan.destPath,
        to: savedPath,
        sha256: sha256Hex(oldBuf),
      });

      if (plan.entry.kind === 'sqlite' || /\.(?:db|sqlite)$/i.test(plan.destPath)) {
        for (const suffix of ['-wal', '-shm', '-journal']) {
          const sidecar = `${plan.destPath}${suffix}`;
          const sideStat = await lstat(sidecar).catch(() => null);
          if (sideStat && !sideStat.isSymbolicLink() && sideStat.isFile()) {
            const sideBuf = await readFile(sidecar);
            const sideSaved = `${savedPath}${suffix}`;
            await copyFile(sidecar, sideSaved);
            displacedRecords.push({
              from: sidecar,
              to: sideSaved,
              sha256: sha256Hex(sideBuf),
              isSidecar: true,
            });
            await unlink(sidecar).catch(() => {});
          }
        }
      }
    }

    const restoreTrashManifest = {
      schema: 1,
      purpose: 'backup-restore-pre-overwrite',
      at: new Date().toISOString(),
      sourceZipName: basename(options.zipPath),
      conflictStrategy,
      displaced: displacedRecords,
    };
    await writeBufferAtomic(
      join(created.dirPath, '恢复清单.json'),
      Buffer.from(JSON.stringify(restoreTrashManifest, null, 2) + '\n', 'utf8'),
    );

    const shouldUseSystemTrash = options.useSystemTrash ?? isWindows();
    if (shouldUseSystemTrash) {
      const trashMover = options.moveToSystemTrash ?? defaultMoveToSystemTrash;
      try {
        const res = (await trashMover([created.dirPath])) as { moved?: unknown } | undefined;
        if (res && typeof res === 'object' && Array.isArray(res.moved) && res.moved.length === 0) {
          throw new Error('Recycle Bin moved 0 items');
        }
        movedToSystemTrash = true;
      } catch {
        // 系统回收站不可用时保留本地 fallback 快照，确保始终可撤回
        movedToSystemTrash = false;
      }
    }
  }

  // 逐条安全原子写盘
  let newCount = 0;
  let overwrittenCount = 0;
  let copiedCount = 0;
  let skippedCount = 0;
  let writtenBytes = 0;
  const copiedFiles: Array<{ originalRelativePath: string; copyRelativePath: string }> = [];

  for (const plan of plans) {
    if (plan.action === 'skip') {
      skippedCount += 1;
      continue;
    }

    let finalDest = plan.destPath;
    if (plan.action === 'write_copy') {
      finalDest = await allocateKeepCopyPath(plan.destPath);
    }

    await assertSafeRestoreChain(plan.rootDir, finalDest, ownerCheck);
    await writeBufferAtomic(finalDest, plan.payload);
    writtenBytes += plan.payload.byteLength;

    if (plan.action === 'write_new') {
      newCount += 1;
    } else if (plan.action === 'overwrite') {
      overwrittenCount += 1;
    } else if (plan.action === 'write_copy') {
      copiedCount += 1;
      copiedFiles.push({
        originalRelativePath: plan.entry.relativeTargetPath,
        copyRelativePath: relative(plan.rootDir, finalDest).replace(/\\/g, '/'),
      });
    }
  }

  if (options.onAfterRestore) {
    await options.onAfterRestore();
  }

  return {
    ok: true,
    conflictStrategy,
    writtenCount: newCount + overwrittenCount + copiedCount,
    newCount,
    overwrittenCount,
    copiedCount,
    skippedCount,
    writtenBytes,
    copiedFiles,
    trashSnapshotId,
    trashSnapshotPath: movedToSystemTrash ? null : trashSnapshotPath,
    movedToSystemTrash,
  };
}

export { createZipBuffer, readZipFile };
