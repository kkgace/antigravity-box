/**
 * AntigravityBox — P1-1 工作区敏感文件静态体检与 `.aiexclude` 原子可撤回补全模块。
 *
 * 硬安全与架构边界：
 * 1. 纯本地、零第三方运行时依赖（仅使用 Node 22+ 内置模块与既有安全底座）；
 * 2. **严禁读取、解析或回显任何敏感文件（`.env` / 私钥 / 凭据等）的内容或明文**，
 *    全流程仅通过目录遍历与 `lstat` 匹配相对路径并比对 `.aiexclude`/`.gitignore` 忽略规则；
 * 3. 遍历目录时主动跳过符号链接、NTFS 重解析点与巨型产物目录（`node_modules` / `.git` 等）；
 * 4. `.aiexclude` 补全与回滚强制经 `assertNoReparsePointChain` 校验 + 备份快照 + `atomicText` 原子写入。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import { isWindows, pathsEqual } from './platform/index.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  isRegularUserFile,
  stateDir as platformStateDir,
  type ReparsePointChecker,
} from '../windows/paths.js';

export const SECRET_SHIELD_MAX_SCAN_DEPTH = 8;
export const SECRET_SHIELD_MAX_SCAN_FILES = 15_000;
export const SECRET_SHIELD_MAX_IGNORE_BYTES = 512 * 1024;
export const MAX_SECRET_SHIELD_BACKUPS = 20;

const BACKUP_DIRNAME = 'secret-shield-backups';
const MANAGED_BLOCK_START = '# >>> AntigravityBox Secret Shield >>>';
const MANAGED_BLOCK_END = '# <<< AntigravityBox Secret Shield <<<';

const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.turbo',
  '.gradle',
  'coverage',
]);

export type SecretFileCategory =
  | 'env'
  | 'private_key'
  | 'certificate'
  | 'cloud_credential'
  | 'package_auth'
  | 'secret_config';

export type SecretExposureStatus = 'protected' | 'gitignore_only' | 'exposed';

export interface SensitiveFileClassification {
  category: SecretFileCategory;
  rulePattern: string;
  severity: 'high' | 'medium';
  reason: string;
}

export interface SecretShieldFinding {
  relPath: string;
  category: SecretFileCategory;
  severity: 'high' | 'medium';
  reason: string;
  suggestedPattern: string;
  coveredByAiExclude: boolean;
  coveredByGitIgnore: boolean;
  exposureStatus: SecretExposureStatus;
}

export interface SecretShieldSummary {
  totalSensitiveFiles: number;
  exposedCount: number;
  gitignoreOnlyCount: number;
  protectedCount: number;
  highRiskCount: number;
  scannedFiles: number;
  skippedSymlinks: number;
  truncated: boolean;
}

export interface WorkspaceSecretShieldReport {
  workspaceId?: string;
  workspaceLabel: string;
  scannedAt: string;
  aiExcludeExists: boolean;
  gitIgnoreExists: boolean;
  findings: SecretShieldFinding[];
  summary: SecretShieldSummary;
  suggestedPatterns: string[];
  missingPatterns: string[];
  backupCount: number;
  latestBackupId: string | null;
  warnings: string[];
}

export interface ScanSecretShieldOptions {
  workspaceId?: string;
  workspaceLabel?: string;
  stateDir?: string;
  maxDepth?: number;
  maxFiles?: number;
  checkFileOwner?: ReparsePointChecker;
}

export interface ApplyAiExcludeOptions {
  patterns?: readonly string[];
  stateDir?: string;
  checkFileOwner?: ReparsePointChecker;
}

export interface ApplyAiExcludeResult {
  applied: boolean;
  created: boolean;
  addedPatterns: string[];
  totalManagedPatterns: number;
  snapshotId: string | null;
  backupPath: string | null;
  aiExcludePath: string;
  displayPath: string;
  message: string;
}

export interface RollbackAiExcludeOptions {
  snapshotId?: string;
  stateDir?: string;
  checkFileOwner?: ReparsePointChecker;
}

export interface RollbackAiExcludeResult {
  restored: boolean;
  snapshotId: string | null;
  removedCreatedFile: boolean;
  aiExcludePath: string;
  displayPath: string;
  message: string;
}

interface AiExcludeBackupRecord {
  snapshotId: string;
  workspaceRoot: string;
  targetPath: string;
  existedBefore: boolean;
  originalSha256: string | null;
  snapshotFileName: string | null;
  addedPatterns: string[];
  createdAt: string;
}

interface AiExcludeBackupHistory {
  schema: 1;
  snapshots: AiExcludeBackupRecord[];
}

interface CompiledIgnoreRule {
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

/** 非敏感 `.env` 示例/模板后缀（避免误报常规脚手架模板文件）。 */
const SAFE_ENV_TEMPLATE_RE =
  /^\.env\.(?:example|sample|template|dist|defaults|default|schema|types|d\.ts)(?:\..+)?$/i;

/** SSH 公钥后缀（`.pub` 为公钥，非私钥）。 */
const PUBLIC_KEY_SUFFIX_RE = /\.pub$/i;

/** 将任意 POSIX / Windows 相对路径规范化为前斜杠形式并剥离前导 `./` 与 `/`。 */
export function normalizeRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string') return '';
  let norm = rawPath.trim().replace(/\\/g, '/');
  // 剥离前导驱动器盘符（如 C:/foo -> foo）仅在调用方意外传入绝对路径时供纯分类匹配使用
  norm = norm.replace(/^[a-zA-Z]:\//, '');
  while (norm.startsWith('./')) norm = norm.slice(2);
  while (norm.startsWith('/')) norm = norm.slice(1);
  // 折叠多余斜杠
  norm = norm.replace(/\/+/g, '/');
  if (norm.endsWith('/')) norm = norm.slice(0, -1);
  return norm;
}

/**
 * 分类识别工作区内的敏感文件路径（纯函数，绝不触碰文件系统）。
 * 覆盖 `.env*`、`*.pem`/`*.key`/`*.p12`/`*.pfx`、SSH 私钥、`credentials.json`、
 * `*service-account*.json`、`.npmrc`/`.pypirc`、`secrets.*` 等常见密钥与凭据文件。
 */
export function classifySensitiveFilePath(relPath: string): SensitiveFileClassification | null {
  const normalized = normalizeRelativePath(relPath);
  if (!normalized) return null;

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  const base = segments[segments.length - 1]!;
  const lowerBase = base.toLowerCase();
  const lowerFull = normalized.toLowerCase();

  // 1. .env 及 .env.*（排除 .env.example / .env.sample / .env.template 等安全模板）
  if (lowerBase === '.env') {
    return {
      category: 'env',
      rulePattern: '.env',
      severity: 'high',
      reason: '环境变量密钥文件 (.env)',
    };
  }
  if (lowerBase.startsWith('.env.')) {
    if (SAFE_ENV_TEMPLATE_RE.test(lowerBase)) {
      return null;
    }
    return {
      category: 'env',
      rulePattern: '.env.*',
      severity: 'high',
      reason: '环境敏感配置文件 (.env.*)',
    };
  }

  // 2. SSH 私钥（排除 .pub 公钥）
  if (
    !PUBLIC_KEY_SUFFIX_RE.test(lowerBase) &&
    /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:$|[._-].*)/i.test(lowerBase)
  ) {
    const pattern = lowerBase.startsWith('id_rsa')
      ? 'id_rsa*'
      : lowerBase.startsWith('id_ed25519')
        ? 'id_ed25519*'
        : lowerBase.startsWith('id_ecdsa')
          ? 'id_ecdsa*'
          : 'id_dsa*';
    return {
      category: 'private_key',
      rulePattern: pattern,
      severity: 'high',
      reason: 'SSH 私钥文件',
    };
  }
  if (
    !PUBLIC_KEY_SUFFIX_RE.test(lowerBase) &&
    /(?:^|\/)\.ssh\/(?!known_hosts$|config$|authorized_keys$)[^/]+$/i.test(lowerFull)
  ) {
    return {
      category: 'private_key',
      rulePattern: '.ssh/*',
      severity: 'high',
      reason: 'SSH 目录下潜在私钥/凭据文件',
    };
  }

  // 3. 私钥与证书容器 (*.pem / *.key / *.p12 / *.pfx / *.jks / *.keystore / *.ppk)
  if (/\.pem$/i.test(lowerBase)) {
    return {
      category: 'certificate',
      rulePattern: '*.pem',
      severity: 'high',
      reason: 'PEM 密钥/证书文件 (*.pem)',
    };
  }
  if (/\.key$/i.test(lowerBase)) {
    return {
      category: 'private_key',
      rulePattern: '*.key',
      severity: 'high',
      reason: '私钥文件 (*.key)',
    };
  }
  if (/\.p12$/i.test(lowerBase)) {
    return {
      category: 'certificate',
      rulePattern: '*.p12',
      severity: 'high',
      reason: 'PKCS#12 证书密钥包 (*.p12)',
    };
  }
  if (/\.pfx$/i.test(lowerBase)) {
    return {
      category: 'certificate',
      rulePattern: '*.pfx',
      severity: 'high',
      reason: 'PFX 证书密钥包 (*.pfx)',
    };
  }
  if (/\.(?:jks|keystore|ppk)$/i.test(lowerBase)) {
    const ext = lowerBase.slice(lowerBase.lastIndexOf('.'));
    return {
      category: 'private_key',
      rulePattern: `*${ext}`,
      severity: 'high',
      reason: `密钥库/私钥文件 (*${ext})`,
    };
  }

  // 4. 云服务与 OAuth 凭据 JSON
  if (lowerBase === 'credentials.json' || lowerBase === 'application_default_credentials.json') {
    return {
      category: 'cloud_credential',
      rulePattern: base,
      severity: 'high',
      reason: '云平台/OAuth 凭据文件',
    };
  }
  if (/service[-_]?account.*\.json$/i.test(lowerBase) || /firebase-adminsdk.*\.json$/i.test(lowerBase)) {
    return {
      category: 'cloud_credential',
      rulePattern: '*service-account*.json',
      severity: 'high',
      reason: '云服务账号私钥 JSON',
    };
  }
  if (/^client_secret.*\.json$/i.test(lowerBase)) {
    return {
      category: 'cloud_credential',
      rulePattern: 'client_secret*.json',
      severity: 'high',
      reason: 'OAuth Client Secret JSON',
    };
  }
  if (/(?:^|\/)\.aws\/credentials$/i.test(lowerFull)) {
    return {
      category: 'cloud_credential',
      rulePattern: '.aws/credentials',
      severity: 'high',
      reason: 'AWS 凭据文件',
    };
  }
  if (lowerBase === 'kubeconfig' || lowerBase === '.kubeconfig') {
    return {
      category: 'cloud_credential',
      rulePattern: lowerBase,
      severity: 'high',
      reason: 'Kubernetes 集群凭据配置',
    };
  }

  // 5. 包管理器与命令行认证文件
  if (lowerBase === '.npmrc') {
    return {
      category: 'package_auth',
      rulePattern: '.npmrc',
      severity: 'medium',
      reason: 'npm 认证配置文件 (.npmrc)',
    };
  }
  if (lowerBase === '.pypirc') {
    return {
      category: 'package_auth',
      rulePattern: '.pypirc',
      severity: 'medium',
      reason: 'PyPI 认证配置文件 (.pypirc)',
    };
  }
  if (lowerBase === '.netrc' || lowerBase === '_netrc' || lowerBase === '.pgpass' || lowerBase === '.htpasswd') {
    return {
      category: 'package_auth',
      rulePattern: lowerBase,
      severity: 'high',
      reason: `明文凭据文件 (${lowerBase})`,
    };
  }

  // 6. 通用 secrets.* / secret.* 敏感配置文件（排除示例模板）
  if (
    /^secrets?\.(?:json|ya?ml|toml|ini|env|txt|conf|cfg|properties|xml|local)$/i.test(lowerBase) &&
    !/(?:example|sample|template|schema)/i.test(lowerBase)
  ) {
    return {
      category: 'secret_config',
      rulePattern: lowerBase.startsWith('secrets.') ? 'secrets.*' : 'secret.*',
      severity: 'high',
      reason: '敏感密钥配置文件 (secrets.*)',
    };
  }
  if (/\.secret(?:s)?\.(?:json|ya?ml|toml|ini|env)$/i.test(lowerBase)) {
    return {
      category: 'secret_config',
      rulePattern: '*.secret.*',
      severity: 'high',
      reason: '敏感密钥配置文件 (*.secret.*)',
    };
  }

  return null;
}

/**
 * 纯函数：判断给定相对路径（或文件名）是否属于敏感密钥/凭据文件。
 * 供安全护栏体检、PreToolUse 安全网与后续 P2-1 只读省额 MCP 工具共同复用。
 */
export function isSensitiveFilePath(relPath: string): boolean {
  return classifySensitiveFilePath(relPath) !== null;
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

/** 将单条 `.gitignore` / `.aiexclude` glob 表达式转换为正则字符串。 */
function globToRegexBody(pattern: string): string {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      const closeIdx = pattern.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        const inner = pattern.slice(i + 1, closeIdx);
        const safeInner = inner.startsWith('!') ? `^${inner.slice(1)}` : inner;
        out += `[${safeInner.replace(/\\/g, '\\\\')}]`;
        i = closeIdx + 1;
        continue;
      }
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
}

/** 解析 `.aiexclude` / `.gitignore` 文本为有序规则列表。 */
export function parseIgnoreRules(rawText: string): CompiledIgnoreRule[] {
  const rules: CompiledIgnoreRule[] = [];
  const lines = String(rawText ?? '').split(/\r?\n/);

  for (const originalLine of lines) {
    let line = originalLine.trim();
    if (!line || line.startsWith('#')) continue;

    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1).trim();
    } else if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }
    if (!line) continue;

    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
    }
    if (!line) continue;

    const leadingSlash = line.startsWith('/');
    if (leadingSlash) {
      line = line.replace(/^\/+/, '');
    }
    if (!line) continue;

    const anchored = leadingSlash || line.includes('/');
    const body = globToRegexBody(line);
    const flags = isWindows() ? 'i' : '';

    let regexStr: string;
    if (dirOnly) {
      regexStr = anchored ? `^${body}(?:/.*)?$` : `(?:^|/)${body}(?:/.*)?$`;
    } else if (anchored) {
      regexStr = `^${body}(?:/.*)?$`;
    } else {
      regexStr = `(?:^|/)${body}(?:/.*)?$`;
    }

    try {
      rules.push({
        raw: originalLine.trim(),
        negated,
        dirOnly,
        anchored,
        regex: new RegExp(regexStr, flags),
      });
    } catch {
      // 忽略异常单条规则，不阻断整体体检
    }
  }

  return rules;
}

/** 按 gitignore/aiexclude 语义顺序求值：后出现的匹配规则覆盖先出现的匹配规则（含 `!` 否定规则）。 */
export function isPathIgnoredByRules(relPath: string, rules: readonly CompiledIgnoreRule[]): boolean {
  const norm = normalizeRelativePath(relPath);
  if (!norm || rules.length === 0) return false;

  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly) {
      // 目录规则匹配任一祖先目录段
      const parts = norm.split('/');
      if (parts.length < 2) continue;
      let prefix = '';
      let matchedDir = false;
      for (let i = 0; i < parts.length - 1; i++) {
        prefix = i === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
        if (rule.regex.test(prefix)) {
          matchedDir = true;
          break;
        }
      }
      if (matchedDir) {
        ignored = !rule.negated;
      }
    } else if (rule.regex.test(norm)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

async function readSafeIgnoreFile(
  workspaceRoot: string,
  fileName: '.aiexclude' | '.gitignore',
  checkFileOwner?: ReparsePointChecker,
): Promise<{ exists: boolean; content: string; warning?: string }> {
  const fullPath = join(workspaceRoot, fileName);
  const st = await lstat(fullPath).catch(() => null);
  if (!st) {
    return { exists: false, content: '' };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, content: '', warning: `${fileName} 为符号链接，已出于安全跳过读取` };
  }
  if (!isRegularUserFile(st)) {
    return { exists: true, content: '', warning: `${fileName} 不是常规文件，已跳过读取` };
  }
  if (st.size > SECRET_SHIELD_MAX_IGNORE_BYTES) {
    return { exists: true, content: '', warning: `${fileName} 超过 512KB 上限，已跳过读取` };
  }
  try {
    const verified = await assertNoReparsePointChain(workspaceRoot, fullPath, {
      requireRegularFile: true,
      checkFileOwner,
    });
    const content = await readFile(verified.realTarget, 'utf8');
    return { exists: true, content };
  } catch (err) {
    return {
      exists: true,
      content: '',
      warning: `${fileName} 校验失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function resolveStateDir(stateDirOpt?: string): string {
  return resolve(stateDirOpt?.trim() || platformStateDir());
}

async function loadAiExcludeBackupHistory(stateDir: string): Promise<AiExcludeBackupHistory> {
  const indexPath = join(resolve(stateDir), BACKUP_DIRNAME, 'history.json');
  const existing = await readOptionalJson<AiExcludeBackupHistory>(
    indexPath,
    'secret-shield-backup-history.json',
  );
  if (existing && existing.schema === 1 && Array.isArray(existing.snapshots)) {
    return existing;
  }
  return { schema: 1, snapshots: [] };
}

async function writeAiExcludeBackup(params: {
  stateDir: string;
  workspaceRoot: string;
  targetPath: string;
  originalRaw: string | null;
  addedPatterns: string[];
}): Promise<{ snapshotId: string; backupPath: string | null }> {
  const backupDir = join(resolve(params.stateDir), BACKUP_DIRNAME);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(backupDir).catch(() => {});
  }

  const snapshotId = `aiexclude-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  let snapshotFileName: string | null = null;
  let backupPath: string | null = null;
  if (params.originalRaw !== null) {
    snapshotFileName = `${snapshotId}.aiexclude.bak`;
    backupPath = join(backupDir, snapshotFileName);
    await atomicText(backupPath, params.originalRaw);
  }

  const history = await loadAiExcludeBackupHistory(params.stateDir);
  history.snapshots.push({
    snapshotId,
    workspaceRoot: resolve(params.workspaceRoot),
    targetPath: resolve(params.targetPath),
    existedBefore: params.originalRaw !== null,
    originalSha256: params.originalRaw !== null ? sha256Hex(params.originalRaw) : null,
    snapshotFileName,
    addedPatterns: [...params.addedPatterns],
    createdAt: new Date().toISOString(),
  });
  if (history.snapshots.length > MAX_SECRET_SHIELD_BACKUPS) {
    history.snapshots = history.snapshots.slice(
      history.snapshots.length - MAX_SECRET_SHIELD_BACKUPS,
    );
  }
  await atomicJson(join(backupDir, 'history.json'), history);
  return { snapshotId, backupPath };
}

/**
 * 纯静态扫描指定工作区的敏感文件路径与 `.aiexclude` / `.gitignore` 覆盖缺口。
 * 严格承诺：全程仅通过目录项与 `lstat` 匹配路径，绝不打开或读取任何敏感文件内容。
 */
export async function scanWorkspaceSecretShield(
  workspaceDir: string,
  options: ScanSecretShieldOptions = {},
): Promise<WorkspaceSecretShieldReport> {
  const verifiedRoot = await assertNoReparsePointChain(workspaceDir, workspaceDir, {
    allowRootItself: true,
    checkFileOwner: options.checkFileOwner,
  });
  const rootDir = verifiedRoot.realTarget;
  const workspaceLabel = options.workspaceLabel?.trim() || basename(rootDir) || 'workspace';
  const maxDepth = Math.max(1, Math.min(16, options.maxDepth ?? SECRET_SHIELD_MAX_SCAN_DEPTH));
  const maxFiles = Math.max(100, Math.min(50_000, options.maxFiles ?? SECRET_SHIELD_MAX_SCAN_FILES));
  const warnings: string[] = [];

  const [aiExcludeFile, gitIgnoreFile, backupHistory] = await Promise.all([
    readSafeIgnoreFile(rootDir, '.aiexclude', options.checkFileOwner),
    readSafeIgnoreFile(rootDir, '.gitignore', options.checkFileOwner),
    loadAiExcludeBackupHistory(resolveStateDir(options.stateDir)).catch(() => ({
      schema: 1 as const,
      snapshots: [],
    })),
  ]);

  if (aiExcludeFile.warning) warnings.push(aiExcludeFile.warning);
  if (gitIgnoreFile.warning) warnings.push(gitIgnoreFile.warning);

  const aiExcludeRules = parseIgnoreRules(aiExcludeFile.content);
  const gitIgnoreRules = parseIgnoreRules(gitIgnoreFile.content);

  const findings: SecretShieldFinding[] = [];
  let scannedFiles = 0;
  let skippedSymlinks = 0;
  let truncated = false;

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (scannedFiles >= maxFiles) {
        truncated = true;
        break;
      }

      const fullPath = join(current.dir, entry.name);
      if (entry.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }

      if (entry.isDirectory()) {
        if (SKIPPED_SCAN_DIRS.has(entry.name)) continue;
        if (current.depth >= maxDepth) continue;
        // 额外核验目录非重解析点（防 NTFS Junction 遍历逃逸）
        const st = await lstat(fullPath).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) {
          skippedSymlinks += 1;
          continue;
        }
        if (options.checkFileOwner) {
          const own = await options.checkFileOwner(fullPath).catch(() => null);
          if (own?.isReparsePoint) {
            skippedSymlinks += 1;
            continue;
          }
        }
        stack.push({ dir: fullPath, depth: current.depth + 1 });
        continue;
      }

      if (!entry.isFile()) continue;

      scannedFiles += 1;
      const relPath = relative(rootDir, fullPath).split(sep).join('/');
      const cls = classifySensitiveFilePath(relPath);
      if (!cls) continue;

      const coveredByAiExclude = isPathIgnoredByRules(relPath, aiExcludeRules);
      const coveredByGitIgnore = isPathIgnoredByRules(relPath, gitIgnoreRules);
      const exposureStatus: SecretExposureStatus = coveredByAiExclude
        ? 'protected'
        : coveredByGitIgnore
          ? 'gitignore_only'
          : 'exposed';

      findings.push({
        relPath,
        category: cls.category,
        severity: cls.severity,
        reason: cls.reason,
        suggestedPattern: cls.rulePattern,
        coveredByAiExclude,
        coveredByGitIgnore,
        exposureStatus,
      });
    }

    if (truncated) break;
  }

  // 按风险优先排序：exposed -> gitignore_only -> protected，同类按相对路径排序
  const statusRank: Record<SecretExposureStatus, number> = {
    exposed: 0,
    gitignore_only: 1,
    protected: 2,
  };
  findings.sort((a, b) => {
    const rankDiff = statusRank[a.exposureStatus] - statusRank[b.exposureStatus];
    if (rankDiff !== 0) return rankDiff;
    return a.relPath.localeCompare(b.relPath);
  });

  // 汇总建议补全到 `.aiexclude` 的规则集合（覆盖全部未受 .aiexclude 保护的敏感文件）
  const suggestedSet = new Set<string>();
  const missingSet = new Set<string>();
  for (const f of findings) {
    if (!f.coveredByAiExclude) {
      suggestedSet.add(f.suggestedPattern);
      // 若标准模式不足以匹配（例如特定嵌套路径或异常否定规则覆盖），补充精确路径兜底
      const testRule = parseIgnoreRules(f.suggestedPattern);
      if (!isPathIgnoredByRules(f.relPath, testRule)) {
        suggestedSet.add(f.relPath);
        missingSet.add(f.relPath);
      } else {
        missingSet.add(f.suggestedPattern);
      }
    }
  }

  const exposedCount = findings.filter((f) => f.exposureStatus === 'exposed').length;
  const gitignoreOnlyCount = findings.filter((f) => f.exposureStatus === 'gitignore_only').length;
  const protectedCount = findings.filter((f) => f.exposureStatus === 'protected').length;
  const highRiskCount = findings.filter(
    (f) => f.exposureStatus !== 'protected' && f.severity === 'high',
  ).length;

  const targetPath = join(rootDir, '.aiexclude');
  const matchingSnapshots = backupHistory.snapshots.filter((s) =>
    pathsEqual(resolve(s.targetPath), resolve(targetPath)),
  );
  const latestSnap = matchingSnapshots.length > 0
    ? matchingSnapshots[matchingSnapshots.length - 1]!
    : null;

  return {
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    workspaceLabel,
    scannedAt: new Date().toISOString(),
    aiExcludeExists: aiExcludeFile.exists,
    gitIgnoreExists: gitIgnoreFile.exists,
    findings,
    summary: {
      totalSensitiveFiles: findings.length,
      exposedCount,
      gitignoreOnlyCount,
      protectedCount,
      highRiskCount,
      scannedFiles,
      skippedSymlinks,
      truncated,
    },
    suggestedPatterns: [...suggestedSet],
    missingPatterns: [...missingSet],
    backupCount: matchingSnapshots.length,
    latestBackupId: latestSnap?.snapshotId ?? null,
    warnings,
  };
}

function sanitizeIgnorePatternLine(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  // 拒绝控制字符或换行注入
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.length > 260) return null;
  return trimmed;
}

/**
 * 原子且可撤回地生成或补全工作区 `.aiexclude`：
 * 1. 严格经 `assertNoReparsePointChain` 校验目标与祖先目录；
 * 2. 若未显式传入 `patterns`，先执行静态扫描自动收集所有缺失保护的敏感文件规则；
 * 3. 写前落盘 SHA-256 可撤回备份快照，再走 `atomicText` 原子替换；
 * 4. 完整保留原有 `.aiexclude` 规则、注释与换行风格，幂等去重不重复追加。
 */
export async function applyAiExcludeSuggestions(
  workspaceDir: string,
  options: ApplyAiExcludeOptions = {},
): Promise<ApplyAiExcludeResult> {
  const verifiedRoot = await assertNoReparsePointChain(workspaceDir, workspaceDir, {
    allowRootItself: true,
    checkFileOwner: options.checkFileOwner,
  });
  const rootDir = verifiedRoot.realTarget;
  const aiExcludePath = join(rootDir, '.aiexclude');
  const displayPath = `${basename(rootDir)}/.aiexclude`;

  const verifiedTarget = await assertNoReparsePointChain(rootDir, aiExcludePath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  let candidatePatterns: string[];
  if (Array.isArray(options.patterns) && options.patterns.length > 0) {
    candidatePatterns = options.patterns
      .map(sanitizeIgnorePatternLine)
      .filter((p): p is string => Boolean(p));
  } else {
    const scan = await scanWorkspaceSecretShield(rootDir, {
      stateDir: options.stateDir,
      checkFileOwner: options.checkFileOwner,
    });
    candidatePatterns = scan.missingPatterns;
  }

  const dedupedCandidates = [...new Set(candidatePatterns)];
  const existingStat = await lstat(verifiedTarget.realTarget).catch(() => null);
  let originalRaw: string | null = null;
  let eol = '\n';

  if (existingStat) {
    if (!isRegularUserFile(existingStat)) {
      throw new Error('目标 .aiexclude 不是常规文件，已拒绝写入');
    }
    originalRaw = await readFile(verifiedTarget.realTarget, 'utf8');
    if (originalRaw.includes('\r\n')) eol = '\r\n';
  }

  const existingLines = new Set(
    (originalRaw ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#')),
  );

  const toAdd = dedupedCandidates.filter((p) => !existingLines.has(p));

  if (toAdd.length === 0) {
    return {
      applied: false,
      created: false,
      addedPatterns: [],
      totalManagedPatterns: dedupedCandidates.length,
      snapshotId: null,
      backupPath: null,
      aiExcludePath: verifiedTarget.realTarget,
      displayPath,
      message: '当前 .aiexclude 已覆盖全部建议规则，无需修改',
    };
  }

  let nextContent: string;
  if (originalRaw === null || originalRaw.trim().length === 0) {
    nextContent = [
      MANAGED_BLOCK_START,
      ...toAdd,
      MANAGED_BLOCK_END,
      '',
    ].join(eol);
  } else if (
    originalRaw.includes(MANAGED_BLOCK_START) &&
    originalRaw.includes(MANAGED_BLOCK_END)
  ) {
    const endIdx = originalRaw.indexOf(MANAGED_BLOCK_END);
    const beforeEnd = originalRaw.slice(0, endIdx).replace(/(?:\r?\n)*$/, '');
    const fromEnd = originalRaw.slice(endIdx);
    nextContent = `${beforeEnd}${eol}${toAdd.join(eol)}${eol}${fromEnd}`;
    if (!nextContent.endsWith(eol)) nextContent += eol;
  } else {
    const trimmedTail = originalRaw.replace(/(?:\r?\n)*$/, '');
    nextContent = [
      trimmedTail,
      '',
      MANAGED_BLOCK_START,
      ...toAdd,
      MANAGED_BLOCK_END,
      '',
    ].join(eol);
  }

  const stateDirPath = resolveStateDir(options.stateDir);
  const backup = await writeAiExcludeBackup({
    stateDir: stateDirPath,
    workspaceRoot: rootDir,
    targetPath: verifiedTarget.realTarget,
    originalRaw,
    addedPatterns: toAdd,
  });

  // 写入前二次校验重解析点链，收窄 TOCTOU 窗口
  await assertNoReparsePointChain(rootDir, aiExcludePath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verifiedTarget.realTarget, nextContent);

  return {
    applied: true,
    created: originalRaw === null,
    addedPatterns: toAdd,
    totalManagedPatterns: dedupedCandidates.length,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
    aiExcludePath: verifiedTarget.realTarget,
    displayPath,
    message:
      originalRaw === null
        ? `已创建 .aiexclude 并写入 ${toAdd.length} 条敏感文件保护规则`
        : `已安全追加 ${toAdd.length} 条敏感文件保护规则至 .aiexclude（已创建可撤回备份）`,
  };
}

/**
 * 从最近一次（或指定 `snapshotId`）备份快照撤回 `.aiexclude` 改动。
 * 回滚前强制执行重解析点链校验与 SHA-256 完整性校验。
 */
export async function rollbackAiExcludeBackup(
  workspaceDir: string,
  options: RollbackAiExcludeOptions = {},
): Promise<RollbackAiExcludeResult> {
  const verifiedRoot = await assertNoReparsePointChain(workspaceDir, workspaceDir, {
    allowRootItself: true,
    checkFileOwner: options.checkFileOwner,
  });
  const rootDir = verifiedRoot.realTarget;
  const aiExcludePath = join(rootDir, '.aiexclude');
  const displayPath = `${basename(rootDir)}/.aiexclude`;
  const stateDirPath = resolveStateDir(options.stateDir);
  const history = await loadAiExcludeBackupHistory(stateDirPath);

  const matching = history.snapshots.filter((s) =>
    pathsEqual(resolve(s.targetPath), resolve(aiExcludePath)),
  );
  const targetRecord = options.snapshotId
    ? matching.find((s) => s.snapshotId === options.snapshotId)
    : matching[matching.length - 1];

  if (!targetRecord) {
    return {
      restored: false,
      snapshotId: null,
      removedCreatedFile: false,
      aiExcludePath,
      displayPath,
      message: '未找到该工作区可撤回的 .aiexclude 备份快照',
    };
  }

  if (!targetRecord.existedBefore) {
    const curStat = await lstat(aiExcludePath).catch(() => null);
    if (!curStat) {
      return {
        restored: true,
        snapshotId: targetRecord.snapshotId,
        removedCreatedFile: false,
        aiExcludePath,
        displayPath,
        message: '目标 .aiexclude 已不存在，回滚完成',
      };
    }
    const verified = await assertNoReparsePointChain(rootDir, aiExcludePath, {
      requireRegularFile: true,
      checkFileOwner: options.checkFileOwner,
    });
    await unlink(verified.realTarget);
    return {
      restored: true,
      snapshotId: targetRecord.snapshotId,
      removedCreatedFile: true,
      aiExcludePath: verified.realTarget,
      displayPath,
      message: '已移除补全时新建的 .aiexclude 并完成回滚',
    };
  }

  if (!targetRecord.snapshotFileName) {
    throw new Error('备份快照缺少原始文件内容，无法回滚');
  }
  const backupFilePath = join(stateDirPath, BACKUP_DIRNAME, targetRecord.snapshotFileName);
  const originalRaw = await readFile(backupFilePath, 'utf8');
  if (targetRecord.originalSha256 && sha256Hex(originalRaw) !== targetRecord.originalSha256) {
    throw new Error('备份快照 SHA-256 校验失败，已拒绝回滚');
  }

  const verified = await assertNoReparsePointChain(rootDir, aiExcludePath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verified.realTarget, originalRaw);

  return {
    restored: true,
    snapshotId: targetRecord.snapshotId,
    removedCreatedFile: false,
    aiExcludePath: verified.realTarget,
    displayPath,
    message: '已从备份快照完整恢复原 .aiexclude 文件',
  };
}
