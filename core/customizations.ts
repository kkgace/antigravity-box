/**
 * AntigravityBox — P1-1 Rules / Skills / Agents / Hooks / MCP 统一静态体检与安全配置中心核心模块。
 *
 * 硬安全与架构边界：
 * 1. 纯本地优先、零第三方运行时 npm 依赖（仅使用 Node 22+ 内置模块与既有底座）；
 * 2. 严格遵守 Workspace Trust 边界：本模块严禁导入或调用 `child_process`，绝不执行/代跑任何
 *    工作区 Hook 脚本或 MCP `command`，所有核验均为纯静态文件读取与 `fs.access` 路径探测；
 * 3. MCP 轻量化稀疏写回前强制经 `windows/paths.ts` 重解析点/符号链接链校验，先写可撤回快照
 *    再采用 `atomicText`（临时文件 fsync -> rename）原子落盘，完整保留 JSON 中全部未知字段；
 * 4. 任何打开/定位配置操作仅接受扫描结果白名单内的不透明 `itemId`，拒绝任意路径与可执行后缀。
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import { isPathUnder, isWindows, normalizePathForCompare, pathsEqual } from './platform/index.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  defaultGeminiDir,
  isRegularUserFile,
  pathsEqualCanonical,
  type ReparsePointChecker,
} from '../windows/paths.js';

export const RULE_TOKEN_BUDGET_LIMIT = 20_000;
export const RULE_TOKEN_BUDGET_WARN_RATIO = 0.8;
export const RULE_DUPLICATE_JACCARD_THRESHOLD = 0.72;
export const MAX_CUSTOMIZATION_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SCAN_DEPTH = 6;
export const MAX_SCAN_FILES_PER_DIR = 500;
export const MAX_ROLLBACK_SNAPSHOTS = 20;

export const VALID_RULE_TRIGGERS: ReadonlySet<string> = new Set([
  'always_on',
  'glob',
  'model_decision',
  'manual',
]);

const TRIGGER_TYPO_SUGGESTIONS: Readonly<Record<string, string>> = {
  alwayson: 'always_on',
  'always-on': 'always_on',
  always: 'always_on',
  always_apply: 'always_on',
  alwaysapply: 'always_on',
  modeldecision: 'model_decision',
  'model-decision': 'model_decision',
  model: 'model_decision',
  auto: 'model_decision',
  agent: 'model_decision',
  agent_requested: 'model_decision',
  globs: 'glob',
  pattern: 'glob',
  file_glob: 'glob',
  files: 'glob',
  manual_only: 'manual',
  off: 'manual',
};

export const ALLOWED_EDITOR_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.mdc',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.txt',
]);

export const BLOCKED_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe', '.bat', '.cmd', '.com', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.msc',
  '.msi', '.msp', '.scr', '.hta', '.cpl', '.lnk', '.url',
  '.pif', '.reg', '.inf', '.dll', '.ocx', '.sys', '.jar',
  '.py', '.pyw', '.sh', '.bash', '.zsh', '.appref-ms', '.gadget', '.vb', '.ws',
]);

const SKIPPED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'target']);

export type CustomizationCategory = 'rule' | 'skill' | 'agent' | 'hook' | 'mcp';
export type CustomizationScope = 'global' | 'workspace';
export type DiagnosticSeverity = 'error' | 'warning';

export type DiagnosticCode =
  | 'rule_frontmatter_missing'
  | 'rule_frontmatter_malformed'
  | 'rule_trigger_missing'
  | 'rule_trigger_invalid'
  | 'rule_glob_missing'
  | 'rule_description_missing'
  | 'rule_nested_subdir'
  | 'rule_token_budget_warning'
  | 'rule_token_budget_exceeded'
  | 'rule_duplicate_exact'
  | 'rule_duplicate_similar'
  | 'mcp_json_syntax_error'
  | 'mcp_structure_invalid'
  | 'mcp_command_missing'
  | 'mcp_command_not_found'
  | 'mcp_url_invalid'
  | 'symlink_skipped';

export interface ParsedRuleFrontmatter {
  hasFrontmatter: boolean;
  valid: boolean;
  data: Record<string, string | boolean | number | string[]>;
  body: string;
  bodyStartLine: number;
  error?: string;
  errorLine?: number;
}

export interface DiscoveredWorkspace {
  id: string;
  label: string;
  source: 'ledger' | 'custom';
  exists: boolean;
  lastSeenSec: number | null;
  ruleCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  mcpConfigCount: number;
}

export interface CustomizationDiagnostic {
  id: string;
  severity: DiagnosticSeverity;
  code: DiagnosticCode;
  category: CustomizationCategory;
  scope: CustomizationScope;
  workspaceId: string | null;
  workspaceName: string | null;
  itemId: string | null;
  displayPath: string | null;
  line?: number;
  column?: number;
  title: string;
  message: string;
  suggestion?: string;
  relatedDisplayPath?: string;
  similarityPct?: number;
}

export interface CustomizationRuleItem {
  id: string;
  category: 'rule';
  scope: CustomizationScope;
  workspaceId: string | null;
  workspaceName: string | null;
  name: string;
  displayPath: string;
  sourceKind: 'rules_dir' | 'root_doc';
  isNested: boolean;
  relativeDepth: number;
  hasFrontmatter: boolean;
  frontmatterValid: boolean;
  trigger: string | null;
  triggerValid: boolean;
  globs: string[];
  description: string | null;
  effective: boolean;
  chars: number;
  estimatedTokens: number;
  sizeBytes: number;
  mtimeMs: number;
  canOpenInEditor: boolean;
  canReveal: boolean;
}

export interface CustomizationAssetItem {
  id: string;
  category: 'skill' | 'agent' | 'hook';
  scope: CustomizationScope;
  workspaceId: string | null;
  workspaceName: string | null;
  name: string;
  displayPath: string;
  extension: string;
  sizeBytes: number;
  mtimeMs: number;
  isScript: boolean;
  canOpenInEditor: boolean;
  canReveal: boolean;
}

export interface McpServerSummary {
  name: string;
  transport: 'stdio' | 'remote' | 'unknown';
  command: string | null;
  argsCount: number;
  urlHost: string | null;
  disabled: boolean;
  disabledTools: string[];
  envKeys: string[];
  headerKeys: string[];
  commandValid: boolean | null;
  commandStatus: 'ok' | 'missing' | 'not_found' | 'not_applicable';
  urlValid: boolean | null;
  hasUnknownFields: boolean;
}

export interface McpConfigItem {
  id: string;
  category: 'mcp';
  scope: CustomizationScope;
  workspaceId: string | null;
  workspaceName: string | null;
  name: string;
  displayPath: string;
  containerKey: 'mcpServers' | 'servers' | null;
  validJson: boolean;
  parseError: string | null;
  parseErrorLine: number | null;
  parseErrorColumn: number | null;
  servers: McpServerSummary[];
  enabledServerCount: number;
  totalServerCount: number;
  sizeBytes: number;
  mtimeMs: number;
  canOpenInEditor: boolean;
  canReveal: boolean;
}

export interface ScopeTokenBudget {
  scopeId: string;
  label: string;
  globalChars: number;
  globalTokens: number;
  workspaceChars: number;
  workspaceTokens: number;
  totalChars: number;
  totalTokens: number;
  limit: number;
  utilizationPct: number;
  status: 'ok' | 'warning' | 'exceeded';
}

export interface McpRollbackSummary {
  available: boolean;
  count: number;
  latest: {
    snapshotId: string;
    configId: string;
    displayPath: string;
    serverName: string;
    createdAt: string;
  } | null;
}

export interface CustomizationsScanReport {
  scannedAt: string;
  globalRootDisplay: string;
  summary: {
    errorCount: number;
    warningCount: number;
    ruleCount: number;
    effectiveRuleCount: number;
    skillCount: number;
    agentCount: number;
    hookCount: number;
    mcpConfigCount: number;
    mcpServerCount: number;
    mcpEnabledServerCount: number;
    workspaceCount: number;
  };
  tokenBudget: {
    limit: number;
    global: ScopeTokenBudget;
    selected: ScopeTokenBudget;
    byWorkspace: ScopeTokenBudget[];
  };
  workspaces: DiscoveredWorkspace[];
  issues: CustomizationDiagnostic[];
  rules: CustomizationRuleItem[];
  skills: CustomizationAssetItem[];
  agents: CustomizationAssetItem[];
  hooks: CustomizationAssetItem[];
  mcpConfigs: McpConfigItem[];
  rollback: McpRollbackSummary;
}

export interface InternalWhitelistEntry {
  itemId: string;
  category: CustomizationCategory;
  scope: CustomizationScope;
  workspaceId: string | null;
  rootDir: string;
  fullPath: string;
  displayPath: string;
  canOpenInEditor: boolean;
  canReveal: boolean;
}

export interface InternalWorkspaceRecord {
  id: string;
  path: string;
  label: string;
  source: 'ledger' | 'custom';
  lastSeenSec: number | null;
}

export interface ScanCustomizationsResult {
  report: CustomizationsScanReport;
  /** 仅主进程内部保留的路径白名单映射（绝不跨 IPC 传给渲染进程）。 */
  whitelist: Map<string, InternalWhitelistEntry>;
  /** 仅主进程内部保留的工作区路径映射（按不透明 ID 索引）。 */
  workspaceRegistry: Map<string, InternalWorkspaceRecord>;
}

export interface ScanCustomizationsOptions {
  geminiDir?: string;
  stateDir?: string;
  ledgerPath?: string;
  customWorkspaces?: readonly string[];
  selectedWorkspaceId?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  checkFileOwner?: ReparsePointChecker;
}

interface RollbackSnapshotRecord {
  snapshotId: string;
  configId: string;
  targetPath: string;
  rootDir: string;
  displayPath: string;
  serverName: string;
  createdAt: string;
  originalSha256: string;
  snapshotFileName: string;
  rolledBackAt?: string | null;
}

interface RollbackHistoryFile {
  schema: 1;
  snapshots: RollbackSnapshotRecord[];
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function makeOpaqueId(prefix: string, normalizedKey: string): string {
  return `${prefix}_${sha256Hex(normalizedKey).slice(0, 16)}`;
}

function isUncOrDevicePath(raw: string): boolean {
  return (
    raw.startsWith('\\\\') ||
    raw.startsWith('//') ||
    raw.startsWith('\\??\\') ||
    /^\/\/[?.]\//.test(raw)
  );
}

/** 校验用户自定义或账本提取的工作区路径是否为合法本地目录（非符号链接、非 UNC/设备路径、非磁盘根目录）。 */
export async function validateWorkspaceDirectory(
  rawPath: unknown,
  options?: { checkFileOwner?: ReparsePointChecker },
): Promise<{ ok: true; realPath: string; resolvedPath: string; label: string } | { ok: false; error: string }> {
  if (typeof rawPath !== 'string') {
    return { ok: false, error: '工作区路径参数无效' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: '工作区路径包含非法字符' };
  }
  if (isUncOrDevicePath(trimmed) || !isAbsolute(trimmed)) {
    return { ok: false, error: '工作区必须是本地绝对目录路径' };
  }
  const resolvedPath = resolve(trimmed);
  const st = await lstat(resolvedPath).catch(() => null);
  if (!st) {
    return { ok: false, error: '所选工作区目录不存在' };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, error: '所选路径不是常规目录或为符号链接，已拒绝' };
  }
  if (options?.checkFileOwner) {
    const owner = await options.checkFileOwner(resolvedPath).catch(() => null);
    if (owner?.isReparsePoint) {
      return { ok: false, error: '所选目录为 NTFS 重解析点，已拒绝' };
    }
  }
  const realPath = await realpath(resolvedPath).catch(() => null);
  if (!realPath || isUncOrDevicePath(realPath)) {
    return { ok: false, error: '无法解析所选工作区目录的真实路径' };
  }
  const label = basename(realPath) || realPath;
  return { ok: true, realPath, resolvedPath, label };
}

/**
 * 估算中英文混合文本的 Token 数（纯本地确定性估算，零第三方依赖）：
 * CJK 字符按 ~0.8 token/字，非 CJK 字符按 ~0.25 token/字（约 4 chars/token）向上取整。
 */
export function estimateTokenCount(text: string): number {
  const s = String(text ?? '');
  if (!s.length) return 0;
  let cjk = 0;
  let nonCjk = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      nonCjk += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.8 + nonCjk / 4));
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseYamlValue(raw: string): { ok: true; value: string | boolean | number | string[] } | { ok: false; error: string } {
  const s = raw.trim();
  if (!s) return { ok: true, value: '' };

  if (s.startsWith('[')) {
    if (!s.endsWith(']')) {
      return { ok: false, error: '行内数组缺少闭合 "]"' };
    }
    const inner = s.slice(1, -1).trim();
    if (!inner) return { ok: true, value: [] };
    const items: string[] = [];
    let cur = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (quote) {
        if (ch === quote && inner[i - 1] !== '\\') {
          quote = null;
        }
        cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ',') {
        const part = unquoteYamlScalar(cur);
        if (part) items.push(part);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (quote) return { ok: false, error: '行内数组存在未闭合引号' };
    const last = unquoteYamlScalar(cur);
    if (last) items.push(last);
    return { ok: true, value: items };
  }

  if ((s.startsWith('"') && !s.endsWith('"')) || (s.startsWith("'") && !s.endsWith("'"))) {
    return { ok: false, error: '字符串引号未闭合' };
  }
  if ((s.startsWith('"') && s.length === 1) || (s.startsWith("'") && s.length === 1)) {
    return { ok: false, error: '字符串引号未闭合' };
  }

  if (s === 'true') return { ok: true, value: true };
  if (s === 'false') return { ok: true, value: false };
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return { ok: true, value: Number(s) };

  // Strip trailing unquoted comment
  let clean = s;
  if (!s.startsWith('"') && !s.startsWith("'")) {
    const commentIdx = s.search(/\s+#/);
    if (commentIdx >= 0) clean = s.slice(0, commentIdx).trim();
  }
  return { ok: true, value: unquoteYamlScalar(clean) };
}

/**
 * 简版零依赖 YAML frontmatter 解析器与校验器：
 * 识别 `---` 包裹的规则元数据块，检测未闭合、语法损坏、非法缩进/键值对，提取 `trigger`/`globs`/`description`。
 */
export function parseRuleFrontmatter(rawText: string): ParsedRuleFrontmatter {
  const normalized = String(rawText ?? '').replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  const firstLine = (lines[0] ?? '').trim();

  if (firstLine !== '---') {
    return {
      hasFrontmatter: false,
      valid: false,
      data: {},
      body: normalized,
      bodyStartLine: 1,
    };
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed === '---' || trimmed === '...') {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx === -1) {
    return {
      hasFrontmatter: true,
      valid: false,
      data: {},
      body: '',
      bodyStartLine: lines.length + 1,
      error: 'frontmatter 缺少结束分隔符 "---"',
      errorLine: 1,
    };
  }

  const fmLines = lines.slice(1, closingIdx);
  const body = lines.slice(closingIdx + 1).join('\n');
  const data: Record<string, string | boolean | number | string[]> = {};

  let activeListKey: string | null = null;
  let hasAnyKey = false;

  for (let idx = 0; idx < fmLines.length; idx++) {
    const rawLine = fmLines[idx] ?? '';
    const lineNo = idx + 2;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (/^\t/.test(rawLine)) {
      return {
        hasFrontmatter: true,
        valid: false,
        data,
        body,
        bodyStartLine: closingIdx + 2,
        error: `第 ${lineNo} 行包含非法 Tab 缩进（YAML 仅支持空格缩进）`,
        errorLine: lineNo,
      };
    }

    // List item under previous key
    const listMatch = rawLine.match(/^\s*-\s+(.*)$/);
    if (listMatch) {
      if (!activeListKey) {
        return {
          hasFrontmatter: true,
          valid: false,
          data,
          body,
          bodyStartLine: closingIdx + 2,
          error: `第 ${lineNo} 行出现孤立的列表项，缺少所属字段名`,
          errorLine: lineNo,
        };
      }
      const existing = data[activeListKey];
      const list = Array.isArray(existing) ? existing : [];
      const itemVal = unquoteYamlScalar(listMatch[1] ?? '');
      if (itemVal) list.push(itemVal);
      data[activeListKey] = list;
      continue;
    }

    const kvMatch = rawLine.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!kvMatch) {
      return {
        hasFrontmatter: true,
        valid: false,
        data,
        body,
        bodyStartLine: closingIdx + 2,
        error: `第 ${lineNo} 行 YAML 键值对格式无效`,
        errorLine: lineNo,
      };
    }

    const key = kvMatch[1]!;
    const rawVal = (kvMatch[2] ?? '').trim();
    hasAnyKey = true;

    if (!rawVal) {
      activeListKey = key;
      data[key] = [];
      continue;
    }

    activeListKey = null;
    const parsedVal = parseYamlValue(rawVal);
    if (!parsedVal.ok) {
      return {
        hasFrontmatter: true,
        valid: false,
        data,
        body,
        bodyStartLine: closingIdx + 2,
        error: `第 ${lineNo} 行字段 "${key}" 解析失败：${parsedVal.error}`,
        errorLine: lineNo,
      };
    }
    data[key] = parsedVal.value;
  }

  if (!hasAnyKey) {
    return {
      hasFrontmatter: true,
      valid: false,
      data,
      body,
      bodyStartLine: closingIdx + 2,
      error: 'frontmatter 内容为空，未声明任何规则字段',
      errorLine: 1,
    };
  }

  return {
    hasFrontmatter: true,
    valid: true,
    data,
    body,
    bodyStartLine: closingIdx + 2,
  };
}

/** 规范化规则正文，用于精确指纹与 n-gram Jaccard 查重。 */
export function normalizeRuleBodyForSimilarity(body: string): string {
  return String(body ?? '')
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```/g, ' '))
    .replace(/[#>*_`~\[\]()|]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCharTrigrams(normalized: string): Set<string> {
  const grams = new Set<string>();
  const compact = normalized.replace(/\s+/g, ' ');
  if (compact.length < 3) {
    if (compact) grams.add(compact);
    return grams;
  }
  for (let i = 0; i <= compact.length - 3; i++) {
    grams.add(compact.slice(i, i + 3));
  }
  return grams;
}

export function computeJaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const item of small) {
    if (large.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export interface DuplicateRulePair {
  a: CustomizationRuleItem;
  b: CustomizationRuleItem;
  exact: boolean;
  similarity: number;
}

/** 基于规范化文本指纹与 3-gram Jaccard 相似度，跨全局/工作区与跨文件查重。 */
export function findDuplicateRules(
  entries: Array<{ item: CustomizationRuleItem; body: string }>,
  threshold = RULE_DUPLICATE_JACCARD_THRESHOLD,
): DuplicateRulePair[] {
  const prepared = entries
    .map((entry) => {
      const normalized = normalizeRuleBodyForSimilarity(entry.body);
      return {
        item: entry.item,
        normalized,
        hash: normalized.length >= 24 ? sha256Hex(normalized) : '',
        grams: normalized.length >= 24 ? buildCharTrigrams(normalized) : null,
      };
    })
    .filter((p) => p.normalized.length >= 24 && p.grams !== null);

  const pairs: DuplicateRulePair[] = [];
  for (let i = 0; i < prepared.length; i++) {
    const left = prepared[i]!;
    for (let j = i + 1; j < prepared.length; j++) {
      const right = prepared[j]!;
      if (left.hash === right.hash) {
        pairs.push({ a: left.item, b: right.item, exact: true, similarity: 1 });
        continue;
      }
      // Fast length ratio bound: Jaccard cannot exceed minLen / maxLen roughly for long texts
      const minLen = Math.min(left.normalized.length, right.normalized.length);
      const maxLen = Math.max(left.normalized.length, right.normalized.length);
      if (maxLen > 0 && minLen / maxLen < threshold * 0.6) continue;

      const sim = computeJaccardSimilarity(left.grams!, right.grams!);
      if (sim >= threshold) {
        pairs.push({ a: left.item, b: right.item, exact: false, similarity: sim });
      }
    }
  }
  return pairs;
}

/** 解析 JSON 并定位语法错误行号与列号。 */
export function parseJsonWithLocation(
  rawText: string,
): { ok: true; value: unknown } | { ok: false; message: string; line: number | null; column: number | null } {
  const cleaned = String(rawText ?? '').replace(/^\uFEFF/, '');
  try {
    return { ok: true, value: JSON.parse(cleaned) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    let line: number | null = null;
    let column: number | null = null;

    const lineColMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lineColMatch) {
      line = Number(lineColMatch[1]);
      column = Number(lineColMatch[2]);
    } else {
      const posMatch = msg.match(/position\s+(\d+)/i);
      if (posMatch) {
        const pos = Math.max(0, Math.min(cleaned.length, Number(posMatch[1])));
        let curLine = 1;
        let curCol = 1;
        for (let i = 0; i < pos; i++) {
          if (cleaned[i] === '\n') {
            curLine += 1;
            curCol = 1;
          } else {
            curCol += 1;
          }
        }
        line = curLine;
        column = curCol;
      }
    }
    return { ok: false, message: msg, line, column };
  }
}

async function isAccessibleExecutableFile(filePath: string, win32: boolean): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    await access(filePath, win32 ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string {
  if (typeof env[key] === 'string') return env[key]!;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
  }
  return '';
}

/**
 * 纯静态校验 MCP `stdio` server 的 `command` 是否为可用可执行文件：
 * 仅通过 `fs.stat` + `fs.access` 检查绝对/相对路径或继承的 `PATH` + `PATHEXT`，
 * **绝不 spawn / exec 任何子进程**。
 */
export async function resolveCommandInPathStatic(
  command: string,
  options: {
    baseDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): Promise<{ found: boolean; resolvedPath: string | null }> {
  const raw = String(command ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) {
    return { found: false, resolvedPath: null };
  }

  const platform = options.platform ?? process.platform;
  const win32 = platform === 'win32';
  const env = options.env ?? process.env;
  const pathExtRaw = win32
    ? (getEnvCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC')
    : '';
  const pathExts = win32
    ? pathExtRaw
        .split(';')
        .map((e) => e.trim())
        .filter((e) => e.startsWith('.'))
    : [];

  const buildCandidates = (basePath: string): string[] => {
    if (!win32) return [basePath];
    const ext = extname(basePath).toLowerCase();
    const hasKnownExt = ext.length > 0 && pathExts.some((pe) => pe.toLowerCase() === ext);
    if (hasKnownExt) return [basePath];
    const out = [basePath];
    for (const pe of pathExts) {
      out.push(`${basePath}${pe}`);
      const lower = pe.toLowerCase();
      if (lower !== pe) out.push(`${basePath}${lower}`);
    }
    return out;
  };

  // Explicit absolute or relative path containing separator
  if (isAbsolute(raw) || raw.includes('/') || raw.includes('\\')) {
    if (isUncOrDevicePath(raw)) {
      return { found: false, resolvedPath: null };
    }
    const target = isAbsolute(raw) ? resolve(raw) : resolve(options.baseDir ?? process.cwd(), raw);
    for (const candidate of buildCandidates(target)) {
      if (await isAccessibleExecutableFile(candidate, win32)) {
        return { found: true, resolvedPath: candidate };
      }
    }
    return { found: false, resolvedPath: null };
  }

  const pathEnv = getEnvCaseInsensitive(env, 'PATH');
  const pathDelim = win32 ? ';' : delimiter;
  const dirs = pathEnv
    .split(pathDelim)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of dirs) {
    if (isUncOrDevicePath(dir)) continue;
    const baseCandidate = join(dir, raw);
    for (const candidate of buildCandidates(baseCandidate)) {
      if (await isAccessibleExecutableFile(candidate, win32)) {
        return { found: true, resolvedPath: candidate };
      }
    }
  }

  return { found: false, resolvedPath: null };
}

function normalizeCandidateWorkspacePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  if (isUncOrDevicePath(trimmed) || !isAbsolute(trimmed)) return null;
  return resolve(trimmed);
}

function extractWorkspaceStringsFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const obj = payload as Record<string, unknown>;
  const out: string[] = [];
  const singleKeys = [
    'workspace_path',
    'workspacePath',
    'workspace_root',
    'workspaceRoot',
    'workspace',
    'cwd',
    'project_root',
    'projectRoot',
    'repo_root',
    'repoRoot',
    'workspace_uri',
    'workspaceUri',
  ];
  for (const key of singleKeys) {
    const val = normalizeCandidateWorkspacePath(obj[key]);
    if (val) out.push(val);
  }
  if (Array.isArray(obj.workspaces)) {
    for (const item of obj.workspaces) {
      const val = normalizeCandidateWorkspacePath(item);
      if (val) out.push(val);
    }
  }
  return out;
}

/**
 * 从 `usage-ledger-v2.sqlite` 只读提取近期活跃的本地工作区目录路径（去重且校验为真实存在、非符号链接目录）。
 */
export async function extractRecentWorkspacesFromLedger(
  ledgerPath: string,
  options: { limit?: number; checkFileOwner?: ReparsePointChecker } = {},
): Promise<Array<{ path: string; label: string; lastSeenSec: number }>> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 24)));
  const st = await lstat(ledgerPath).catch(() => null);
  if (!st || !isRegularUserFile(st) || st.size === 0) {
    return [];
  }

  const candidates = new Map<string, { path: string; lastSeenSec: number }>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => String((r as Record<string, unknown>).name ?? ''));

    if (tables.includes('events')) {
      const rows = db
        .prepare('SELECT timestamp, payload FROM events ORDER BY timestamp DESC LIMIT 5000')
        .all() as Array<{ timestamp?: number; payload?: string }>;
      for (const row of rows) {
        if (typeof row.payload !== 'string' || !row.payload) continue;
        // Fast substring guard before JSON.parse
        if (!/(?:workspace|cwd|project_root|projectRoot|repo_root|repoRoot)/i.test(row.payload)) continue;
        try {
          const parsed = JSON.parse(row.payload);
          const ts = Number(row.timestamp ?? 0) || 0;
          for (const wsPath of extractWorkspaceStringsFromPayload(parsed)) {
            const key = normalizePathForCompare(wsPath);
            const existing = candidates.get(key);
            if (!existing || ts > existing.lastSeenSec) {
              candidates.set(key, { path: wsPath, lastSeenSec: ts });
            }
          }
        } catch {
          /* 跳过损坏行 */
        }
      }
    }

    if (tables.includes('workspaces')) {
      const rows = db
        .prepare('SELECT * FROM workspaces LIMIT 200')
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const wsPath = normalizeCandidateWorkspacePath(row.path ?? row.workspace_path ?? row.root);
        if (!wsPath) continue;
        const ts = Number(row.last_seen ?? row.updated_at ?? row.timestamp ?? 0) || 0;
        const key = normalizePathForCompare(wsPath);
        const existing = candidates.get(key);
        if (!existing || ts > existing.lastSeenSec) {
          candidates.set(key, { path: wsPath, lastSeenSec: ts });
        }
      }
    }
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }

  const sorted = [...candidates.values()].sort((a, b) => b.lastSeenSec - a.lastSeenSec);
  const verified: Array<{ path: string; label: string; lastSeenSec: number }> = [];
  const seenReal = new Set<string>();

  for (const item of sorted) {
    if (verified.length >= limit) break;
    const check = await validateWorkspaceDirectory(item.path, { checkFileOwner: options.checkFileOwner });
    if (!check.ok) continue;
    const realKey = normalizePathForCompare(check.realPath);
    if (seenReal.has(realKey)) continue;
    seenReal.add(realKey);
    verified.push({
      path: check.realPath,
      label: check.label,
      lastSeenSec: item.lastSeenSec,
    });
  }
  return verified;
}

interface WalkedFile {
  fullPath: string;
  relPath: string;
  depth: number;
  sizeBytes: number;
  mtimeMs: number;
}

async function walkRegularFiles(
  baseDir: string,
  options: {
    maxDepth?: number;
    maxFiles?: number;
    onSymlink?: (relPath: string) => void;
  } = {},
): Promise<WalkedFile[]> {
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const maxFiles = options.maxFiles ?? MAX_SCAN_FILES_PER_DIR;
  const baseStat = await lstat(baseDir).catch(() => null);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    if (baseStat?.isSymbolicLink()) options.onSymlink?.('.');
    return [];
  }

  const results: WalkedFile[] = [];

  const visit = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      return;
    }

    for (const name of names) {
      if (results.length >= maxFiles) break;
      const fullPath = join(dir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const st = await lstat(fullPath).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        options.onSymlink?.(relPath);
        continue;
      }
      if (st.isDirectory()) {
        if (SKIPPED_SCAN_DIRS.has(name.toLowerCase())) continue;
        await visit(fullPath, relPath, depth + 1);
      } else if (st.isFile()) {
        results.push({
          fullPath,
          relPath,
          depth,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
    }
  };

  await visit(baseDir, '', 0);
  return results;
}

function toDisplayPath(scope: CustomizationScope, rootDir: string, fullPath: string, workspaceLabel: string | null): string {
  const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
  if (scope === 'global') {
    return `~/.gemini/${rel}`;
  }
  return `${workspaceLabel || basename(rootDir)}/${rel}`;
}

function canOpenFileInEditor(fullPath: string): boolean {
  const ext = extname(fullPath).toLowerCase();
  return ALLOWED_EDITOR_OPEN_EXTENSIONS.has(ext);
}

function canRevealFileSafely(fullPath: string): boolean {
  const ext = extname(fullPath).toLowerCase();
  if (!ext) return true;
  return !BLOCKED_OPEN_EXTENSIONS.has(ext);
}

function computeBudgetStatus(totalTokens: number, limit = RULE_TOKEN_BUDGET_LIMIT): 'ok' | 'warning' | 'exceeded' {
  if (totalTokens > limit) return 'exceeded';
  if (totalTokens >= Math.floor(limit * RULE_TOKEN_BUDGET_WARN_RATIO)) return 'warning';
  return 'ok';
}

function buildScopeBudget(
  scopeId: string,
  label: string,
  globalChars: number,
  globalTokens: number,
  workspaceChars: number,
  workspaceTokens: number,
  limit = RULE_TOKEN_BUDGET_LIMIT,
): ScopeTokenBudget {
  const totalChars = globalChars + workspaceChars;
  const totalTokens = globalTokens + workspaceTokens;
  const utilizationPct = limit > 0 ? Math.round((totalTokens / limit) * 1000) / 10 : 0;
  return {
    scopeId,
    label,
    globalChars,
    globalTokens,
    workspaceChars,
    workspaceTokens,
    totalChars,
    totalTokens,
    limit,
    utilizationPct,
    status: computeBudgetStatus(totalTokens, limit),
  };
}

function extractUrlHostSafely(rawUrl: string): { valid: boolean; host: string | null } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      return { valid: false, host: null };
    }
    return { valid: Boolean(parsed.hostname), host: `${parsed.protocol}//${parsed.host}` };
  } catch {
    return { valid: false, host: null };
  }
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.map((v) => String(v ?? '').trim()).filter(Boolean))];
  }
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()];
  }
  return [];
}

/**
 * 扫描全局配置目录与工作区，生成完整的 Rules / Skills / Agents / Hooks / MCP 静态体检报告。
 */
export async function scanCustomizations(options: ScanCustomizationsOptions = {}): Promise<ScanCustomizationsResult> {
  const geminiDir = resolve(options.geminiDir ?? defaultGeminiDir());
  const stateDir = options.stateDir ? resolve(options.stateDir) : undefined;
  const ledgerPath = options.ledgerPath ?? (stateDir ? join(stateDir, 'usage-ledger-v2.sqlite') : undefined);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const checkFileOwner = options.checkFileOwner;

  const whitelist = new Map<string, InternalWhitelistEntry>();
  const workspaceRegistry = new Map<string, InternalWorkspaceRecord>();
  const issues: CustomizationDiagnostic[] = [];
  const rules: CustomizationRuleItem[] = [];
  const ruleBodyEntries: Array<{ item: CustomizationRuleItem; body: string }> = [];
  const skills: CustomizationAssetItem[] = [];
  const agents: CustomizationAssetItem[] = [];
  const hooks: CustomizationAssetItem[] = [];
  const mcpConfigs: McpConfigItem[] = [];

  let issueSeq = 0;
  const pushIssue = (issue: Omit<CustomizationDiagnostic, 'id'>): void => {
    issueSeq += 1;
    issues.push({ id: `diag_${issueSeq}`, ...issue });
  };

  const registerWhitelist = (entry: InternalWhitelistEntry): void => {
    whitelist.set(entry.itemId, entry);
  };

  // 1. 解析工作区列表（账本自动提取 + 用户自定义列表，去重）
  const ledgerWorkspaces = ledgerPath
    ? await extractRecentWorkspacesFromLedger(ledgerPath, { checkFileOwner })
    : [];
  const mergedWorkspaces: Array<{
    id: string;
    path: string;
    label: string;
    source: 'ledger' | 'custom';
    exists: boolean;
    lastSeenSec: number | null;
  }> = [];
  const seenWsKeys = new Set<string>();

  for (const rawCustom of options.customWorkspaces ?? []) {
    const checked = await validateWorkspaceDirectory(rawCustom, { checkFileOwner });
    if (checked.ok) {
      const normKey = normalizePathForCompare(checked.realPath);
      if (seenWsKeys.has(normKey)) continue;
      seenWsKeys.add(normKey);
      const id = makeOpaqueId('ws', normKey);
      mergedWorkspaces.push({
        id,
        path: checked.realPath,
        label: checked.label,
        source: 'custom',
        exists: true,
        lastSeenSec: null,
      });
      workspaceRegistry.set(id, {
        id,
        path: checked.realPath,
        label: checked.label,
        source: 'custom',
        lastSeenSec: null,
      });
    } else if (typeof rawCustom === 'string' && rawCustom.trim() && isAbsolute(rawCustom.trim()) && !isUncOrDevicePath(rawCustom.trim())) {
      const resolved = resolve(rawCustom.trim());
      const normKey = normalizePathForCompare(resolved);
      if (seenWsKeys.has(normKey)) continue;
      seenWsKeys.add(normKey);
      const id = makeOpaqueId('ws', normKey);
      mergedWorkspaces.push({
        id,
        path: resolved,
        label: basename(resolved) || resolved,
        source: 'custom',
        exists: false,
        lastSeenSec: null,
      });
      workspaceRegistry.set(id, {
        id,
        path: resolved,
        label: basename(resolved) || resolved,
        source: 'custom',
        lastSeenSec: null,
      });
    }
  }

  for (const lw of ledgerWorkspaces) {
    const normKey = normalizePathForCompare(lw.path);
    if (seenWsKeys.has(normKey)) continue;
    seenWsKeys.add(normKey);
    const id = makeOpaqueId('ws', normKey);
    mergedWorkspaces.push({
      id,
      path: lw.path,
      label: lw.label,
      source: 'ledger',
      exists: true,
      lastSeenSec: lw.lastSeenSec,
    });
    workspaceRegistry.set(id, {
      id,
      path: lw.path,
      label: lw.label,
      source: 'ledger',
      lastSeenSec: lw.lastSeenSec,
    });
  }

  // Helper: scan a rule file
  const processRuleFile = async (params: {
    fullPath: string;
    rootDir: string;
    scope: CustomizationScope;
    workspaceId: string | null;
    workspaceName: string | null;
    sourceKind: 'rules_dir' | 'root_doc';
    relativeDepth: number;
    sizeBytes: number;
    mtimeMs: number;
  }): Promise<void> => {
    const {
      fullPath,
      rootDir,
      scope,
      workspaceId,
      workspaceName,
      sourceKind,
      relativeDepth,
      sizeBytes,
      mtimeMs,
    } = params;
    const itemId = makeOpaqueId('rule', normalizePathForCompare(fullPath));
    const displayPath = toDisplayPath(scope, rootDir, fullPath, workspaceName);
    const openEditor = canOpenFileInEditor(fullPath);
    const revealOk = canRevealFileSafely(fullPath);
    registerWhitelist({
      itemId,
      category: 'rule',
      scope,
      workspaceId,
      rootDir,
      fullPath,
      displayPath,
      canOpenInEditor: openEditor,
      canReveal: revealOk,
    });

    if (sizeBytes > MAX_CUSTOMIZATION_FILE_BYTES) {
      return;
    }
    const rawText = await readFile(fullPath, 'utf8').catch(() => '');
    const parsed = parseRuleFrontmatter(rawText);
    const isNested = sourceKind === 'rules_dir' && relativeDepth > 0;

    let trigger: string | null = null;
    let triggerValid = true;
    let globs: string[] = [];
    let description: string | null = null;

    if (parsed.hasFrontmatter && parsed.valid) {
      const rawTrigger = parsed.data.trigger;
      if (typeof rawTrigger === 'string' && rawTrigger.trim()) {
        trigger = rawTrigger.trim();
        triggerValid = VALID_RULE_TRIGGERS.has(trigger);
      } else if (rawTrigger !== undefined) {
        trigger = String(rawTrigger);
        triggerValid = false;
      }
      globs = toStringList(parsed.data.globs ?? parsed.data.glob);
      if (typeof parsed.data.description === 'string' && parsed.data.description.trim()) {
        description = parsed.data.description.trim();
      }
    }

    // Diagnostic ②: nested subdirectory under rules/
    if (isNested) {
      pushIssue({
        severity: 'error',
        code: 'rule_nested_subdir',
        category: 'rule',
        scope,
        workspaceId,
        workspaceName,
        itemId,
        displayPath,
        title: '规则文件位于深层子目录，官方扁平扫描不会加载',
        message: `${displayPath} 位于 rules/ 嵌套子目录（深度 ${relativeDepth}），Antigravity 仅扫描 rules/ 顶层文件，该规则将被静默忽略。`,
        suggestion: '将文件直接移至 rules/ 根目录下（可使用前缀命名区分模块，如 backend-api.md）。',
      });
    }

    // Diagnostic ①: YAML frontmatter & trigger validation (required for rules_dir; optional for GEMINI.md/AGENTS.md unless broken)
    if (sourceKind === 'rules_dir') {
      if (!parsed.hasFrontmatter) {
        pushIssue({
          severity: 'warning',
          code: 'rule_frontmatter_missing',
          category: 'rule',
          scope,
          workspaceId,
          workspaceName,
          itemId,
          displayPath,
          line: 1,
          title: '规则文件缺少 YAML frontmatter',
          message: `${displayPath} 顶部未声明 "---" YAML frontmatter，可能导致官方按默认行为处理或静默跳过。`,
          suggestion: '在文件顶部添加 frontmatter 并明确指定 trigger（如 trigger: always_on / glob / model_decision / manual）。',
        });
      } else if (!parsed.valid) {
        pushIssue({
          severity: 'error',
          code: 'rule_frontmatter_malformed',
          category: 'rule',
          scope,
          workspaceId,
          workspaceName,
          itemId,
          displayPath,
          line: parsed.errorLine ?? 1,
          title: '规则 YAML frontmatter 格式损坏',
          message: `${displayPath} 的 frontmatter 无法解析（${parsed.error ?? '语法错误'}），官方将静默丢弃该规则。`,
          suggestion: '修复顶部 "---" 分隔符与 key: value 语法（避免 Tab 缩进与未闭合引号）。',
        });
      } else if (trigger === null) {
        pushIssue({
          severity: 'warning',
          code: 'rule_trigger_missing',
          category: 'rule',
          scope,
          workspaceId,
          workspaceName,
          itemId,
          displayPath,
          line: 2,
          title: '规则缺少 trigger 字段',
          message: `${displayPath} 的 frontmatter 未声明 trigger 字段，建议显式指定触发方式。`,
          suggestion: '添加 trigger: always_on、glob、model_decision 或 manual。',
        });
      } else if (!triggerValid) {
        const mapped = TRIGGER_TYPO_SUGGESTIONS[trigger.toLowerCase()];
        pushIssue({
          severity: 'error',
          code: 'rule_trigger_invalid',
          category: 'rule',
          scope,
          workspaceId,
          workspaceName,
          itemId,
          displayPath,
          line: 2,
          title: `非法 trigger 值 "${trigger}" 将导致官方静默丢弃`,
          message: `${displayPath} 使用了非规范值 trigger: ${trigger}，官方仅识别 always_on / glob / model_decision / manual。`,
          suggestion: mapped
            ? `请将 trigger 修改为 "${mapped}"（注意使用小写下划线 snake_case）。`
            : '请改为合法值之一：always_on、glob、model_decision、manual。',
        });
      } else if (trigger === 'glob' && globs.length === 0) {
        pushIssue({
          severity: 'warning',
          code: 'rule_glob_missing',
          category: 'rule',
          scope,
          workspaceId,
          workspaceName,
          itemId,
          displayPath,
          line: 2,
          title: 'glob 触发规则缺少 globs 匹配模式',
          message: `${displayPath} 设置了 trigger: glob，但未提供 globs/glob 路径模式。`,
          suggestion: '补充 globs 字段（例如 globs: "**/*.ts"）。',
        });
      } else if (trigger === 'model_decision' && !description) {
        pushIssue({
          severity: 'warning',
          code: 'rule_description_missing',
          category: 'rule',
          scope,
          workspaceId,
          workspaceName,
          itemId,
          displayPath,
          line: 2,
          title: 'model_decision 规则缺少 description 说明',
          message: `${displayPath} 设置了 trigger: model_decision，但缺少 description 字段，模型可能无法准确判断何时启用该规则。`,
          suggestion: '在 frontmatter 中补充简明清晰的 description 字段。',
        });
      }
    } else if (parsed.hasFrontmatter && !parsed.valid) {
      pushIssue({
        severity: 'error',
        code: 'rule_frontmatter_malformed',
        category: 'rule',
        scope,
        workspaceId,
        workspaceName,
        itemId,
        displayPath,
        line: parsed.errorLine ?? 1,
        title: '规则文档 YAML frontmatter 格式损坏',
        message: `${displayPath} 包含损坏的 YAML frontmatter（${parsed.error ?? '语法错误'}）。`,
        suggestion: '修复或移除损坏的 "---" 头部块。',
      });
    }

    const effective =
      !isNested &&
      (sourceKind === 'root_doc'
        ? (!parsed.hasFrontmatter || parsed.valid)
        : (parsed.hasFrontmatter ? (parsed.valid && triggerValid) : true));

    const bodyForCount = parsed.hasFrontmatter && parsed.valid ? parsed.body : rawText;
    const chars = bodyForCount.length;
    const estimatedTokens = estimateTokenCount(bodyForCount);

    const ruleItem: CustomizationRuleItem = {
      id: itemId,
      category: 'rule',
      scope,
      workspaceId,
      workspaceName,
      name: basename(fullPath),
      displayPath,
      sourceKind,
      isNested,
      relativeDepth,
      hasFrontmatter: parsed.hasFrontmatter,
      frontmatterValid: parsed.valid,
      trigger,
      triggerValid: sourceKind === 'root_doc' ? true : (parsed.hasFrontmatter ? (parsed.valid && triggerValid) : false),
      globs,
      description,
      effective,
      chars,
      estimatedTokens,
      sizeBytes,
      mtimeMs,
      canOpenInEditor: openEditor,
      canReveal: revealOk,
    };
    rules.push(ruleItem);
    ruleBodyEntries.push({ item: ruleItem, body: bodyForCount });
  };

  // Helper: scan MCP config JSON statically
  const processMcpConfigFile = async (params: {
    fullPath: string;
    rootDir: string;
    scope: CustomizationScope;
    workspaceId: string | null;
    workspaceName: string | null;
  }): Promise<void> => {
    const { fullPath, rootDir, scope, workspaceId, workspaceName } = params;
    const st = await lstat(fullPath).catch(() => null);
    if (!st) return;
    const displayPath = toDisplayPath(scope, rootDir, fullPath, workspaceName);
    if (st.isSymbolicLink()) {
      pushIssue({
        severity: 'warning',
        code: 'symlink_skipped',
        category: 'mcp',
        scope,
        workspaceId,
        workspaceName,
        itemId: null,
        displayPath,
        title: '跳过符号链接 MCP 配置文件',
        message: `${displayPath} 为符号链接/重解析点，按安全策略已跳过扫描与写回。`,
      });
      return;
    }
    if (!st.isFile() || st.size > MAX_CUSTOMIZATION_FILE_BYTES) return;

    const itemId = makeOpaqueId('mcp', normalizePathForCompare(fullPath));
    const openEditor = canOpenFileInEditor(fullPath);
    const revealOk = canRevealFileSafely(fullPath);
    registerWhitelist({
      itemId,
      category: 'mcp',
      scope,
      workspaceId,
      rootDir,
      fullPath,
      displayPath,
      canOpenInEditor: openEditor,
      canReveal: revealOk,
    });

    const rawText = await readFile(fullPath, 'utf8').catch(() => '');
    const parsed = parseJsonWithLocation(rawText);

    if (!parsed.ok) {
      pushIssue({
        severity: 'error',
        code: 'mcp_json_syntax_error',
        category: 'mcp',
        scope,
        workspaceId,
        workspaceName,
        itemId,
        displayPath,
        line: parsed.line ?? undefined,
        column: parsed.column ?? undefined,
        title: 'MCP 配置文件 JSON 语法错误',
        message: `${displayPath}${parsed.line ? `（第 ${parsed.line} 行${parsed.column ? ` 第 ${parsed.column} 列` : ''}）` : ''} JSON 解析失败：${parsed.message}`,
        suggestion: '打开文件检查多余逗号、缺失引号或未闭合括号。',
      });
      mcpConfigs.push({
        id: itemId,
        category: 'mcp',
        scope,
        workspaceId,
        workspaceName,
        name: basename(fullPath),
        displayPath,
        containerKey: null,
        validJson: false,
        parseError: parsed.message,
        parseErrorLine: parsed.line,
        parseErrorColumn: parsed.column,
        servers: [],
        enabledServerCount: 0,
        totalServerCount: 0,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        canOpenInEditor: openEditor,
        canReveal: revealOk,
      });
      return;
    }

    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      pushIssue({
        severity: 'error',
        code: 'mcp_structure_invalid',
        category: 'mcp',
        scope,
        workspaceId,
        workspaceName,
        itemId,
        displayPath,
        title: 'MCP 配置根结构无效',
        message: `${displayPath} 的顶层 JSON 必须为对象（包含 mcpServers 或 servers）。`,
      });
      mcpConfigs.push({
        id: itemId,
        category: 'mcp',
        scope,
        workspaceId,
        workspaceName,
        name: basename(fullPath),
        displayPath,
        containerKey: null,
        validJson: false,
        parseError: 'Top-level JSON must be an object',
        parseErrorLine: null,
        parseErrorColumn: null,
        servers: [],
        enabledServerCount: 0,
        totalServerCount: 0,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        canOpenInEditor: openEditor,
        canReveal: revealOk,
      });
      return;
    }

    const rootObj = parsed.value as Record<string, unknown>;
    let containerKey: 'mcpServers' | 'servers' | null = null;
    if ('mcpServers' in rootObj) containerKey = 'mcpServers';
    else if ('servers' in rootObj) containerKey = 'servers';

    const rawServers = containerKey ? rootObj[containerKey] : null;
    if (containerKey && (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers))) {
      pushIssue({
        severity: 'error',
        code: 'mcp_structure_invalid',
        category: 'mcp',
        scope,
        workspaceId,
        workspaceName,
        itemId,
        displayPath,
        title: `MCP 配置 "${containerKey}" 字段结构无效`,
        message: `${displayPath} 中的 "${containerKey}" 必须为对象映射。`,
      });
    }

    const servers: McpServerSummary[] = [];
    const knownServerKeys = new Set([
      'command',
      'args',
      'env',
      'headers',
      'url',
      'serverUrl',
      'type',
      'transport',
      'disabled',
      'disabledTools',
    ]);

    if (rawServers && typeof rawServers === 'object' && !Array.isArray(rawServers)) {
      const baseDirForRel = scope === 'workspace' ? rootDir : dirname(fullPath);
      for (const [serverName, rawEntry] of Object.entries(rawServers as Record<string, unknown>)) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const entry = rawEntry as Record<string, unknown>;
        const rawUrl = typeof entry.url === 'string'
          ? entry.url.trim()
          : (typeof entry.serverUrl === 'string' ? entry.serverUrl.trim() : '');
        const hasCommandField = 'command' in entry;
        const rawCommand = typeof entry.command === 'string' ? entry.command.trim() : '';
        const explicitType = typeof entry.type === 'string'
          ? entry.type.trim().toLowerCase()
          : (typeof entry.transport === 'string' ? entry.transport.trim().toLowerCase() : '');

        const isRemote = Boolean(rawUrl) && explicitType !== 'stdio';
        const isStdio = explicitType === 'stdio' || (!isRemote && (hasCommandField || !rawUrl));
        const transport: 'stdio' | 'remote' | 'unknown' = isStdio ? 'stdio' : isRemote ? 'remote' : 'unknown';

        const disabled = entry.disabled === true;
        const disabledTools = Array.isArray(entry.disabledTools)
          ? [...new Set(entry.disabledTools.map((x) => String(x ?? '').trim()).filter(Boolean))]
          : [];
        const envKeys = entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
          ? Object.keys(entry.env as Record<string, unknown>).sort()
          : [];
        const headerKeys = entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
          ? Object.keys(entry.headers as Record<string, unknown>).sort()
          : [];
        const argsCount = Array.isArray(entry.args) ? entry.args.length : 0;
        const hasUnknownFields = Object.keys(entry).some((k) => !knownServerKeys.has(k));

        let commandValid: boolean | null = null;
        let commandStatus: 'ok' | 'missing' | 'not_found' | 'not_applicable' = 'not_applicable';
        let urlValid: boolean | null = null;
        let urlHost: string | null = null;

        if (transport === 'stdio') {
          if (!rawCommand) {
            commandValid = false;
            commandStatus = 'missing';
            pushIssue({
              severity: 'error',
              code: 'mcp_command_missing',
              category: 'mcp',
              scope,
              workspaceId,
              workspaceName,
              itemId,
              displayPath,
              title: `MCP 服务 "${serverName}" 缺少 command`,
              message: `${displayPath} 中的 stdio 服务 "${serverName}" 未配置有效的可执行 command。`,
              suggestion: '为其补充可执行命令名（如 npx / node / uvx）或绝对可执行文件路径。',
            });
          } else {
            const probe = await resolveCommandInPathStatic(rawCommand, {
              baseDir: baseDirForRel,
              env,
              platform,
            });
            commandValid = probe.found;
            commandStatus = probe.found ? 'ok' : 'not_found';
            if (!probe.found) {
              pushIssue({
                severity: disabled ? 'warning' : 'error',
                code: 'mcp_command_not_found',
                category: 'mcp',
                scope,
                workspaceId,
                workspaceName,
                itemId,
                displayPath,
                title: `MCP 服务 "${serverName}" 命令未在 PATH 中找到`,
                message: `${displayPath} 中的 stdio 服务 "${serverName}" 配置的命令 "${rawCommand}" 不存在且未出现在当前继承 PATH/PATHEXT 中（纯静态检查，未执行命令）。`,
                suggestion: '安装对应运行环境、修正 PATH，或填写可执行文件的绝对路径。',
              });
            }
          }
        } else if (transport === 'remote') {
          const urlInfo = extractUrlHostSafely(rawUrl);
          urlValid = urlInfo.valid;
          urlHost = urlInfo.host;
          if (!urlInfo.valid) {
            pushIssue({
              severity: disabled ? 'warning' : 'error',
              code: 'mcp_url_invalid',
              category: 'mcp',
              scope,
              workspaceId,
              workspaceName,
              itemId,
              displayPath,
              title: `MCP 远端服务 "${serverName}" URL 格式无效`,
              message: `${displayPath} 中的服务 "${serverName}" 配置了无法解析的远端地址。`,
              suggestion: '检查 url/serverUrl 是否为合法的 https:// 或 http:// 地址。',
            });
          }
        }

        servers.push({
          name: serverName,
          transport,
          command: rawCommand || null,
          argsCount,
          urlHost,
          disabled,
          disabledTools,
          envKeys,
          headerKeys,
          commandValid,
          commandStatus,
          urlValid,
          hasUnknownFields,
        });
      }
    }

    mcpConfigs.push({
      id: itemId,
      category: 'mcp',
      scope,
      workspaceId,
      workspaceName,
      name: basename(fullPath),
      displayPath,
      containerKey,
      validJson: true,
      parseError: null,
      parseErrorLine: null,
      parseErrorColumn: null,
      servers,
      enabledServerCount: servers.filter((s) => !s.disabled).length,
      totalServerCount: servers.length,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      canOpenInEditor: openEditor,
      canReveal: revealOk,
    });
  };

  // Helper: scan generic asset dir (skills / agents / hooks)
  const scanAssetDir = async (params: {
    dirPath: string;
    category: 'skill' | 'agent' | 'hook';
    rootDir: string;
    scope: CustomizationScope;
    workspaceId: string | null;
    workspaceName: string | null;
  }): Promise<number> => {
    const { dirPath, category, rootDir, scope, workspaceId, workspaceName } = params;
    const walked = await walkRegularFiles(dirPath, {
      onSymlink: (rel) => {
        pushIssue({
          severity: 'warning',
          code: 'symlink_skipped',
          category,
          scope,
          workspaceId,
          workspaceName,
          itemId: null,
          displayPath: `${scope === 'global' ? '~/.gemini' : (workspaceName || '')}/${rel}`,
          title: '跳过符号链接配置项',
          message: `检测到符号链接条目 "${rel}"，按安全策略已跳过。`,
        });
      },
    });
    let count = 0;
    for (const f of walked) {
      const ext = extname(f.fullPath).toLowerCase();
      if (category === 'skill' && ext !== '.md' && ext !== '.mdc' && ext !== '.json' && ext !== '.yaml' && ext !== '.yml') {
        continue;
      }
      const itemId = makeOpaqueId(category, normalizePathForCompare(f.fullPath));
      const displayPath = toDisplayPath(scope, rootDir, f.fullPath, workspaceName);
      const isScript = BLOCKED_OPEN_EXTENSIONS.has(ext);
      const openEditor = canOpenFileInEditor(f.fullPath);
      const revealOk = canRevealFileSafely(f.fullPath);
      registerWhitelist({
        itemId,
        category,
        scope,
        workspaceId,
        rootDir,
        fullPath: f.fullPath,
        displayPath,
        canOpenInEditor: openEditor,
        canReveal: revealOk,
      });
      const item: CustomizationAssetItem = {
        id: itemId,
        category,
        scope,
        workspaceId,
        workspaceName,
        name: f.relPath,
        displayPath,
        extension: ext,
        sizeBytes: f.sizeBytes,
        mtimeMs: f.mtimeMs,
        isScript,
        canOpenInEditor: openEditor,
        canReveal: revealOk,
      };
      if (category === 'skill') skills.push(item);
      else if (category === 'agent') agents.push(item);
      else hooks.push(item);
      count += 1;
    }
    return count;
  };

  // 2. 扫描全局配置根目录 (~/.gemini)
  const globalRulesDir = join(geminiDir, 'config', 'rules');
  const globalRuleFiles = await walkRegularFiles(globalRulesDir, {
    onSymlink: (rel) => {
      pushIssue({
        severity: 'warning',
        code: 'symlink_skipped',
        category: 'rule',
        scope: 'global',
        workspaceId: null,
        workspaceName: null,
        itemId: null,
        displayPath: `~/.gemini/config/rules/${rel}`,
        title: '跳过符号链接规则文件',
        message: `~/.gemini/config/rules/${rel} 为符号链接，按安全策略已跳过。`,
      });
    },
  });
  for (const f of globalRuleFiles) {
    const ext = extname(f.fullPath).toLowerCase();
    if (ext !== '.md' && ext !== '.mdc' && ext !== '.txt') continue;
    await processRuleFile({
      fullPath: f.fullPath,
      rootDir: geminiDir,
      scope: 'global',
      workspaceId: null,
      workspaceName: null,
      sourceKind: 'rules_dir',
      relativeDepth: f.depth,
      sizeBytes: f.sizeBytes,
      mtimeMs: f.mtimeMs,
    });
  }

  // Global GEMINI.md compatibility probe
  const globalGeminiMd = join(geminiDir, 'GEMINI.md');
  const globalGeminiStat = await lstat(globalGeminiMd).catch(() => null);
  if (globalGeminiStat && isRegularUserFile(globalGeminiStat)) {
    await processRuleFile({
      fullPath: globalGeminiMd,
      rootDir: geminiDir,
      scope: 'global',
      workspaceId: null,
      workspaceName: null,
      sourceKind: 'root_doc',
      relativeDepth: 0,
      sizeBytes: globalGeminiStat.size,
      mtimeMs: globalGeminiStat.mtimeMs,
    });
  }

  await scanAssetDir({
    dirPath: join(geminiDir, 'config', 'skills'),
    category: 'skill',
    rootDir: geminiDir,
    scope: 'global',
    workspaceId: null,
    workspaceName: null,
  });
  await scanAssetDir({
    dirPath: join(geminiDir, 'config', 'agents'),
    category: 'agent',
    rootDir: geminiDir,
    scope: 'global',
    workspaceId: null,
    workspaceName: null,
  });
  await scanAssetDir({
    dirPath: join(geminiDir, 'config', 'hooks'),
    category: 'hook',
    rootDir: geminiDir,
    scope: 'global',
    workspaceId: null,
    workspaceName: null,
  });

  // Global MCP configs (primary + antigravity compat)
  await processMcpConfigFile({
    fullPath: join(geminiDir, 'config', 'mcp_config.json'),
    rootDir: geminiDir,
    scope: 'global',
    workspaceId: null,
    workspaceName: null,
  });
  await processMcpConfigFile({
    fullPath: join(geminiDir, 'antigravity', 'mcp_config.json'),
    rootDir: geminiDir,
    scope: 'global',
    workspaceId: null,
    workspaceName: null,
  });

  // 3. 扫描各工作区 (.agents/{rules,skills,agents,hooks,mcp.json} 及 GEMINI.md / AGENTS.md)
  const discoveredWorkspaces: DiscoveredWorkspace[] = [];
  for (const ws of mergedWorkspaces) {
    let wsRuleCount = 0;
    let wsSkillCount = 0;
    let wsAgentCount = 0;
    let wsHookCount = 0;
    let wsMcpCount = 0;

    if (ws.exists) {
      const wsRulesDir = join(ws.path, '.agents', 'rules');
      const wsRuleFiles = await walkRegularFiles(wsRulesDir, {
        onSymlink: (rel) => {
          pushIssue({
            severity: 'warning',
            code: 'symlink_skipped',
            category: 'rule',
            scope: 'workspace',
            workspaceId: ws.id,
            workspaceName: ws.label,
            itemId: null,
            displayPath: `${ws.label}/.agents/rules/${rel}`,
            title: '跳过符号链接规则文件',
            message: `${ws.label}/.agents/rules/${rel} 为符号链接，按安全策略已跳过。`,
          });
        },
      });
      for (const f of wsRuleFiles) {
        const ext = extname(f.fullPath).toLowerCase();
        if (ext !== '.md' && ext !== '.mdc' && ext !== '.txt') continue;
        await processRuleFile({
          fullPath: f.fullPath,
          rootDir: ws.path,
          scope: 'workspace',
          workspaceId: ws.id,
          workspaceName: ws.label,
          sourceKind: 'rules_dir',
          relativeDepth: f.depth,
          sizeBytes: f.sizeBytes,
          mtimeMs: f.mtimeMs,
        });
        wsRuleCount += 1;
      }

      // Workspace root compatibility rule files: GEMINI.md & AGENTS.md
      for (const rootRuleName of ['GEMINI.md', 'AGENTS.md']) {
        const rootRulePath = join(ws.path, rootRuleName);
        const st = await lstat(rootRulePath).catch(() => null);
        if (st && isRegularUserFile(st)) {
          await processRuleFile({
            fullPath: rootRulePath,
            rootDir: ws.path,
            scope: 'workspace',
            workspaceId: ws.id,
            workspaceName: ws.label,
            sourceKind: 'root_doc',
            relativeDepth: 0,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
          });
          wsRuleCount += 1;
        }
      }

      wsSkillCount = await scanAssetDir({
        dirPath: join(ws.path, '.agents', 'skills'),
        category: 'skill',
        rootDir: ws.path,
        scope: 'workspace',
        workspaceId: ws.id,
        workspaceName: ws.label,
      });
      wsAgentCount = await scanAssetDir({
        dirPath: join(ws.path, '.agents', 'agents'),
        category: 'agent',
        rootDir: ws.path,
        scope: 'workspace',
        workspaceId: ws.id,
        workspaceName: ws.label,
      });
      wsHookCount = await scanAssetDir({
        dirPath: join(ws.path, '.agents', 'hooks'),
        category: 'hook',
        rootDir: ws.path,
        scope: 'workspace',
        workspaceId: ws.id,
        workspaceName: ws.label,
      });

      const mcpBefore = mcpConfigs.length;
      await processMcpConfigFile({
        fullPath: join(ws.path, '.agents', 'mcp.json'),
        rootDir: ws.path,
        scope: 'workspace',
        workspaceId: ws.id,
        workspaceName: ws.label,
      });
      await processMcpConfigFile({
        fullPath: join(ws.path, '.agents', 'mcp_config.json'),
        rootDir: ws.path,
        scope: 'workspace',
        workspaceId: ws.id,
        workspaceName: ws.label,
      });
      wsMcpCount = mcpConfigs.length - mcpBefore;
    }

    discoveredWorkspaces.push({
      id: ws.id,
      label: ws.label,
      source: ws.source,
      exists: ws.exists,
      lastSeenSec: ws.lastSeenSec,
      ruleCount: wsRuleCount,
      skillCount: wsSkillCount,
      agentCount: wsAgentCount,
      hookCount: wsHookCount,
      mcpConfigCount: wsMcpCount,
    });
  }

  // 4. Diagnostic ④: 重复/高度相似规则查重
  const duplicates = findDuplicateRules(ruleBodyEntries);
  for (const dup of duplicates) {
    const simPct = Math.round(dup.similarity * 100);
    const crossScope = dup.a.scope !== dup.b.scope || dup.a.workspaceId !== dup.b.workspaceId;
    pushIssue({
      severity: 'warning',
      code: dup.exact ? 'rule_duplicate_exact' : 'rule_duplicate_similar',
      category: 'rule',
      scope: dup.b.scope,
      workspaceId: dup.b.workspaceId,
      workspaceName: dup.b.workspaceName,
      itemId: dup.b.id,
      displayPath: dup.b.displayPath,
      relatedDisplayPath: dup.a.displayPath,
      similarityPct: simPct,
      title: dup.exact ? '检测到完全重复的规则内容' : `检测到高度相似规则（相似度 ${simPct}%）`,
      message: `${dup.b.displayPath} 与 ${dup.a.displayPath} ${dup.exact ? '正文完全重复' : `高度相似（${simPct}%）`}${crossScope ? '（跨全局/项目重复叠加会浪费规则 Token 预算）' : ''}。`,
      suggestion: '合并或去重两份规则，保留单一事实源以节省上下文预算。',
    });
  }

  // 5. Diagnostic ③: 20,000 Token 预算审计
  const effectiveGlobalRules = rules.filter((r) => r.scope === 'global' && r.effective);
  const globalChars = effectiveGlobalRules.reduce((s, r) => s + r.chars, 0);
  const globalTokens = effectiveGlobalRules.reduce((s, r) => s + r.estimatedTokens, 0);
  const globalBudget = buildScopeBudget('global', '全局 (~/.gemini)', globalChars, globalTokens, 0, 0);

  if (globalBudget.status === 'exceeded') {
    pushIssue({
      severity: 'error',
      code: 'rule_token_budget_exceeded',
      category: 'rule',
      scope: 'global',
      workspaceId: null,
      workspaceName: null,
      itemId: null,
      displayPath: '~/.gemini/config/rules',
      title: `全局生效规则超过 20,000 Token 上限（约 ${globalBudget.totalTokens} Tokens）`,
      message: `当前全局生效规则估算占用 ${globalBudget.totalTokens} Tokens（${globalBudget.utilizationPct}%），已超出 20,000 Token 预算上限，可能导致部分规则被截断。`,
      suggestion: '精简长规则正文，或将低频规则改为 trigger: glob / model_decision 按需加载。',
    });
  } else if (globalBudget.status === 'warning') {
    pushIssue({
      severity: 'warning',
      code: 'rule_token_budget_warning',
      category: 'rule',
      scope: 'global',
      workspaceId: null,
      workspaceName: null,
      itemId: null,
      displayPath: '~/.gemini/config/rules',
      title: `全局生效规则接近 20,000 Token 上限（${globalBudget.utilizationPct}%）`,
      message: `当前全局生效规则估算占用 ${globalBudget.totalTokens} / ${RULE_TOKEN_BUDGET_LIMIT} Tokens，剩余空间不足 20%。`,
      suggestion: '检查冗余规则并按项目拆分，避免叠加项目规则后超限。',
    });
  }

  const byWorkspace: ScopeTokenBudget[] = [];
  for (const ws of discoveredWorkspaces) {
    const wsRules = rules.filter((r) => r.scope === 'workspace' && r.workspaceId === ws.id && r.effective);
    const wsChars = wsRules.reduce((s, r) => s + r.chars, 0);
    const wsTokens = wsRules.reduce((s, r) => s + r.estimatedTokens, 0);
    const wsBudget = buildScopeBudget(ws.id, ws.label, globalChars, globalTokens, wsChars, wsTokens);
    byWorkspace.push(wsBudget);

    // Only emit workspace budget warning when workspace rules actually push or contribute to warning/exceeded
    if (wsTokens > 0) {
      if (wsBudget.status === 'exceeded') {
        pushIssue({
          severity: 'error',
          code: 'rule_token_budget_exceeded',
          category: 'rule',
          scope: 'workspace',
          workspaceId: ws.id,
          workspaceName: ws.label,
          itemId: null,
          displayPath: `${ws.label}/.agents/rules`,
          title: `工作区 "${ws.label}" 叠加全局规则超出 20,000 Token 上限`,
          message: `全局 (${globalTokens}) + 项目 "${ws.label}" (${wsTokens}) = ${wsBudget.totalTokens} Tokens（${wsBudget.utilizationPct}%），超出 20,000 Token 上限。`,
          suggestion: '精简项目或全局重复规则，将按目录生效的规则切换为 trigger: glob。',
        });
      } else if (wsBudget.status === 'warning' && globalBudget.status === 'ok') {
        pushIssue({
          severity: 'warning',
          code: 'rule_token_budget_warning',
          category: 'rule',
          scope: 'workspace',
          workspaceId: ws.id,
          workspaceName: ws.label,
          itemId: null,
          displayPath: `${ws.label}/.agents/rules`,
          title: `工作区 "${ws.label}" 叠加全局规则接近 20,000 Token 上限（${wsBudget.utilizationPct}%）`,
          message: `全局 (${globalTokens}) + 项目 "${ws.label}" (${wsTokens}) = ${wsBudget.totalTokens} / ${RULE_TOKEN_BUDGET_LIMIT} Tokens。`,
          suggestion: '留意规则总长度，避免后续新增规则导致超限。',
        });
      }
    }
  }

  let selectedBudget = globalBudget;
  if (options.selectedWorkspaceId && options.selectedWorkspaceId !== 'all' && options.selectedWorkspaceId !== 'global') {
    const matched = byWorkspace.find((b) => b.scopeId === options.selectedWorkspaceId);
    if (matched) selectedBudget = matched;
  } else if (byWorkspace.length > 0) {
    // When viewing "all", surface the highest-utilization workspace budget if it exceeds global
    const peak = [...byWorkspace].sort((a, b) => b.totalTokens - a.totalTokens)[0]!;
    if (peak.totalTokens > globalBudget.totalTokens) {
      selectedBudget = peak;
    }
  }

  // Sort issues: error first, then warning
  issues.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const rollback = stateDir
    ? await getMcpRollbackSummary(stateDir)
    : { available: false, count: 0, latest: null };

  const mcpServerCount = mcpConfigs.reduce((s, c) => s + c.totalServerCount, 0);
  const mcpEnabledServerCount = mcpConfigs.reduce((s, c) => s + c.enabledServerCount, 0);

  const report: CustomizationsScanReport = {
    scannedAt: new Date().toISOString(),
    globalRootDisplay: '~/.gemini',
    summary: {
      errorCount: issues.filter((i) => i.severity === 'error').length,
      warningCount: issues.filter((i) => i.severity === 'warning').length,
      ruleCount: rules.length,
      effectiveRuleCount: rules.filter((r) => r.effective).length,
      skillCount: skills.length,
      agentCount: agents.length,
      hookCount: hooks.length,
      mcpConfigCount: mcpConfigs.length,
      mcpServerCount,
      mcpEnabledServerCount,
      workspaceCount: discoveredWorkspaces.length,
    },
    tokenBudget: {
      limit: RULE_TOKEN_BUDGET_LIMIT,
      global: globalBudget,
      selected: selectedBudget,
      byWorkspace,
    },
    workspaces: discoveredWorkspaces,
    issues,
    rules,
    skills,
    agents,
    hooks,
    mcpConfigs,
    rollback,
  };

  return { report, whitelist, workspaceRegistry };
}

/* ---------------- MCP 稀疏安全写回与可撤回回滚 ---------------- */

function getRollbackDir(stateDir: string): string {
  return join(resolve(stateDir), 'customizations-backups');
}

function getRollbackIndexPath(stateDir: string): string {
  return join(getRollbackDir(stateDir), 'mcp-rollback-history.json');
}

async function readRollbackHistory(stateDir: string): Promise<RollbackHistoryFile> {
  const raw = await readOptionalJson<RollbackHistoryFile>(getRollbackIndexPath(stateDir), 'mcp-rollback-history.json');
  if (raw && raw.schema === 1 && Array.isArray(raw.snapshots)) {
    return raw;
  }
  return { schema: 1, snapshots: [] };
}

export async function getMcpRollbackSummary(stateDir: string): Promise<McpRollbackSummary> {
  const history = await readRollbackHistory(stateDir);
  const active = history.snapshots.filter((s) => !s.rolledBackAt);
  const latest = active[active.length - 1] ?? null;
  return {
    available: active.length > 0,
    count: active.length,
    latest: latest
      ? {
          snapshotId: latest.snapshotId,
          configId: latest.configId,
          displayPath: latest.displayPath,
          serverName: latest.serverName,
          createdAt: latest.createdAt,
        }
      : null,
  };
}

function detectJsonIndent(rawText: string): string | number {
  const match = rawText.match(/\r?\n([ \t]+)"/);
  if (!match?.[1]) return 2;
  if (match[1].startsWith('\t')) return '\t';
  const spaces = match[1].length;
  return spaces >= 1 && spaces <= 8 ? spaces : 2;
}

export interface UpdateMcpServerOptions {
  stateDir: string;
  configId: string;
  serverName: string;
  disabled?: boolean;
  disabledTools?: string[];
  whitelist: ReadonlyMap<string, InternalWhitelistEntry>;
  checkFileOwner?: ReparsePointChecker;
}

export interface UpdateMcpServerResult {
  updated: true;
  snapshotId: string;
  configId: string;
  serverName: string;
  disabled: boolean;
  disabledTools: string[];
}

/**
 * 轻量化稀疏安全写回 MCP 配置：
 * - 严格要求 `configId` 命中已发现配置白名单；
 * - 写入前强制经过 `windows/paths.ts#assertNoReparsePointChain` 重解析点/符号链接链校验；
 * - 仅修改目标 server 下的 `disabled` / `disabledTools`，完整保留 JSON 内全部其他 server 与未知字段；
 * - 先落盘可撤回快照，再通过 `atomicText`（临时文件 fsync -> rename）原子替换。
 */
export async function updateMcpServerConfig(options: UpdateMcpServerOptions): Promise<UpdateMcpServerResult> {
  const entry = options.whitelist.get(options.configId);
  if (!entry || entry.category !== 'mcp') {
    throw new Error('目标 MCP 配置不在已发现白名单内，已拒绝写入');
  }
  const serverName = String(options.serverName ?? '').trim();
  if (!serverName) {
    throw new Error('缺少目标 MCP 服务名称');
  }
  if (options.disabled === undefined && options.disabledTools === undefined) {
    throw new Error('未指定需要修改的 MCP 字段');
  }

  // 写入前强制重解析点与符号链接链校验
  const verified = await assertNoReparsePointChain(entry.rootDir, entry.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  const originalRaw = await readFile(verified.realTarget, 'utf8');
  const parsed = parseJsonWithLocation(originalRaw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    throw new Error('目标 MCP 配置文件存在 JSON 语法错误，请先手动修复后再执行可视化修改');
  }

  const rootObj = parsed.value as Record<string, unknown>;
  const containerKey: 'mcpServers' | 'servers' | null =
    'mcpServers' in rootObj ? 'mcpServers' : 'servers' in rootObj ? 'servers' : null;
  if (!containerKey) {
    throw new Error('目标 MCP 配置文件中未找到 mcpServers 或 servers 对象');
  }
  const serverMap = rootObj[containerKey];
  if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) {
    throw new Error(`目标 MCP 配置中的 ${containerKey} 结构无效`);
  }
  const targetServer = (serverMap as Record<string, unknown>)[serverName];
  if (!targetServer || typeof targetServer !== 'object' || Array.isArray(targetServer)) {
    throw new Error(`未在配置中找到目标 MCP 服务 "${serverName}"`);
  }

  // Sparse update: ONLY touch disabled and/or disabledTools, preserving every other key intact
  const nextServer: Record<string, unknown> = { ...(targetServer as Record<string, unknown>) };
  if (typeof options.disabled === 'boolean') {
    nextServer.disabled = options.disabled;
  }
  if (Array.isArray(options.disabledTools)) {
    const cleanedTools = [
      ...new Set(
        options.disabledTools
          .map((t) => String(t ?? '').trim())
          .filter((t) => t.length > 0 && t.length <= 200 && !/[\x00-\x1f\x7f]/.test(t)),
      ),
    ];
    if (cleanedTools.length > 0) {
      nextServer.disabledTools = cleanedTools;
    } else {
      delete nextServer.disabledTools;
    }
  }

  const nextRoot: Record<string, unknown> = {
    ...rootObj,
    [containerKey]: {
      ...(serverMap as Record<string, unknown>),
      [serverName]: nextServer,
    },
  };

  const indent = detectJsonIndent(originalRaw);
  const eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;

  // 先写入可撤回快照
  const rollbackDir = getRollbackDir(options.stateDir);
  await mkdir(rollbackDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(rollbackDir);
  }
  const snapshotId = `mcp-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const snapshotFileName = `${snapshotId}.json.bak`;
  const snapshotPath = join(rollbackDir, snapshotFileName);
  await atomicText(snapshotPath, originalRaw);

  const history = await readRollbackHistory(options.stateDir);
  history.snapshots.push({
    snapshotId,
    configId: entry.itemId,
    targetPath: verified.realTarget,
    rootDir: verified.resolvedRoot,
    displayPath: entry.displayPath,
    serverName,
    createdAt: new Date().toISOString(),
    originalSha256: sha256Hex(originalRaw),
    snapshotFileName,
    rolledBackAt: null,
  });
  // Bounded history retention
  if (history.snapshots.length > MAX_ROLLBACK_SNAPSHOTS) {
    history.snapshots = history.snapshots.slice(history.snapshots.length - MAX_ROLLBACK_SNAPSHOTS);
  }
  await atomicJson(getRollbackIndexPath(options.stateDir), history);

  // 落盘前再次校验重解析点/符号链接，收窄 TOCTOU 窗口
  await assertNoReparsePointChain(entry.rootDir, entry.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verified.realTarget, serialized);

  return {
    updated: true,
    snapshotId,
    configId: entry.itemId,
    serverName,
    disabled: nextServer.disabled === true,
    disabledTools: Array.isArray(nextServer.disabledTools) ? (nextServer.disabledTools as string[]) : [],
  };
}

export interface RollbackMcpConfigOptions {
  stateDir: string;
  configId?: string;
  whitelist: ReadonlyMap<string, InternalWhitelistEntry>;
  checkFileOwner?: ReparsePointChecker;
}

export interface RollbackMcpConfigResult {
  rolledBack: true;
  snapshotId: string;
  configId: string;
  displayPath: string;
  serverName: string;
}

/** 撤回最近一次 MCP 配置修改（原子恢复原始完整内容，并校验重解析点与路径白名单）。 */
export async function rollbackLastMcpConfigChange(
  options: RollbackMcpConfigOptions,
): Promise<RollbackMcpConfigResult> {
  const history = await readRollbackHistory(options.stateDir);
  let targetIdx = -1;
  for (let i = history.snapshots.length - 1; i >= 0; i--) {
    const snap = history.snapshots[i]!;
    if (snap.rolledBackAt) continue;
    if (options.configId && snap.configId !== options.configId) continue;
    targetIdx = i;
    break;
  }
  if (targetIdx < 0) {
    throw new Error('暂无可撤回的 MCP 配置修改记录');
  }

  const snap = history.snapshots[targetIdx]!;
  const wlEntry = options.whitelist.get(snap.configId);
  if (!wlEntry || wlEntry.category !== 'mcp' || !(await pathsEqualCanonical(wlEntry.fullPath, snap.targetPath))) {
    throw new Error('待回滚的 MCP 配置文件已不在受信任白名单内，已拒绝恢复');
  }

  const verified = await assertNoReparsePointChain(wlEntry.rootDir, wlEntry.fullPath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  const snapshotPath = join(getRollbackDir(options.stateDir), snap.snapshotFileName);
  const snapStat = await lstat(snapshotPath).catch(() => null);
  if (!snapStat || !isRegularUserFile(snapStat)) {
    throw new Error('回滚快照文件缺失或已损坏');
  }
  const restoredRaw = await readFile(snapshotPath, 'utf8');
  if (sha256Hex(restoredRaw) !== snap.originalSha256) {
    throw new Error('回滚快照校验和不一致，已中止恢复');
  }

  await atomicText(verified.realTarget, restoredRaw);
  snap.rolledBackAt = new Date().toISOString();
  await atomicJson(getRollbackIndexPath(options.stateDir), history);

  return {
    rolledBack: true,
    snapshotId: snap.snapshotId,
    configId: snap.configId,
    displayPath: snap.displayPath,
    serverName: snap.serverName,
  };
}

/**
 * 校验并解析允许在默认编辑器或系统资源管理器打开的配置项：
 * 严格要求 `itemId` 属于本次扫描白名单，且通过重解析点校验与安全后缀白名单拦截可执行/脚本文件。
 */
export async function resolveAuthorizedCustomizationOpenTarget(
  itemId: string,
  mode: 'editor' | 'reveal',
  whitelist: ReadonlyMap<string, InternalWhitelistEntry>,
  options?: { checkFileOwner?: ReparsePointChecker },
): Promise<{ ok: true; realPath: string; displayPath: string } | { ok: false; error: string }> {
  const id = String(itemId ?? '').trim();
  const entry = whitelist.get(id);
  if (!entry) {
    return { ok: false, error: '目标配置项不在已发现白名单内，已拒绝打开' };
  }

  const ext = extname(entry.fullPath).toLowerCase();
  if (BLOCKED_OPEN_EXTENSIONS.has(ext)) {
    return { ok: false, error: `拒绝打开可执行或脚本文件（${ext}）` };
  }
  if (mode === 'editor' && !ALLOWED_EDITOR_OPEN_EXTENSIONS.has(ext)) {
    return { ok: false, error: `安全策略仅允许在编辑器中打开文本/配置文件，已拦截 ${ext || '未知后缀'}` };
  }

  try {
    const verified = await assertNoReparsePointChain(entry.rootDir, entry.fullPath, {
      requireRegularFile: true,
      checkFileOwner: options?.checkFileOwner,
    });
    const realExt = extname(verified.realTarget).toLowerCase();
    if (BLOCKED_OPEN_EXTENSIONS.has(realExt)) {
      return { ok: false, error: `拒绝打开可执行或脚本文件（${realExt}）` };
    }
    if (mode === 'editor' && !ALLOWED_EDITOR_OPEN_EXTENSIONS.has(realExt)) {
      return { ok: false, error: `安全策略仅允许在编辑器中打开文本/配置文件，已拦截 ${realExt || '未知后缀'}` };
    }
    return { ok: true, realPath: verified.realTarget, displayPath: entry.displayPath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
