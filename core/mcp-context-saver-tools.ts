/**
 * AntigravityBox — v0.4.0 P2-1 受控省额只读 MCP 工具集（Context-Saver Read-Only Tools）。
 *
 * 硬安全边界与架构约束：
 * 1. 默认严格关闭（`enabled: false`）：未显式开启时，`getContextSaverToolDefinitions` 返回空数组 `[]`，
 *    `callContextSaverTool` 直接拒绝并返回清晰只读错误；`allowedWorkspaces` 为空时同样直接拒绝；
 * 2. 严格纯只读、零外部依赖、零子进程：仅使用 Node 22+ 内置 `node:fs/promises`、`node:path`、`node:module`
 *    与内存 `node:sqlite` (`:memory:` + FTS5，用完立刻 `close()`，零落盘残留）；
 * 3. 路径沙箱与敏感文件隔离：
 *    - 强制逐段 `lstat`（拒绝符号链接与 Windows NTFS Junction）+ 规范化 `realpath` 校验，严防 `..` 遍历、盘符越界、UNC/设备路径与符号链接逃逸；
 *    - 内置完善的默认敏感文件屏蔽表（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`credentials.json`、`*secret*`、`.git/config` 等），
 *      并支持通过 `config.isSensitivePath` 注入外部敏感文件判断（取并集且 fail-closed）；
 * 4. 防 ReDoS 与硬字符上限：
 *    - 批量正则查询强制长度与复杂度静态审计 + 单行长度与墙钟预算保护；
 *    - 所有返回文本强制经过统一隐私/密钥/本机绝对路径脱敏，并硬截断至 `<= 8192` 字符。
 */
import { createRequire } from 'node:module';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { redactSensitiveText } from './conversation-export.js';
import { isPathUnder, normalizePathForCompare, pathsEqual } from './platform/paths.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof NodeDatabaseSync };

export const CONTEXT_SAVER_TOOL_NAMES = [
  'batch_search_workspace',
  'read_file_slices',
  'sieve_log_fts5',
] as const;

export type ContextSaverToolName = (typeof CONTEXT_SAVER_TOOL_NAMES)[number];

export const CONTEXT_SAVER_DEFAULT_MAX_CHARS = 8192;
export const CONTEXT_SAVER_HARD_MAX_CHARS = 8192;
export const CONTEXT_SAVER_MIN_MAX_CHARS = 256;

export interface ContextSaverMcpConfig {
  /** 默认严格关闭（false），需由用户显式开启。 */
  enabled: boolean;
  /** 允许检索/读取的本地工作区根目录绝对路径白名单。 */
  allowedWorkspaces: readonly string[];
  /** 单次工具响应最大字符预算（默认且硬上限 8192）。 */
  maxResponseChars?: number;
  /** 可选注入外部敏感文件判断（如 secret-shield 规则）；与内置默认屏蔽列表取并集。 */
  isSensitivePath?: (relPath: string) => boolean;
}

export const DEFAULT_CONTEXT_SAVER_CONFIG: Readonly<ContextSaverMcpConfig> = Object.freeze({
  enabled: false,
  allowedWorkspaces: Object.freeze([]),
  maxResponseChars: CONTEXT_SAVER_DEFAULT_MAX_CHARS,
});

export interface ContextSaverToolDefinition {
  name: ContextSaverToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

export interface ContextSaverToolCallResult {
  content: [{ type: 'text'; text: string }];
  isError: boolean;
}

const MAX_BATCH_QUERIES = 12;
const MAX_REGEX_PATTERN_LENGTH = 160;
const MAX_REGEX_NESTING_DEPTH = 4;
const MAX_REGEX_QUANTIFIERS = 10;
const MAX_REGEX_REPEAT_BOUND = 50;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_DEPTH = 16;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_DURATION_MS = 4000;
const MAX_SEARCH_LINE_MATCH_CHARS = 1000;
const MAX_SLICES_PER_CALL = 20;
const MAX_LINES_PER_SLICE = 200;
const DEFAULT_SLICE_SPAN = 80;
const MAX_SLICE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LOG_TEXT_CHARS = 2 * 1024 * 1024;
const MAX_LOG_FILE_BYTES = 8 * 1024 * 1024;
const MAX_LOG_LINES = 60_000;
const MAX_LOG_QUERY_CHARS = 200;
const MAX_LOG_QUERY_TERMS = 12;
const BINARY_SNIFF_BYTES = 8192;

const DEFAULT_SKIPPED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  'release',
  '.hg',
  '.svn',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
]);

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.svgz',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.wasm', '.o', '.obj', '.a', '.lib',
  '.class', '.jar', '.war', '.pyc', '.pyo', '.node', '.pdb', '.asar', '.pak',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.mkv', '.flac', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
  '.msi', '.dmg', '.iso', '.nupkg',
]);

const SENSITIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
  '.ovpn',
  '.tfvars',
  '.tfstate',
  '.kubeconfig',
]);

const SENSITIVE_EXACT_BASENAMES: ReadonlySet<string> = new Set([
  'credentials',
  'credentials.json',
  'credentials.yml',
  'credentials.yaml',
  'credentials.toml',
  'credentials.ini',
  'credentials.xml',
  'credentials.yml.enc',
  'master.key',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.htpasswd',
  '.pgpass',
  '.my.cnf',
  '.dockercfg',
  '.vault-token',
  'vault-token',
  '.git-credentials',
  'authorized_keys',
  'kubeconfig',
  'token.json',
  'tokens.json',
  'auth.json',
  'shadow',
]);

const SENSITIVE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  'secrets',
  '.secrets',
]);

const AGBOX_MCP_TOKEN_RE = /\bagbox_mcp_[A-Za-z0-9_-]{8,}\b/g;
const SHORT_SK_TOKEN_RE = /\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}\b/g;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const URI_CREDENTIAL_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@'"]+:)(?!\[redacted-token\])([^@\s/'"]{4,})@/gi;
const EXTRA_TOKEN_RE =
  /\b(?:glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|sq0[a-z]{3}-[A-Za-z0-9_-]{18,}|rk_live_[A-Za-z0-9]{16,}|sk_live_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,})\b/g;
const WINDOWS_SLASH_ABS_PATH_RE =
  /(?<![A-Za-z0-9_:/])[A-Za-z]:\/(?:[^/\r\n'"`<>|*?\s]+\/)*[^/\r\n'"`<>|*?\s]*/g;
const POSIX_SYSTEM_PATH_RE =
  /(?<![A-Za-z0-9_])\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes)\/[^\s'"`<>)\r\n]+/g;

export const CONTEXT_SAVER_TOOL_DEFINITIONS: readonly ContextSaverToolDefinition[] = [
  {
    name: 'batch_search_workspace',
    description:
      'Read-only batched keyword/regex search across whitelisted local workspaces in one call. Automatically skips node_modules, .git, dist, binary files, symlinks/junctions, and sensitive files (.env*, *.pem, *.key, credentials.json, *secret*, etc.). Always redacts secrets/paths and enforces a hard <= 8192 char ceiling.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_QUERIES,
          items: {
            oneOf: [
              { type: 'string', minLength: 1, maxLength: MAX_REGEX_PATTERN_LENGTH },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  pattern: { type: 'string', minLength: 1, maxLength: MAX_REGEX_PATTERN_LENGTH },
                  isRegex: { type: 'boolean', default: false },
                  caseSensitive: { type: 'boolean', default: false },
                },
                required: ['pattern'],
              },
            ],
          },
          description: 'Batch of 1-12 literal keywords or structured regex queries.',
        },
        workspace: {
          type: 'string',
          maxLength: 260,
          description: 'Optional whitelisted workspace path or folder name to target.',
        },
        subpath: {
          type: 'string',
          maxLength: 260,
          description: 'Optional relative subdirectory inside the target workspace.',
        },
        fileExtensions: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', maxLength: 16 },
          description: 'Optional file extensions filter (e.g. [".ts", ".mjs"]).',
        },
        contextLines: {
          type: 'integer',
          minimum: 0,
          maximum: 3,
          default: 1,
          description: 'Surrounding context lines per hit (0-3, default 1).',
        },
        maxHitsPerQuery: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 10,
          description: 'Maximum hits retained per query (1-30, default 10).',
        },
        maxChars: {
          type: 'integer',
          minimum: CONTEXT_SAVER_MIN_MAX_CHARS,
          maximum: CONTEXT_SAVER_HARD_MAX_CHARS,
          default: CONTEXT_SAVER_DEFAULT_MAX_CHARS,
          description: 'Hard character budget ceiling for returned JSON text (max 8192).',
        },
      },
      required: ['queries'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'read_file_slices',
    description:
      'Read-only batched line-range reader for multiple files inside whitelisted workspaces. Strictly blocks path traversal, symlinks/junctions, sensitive files, and binary/oversized files. Always redacts secrets/paths and enforces a hard <= 8192 char ceiling.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slices: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SLICES_PER_CALL,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', minLength: 1, maxLength: 400 },
              startLine: { type: 'integer', minimum: 1, default: 1 },
              endLine: { type: 'integer', minimum: 1 },
              workspace: { type: 'string', maxLength: 260 },
            },
            required: ['path'],
          },
          description: '1-20 line-range slices (1-based inclusive line numbers).',
        },
        workspace: {
          type: 'string',
          maxLength: 260,
          description: 'Optional default whitelisted workspace for relative slice paths.',
        },
        maxChars: {
          type: 'integer',
          minimum: CONTEXT_SAVER_MIN_MAX_CHARS,
          maximum: CONTEXT_SAVER_HARD_MAX_CHARS,
          default: CONTEXT_SAVER_DEFAULT_MAX_CHARS,
          description: 'Hard character budget ceiling for returned JSON text (max 8192).',
        },
      },
      required: ['slices'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'sieve_log_fts5',
    description:
      'Read-only in-memory SQLite FTS5 log siever (:memory:, zero disk residue). Filters large inline build/test logs or a single non-sensitive workspace log file by keywords, collapses duplicate lines, redacts secrets/paths, and enforces a hard <= 8192 char ceiling.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_LOG_QUERY_CHARS,
          description: 'Keywords or error terms to retrieve relevant log blocks via FTS5.',
        },
        logText: {
          type: 'string',
          maxLength: MAX_LOG_TEXT_CHARS,
          description: 'Inline raw build/test log text (provide either logText or filePath, not both).',
        },
        filePath: {
          type: 'string',
          maxLength: 400,
          description: 'Path to a single non-sensitive log file inside a whitelisted workspace (mutually exclusive with logText).',
        },
        workspace: {
          type: 'string',
          maxLength: 260,
          description: 'Optional whitelisted workspace for resolving relative filePath.',
        },
        contextLines: {
          type: 'integer',
          minimum: 0,
          maximum: 5,
          default: 2,
          description: 'Surrounding lines around each FTS5 hit (0-5, default 2).',
        },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 10,
          description: 'Maximum number of ranked log blocks to return (1-30, default 10).',
        },
        collapseDuplicates: {
          type: 'boolean',
          default: true,
          description: 'Collapse consecutive duplicate lines before indexing (default true).',
        },
        maxChars: {
          type: 'integer',
          minimum: CONTEXT_SAVER_MIN_MAX_CHARS,
          maximum: CONTEXT_SAVER_HARD_MAX_CHARS,
          default: CONTEXT_SAVER_DEFAULT_MAX_CHARS,
          description: 'Hard character budget ceiling for returned JSON text (max 8192).',
        },
      },
      required: ['query'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

/* ---------------- 脱敏、上限与通用辅助 ---------------- */

/** 统一脱敏管道：对齐 local-mcp-server + smart-handoff 深度防线，剥离密钥、私钥、邮箱与本机绝对路径。 */
export function redactContextSaverText(input: string): string {
  if (!input) return '';
  return redactSensitiveText(
    String(input)
      .replace(PEM_PRIVATE_KEY_RE, '[redacted-private-key]')
      .replace(URI_CREDENTIAL_RE, '$1[redacted-token]@')
      .replace(EXTRA_TOKEN_RE, '[redacted-token]'),
  )
    .replace(AGBOX_MCP_TOKEN_RE, '[redacted-token]')
    .replace(SHORT_SK_TOKEN_RE, '[redacted-token]')
    .replace(WINDOWS_SLASH_ABS_PATH_RE, '[path]')
    .replace(POSIX_SYSTEM_PATH_RE, '[path]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
}

function redactPayloadDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return redactContextSaverText(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPayloadDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactPayloadDeep(v);
    }
    return out as T;
  }
  return value;
}

/** 夹紧字符上限：强制 <= 8192，同时尊重 config.maxResponseChars 与单次入参 maxChars 中更严的限制。 */
export function clampContextSaverMaxChars(raw: unknown, configMax?: number): number {
  const cfgCap =
    typeof configMax === 'number' && Number.isFinite(configMax)
      ? Math.max(CONTEXT_SAVER_MIN_MAX_CHARS, Math.min(CONTEXT_SAVER_HARD_MAX_CHARS, Math.floor(configMax)))
      : CONTEXT_SAVER_DEFAULT_MAX_CHARS;

  if (raw === undefined || raw === null || raw === '') return cfgCap;
  const num = Number(raw);
  if (!Number.isFinite(num)) return cfgCap;
  return Math.max(CONTEXT_SAVER_MIN_MAX_CHARS, Math.min(cfgCap, Math.floor(num)));
}

function clipStr(text: string, maxLen: number): { value: string; clipped: boolean } {
  if (maxLen <= 0) return { value: '', clipped: text.length > 0 };
  if (text.length <= maxLen) return { value: text, clipped: false };
  if (maxLen <= 4) return { value: text.slice(0, maxLen), clipped: true };
  return { value: `${text.slice(0, maxLen - 1)}…`, clipped: true };
}

function finalizeBoundedJsonText(
  payload: Record<string, unknown>,
  maxChars: number,
  shrinkers: Array<() => boolean> = [],
): string {
  const hardCap = Math.min(CONTEXT_SAVER_HARD_MAX_CHARS, Math.max(CONTEXT_SAVER_MIN_MAX_CHARS, maxChars));
  let text = JSON.stringify(redactPayloadDeep(payload));
  let guard = 0;
  while (text.length > hardCap && guard < 400) {
    guard += 1;
    let changed = false;
    for (const shrink of shrinkers) {
      if (shrink()) {
        changed = true;
        break;
      }
    }
    if (!changed) break;
    payload.truncated = true;
    text = JSON.stringify(redactPayloadDeep(payload));
  }
  if (text.length <= hardCap) return text;

  const fallback = JSON.stringify({
    truncated: true,
    maxChars: hardCap,
    note: 'Response truncated to enforce hard 8192-char budget.',
  });
  return fallback.length <= hardCap ? fallback : fallback.slice(0, hardCap);
}

function makeToolError(message: string, maxChars = CONTEXT_SAVER_DEFAULT_MAX_CHARS): ContextSaverToolCallResult {
  const cap = clampContextSaverMaxChars(maxChars);
  const safeMsg = clipStr(redactContextSaverText(message), Math.min(320, cap - 32)).value;
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: safeMsg }) }],
    isError: true,
  };
}

function makeToolSuccess(text: string): ContextSaverToolCallResult {
  return {
    content: [{ type: 'text', text }],
    isError: false,
  };
}

/* ---------------- 敏感路径识别与二进制判定 ---------------- */

function normalizeRelPath(relPath: string): string {
  return String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .trim();
}

/**
 * 内置默认敏感文件/目录屏蔽规则：
 * 屏蔽 `.env*`、`*.pem`、`*.key`、`id_rsa*`、`credentials.json`、`*secret*`、`.git/config`、
 * `.ssh/*`、`.aws/*`、`.npmrc`、`.netrc`、`terraform.tfstate` 等常见凭据与私钥文件。
 */
export function isDefaultSensitivePath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath).toLowerCase();
  if (!normalized) return true;

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return true;

  const leaf = segments[segments.length - 1]!;

  // 1) 敏感目录链（如 .ssh/*、.aws/*、.gnupg/*、.kube/*、.git/config、.git/credentials、.docker/config.json）
  for (const seg of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
  }
  if (normalized === '.git/config' || normalized.endsWith('/.git/config')) return true;
  if (normalized === '.git/credentials' || normalized.endsWith('/.git/credentials')) return true;
  if (normalized === '.docker/config.json' || normalized.endsWith('/.docker/config.json')) return true;

  // 2) .env* 与 *.env（涵盖 .env / .env.local / .envrc / prod.env 等）
  if (leaf.startsWith('.env') || leaf.endsWith('.env')) {
    return true;
  }

  // 3) SSH 私钥与常见私钥命名
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?$/i.test(leaf)) return true;

  // 4) 敏感扩展名（含 .pem / .key / .p12 / .pfx / .tfstate / .tfstate.backup 等）
  const ext = extname(leaf);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return true;
  if (leaf.endsWith('.tfstate.backup') || leaf.endsWith('.crt.key')) return true;

  // 5) 敏感精确文件名
  if (SENSITIVE_EXACT_BASENAMES.has(leaf)) return true;

  // 6) *secret*（含 secrets.yaml / client_secret.json / app.secret.ts 等）与云服务账号凭据文件
  if (leaf.includes('secret')) return true;
  if (/^(?:aws|gcp|google|azure|firebase|service[_-]?account)[._-].*\.json$/i.test(leaf)) return true;
  if (/^credentials(?:\.[^/]+)?$/i.test(leaf)) return true;

  return false;
}

/** 结合内置默认屏蔽表与可选外部 `config.isSensitivePath`（任一命中即屏蔽，外部回调抛错 fail-closed）。 */
export function isSensitiveWorkspacePath(
  relPath: string,
  config?: Pick<ContextSaverMcpConfig, 'isSensitivePath'> | null,
): boolean {
  const normalized = normalizeRelPath(relPath);
  if (!normalized) return true;
  if (isDefaultSensitivePath(normalized)) return true;
  if (typeof config?.isSensitivePath === 'function') {
    try {
      if (config.isSensitivePath(normalized)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isBinaryExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return Boolean(ext && BINARY_EXTENSIONS.has(ext));
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SNIFF_BYTES);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i]!;
    if (b === 0) return true;
    if ((b < 0x09) || (b > 0x0d && b < 0x20)) {
      suspicious += 1;
    }
  }
  return suspicious / len > 0.3;
}

/* ---------------- 路径沙箱与白名单工作区解析（零子进程） ---------------- */

interface ResolvedWorkspace {
  index: number;
  label: string;
  resolvedRoot: string;
  realRoot: string;
}

function isUncOrDevicePath(raw: string): boolean {
  return (
    raw.startsWith('\\\\') ||
    raw.startsWith('//') ||
    raw.startsWith('\\??\\') ||
    /^\/\/[?.]\//.test(raw)
  );
}

function hasInvalidPathSyntax(raw: string): boolean {
  if (!raw || !raw.trim()) return true;
  if (/[\x00-\x1f\x7f]/.test(raw)) return true;
  if (isUncOrDevicePath(raw)) return true;
  // Windows 盘符相对路径如 "C:foo.txt"（盘符后不是 / 或 \）
  if (/^[A-Za-z]:(?![\\/])/.test(raw)) return true;
  // Windows NTFS Alternate Data Stream（除盘符第 1 位外不应出现冒号）
  const afterDrive = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  if (afterDrive.includes(':')) return true;
  return false;
}

async function resolveAllowedWorkspaces(
  allowedWorkspaces: readonly string[],
): Promise<ResolvedWorkspace[]> {
  const resolvedList: ResolvedWorkspace[] = [];
  const seenReal = new Set<string>();

  for (const raw of allowedWorkspaces) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || hasInvalidPathSyntax(trimmed) || !isAbsolute(trimmed)) continue;

    const resolvedRoot = resolve(trimmed);
    let realRoot: string;
    try {
      const st = await lstat(resolvedRoot);
      // 工作区根路径本身若为符号链接/Junction，取 realpath 后再核验目录性
      realRoot = await realpath(resolvedRoot);
      const realSt = st.isSymbolicLink() ? await lstat(realRoot) : st;
      if (!realSt.isDirectory()) continue;
    } catch {
      continue;
    }

    const key = normalizePathForCompare(realRoot);
    if (seenReal.has(key)) continue;
    seenReal.add(key);

    const rawLabel = basename(realRoot) || `workspace-${resolvedList.length}`;
    resolvedList.push({
      index: resolvedList.length,
      label: redactContextSaverText(rawLabel).slice(0, 64) || `workspace-${resolvedList.length}`,
      resolvedRoot,
      realRoot,
    });
  }

  return resolvedList;
}

function selectTargetWorkspaces(
  allWorkspaces: readonly ResolvedWorkspace[],
  requestedWorkspace: unknown,
): ResolvedWorkspace[] {
  if (requestedWorkspace === undefined || requestedWorkspace === null || requestedWorkspace === '') {
    return [...allWorkspaces];
  }
  if (typeof requestedWorkspace !== 'string' || hasInvalidPathSyntax(requestedWorkspace.trim())) {
    throw new Error('Invalid "workspace" parameter');
  }
  const trimmed = requestedWorkspace.trim();

  if (isAbsolute(trimmed)) {
    const resolvedReq = resolve(trimmed);
    const matched = allWorkspaces.filter(
      (ws) => pathsEqual(resolvedReq, ws.resolvedRoot) || pathsEqual(resolvedReq, ws.realRoot),
    );
    if (matched.length === 0) {
      throw new Error('Access denied: requested workspace is not in allowedWorkspaces');
    }
    return matched;
  }

  const lower = trimmed.toLowerCase();
  const byLabel = allWorkspaces.filter((ws) => ws.label.toLowerCase() === lower);
  if (byLabel.length === 1) return byLabel;
  if (byLabel.length > 1) {
    throw new Error('Ambiguous workspace name; pass the exact whitelisted workspace path');
  }
  throw new Error('Access denied: requested workspace is not in allowedWorkspaces');
}

/**
 * 严格校验目标路径位于指定工作区沙箱内（零子进程）：
 * 1. 词法边界拦截 `..`、跨盘符、UNC/设备路径与 ADS；
 * 2. 自 `realRoot` 起逐段 `lstat`，拒绝任何符号链接或 Windows NTFS Junction；
 * 3. `realpath` 规范化后再次校验严格落于 `realRoot` 内。
 */
async function resolvePathInWorkspace(
  ws: ResolvedWorkspace,
  rawTargetPath: string,
  options: {
    expectKind: 'file' | 'directory';
    allowRootItself?: boolean;
  },
): Promise<{ fullPath: string; relPath: string; sizeBytes: number }> {
  const trimmed = rawTargetPath.trim();
  if (hasInvalidPathSyntax(trimmed)) {
    throw new Error('Access denied: malformed or disallowed path syntax');
  }

  let relFromRoot: string;
  if (isAbsolute(trimmed)) {
    const resolvedAbs = resolve(trimmed);
    const underResolved =
      (options.allowRootItself && pathsEqual(resolvedAbs, ws.resolvedRoot)) ||
      isPathUnder(resolvedAbs, ws.resolvedRoot);
    const underReal =
      (options.allowRootItself && pathsEqual(resolvedAbs, ws.realRoot)) ||
      isPathUnder(resolvedAbs, ws.realRoot);

    if (underReal) {
      relFromRoot = relative(ws.realRoot, resolvedAbs);
    } else if (underResolved) {
      relFromRoot = relative(ws.resolvedRoot, resolvedAbs);
    } else {
      throw new Error('Access denied: path escapes whitelisted workspace');
    }
  } else {
    const candidate = resolve(ws.realRoot, trimmed);
    const within =
      (options.allowRootItself && pathsEqual(candidate, ws.realRoot)) ||
      isPathUnder(candidate, ws.realRoot);
    if (!within) {
      throw new Error('Access denied: path traversal outside whitelisted workspace');
    }
    relFromRoot = relative(ws.realRoot, candidate);
  }

  const segments = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
  if (segments.length === 0 && !options.allowRootItself) {
    throw new Error('Access denied: expected a file path inside the workspace');
  }

  let cursor = ws.realRoot;
  let leafStat = await lstat(ws.realRoot);

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === '.' || seg === '..') {
      throw new Error('Access denied: illegal relative path segment');
    }
    cursor = join(cursor, seg);
    const isLeaf = i === segments.length - 1;
    let st;
    try {
      st = await lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error('Target path does not exist');
      }
      throw new Error('Unable to access target path');
    }
    if (st.isSymbolicLink()) {
      throw new Error('Access denied: symlinks and NTFS junctions are blocked');
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error('Access denied: invalid parent directory component');
    }
    if (isLeaf) {
      if (options.expectKind === 'file' && !st.isFile()) {
        throw new Error('Access denied: target is not a regular file');
      }
      if (options.expectKind === 'directory' && !st.isDirectory()) {
        throw new Error('Access denied: target is not a directory');
      }
      leafStat = st;
    }
  }

  const realTarget = await realpath(cursor);
  const realWithin =
    (options.allowRootItself && pathsEqual(realTarget, ws.realRoot)) ||
    isPathUnder(realTarget, ws.realRoot);
  if (!realWithin) {
    throw new Error('Access denied: realpath escapes whitelisted workspace');
  }

  const canonicalRel = normalizeRelPath(relative(ws.realRoot, realTarget));
  return {
    fullPath: realTarget,
    relPath: canonicalRel,
    sizeBytes: leafStat.size,
  };
}

async function resolveFileAcrossWorkspaces(
  workspaces: readonly ResolvedWorkspace[],
  rawPath: string,
  requestedWorkspace: unknown,
  config: ContextSaverMcpConfig,
): Promise<{ workspace: ResolvedWorkspace; fullPath: string; relPath: string; sizeBytes: number }> {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed || hasInvalidPathSyntax(trimmed)) {
    throw new Error('Access denied: malformed or disallowed file path');
  }

  const targetWorkspaces = selectTargetWorkspaces(workspaces, requestedWorkspace);

  if (isAbsolute(trimmed)) {
    const resolvedAbs = resolve(trimmed);
    const ownerWs = targetWorkspaces.find(
      (ws) => isPathUnder(resolvedAbs, ws.realRoot) || isPathUnder(resolvedAbs, ws.resolvedRoot),
    );
    if (!ownerWs) {
      throw new Error('Access denied: file path is outside allowedWorkspaces');
    }
    const resolved = await resolvePathInWorkspace(ownerWs, trimmed, { expectKind: 'file' });
    if (isSensitiveWorkspacePath(resolved.relPath, config)) {
      throw new Error('Access denied: sensitive file is blocked');
    }
    return { workspace: ownerWs, ...resolved };
  }

  // 相对路径：依次检查目标工作区，任何安全拦截立即失败，避免降级试探
  let lastNotFound: Error | null = null;
  for (const ws of targetWorkspaces) {
    try {
      const resolved = await resolvePathInWorkspace(ws, trimmed, { expectKind: 'file' });
      if (isSensitiveWorkspacePath(resolved.relPath, config)) {
        throw new Error('Access denied: sensitive file is blocked');
      }
      return { workspace: ws, ...resolved };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'Target path does not exist') {
        lastNotFound = err instanceof Error ? err : new Error(msg);
        continue;
      }
      throw err;
    }
  }

  throw lastNotFound ?? new Error('Target file does not exist in allowedWorkspaces');
}

/* ---------------- ReDoS 防护静态校验 ---------------- */

/**
 * 静态审计正则表达式复杂度与长度，防御灾难性回溯（ReDoS）：
 * - 限制最大长度（160）、分组嵌套深度（4）、量词总数（10）与 `{m,n}` 上界（50）；
 * - 拦截带内部量词或分支的重复分组（如 `(a+)+`、`([a-z]+)*`、`(a|aa)+`、`(.*a){10}`）；
 * - 拦截反向引用（`\1`..`\9`、`\k<...>`）与多重无界通配符（`.*.*.*`）。
 */
export function validateSafeRegexPattern(
  pattern: string,
): { ok: true } | { ok: false; reason: string } {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, reason: 'Regex pattern must be a non-empty string' };
  }
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      ok: false,
      reason: `Regex pattern exceeds maximum allowed length (${MAX_REGEX_PATTERN_LENGTH} chars)`,
    };
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(pattern)) {
    return { ok: false, reason: 'Regex pattern contains disallowed control characters' };
  }

  interface GroupState {
    hasQuantifier: boolean;
    hasAlternation: boolean;
  }

  const stack: GroupState[] = [];
  let inCharClass = false;
  let totalQuantifiers = 0;
  let unboundedWildcards = 0;
  let lastAtomWasGroup: GroupState | null = null;
  let lastAtomWasWildcard = false;
  let lastTokenWasQuantifier = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!next) {
        return { ok: false, reason: 'Invalid regex: trailing escape backslash' };
      }
      if (!inCharClass) {
        if (/[1-9]/.test(next) || next === 'k') {
          return { ok: false, reason: 'Unsafe regex rejected: backreferences are disallowed' };
        }
        lastAtomWasWildcard = false;
        lastAtomWasGroup = null;
        lastTokenWasQuantifier = false;
      }
      i += 1;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        lastAtomWasGroup = null;
        lastAtomWasWildcard = false;
        lastTokenWasQuantifier = false;
      }
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      continue;
    }

    if (ch === '(') {
      if (stack.length >= MAX_REGEX_NESTING_DEPTH) {
        return {
          ok: false,
          reason: `Unsafe regex rejected: group nesting depth exceeds ${MAX_REGEX_NESTING_DEPTH}`,
        };
      }
      // 正确识别非捕获分组 (?:...) 与命名分组 (?<name>...)，同时拒绝环视断言以防复杂回溯
      if (pattern[i + 1] === '?') {
        const afterQ = pattern[i + 2];
        if (afterQ === ':') {
          i += 2;
        } else if (afterQ === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!') {
          const closeName = pattern.indexOf('>', i + 3);
          if (closeName === -1) {
            return { ok: false, reason: 'Invalid regex: unterminated named capture group' };
          }
          i = closeName;
        } else {
          return { ok: false, reason: 'Unsafe regex rejected: lookahead/lookbehind or inline modifiers are disallowed' };
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false });
      lastAtomWasGroup = null;
      lastAtomWasWildcard = false;
      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === ')') {
      const closed = stack.pop();
      if (!closed) {
        return { ok: false, reason: 'Invalid regex: unmatched closing parenthesis' };
      }
      if (stack.length > 0 && closed.hasQuantifier) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      lastAtomWasGroup = closed;
      lastAtomWasWildcard = false;
      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === '|') {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasAlternation = true;
      }
      lastAtomWasGroup = null;
      lastAtomWasWildcard = false;
      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      let isRepetitive = ch === '*' || ch === '+';
      let isLazyModifier = false;
      let advanceTo = i;

      if (ch === '?' && lastTokenWasQuantifier) {
        isLazyModifier = true;
      } else if (ch === '{') {
        const closeIdx = pattern.indexOf('}', i + 1);
        if (closeIdx === -1) {
          return { ok: false, reason: 'Invalid regex: unterminated quantifier brace' };
        }
        const body = pattern.slice(i + 1, closeIdx);
        const m = body.match(/^(\d+)(?:,(\d*))?$/);
        if (!m) {
          return { ok: false, reason: 'Invalid regex: malformed quantifier range' };
        }
        const minRep = Number(m[1]);
        const hasComma = body.includes(',');
        const maxRep = m[2] ? Number(m[2]) : (hasComma ? Infinity : minRep);
        if (minRep > MAX_REGEX_REPEAT_BOUND || (Number.isFinite(maxRep) && maxRep > MAX_REGEX_REPEAT_BOUND)) {
          return {
            ok: false,
            reason: `Unsafe regex rejected: quantifier bound exceeds ${MAX_REGEX_REPEAT_BOUND}`,
          };
        }
        if (Number.isFinite(maxRep) && maxRep < minRep) {
          return { ok: false, reason: 'Invalid regex: quantifier max < min' };
        }
        isRepetitive = maxRep > 1;
        advanceTo = closeIdx;
      }

      if (isLazyModifier) {
        lastTokenWasQuantifier = false;
        continue;
      }

      if (lastTokenWasQuantifier) {
        return { ok: false, reason: 'Unsafe regex rejected: stacked quantifiers are disallowed' };
      }

      totalQuantifiers += 1;
      if (totalQuantifiers > MAX_REGEX_QUANTIFIERS) {
        return {
          ok: false,
          reason: `Unsafe regex rejected: too many quantifiers (max ${MAX_REGEX_QUANTIFIERS})`,
        };
      }

      if (isRepetitive && lastAtomWasGroup) {
        if (lastAtomWasGroup.hasQuantifier || lastAtomWasGroup.hasAlternation) {
          return {
            ok: false,
            reason: 'Unsafe regex rejected: nested quantifier or repeated alternation (ReDoS risk)',
          };
        }
      }

      if (isRepetitive && lastAtomWasWildcard) {
        unboundedWildcards += 1;
        if (unboundedWildcards > 2) {
          return {
            ok: false,
            reason: 'Unsafe regex rejected: too many unbounded wildcard quantifiers',
          };
        }
      }

      if (stack.length > 0 && (isRepetitive || ch === '?')) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }

      lastAtomWasGroup = null;
      lastAtomWasWildcard = false;
      lastTokenWasQuantifier = true;
      i = advanceTo;
      continue;
    }

    lastAtomWasGroup = null;
    lastAtomWasWildcard = ch === '.';
    lastTokenWasQuantifier = false;
  }

  if (inCharClass) {
    return { ok: false, reason: 'Invalid regex: unterminated character class' };
  }
  if (stack.length > 0) {
    return { ok: false, reason: 'Invalid regex: unmatched opening parenthesis' };
  }

  try {
    // 最终由 V8 验证语法合法性
    new RegExp(pattern, 'u');
  } catch (err) {
    return {
      ok: false,
      reason: `Invalid regex syntax: ${err instanceof Error ? err.message : 'syntax error'}`,
    };
  }

  return { ok: true };
}

/* ---------------- Tool 1: batch_search_workspace ---------------- */

interface CompiledSearchQuery {
  index: number;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
  needleLower: string;
  regex: RegExp | null;
}

interface SearchHitRecord {
  workspace: string;
  file: string;
  line: number;
  snippet: string;
  context?: string[];
}

function parseBatchQueries(rawQueries: unknown): CompiledSearchQuery[] {
  if (!Array.isArray(rawQueries) || rawQueries.length === 0) {
    throw new Error('Invalid parameter "queries": expected non-empty array');
  }
  if (rawQueries.length > MAX_BATCH_QUERIES) {
    throw new Error(`Invalid parameter "queries": maximum ${MAX_BATCH_QUERIES} queries per call`);
  }

  const compiled: CompiledSearchQuery[] = [];
  for (let i = 0; i < rawQueries.length; i += 1) {
    const item = rawQueries[i];
    let pattern = '';
    let isRegex = false;
    let caseSensitive = false;

    if (typeof item === 'string') {
      pattern = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      if (typeof obj.pattern !== 'string') {
        throw new Error(`Invalid query[${i}]: expected string "pattern"`);
      }
      pattern = obj.pattern;
      isRegex = obj.isRegex === true;
      caseSensitive = obj.caseSensitive === true;
    } else {
      throw new Error(`Invalid query[${i}]: expected string or { pattern, isRegex?, caseSensitive? }`);
    }

    if (!pattern || pattern.length === 0) {
      throw new Error(`Invalid query[${i}]: pattern must not be empty`);
    }
    if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
      throw new Error(
        `Invalid query[${i}]: pattern length exceeds ${MAX_REGEX_PATTERN_LENGTH} characters`,
      );
    }

    let regex: RegExp | null = null;
    if (isRegex) {
      const check = validateSafeRegexPattern(pattern);
      if (!check.ok) {
        throw new Error(`Query[${i}] rejected: ${check.reason}`);
      }
      regex = new RegExp(pattern, caseSensitive ? 'u' : 'iu');
    }

    compiled.push({
      index: i,
      pattern,
      isRegex,
      caseSensitive,
      needleLower: pattern.toLowerCase(),
      regex,
    });
  }

  return compiled;
}

function matchLineWithQuery(line: string, q: CompiledSearchQuery): boolean {
  if (q.regex) {
    const bounded = line.length > MAX_SEARCH_LINE_MATCH_CHARS
      ? line.slice(0, MAX_SEARCH_LINE_MATCH_CHARS)
      : line;
    q.regex.lastIndex = 0;
    return q.regex.test(bounded);
  }
  if (q.caseSensitive) {
    return line.includes(q.pattern);
  }
  return line.toLowerCase().includes(q.needleLower);
}

async function executeBatchSearchWorkspace(
  args: Record<string, unknown>,
  config: ContextSaverMcpConfig,
  workspaces: readonly ResolvedWorkspace[],
): Promise<ContextSaverToolCallResult> {
  const queries = parseBatchQueries(args.queries);
  const targetWorkspaces = selectTargetWorkspaces(workspaces, args.workspace);

  const contextLinesRaw = args.contextLines === undefined ? 1 : Number(args.contextLines);
  if (!Number.isFinite(contextLinesRaw) || contextLinesRaw < 0) {
    throw new Error('Invalid parameter "contextLines": expected integer 0-3');
  }
  const contextLines = Math.max(0, Math.min(3, Math.floor(contextLinesRaw)));

  const maxHitsRaw = args.maxHitsPerQuery === undefined ? 10 : Number(args.maxHitsPerQuery);
  if (!Number.isFinite(maxHitsRaw) || maxHitsRaw < 1) {
    throw new Error('Invalid parameter "maxHitsPerQuery": expected integer 1-30');
  }
  const maxHitsPerQuery = Math.max(1, Math.min(30, Math.floor(maxHitsRaw)));
  const maxChars = clampContextSaverMaxChars(args.maxChars, config.maxResponseChars);

  let extFilter: Set<string> | null = null;
  if (args.fileExtensions !== undefined) {
    if (!Array.isArray(args.fileExtensions) || args.fileExtensions.length > 20) {
      throw new Error('Invalid parameter "fileExtensions": expected array of <= 20 extensions');
    }
    extFilter = new Set<string>();
    for (const rawExt of args.fileExtensions) {
      if (typeof rawExt !== 'string' || !rawExt.trim()) continue;
      const clean = rawExt.trim().toLowerCase();
      extFilter.add(clean.startsWith('.') ? clean : `.${clean}`);
    }
    if (extFilter.size === 0) extFilter = null;
  }

  const rawSubpath = typeof args.subpath === 'string' ? args.subpath.trim() : '';

  const perQueryResults = queries.map((q) => ({
    pattern: q.pattern,
    isRegex: q.isRegex,
    totalMatches: 0,
    returnedMatches: 0,
    hits: [] as SearchHitRecord[],
  }));

  let filesScanned = 0;
  let filesSkippedSensitive = 0;
  let filesSkippedBinary = 0;
  let filesSkippedOversized = 0;
  let filesSkippedSymlink = 0;
  let scanLimitReached = false;
  let timedOut = false;
  const deadline = Date.now() + MAX_SEARCH_DURATION_MS;

  for (const ws of targetWorkspaces) {
    if (scanLimitReached || timedOut) break;

    let startDir = ws.realRoot;
    if (rawSubpath) {
      const resolvedSub = await resolvePathInWorkspace(ws, rawSubpath, {
        expectKind: 'directory',
        allowRootItself: true,
      });
      if (resolvedSub.relPath && isSensitiveWorkspacePath(resolvedSub.relPath, config)) {
        throw new Error('Access denied: subpath targets a sensitive directory');
      }
      startDir = resolvedSub.fullPath;
    }

    const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }];

    while (queue.length > 0) {
      if (Date.now() > deadline) {
        timedOut = true;
        break;
      }
      if (filesScanned >= MAX_SEARCH_FILES) {
        scanLimitReached = true;
        break;
      }

      const current = queue.shift()!;
      let entries;
      try {
        entries = await readdir(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (Date.now() > deadline) {
          timedOut = true;
          break;
        }
        if (filesScanned >= MAX_SEARCH_FILES) {
          scanLimitReached = true;
          break;
        }

        const fullPath = join(current.dir, entry.name);
        const relPath = normalizeRelPath(relative(ws.realRoot, fullPath));

        if (entry.isSymbolicLink()) {
          filesSkippedSymlink += 1;
          continue;
        }

        if (entry.isDirectory()) {
          if (DEFAULT_SKIPPED_DIRS.has(entry.name.toLowerCase())) continue;
          if (isSensitiveWorkspacePath(relPath, config)) {
            filesSkippedSensitive += 1;
            continue;
          }
          if (current.depth < MAX_SEARCH_DEPTH) {
            // 二次确认目录节点非重解析点且未逃逸
            const dirStat = await lstat(fullPath).catch(() => null);
            if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
              filesSkippedSymlink += 1;
              continue;
            }
            const realDir = await realpath(fullPath).catch(() => '');
            if (!realDir || !isPathUnder(realDir, ws.realRoot)) {
              filesSkippedSymlink += 1;
              continue;
            }
            queue.push({ dir: realDir, depth: current.depth + 1 });
          }
          continue;
        }

        if (!entry.isFile()) continue;

        if (isSensitiveWorkspacePath(relPath, config)) {
          filesSkippedSensitive += 1;
          continue;
        }

        if (isBinaryExtension(entry.name)) {
          filesSkippedBinary += 1;
          continue;
        }

        if (extFilter) {
          const ext = extname(entry.name).toLowerCase();
          if (!extFilter.has(ext)) continue;
        }

        const st = await lstat(fullPath).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          filesSkippedSymlink += 1;
          continue;
        }
        if (st.size > MAX_SEARCH_FILE_BYTES) {
          filesSkippedOversized += 1;
          continue;
        }

        const realFile = await realpath(fullPath).catch(() => '');
        if (!realFile || !isPathUnder(realFile, ws.realRoot)) {
          filesSkippedSymlink += 1;
          continue;
        }

        const buf = await readFile(realFile).catch(() => null);
        if (!buf) continue;
        if (isLikelyBinaryBuffer(buf)) {
          filesSkippedBinary += 1;
          continue;
        }

        filesScanned += 1;
        const lines = buf.toString('utf8').split(/\r?\n/);

        for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
          const lineText = lines[lineIdx]!;
          for (let qIdx = 0; qIdx < queries.length; qIdx += 1) {
            const q = queries[qIdx]!;
            if (!matchLineWithQuery(lineText, q)) continue;
            const bucket = perQueryResults[qIdx]!;
            bucket.totalMatches += 1;
            if (bucket.hits.length < maxHitsPerQuery) {
              const hit: SearchHitRecord = {
                workspace: ws.label,
                file: relPath,
                line: lineIdx + 1,
                snippet: clipStr(redactContextSaverText(lineText.trim()), 200).value,
              };
              if (contextLines > 0) {
                const startCtx = Math.max(0, lineIdx - contextLines);
                const endCtx = Math.min(lines.length - 1, lineIdx + contextLines);
                const ctx: string[] = [];
                for (let c = startCtx; c <= endCtx; c += 1) {
                  ctx.push(`${c + 1}| ${clipStr(redactContextSaverText(lines[c]!), 160).value}`);
                }
                hit.context = ctx;
              }
              bucket.hits.push(hit);
              bucket.returnedMatches = bucket.hits.length;
            }
          }
        }
      }
    }
  }

  const totalMatches = perQueryResults.reduce((acc, r) => acc + r.totalMatches, 0);
  const returnedMatches = () => perQueryResults.reduce((acc, r) => acc + r.hits.length, 0);
  let truncated =
    scanLimitReached ||
    timedOut ||
    perQueryResults.some((r) => r.totalMatches > r.hits.length);

  const payload: Record<string, unknown> = {
    tool: 'batch_search_workspace',
    truncated,
    maxChars,
    stats: {
      workspacesSearched: targetWorkspaces.length,
      filesScanned,
      filesSkippedSensitive,
      filesSkippedBinary,
      filesSkippedOversized,
      filesSkippedSymlink,
      totalMatches,
      returnedMatches: returnedMatches(),
      ...(scanLimitReached ? { scanLimitReached: true } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    },
    results: perQueryResults,
  };

  const text = finalizeBoundedJsonText(payload, maxChars, [
    // 1) 优先剥离上下文数组，最大化保留命中行号和文件位置
    () => {
      for (const r of perQueryResults) {
        for (const h of r.hits) {
          if (h.context && h.context.length > 0) {
            delete h.context;
            return true;
          }
        }
      }
      return false;
    },
    // 2) 其次裁剪超长 snippet
    () => {
      let shrunk = false;
      for (const r of perQueryResults) {
        for (const h of r.hits) {
          if (h.snippet.length > 60) {
            h.snippet = clipStr(h.snippet, Math.floor(h.snippet.length * 0.65)).value;
            shrunk = true;
          }
        }
      }
      return shrunk;
    },
    // 3) 最后按最多命中的查询轮流弹出尾部命中
    () => {
      let widest = -1;
      let maxLen = 0;
      for (let i = 0; i < perQueryResults.length; i += 1) {
        if (perQueryResults[i]!.hits.length > maxLen) {
          maxLen = perQueryResults[i]!.hits.length;
          widest = i;
        }
      }
      if (widest === -1 || maxLen === 0) return false;
      perQueryResults[widest]!.hits.pop();
      perQueryResults[widest]!.returnedMatches = perQueryResults[widest]!.hits.length;
      (payload.stats as Record<string, unknown>).returnedMatches = returnedMatches();
      return true;
    },
  ]);

  return makeToolSuccess(text);
}

/* ---------------- Tool 2: read_file_slices ---------------- */

interface SliceResultRecord {
  workspace: string;
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  lines: string[];
  truncatedSlice?: boolean;
}

async function executeReadFileSlices(
  args: Record<string, unknown>,
  config: ContextSaverMcpConfig,
  workspaces: readonly ResolvedWorkspace[],
): Promise<ContextSaverToolCallResult> {
  if (!Array.isArray(args.slices) || args.slices.length === 0) {
    throw new Error('Invalid parameter "slices": expected non-empty array');
  }
  if (args.slices.length > MAX_SLICES_PER_CALL) {
    throw new Error(`Invalid parameter "slices": maximum ${MAX_SLICES_PER_CALL} slices per call`);
  }

  const maxChars = clampContextSaverMaxChars(args.maxChars, config.maxResponseChars);
  const defaultWorkspace = args.workspace;
  const fileLinesCache = new Map<string, string[]>();
  const sliceResults: SliceResultRecord[] = [];
  let truncated = false;

  for (let i = 0; i < args.slices.length; i += 1) {
    const rawSlice = args.slices[i];
    if (!rawSlice || typeof rawSlice !== 'object' || Array.isArray(rawSlice)) {
      throw new Error(`Invalid slices[${i}]: expected object with "path"`);
    }
    const s = rawSlice as Record<string, unknown>;
    if (typeof s.path !== 'string' || !s.path.trim()) {
      throw new Error(`Invalid slices[${i}]: expected non-empty string "path"`);
    }

    const startLineRaw = s.startLine === undefined ? 1 : Number(s.startLine);
    if (!Number.isFinite(startLineRaw) || startLineRaw < 1) {
      throw new Error(`Invalid slices[${i}].startLine: expected positive integer`);
    }
    const startLine = Math.floor(startLineRaw);

    let endLine: number;
    if (s.endLine === undefined || s.endLine === null) {
      endLine = startLine + DEFAULT_SLICE_SPAN - 1;
    } else {
      const endLineRaw = Number(s.endLine);
      if (!Number.isFinite(endLineRaw) || endLineRaw < startLine) {
        throw new Error(`Invalid slices[${i}].endLine: must be >= startLine`);
      }
      endLine = Math.floor(endLineRaw);
    }

    let truncatedSlice = false;
    if (endLine - startLine + 1 > MAX_LINES_PER_SLICE) {
      endLine = startLine + MAX_LINES_PER_SLICE - 1;
      truncatedSlice = true;
      truncated = true;
    }

    const resolved = await resolveFileAcrossWorkspaces(
      workspaces,
      s.path,
      s.workspace ?? defaultWorkspace,
      config,
    );

    if (isBinaryExtension(resolved.fullPath)) {
      throw new Error('Access denied: binary file is not readable via read_file_slices');
    }
    if (resolved.sizeBytes > MAX_SLICE_FILE_BYTES) {
      throw new Error(
        `Access denied: file exceeds maximum allowed size (${MAX_SLICE_FILE_BYTES} bytes)`,
      );
    }

    let allLines = fileLinesCache.get(resolved.fullPath);
    if (!allLines) {
      const buf = await readFile(resolved.fullPath);
      if (isLikelyBinaryBuffer(buf)) {
        throw new Error('Access denied: binary file content detected');
      }
      allLines = buf.toString('utf8').split(/\r?\n/);
      fileLinesCache.set(resolved.fullPath, allLines);
    }

    const totalLines = allLines.length;
    const actualStart = Math.min(startLine, Math.max(1, totalLines));
    const actualEnd = Math.min(endLine, totalLines);
    const outLines: string[] = [];

    if (totalLines > 0 && startLine <= totalLines) {
      for (let ln = actualStart; ln <= actualEnd; ln += 1) {
        const rawLine = allLines[ln - 1] ?? '';
        const clipped = clipStr(redactContextSaverText(rawLine), 400);
        if (clipped.clipped) {
          truncatedSlice = true;
          truncated = true;
        }
        outLines.push(`${ln}| ${clipped.value}`);
      }
    }

    sliceResults.push({
      workspace: resolved.workspace.label,
      path: resolved.relPath,
      startLine: startLine <= totalLines ? actualStart : startLine,
      endLine: startLine <= totalLines ? actualEnd : actualEnd,
      totalLines,
      lines: outLines,
      ...(truncatedSlice ? { truncatedSlice: true } : {}),
    });
  }

  const payload: Record<string, unknown> = {
    tool: 'read_file_slices',
    truncated,
    maxChars,
    requestedSlices: args.slices.length,
    returnedSlices: sliceResults.length,
    slices: sliceResults,
  };

  const text = finalizeBoundedJsonText(payload, maxChars, [
    // 1) 从行数最多的 slice 末尾逐批裁剪行（保留前部可读上下文）
    () => {
      let widestIdx = -1;
      let widestLen = 0;
      for (let i = 0; i < sliceResults.length; i += 1) {
        const len = sliceResults[i]!.lines.length;
        if (len > widestLen) {
          widestLen = len;
          widestIdx = i;
        }
      }
      if (widestIdx === -1 || widestLen <= 1) return false;
      const target = sliceResults[widestIdx]!;
      const drop = Math.max(1, Math.floor(target.lines.length * 0.25));
      target.lines.splice(target.lines.length - drop, drop);
      target.endLine = target.startLine + Math.max(0, target.lines.length - 1);
      target.truncatedSlice = true;
      return true;
    },
    // 2) 若单个长行仍超标，压缩单行长度
    () => {
      let shrunk = false;
      for (const s of sliceResults) {
        for (let i = 0; i < s.lines.length; i += 1) {
          if (s.lines[i]!.length > 64) {
            s.lines[i] = clipStr(s.lines[i]!, Math.floor(s.lines[i]!.length * 0.6)).value;
            s.truncatedSlice = true;
            shrunk = true;
          }
        }
      }
      return shrunk;
    },
    // 3) 最后弹出尾部 slice
    () => {
      if (sliceResults.length <= 1) return false;
      sliceResults.pop();
      payload.returnedSlices = sliceResults.length;
      return true;
    },
  ]);

  return makeToolSuccess(text);
}

/* ---------------- Tool 3: sieve_log_fts5 ---------------- */

interface CollapsedLogLine {
  id: number;
  lineStart: number;
  lineEnd: number;
  repeatCount: number;
  content: string;
}

interface SievedLogBlock {
  lineStart: number;
  lineEnd: number;
  score: number;
  matchedLines: number[];
  lines: string[];
}

function tokenizeLogQuery(rawQuery: string): string[] {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(t);
    if (unique.length >= MAX_LOG_QUERY_TERMS) break;
  }
  return unique;
}

/** 构造安全的 FTS5 unicode61 短语查询（防特殊符号/运算符触发语法错误）。 */
function buildSafeLogFtsMatchExpr(terms: readonly string[], mode: 'AND' | 'OR'): string {
  const safeTerms = terms
    .map((t) => t.replace(/"/g, '').trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t));
  if (safeTerms.length === 0) return '';
  return safeTerms.map((t) => `"${t}"`).join(` ${mode} `);
}

function collapseRawLogLines(
  rawLines: readonly string[],
  collapseDuplicates: boolean,
): { collapsed: CollapsedLogLine[]; duplicatesCollapsed: number } {
  const collapsed: CollapsedLogLine[] = [];
  let duplicatesCollapsed = 0;

  const limit = Math.min(rawLines.length, MAX_LOG_LINES);
  for (let i = 0; i < limit; i += 1) {
    const lineNo = i + 1;
    const raw = rawLines[i] ?? '';
    const trimmed = raw.trim();

    if (
      collapseDuplicates &&
      collapsed.length > 0 &&
      collapsed[collapsed.length - 1]!.content.trim() === trimmed
    ) {
      const prev = collapsed[collapsed.length - 1]!;
      prev.lineEnd = lineNo;
      prev.repeatCount += 1;
      duplicatesCollapsed += 1;
      continue;
    }

    collapsed.push({
      id: collapsed.length + 1,
      lineStart: lineNo,
      lineEnd: lineNo,
      repeatCount: 1,
      content: raw,
    });
  }

  return { collapsed, duplicatesCollapsed };
}

function formatCollapsedLine(entry: CollapsedLogLine): string {
  const redacted = clipStr(redactContextSaverText(entry.content), 280).value;
  if (entry.repeatCount > 1) {
    return `L${entry.lineStart}-L${entry.lineEnd} [×${entry.repeatCount}] ${redacted}`;
  }
  return `L${entry.lineStart}| ${redacted}`;
}

async function executeSieveLogFts5(
  args: Record<string, unknown>,
  config: ContextSaverMcpConfig,
  workspaces: readonly ResolvedWorkspace[],
): Promise<ContextSaverToolCallResult> {
  if (typeof args.query !== 'string' || !args.query.trim()) {
    throw new Error('Invalid parameter "query": expected non-empty string');
  }
  const rawQuery = args.query.trim().slice(0, MAX_LOG_QUERY_CHARS);
  const terms = tokenizeLogQuery(rawQuery);
  if (terms.length === 0) {
    throw new Error('Invalid parameter "query": expected at least one search term');
  }

  const hasLogText = typeof args.logText === 'string' && args.logText.length > 0;
  const hasFilePath = typeof args.filePath === 'string' && args.filePath.trim().length > 0;
  if (hasLogText === hasFilePath) {
    throw new Error('Invalid parameters: provide exactly one of "logText" or "filePath"');
  }

  const contextLinesRaw = args.contextLines === undefined ? 2 : Number(args.contextLines);
  if (!Number.isFinite(contextLinesRaw) || contextLinesRaw < 0) {
    throw new Error('Invalid parameter "contextLines": expected integer 0-5');
  }
  const contextLines = Math.max(0, Math.min(5, Math.floor(contextLinesRaw)));

  const topKRaw = args.topK === undefined ? 10 : Number(args.topK);
  if (!Number.isFinite(topKRaw) || topKRaw < 1) {
    throw new Error('Invalid parameter "topK": expected integer 1-30');
  }
  const topK = Math.max(1, Math.min(30, Math.floor(topKRaw)));
  const collapseDuplicates = args.collapseDuplicates !== false;
  const maxChars = clampContextSaverMaxChars(args.maxChars, config.maxResponseChars);

  let sourceLabel = 'inline';
  let sourceText = '';
  let inputTruncated = false;

  if (hasFilePath) {
    const resolved = await resolveFileAcrossWorkspaces(
      workspaces,
      String(args.filePath),
      args.workspace,
      config,
    );
    if (isBinaryExtension(resolved.fullPath)) {
      throw new Error('Access denied: binary file cannot be sieved as log text');
    }
    if (resolved.sizeBytes > MAX_LOG_FILE_BYTES) {
      throw new Error(
        `Access denied: log file exceeds maximum allowed size (${MAX_LOG_FILE_BYTES} bytes)`,
      );
    }
    const buf = await readFile(resolved.fullPath);
    if (isLikelyBinaryBuffer(buf)) {
      throw new Error('Access denied: binary file content detected');
    }
    sourceText = buf.toString('utf8');
    sourceLabel = `${resolved.workspace.label}/${resolved.relPath}`;
  } else {
    const rawInline = String(args.logText);
    if (rawInline.length > MAX_LOG_TEXT_CHARS) {
      sourceText = rawInline.slice(0, MAX_LOG_TEXT_CHARS);
      inputTruncated = true;
    } else {
      sourceText = rawInline;
    }
  }

  const rawLines = sourceText.split(/\r?\n/);
  if (rawLines.length > MAX_LOG_LINES) {
    inputTruncated = true;
  }
  const { collapsed, duplicatesCollapsed } = collapseRawLogLines(rawLines, collapseDuplicates);

  interface FtsRowHit {
    id: number;
    score: number;
  }

  const rankedHits: FtsRowHit[] = [];
  const seenRowIds = new Set<number>();

  // 强制纯内存 SQLite FTS5，零落盘，finally 立刻释放内存库
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE log_lines (
        id INTEGER PRIMARY KEY,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        repeat_count INTEGER NOT NULL,
        content TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE log_fts USING fts5(
        content,
        content='log_lines',
        content_rowid='id',
        tokenize='unicode61'
      );
    `);

    const insertLine = db.prepare(
      'INSERT INTO log_lines(id, line_start, line_end, repeat_count, content) VALUES (?, ?, ?, ?, ?)',
    );
    const insertFts = db.prepare('INSERT INTO log_fts(rowid, content) VALUES (?, ?)');

    db.exec('BEGIN');
    for (const entry of collapsed) {
      const cleanForIndex = redactContextSaverText(entry.content.replace(/\u0000/g, '')).slice(0, 4000);
      insertLine.run(entry.id, entry.lineStart, entry.lineEnd, entry.repeatCount, cleanForIndex);
      insertFts.run(entry.id, cleanForIndex);
    }
    db.exec('COMMIT');

    const runFtsQuery = (expr: string, limit: number) => {
      if (!expr) return;
      try {
        const rows = db
          .prepare(
            `SELECT rowid AS id, bm25(log_fts) AS rank
             FROM log_fts
             WHERE log_fts MATCH ?
             ORDER BY rank ASC, rowid ASC
             LIMIT ?`,
          )
          .all(expr, limit) as Array<{ id: number; rank: number }>;
        for (const r of rows) {
          const rowId = Number(r.id);
          if (seenRowIds.has(rowId)) continue;
          seenRowIds.add(rowId);
          // bm25 越小越相关（通常为负值），转为易读正分
          const rankVal = Number.isFinite(Number(r.rank)) ? Number(r.rank) : 0;
          rankedHits.push({
            id: rowId,
            score: Math.round((-rankVal + 1) * 1000) / 1000,
          });
        }
      } catch {
        // 极端词法情况下由下方 INSTR 子串检索安全回退
      }
    };

    const candidateLimit = Math.min(200, topK * 4);
    if (terms.length > 1) {
      runFtsQuery(buildSafeLogFtsMatchExpr(terms, 'AND'), candidateLimit);
    }
    if (rankedHits.length < candidateLimit) {
      runFtsQuery(buildSafeLogFtsMatchExpr(terms, 'OR'), candidateLimit);
    }

    // 子串/CJK 回退：覆盖如局部错误码或短中文词未命中 unicode61 分词边界的场景
    if (rankedHits.length === 0) {
      const whereParts = terms.map(() => 'INSTR(LOWER(content), LOWER(?)) > 0');
      const fallbackRows = db
        .prepare(
          `SELECT id FROM log_lines WHERE ${whereParts.join(' OR ')} ORDER BY id ASC LIMIT ?`,
        )
        .all(...terms, candidateLimit) as Array<{ id: number }>;
      for (const r of fallbackRows) {
        const rowId = Number(r.id);
        if (seenRowIds.has(rowId)) continue;
        seenRowIds.add(rowId);
        rankedHits.push({ id: rowId, score: 0.5 });
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      /* ignore close errors */
    }
  }

  // 将命中行按重复文本做非相邻去重保护，优先保留不同报错模式，再扩展上下文并合并重叠区间
  const selectedHits: FtsRowHit[] = [];
  const seenContentSignatures = new Map<string, number>();
  let suppressedRepeatedHits = 0;

  for (const hit of rankedHits) {
    const entry = collapsed[hit.id - 1];
    if (!entry) continue;
    const sig = entry.content.trim().toLowerCase();
    const prevCount = seenContentSignatures.get(sig) ?? 0;
    if (collapseDuplicates && prevCount >= 2) {
      suppressedRepeatedHits += 1;
      continue;
    }
    seenContentSignatures.set(sig, prevCount + 1);
    selectedHits.push(hit);
    if (selectedHits.length >= topK) break;
  }

  // 扩展上下文区间并合并相邻/重叠区间（保持最高相关性排序后再合并）
  interface BlockSpan {
    startIdx: number; // 0-based into collapsed
    endIdx: number;
    bestScore: number;
    matchedLineNos: Set<number>;
  }

  const rawSpans: BlockSpan[] = selectedHits.map((hit) => {
    const idx = hit.id - 1;
    const entry = collapsed[idx]!;
    return {
      startIdx: Math.max(0, idx - contextLines),
      endIdx: Math.min(collapsed.length - 1, idx + contextLines),
      bestScore: hit.score,
      matchedLineNos: new Set([entry.lineStart]),
    };
  });
  rawSpans.sort((a, b) => a.startIdx - b.startIdx);

  const mergedSpans: BlockSpan[] = [];
  for (const sp of rawSpans) {
    const prev = mergedSpans[mergedSpans.length - 1];
    if (prev && sp.startIdx <= prev.endIdx + 1) {
      prev.endIdx = Math.max(prev.endIdx, sp.endIdx);
      prev.bestScore = Math.max(prev.bestScore, sp.bestScore);
      for (const ln of sp.matchedLineNos) prev.matchedLineNos.add(ln);
    } else {
      mergedSpans.push(sp);
    }
  }

  // 按相关性从高到低展示（同分按行号升序），避免高价值报错被尾部截断
  mergedSpans.sort((a, b) => b.bestScore - a.bestScore || a.startIdx - b.startIdx);

  const blocks: SievedLogBlock[] = mergedSpans.slice(0, topK).map((sp) => {
    const lines: string[] = [];
    for (let idx = sp.startIdx; idx <= sp.endIdx; idx += 1) {
      lines.push(formatCollapsedLine(collapsed[idx]!));
    }
    return {
      lineStart: collapsed[sp.startIdx]!.lineStart,
      lineEnd: collapsed[sp.endIdx]!.lineEnd,
      score: sp.bestScore,
      matchedLines: [...sp.matchedLineNos].sort((a, b) => a - b),
      lines,
    };
  });

  const truncated =
    inputTruncated ||
    rankedHits.length > selectedHits.length ||
    mergedSpans.length > blocks.length;

  const payload: Record<string, unknown> = {
    tool: 'sieve_log_fts5',
    source: sourceLabel,
    query: redactContextSaverText(rawQuery),
    truncated,
    maxChars,
    stats: {
      rawLines: rawLines.length,
      indexedLines: collapsed.length,
      duplicatesCollapsed,
      suppressedRepeatedHits,
      ftsMatches: rankedHits.length,
      returnedBlocks: blocks.length,
    },
    blocks,
  };

  const text = finalizeBoundedJsonText(payload, maxChars, [
    // 1) 优先裁剪最宽 block 内的冗余上下文行
    () => {
      let widestIdx = -1;
      let widestLines = 0;
      for (let i = 0; i < blocks.length; i += 1) {
        if (blocks[i]!.lines.length > widestLines) {
          widestLines = blocks[i]!.lines.length;
          widestIdx = i;
        }
      }
      if (widestIdx === -1 || widestLines <= 1) return false;
      blocks[widestIdx]!.lines.pop();
      return true;
    },
    // 2) 其次裁剪超长日志单行
    () => {
      let shrunk = false;
      for (const b of blocks) {
        for (let i = 0; i < b.lines.length; i += 1) {
          if (b.lines[i]!.length > 64) {
            b.lines[i] = clipStr(b.lines[i]!, Math.floor(b.lines[i]!.length * 0.65)).value;
            shrunk = true;
          }
        }
      }
      return shrunk;
    },
    // 3) 最后弹出相关性最低的尾部 block
    () => {
      if (blocks.length === 0) return false;
      blocks.pop();
      (payload.stats as Record<string, unknown>).returnedBlocks = blocks.length;
      return true;
    },
  ]);

  return makeToolSuccess(text);
}

/* ---------------- 薄注册导出接口 ---------------- */

/**
 * 返回省额只读 MCP 工具定义列表：
 * - 当 `config?.enabled !== true` 时严格返回空数组 `[]`（默认关闭，对调用方完全不可见）。
 */
export function getContextSaverToolDefinitions(
  config?: Partial<ContextSaverMcpConfig> | null,
): readonly ContextSaverToolDefinition[] {
  if (!config || config.enabled !== true) {
    return [];
  }
  return CONTEXT_SAVER_TOOL_DEFINITIONS;
}

/** 类型守卫：判断工具名是否属于 P2-1 省额只读 MCP 工具集。 */
export function isContextSaverToolName(name: unknown): name is ContextSaverToolName {
  return (
    typeof name === 'string' &&
    (CONTEXT_SAVER_TOOL_NAMES as readonly string[]).includes(name)
  );
}

/**
 * 统一执行 P2-1 省额只读 MCP 工具：
 * - 当 `config?.enabled !== true` 或 `allowedWorkspaces` 为空/无效时，直接拒绝调用并返回清晰只读错误；
 * - 任何路径越界、符号链接/Junction 逃逸、敏感文件访问、ReDoS 危险正则与二进制大文件均被安全拦截；
 * - 所有成功与错误响应均经过脱敏并严格满足 `<= 8192` 字符上限。
 */
export async function callContextSaverTool(
  name: string,
  args: unknown,
  config?: Partial<ContextSaverMcpConfig> | null,
): Promise<ContextSaverToolCallResult> {
  const maxChars = clampContextSaverMaxChars(
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>).maxChars
      : undefined,
    config?.maxResponseChars,
  );

  if (!isContextSaverToolName(name)) {
    return makeToolError(`Unknown context-saver tool: "${String(name ?? '')}"`, maxChars);
  }

  if (!config || config.enabled !== true) {
    return makeToolError(
      'Context-saver read-only MCP tools are disabled (default off). Enable them in settings and configure allowedWorkspaces before calling.',
      maxChars,
    );
  }

  const rawWorkspaces = Array.isArray(config.allowedWorkspaces) ? config.allowedWorkspaces : [];
  if (rawWorkspaces.length === 0) {
    return makeToolError(
      'Context-saver read-only MCP tools require at least one whitelisted directory in allowedWorkspaces.',
      maxChars,
    );
  }

  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return makeToolError('Invalid params: tool "arguments" must be a JSON object', maxChars);
  }

  const resolvedWorkspaces = await resolveAllowedWorkspaces(rawWorkspaces);
  if (resolvedWorkspaces.length === 0) {
    return makeToolError(
      'Context-saver read-only MCP tools rejected: no valid existing absolute directories in allowedWorkspaces.',
      maxChars,
    );
  }

  const effectiveConfig: ContextSaverMcpConfig = {
    enabled: true,
    allowedWorkspaces: rawWorkspaces,
    maxResponseChars: clampContextSaverMaxChars(undefined, config.maxResponseChars),
    ...(typeof config.isSensitivePath === 'function' ? { isSensitivePath: config.isSensitivePath } : {}),
  };

  const argObj = (args ?? {}) as Record<string, unknown>;

  try {
    if (name === 'batch_search_workspace') {
      return await executeBatchSearchWorkspace(argObj, effectiveConfig, resolvedWorkspaces);
    }
    if (name === 'read_file_slices') {
      return await executeReadFileSlices(argObj, effectiveConfig, resolvedWorkspaces);
    }
    return await executeSieveLogFts5(argObj, effectiveConfig, resolvedWorkspaces);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return makeToolError(msg, maxChars);
  }
}
