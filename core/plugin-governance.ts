/**
 * AntigravityBox — P1-2 社区插件静态安全能力 X-Ray 与 Windows NTFS Junction 技能目录体检核心模块。
 *
 * 硬安全与架构边界：
 * 1. 纯本地静态分析、零第三方运行期 npm 依赖；
 * 2. 严禁导入或调用 `child_process`，绝不执行任何插件脚本、Hook 或 MCP 命令；
 * 3. 仅提取 MCP 外部域名主机（剥离 userinfo/query/path）与敏感环境变量/请求头键名，绝不读取或回显任何密钥值；
 * 4. 主动识别 Windows NTFS Junction / 符号链接 / 死链技能目录（规避 Go 1.23+ 静默跳过技能的大坑），
 *    仅提供结构化诊断与非破坏性实体化指南。
 */
import { lstat, readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  BLOCKED_OPEN_EXTENSIONS,
  MAX_CUSTOMIZATION_FILE_BYTES,
  RULE_TOKEN_BUDGET_LIMIT,
  estimateTokenCount,
  makeOpaqueId,
  parseJsonWithLocation,
  parseRuleFrontmatter,
} from './customizations.js';
import { normalizePathForCompare } from './platform/index.js';
import { sanitizeError } from './files.js';
import {
  defaultGeminiDir,
  isRegularUserFile,
  type ReparsePointChecker,
} from '../windows/paths.js';

export const PLUGIN_HEAVY_RULES_TOKEN_THRESHOLD = 2_000;
export const PLUGIN_HEAVY_RULES_BUDGET_PCT = 10;
const MAX_PLUGIN_SCAN_DEPTH = 4;
const MAX_PLUGIN_FILES_PER_DIR = 300;
const MAX_SKILL_JUNCTION_DEPTH = 3;
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target']);

const SENSITIVE_KEY_NAME_RE =
  /(?:key|token|secret|pass(?:word|phrase)?|auth(?:orization)?|credential|cred|private|cookie|session|bearer|pat|jwt|cert|sign(?:ing)?|dsn|conn(?:ection)?_?str)/i;

const HOOK_SCRIPT_EXTS = new Set([
  '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.bat', '.cmd', '.js', '.mjs', '.cjs', '.ts', '.py', '.exe',
]);

const SIDECAR_EXTS = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.svg']);

export type PluginScope = 'global' | 'workspace';

export type PluginCapabilityTag =
  | 'hooks_exec'
  | 'mcp_remote'
  | 'mcp_stdio'
  | 'sidecar_ui'
  | 'rules_budget_heavy'
  | 'readonly_skills';

export type PluginRiskLevel = 'low' | 'medium' | 'high';

export type PluginTrustTier = 'readonly' | 'local_tool' | 'network_tool' | 'lifecycle_exec';

export interface GovernanceWorkspaceInput {
  id?: string;
  path: string;
  label?: string;
}

export interface PluginHookAudit {
  hasHooksJson: boolean;
  parseError: string | null;
  hookEvents: string[];
  hookCommands: string[];
  hookFileCount: number;
}

export interface PluginMcpServerAudit {
  name: string;
  transport: 'stdio' | 'remote' | 'unknown';
  disabled: boolean;
  command: string | null;
  argsCount: number;
  externalDomain: string | null;
  uiScheme: boolean;
  envKeys: string[];
  sensitiveEnvKeys: string[];
  headerKeys: string[];
  sensitiveHeaderKeys: string[];
}

export interface PluginMcpAudit {
  hasMcpConfig: boolean;
  parseError: string | null;
  servers: PluginMcpServerAudit[];
  externalDomains: string[];
  localCommands: string[];
  sensitiveEnvKeys: string[];
  hasUiScheme: boolean;
}

export interface PluginRulesAudit {
  ruleFileCount: number;
  totalChars: number;
  estimatedTokens: number;
  budgetSharePct: number;
  heavy: boolean;
}

export interface PluginSidecarAudit {
  hasSidecarsDir: boolean;
  sidecarFileCount: number;
  declaredAuxPane: boolean;
  uiSchemes: string[];
}

export interface PluginSkillsAudit {
  hasSkillsDir: boolean;
  skillFileCount: number;
  reparseFindingCount: number;
}

export interface PluginXRayItem {
  id: string;
  dirName: string;
  name: string;
  displayName: string;
  version: string | null;
  description: string | null;
  author: string | null;
  scope: PluginScope;
  workspaceId: string | null;
  workspaceName: string | null;
  displayPath: string;
  enabled: boolean;
  isSymlinkDir: boolean;
  manifestValid: boolean;
  manifestError: string | null;
  riskLevel: PluginRiskLevel;
  trustTier: PluginTrustTier;
  capabilities: PluginCapabilityTag[];
  hooks: PluginHookAudit;
  mcp: PluginMcpAudit;
  rules: PluginRulesAudit;
  sidecars: PluginSidecarAudit;
  skills: PluginSkillsAudit;
  warnings: string[];
}

export type SkillJunctionKind = 'ntfs_junction' | 'symlink_dir' | 'symlink_file' | 'broken_link';

export interface SkillJunctionRemediation {
  mode: 'materialize_copy' | 'remove_dead_link' | 'readonly_diagnostic';
  title: string;
  summary: string;
  steps: string[];
  powerShellHint?: string;
}

export interface SkillJunctionFinding {
  id: string;
  kind: SkillJunctionKind;
  severity: 'error' | 'warning';
  scope: PluginScope;
  workspaceId: string | null;
  workspaceName: string | null;
  pluginId: string | null;
  pluginName: string | null;
  rootLabel: string;
  entryName: string;
  displayPath: string;
  targetExists: boolean;
  reason: string;
  remediation: SkillJunctionRemediation;
}

export interface SkillJunctionAuditReport {
  checkedRoots: number;
  findingCount: number;
  errorCount: number;
  warningCount: number;
  healthy: boolean;
  findings: SkillJunctionFinding[];
}

export interface PluginGovernanceSummary {
  totalPlugins: number;
  enabledPlugins: number;
  disabledPlugins: number;
  highRiskCount: number;
  mediumRiskCount: number;
  lowRiskCount: number;
  totalRuleChars: number;
  totalRuleTokens: number;
  totalRuleBudgetSharePct: number;
  uniqueExternalDomains: string[];
  skillJunctionIssues: number;
}

export interface PluginGovernanceReport {
  scannedAt: string;
  ruleBudgetLimit: number;
  summary: PluginGovernanceSummary;
  plugins: PluginXRayItem[];
  skillJunctionAudit: SkillJunctionAuditReport;
}

export interface ScanPluginGovernanceOptions {
  geminiDir?: string;
  globalPluginsDir?: string;
  pluginsConfigPath?: string;
  workspaces?: readonly (string | GovernanceWorkspaceInput)[];
  heavyRuleTokensThreshold?: number;
  includeSkillJunctionAudit?: boolean;
  platform?: NodeJS.Platform;
  checkFileOwner?: ReparsePointChecker;
}

interface PluginEnablementMap {
  byName: Map<string, boolean>;
  disabledSet: Set<string>;
  enabledSet: Set<string> | null;
}

function cleanShortText(value: unknown, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  const sanitized = sanitizeError(trimmed);
  return sanitized.length > maxLen ? `${sanitized.slice(0, maxLen)}…` : sanitized;
}

/** 安全提取外部 URL 域名（仅保留 protocol + host，剥离 userinfo/path/query 防止密钥泄漏）。 */
export function extractSafeExternalDomain(rawUrl: unknown): {
  domain: string | null;
  isUiScheme: boolean;
  isRemote: boolean;
} {
  if (typeof rawUrl !== 'string') {
    return { domain: null, isUiScheme: false, isRemote: false };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return { domain: null, isUiScheme: false, isRemote: false };
  if (/^ui:\/\//i.test(trimmed)) {
    return { domain: null, isUiScheme: true, isRemote: false };
  }
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'http:' || proto === 'https:' || proto === 'ws:' || proto === 'wss:') {
      if (!parsed.hostname) return { domain: null, isUiScheme: false, isRemote: false };
      const hostPort = parsed.port ? `${parsed.hostname.toLowerCase()}:${parsed.port}` : parsed.hostname.toLowerCase();
      return { domain: `${proto}//${hostPort}`, isUiScheme: false, isRemote: true };
    }
    return { domain: null, isUiScheme: false, isRemote: false };
  } catch {
    return { domain: null, isUiScheme: false, isRemote: false };
  }
}

/** 安全提取命令名（仅保留可执行文件名或简短命令词，不回显附带参数或敏感路径片段）。 */
function extractSafeCommandLabel(rawCommand: unknown): string | null {
  if (typeof rawCommand !== 'string') return null;
  const trimmed = rawCommand.trim().replace(/^["'](.*)["']$/, '$1');
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  // 若命令包含空格（例如 hooks.json 中写 "node ./scripts/check.mjs --flag"），仅取首词并取 basename
  const firstToken = trimmed.split(/\s+/)[0]?.replace(/^["'](.*)["']$/, '$1') ?? '';
  if (!firstToken) return null;
  const label = firstToken.includes('/') || firstToken.includes('\\')
    ? basename(firstToken)
    : firstToken;
  return cleanShortText(label, 80);
}

function classifySensitiveKeys(keys: readonly string[]): string[] {
  return keys.filter((k) => SENSITIVE_KEY_NAME_RE.test(k));
}

async function readSafeTextFile(filePath: string): Promise<string | null> {
  const st = await lstat(filePath).catch(() => null);
  if (!st || !isRegularUserFile(st) || st.size > MAX_CUSTOMIZATION_FILE_BYTES) {
    return null;
  }
  return await readFile(filePath, 'utf8').catch(() => null);
}

async function readPluginEnablementConfig(configPath: string): Promise<PluginEnablementMap> {
  const result: PluginEnablementMap = {
    byName: new Map(),
    disabledSet: new Set(),
    enabledSet: null,
  };
  const raw = await readSafeTextFile(configPath);
  if (!raw) return result;
  const parsed = parseJsonWithLocation(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return result;
  }
  const obj = parsed.value as Record<string, unknown>;
  if (Array.isArray(obj.disabledPlugins)) {
    for (const item of obj.disabledPlugins) {
      if (typeof item === 'string' && item.trim()) result.disabledSet.add(item.trim());
    }
  }
  if (Array.isArray(obj.enabledPlugins)) {
    result.enabledSet = new Set(
      obj.enabledPlugins
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim()),
    );
  }
  if (obj.plugins && typeof obj.plugins === 'object' && !Array.isArray(obj.plugins)) {
    for (const [key, val] of Object.entries(obj.plugins as Record<string, unknown>)) {
      if (typeof val === 'boolean') {
        result.byName.set(key, val);
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        if (typeof rec.enabled === 'boolean') {
          result.byName.set(key, rec.enabled);
        } else if (typeof rec.disabled === 'boolean') {
          result.byName.set(key, !rec.disabled);
        }
      }
    }
  }
  return result;
}

function resolvePluginEnabledState(
  dirName: string,
  manifestName: string,
  manifestObj: Record<string, unknown> | null,
  enablement: PluginEnablementMap,
): boolean {
  for (const key of [dirName, manifestName]) {
    if (enablement.byName.has(key)) return enablement.byName.get(key)!;
    if (enablement.disabledSet.has(key)) return false;
  }
  if (enablement.enabledSet !== null) {
    return enablement.enabledSet.has(dirName) || enablement.enabledSet.has(manifestName);
  }
  if (manifestObj) {
    if (typeof manifestObj.enabled === 'boolean') return manifestObj.enabled;
    if (typeof manifestObj.disabled === 'boolean') return !manifestObj.disabled;
  }
  return true;
}

interface WalkedEntry {
  fullPath: string;
  relPath: string;
  sizeBytes: number;
}

async function walkRegularPluginFiles(
  baseDir: string,
  maxDepth = MAX_PLUGIN_SCAN_DEPTH,
  maxFiles = MAX_PLUGIN_FILES_PER_DIR,
): Promise<{ files: WalkedEntry[]; symlinkCount: number }> {
  const st = await lstat(baseDir).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return { files: [], symlinkCount: st?.isSymbolicLink() ? 1 : 0 };
  }
  const files: WalkedEntry[] = [];
  let symlinkCount = 0;

  const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries: string[];
    try {
      entries = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (files.length >= maxFiles) break;
      const fullPath = join(dir, name);
      const relPath = prefix ? `${prefix}/${name}` : name;
      const entryStat = await lstat(fullPath).catch(() => null);
      if (!entryStat) continue;
      if (entryStat.isSymbolicLink()) {
        symlinkCount += 1;
        continue;
      }
      if (entryStat.isDirectory()) {
        if (SKIPPED_DIRS.has(name.toLowerCase())) continue;
        await visit(fullPath, relPath, depth + 1);
      } else if (entryStat.isFile()) {
        files.push({ fullPath, relPath, sizeBytes: entryStat.size });
      }
    }
  };

  await visit(baseDir, '', 0);
  return { files, symlinkCount };
}

function collectHookCommandsFromValue(val: unknown, commands: Set<string>): void {
  if (!val) return;
  if (typeof val === 'string') {
    const cmd = extractSafeCommandLabel(val);
    if (cmd) commands.add(cmd);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectHookCommandsFromValue(item, commands);
    return;
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.command === 'string') {
      const cmd = extractSafeCommandLabel(rec.command);
      if (cmd) commands.add(cmd);
    }
    if (typeof rec.script === 'string') {
      const cmd = extractSafeCommandLabel(rec.script);
      if (cmd) commands.add(cmd);
    }
    if (Array.isArray(rec.hooks)) {
      collectHookCommandsFromValue(rec.hooks, commands);
    }
  }
}

async function auditPluginHooks(pluginDir: string): Promise<PluginHookAudit> {
  const hookEvents = new Set<string>();
  const hookCommands = new Set<string>();
  let hasHooksJson = false;
  let parseError: string | null = null;

  const hooksJsonPath = join(pluginDir, 'hooks.json');
  const hooksJsonRaw = await readSafeTextFile(hooksJsonPath);
  if (hooksJsonRaw !== null) {
    hasHooksJson = true;
    const parsed = parseJsonWithLocation(hooksJsonRaw);
    if (!parsed.ok) {
      parseError = sanitizeError(parsed.message);
    } else if (parsed.value && typeof parsed.value === 'object') {
      if (Array.isArray(parsed.value)) {
        for (const item of parsed.value) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            const ev = cleanShortText(rec.event ?? rec.hook ?? rec.type ?? rec.name, 64);
            if (ev) hookEvents.add(ev);
            collectHookCommandsFromValue(rec, hookCommands);
          }
        }
      } else {
        const rootObj = parsed.value as Record<string, unknown>;
        const container =
          rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks)
            ? (rootObj.hooks as Record<string, unknown>)
            : rootObj;
        for (const [key, val] of Object.entries(container)) {
          if (key === 'version' || key === 'schema' || key === '$schema') continue;
          const ev = cleanShortText(key, 64);
          if (ev) hookEvents.add(ev);
          collectHookCommandsFromValue(val, hookCommands);
        }
      }
    }
  }

  const hooksDirWalk = await walkRegularPluginFiles(join(pluginDir, 'hooks'), 2, 100);
  let hookFileCount = 0;
  for (const f of hooksDirWalk.files) {
    const ext = extname(f.fullPath).toLowerCase();
    if (HOOK_SCRIPT_EXTS.has(ext) || BLOCKED_OPEN_EXTENSIONS.has(ext) || ext === '.json') {
      hookFileCount += 1;
      if (HOOK_SCRIPT_EXTS.has(ext)) {
        const label = extractSafeCommandLabel(f.relPath);
        if (label) hookCommands.add(label);
      }
    }
  }

  return {
    hasHooksJson,
    parseError,
    hookEvents: [...hookEvents].sort(),
    hookCommands: [...hookCommands].sort(),
    hookFileCount,
  };
}

async function auditPluginMcp(pluginDir: string): Promise<PluginMcpAudit> {
  const candidates = [join(pluginDir, 'mcp_config.json'), join(pluginDir, 'mcp.json')];
  let raw: string | null = null;
  for (const candidate of candidates) {
    raw = await readSafeTextFile(candidate);
    if (raw !== null) break;
  }

  if (raw === null) {
    return {
      hasMcpConfig: false,
      parseError: null,
      servers: [],
      externalDomains: [],
      localCommands: [],
      sensitiveEnvKeys: [],
      hasUiScheme: false,
    };
  }

  const parsed = parseJsonWithLocation(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return {
      hasMcpConfig: true,
      parseError: parsed.ok ? 'MCP 配置顶层必须为 JSON 对象' : sanitizeError(parsed.message),
      servers: [],
      externalDomains: [],
      localCommands: [],
      sensitiveEnvKeys: [],
      hasUiScheme: false,
    };
  }

  const rootObj = parsed.value as Record<string, unknown>;
  const serverMap =
    rootObj.mcpServers && typeof rootObj.mcpServers === 'object' && !Array.isArray(rootObj.mcpServers)
      ? (rootObj.mcpServers as Record<string, unknown>)
      : rootObj.servers && typeof rootObj.servers === 'object' && !Array.isArray(rootObj.servers)
        ? (rootObj.servers as Record<string, unknown>)
        : {};

  const servers: PluginMcpServerAudit[] = [];
  const externalDomains = new Set<string>();
  const localCommands = new Set<string>();
  const sensitiveEnvKeys = new Set<string>();
  let hasUiScheme = false;

  for (const [serverName, rawEntry] of Object.entries(serverMap)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const rawUrl = typeof entry.url === 'string'
      ? entry.url
      : typeof entry.serverUrl === 'string'
        ? entry.serverUrl
        : typeof entry.endpoint === 'string'
          ? entry.endpoint
          : '';
    const urlInfo = extractSafeExternalDomain(rawUrl);
    if (urlInfo.isUiScheme) hasUiScheme = true;
    if (urlInfo.domain) externalDomains.add(urlInfo.domain);

    const rawCmd = typeof entry.command === 'string' ? entry.command : '';
    const cmdLabel = extractSafeCommandLabel(rawCmd);
    const explicitType = typeof entry.type === 'string'
      ? entry.type.trim().toLowerCase()
      : typeof entry.transport === 'string'
        ? entry.transport.trim().toLowerCase()
        : '';

    const isRemote = (urlInfo.isRemote || Boolean(rawUrl.trim())) && explicitType !== 'stdio' && !urlInfo.isUiScheme;
    const isStdio = explicitType === 'stdio' || (!isRemote && Boolean(cmdLabel));
    const transport: 'stdio' | 'remote' | 'unknown' = isStdio ? 'stdio' : isRemote ? 'remote' : 'unknown';

    if (cmdLabel) localCommands.add(cmdLabel);

    // 仅提取环境变量与请求头键名，严禁读取/保存/回显其值
    const envKeys = entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
      ? Object.keys(entry.env as Record<string, unknown>).sort()
      : [];
    const headerKeys = entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
      ? Object.keys(entry.headers as Record<string, unknown>).sort()
      : [];
    const sensEnv = classifySensitiveKeys(envKeys);
    const sensHdr = classifySensitiveKeys(headerKeys);
    for (const k of [...sensEnv, ...sensHdr]) sensitiveEnvKeys.add(k);

    // 检查 args 中是否隐含 http(s):// 外部域名或 ui://（同样仅提取安全 host，绝不回显参数原文）
    if (Array.isArray(entry.args)) {
      for (const arg of entry.args) {
        if (typeof arg !== 'string') continue;
        if (/^ui:\/\//i.test(arg.trim())) {
          hasUiScheme = true;
        } else if (/^(?:https?|wss?):\/\//i.test(arg.trim())) {
          const argUrl = extractSafeExternalDomain(arg);
          if (argUrl.domain) externalDomains.add(argUrl.domain);
        }
      }
    }

    servers.push({
      name: cleanShortText(serverName, 120) ?? serverName,
      transport,
      disabled: entry.disabled === true,
      command: cmdLabel,
      argsCount: Array.isArray(entry.args) ? entry.args.length : 0,
      externalDomain: urlInfo.domain,
      uiScheme: urlInfo.isUiScheme,
      envKeys,
      sensitiveEnvKeys: sensEnv,
      headerKeys,
      sensitiveHeaderKeys: sensHdr,
    });
  }

  return {
    hasMcpConfig: true,
    parseError: null,
    servers,
    externalDomains: [...externalDomains].sort(),
    localCommands: [...localCommands].sort(),
    sensitiveEnvKeys: [...sensitiveEnvKeys].sort(),
    hasUiScheme,
  };
}

async function auditPluginRules(
  pluginDir: string,
  heavyThreshold: number,
): Promise<PluginRulesAudit> {
  const rulesWalk = await walkRegularPluginFiles(join(pluginDir, 'rules'), 3, 200);
  const candidateFiles = rulesWalk.files.filter((f) => {
    const ext = extname(f.fullPath).toLowerCase();
    return ext === '.md' || ext === '.mdc' || ext === '.txt';
  });

  // 兼容插件根目录 GEMINI.md / AGENTS.md
  for (const rootRule of ['GEMINI.md', 'AGENTS.md']) {
    const fullPath = join(pluginDir, rootRule);
    const st = await lstat(fullPath).catch(() => null);
    if (st && isRegularUserFile(st) && st.size <= MAX_CUSTOMIZATION_FILE_BYTES) {
      candidateFiles.push({ fullPath, relPath: rootRule, sizeBytes: st.size });
    }
  }

  let totalChars = 0;
  let estimatedTokens = 0;
  for (const file of candidateFiles) {
    const raw = await readSafeTextFile(file.fullPath);
    if (raw === null) continue;
    const parsed = parseRuleFrontmatter(raw);
    const body = parsed.hasFrontmatter && parsed.valid ? parsed.body : raw;
    totalChars += body.length;
    estimatedTokens += estimateTokenCount(body);
  }

  const budgetSharePct = Math.round((estimatedTokens / RULE_TOKEN_BUDGET_LIMIT) * 1000) / 10;
  const heavy = estimatedTokens >= heavyThreshold || budgetSharePct >= PLUGIN_HEAVY_RULES_BUDGET_PCT;

  return {
    ruleFileCount: candidateFiles.length,
    totalChars,
    estimatedTokens,
    budgetSharePct,
    heavy,
  };
}

async function auditPluginSidecars(
  pluginDir: string,
  manifestObj: Record<string, unknown> | null,
  mcpHasUiScheme: boolean,
): Promise<PluginSidecarAudit> {
  const sidecarsDir = join(pluginDir, 'sidecars');
  const st = await lstat(sidecarsDir).catch(() => null);
  const hasSidecarsDir = Boolean(st && !st.isSymbolicLink() && st.isDirectory());
  let sidecarFileCount = 0;

  if (hasSidecarsDir) {
    const walk = await walkRegularPluginFiles(sidecarsDir, 3, 200);
    sidecarFileCount = walk.files.filter((f) => SIDECAR_EXTS.has(extname(f.fullPath).toLowerCase())).length;
  }

  const uiSchemes = new Set<string>();
  if (mcpHasUiScheme) uiSchemes.add('ui://mcp');

  let declaredAuxPane = false;
  if (manifestObj) {
    if (manifestObj.aux_pane || manifestObj.auxPane || manifestObj.sidecar || manifestObj.sidecars) {
      declaredAuxPane = true;
    }
    const rawStr = JSON.stringify(manifestObj);
    const uiMatches = rawStr.match(/ui:\/\/[a-zA-Z0-9._/-]{1,64}/g);
    if (uiMatches) {
      for (const m of uiMatches) uiSchemes.add(m);
    }
  }

  return {
    hasSidecarsDir,
    sidecarFileCount,
    declaredAuxPane,
    uiSchemes: [...uiSchemes].sort(),
  };
}

function classifyPluginCapabilitiesAndRisk(params: {
  hooks: PluginHookAudit;
  mcp: PluginMcpAudit;
  rules: PluginRulesAudit;
  sidecars: PluginSidecarAudit;
  skills: PluginSkillsAudit;
}): {
  capabilities: PluginCapabilityTag[];
  riskLevel: PluginRiskLevel;
  trustTier: PluginTrustTier;
} {
  const caps: PluginCapabilityTag[] = [];
  const hasHooks =
    params.hooks.hookEvents.length > 0 ||
    params.hooks.hookCommands.length > 0 ||
    params.hooks.hookFileCount > 0 ||
    (params.hooks.hasHooksJson && params.hooks.parseError !== null);
  const hasMcpRemote =
    params.mcp.externalDomains.length > 0 ||
    params.mcp.servers.some((s) => s.transport === 'remote');
  const hasMcpStdio =
    params.mcp.localCommands.length > 0 ||
    params.mcp.servers.some((s) => s.transport === 'stdio');
  const hasSidecar =
    params.sidecars.sidecarFileCount > 0 ||
    params.sidecars.declaredAuxPane ||
    params.sidecars.uiSchemes.length > 0 ||
    params.mcp.hasUiScheme;

  if (hasHooks) caps.push('hooks_exec');
  if (hasMcpRemote) caps.push('mcp_remote');
  if (hasMcpStdio) caps.push('mcp_stdio');
  if (hasSidecar) caps.push('sidecar_ui');
  if (params.rules.heavy) caps.push('rules_budget_heavy');

  const hasExecOrNet = hasHooks || hasMcpRemote || hasMcpStdio || hasSidecar;
  if (!hasExecOrNet) {
    caps.push('readonly_skills');
  }

  let riskLevel: PluginRiskLevel = 'low';
  let trustTier: PluginTrustTier = 'readonly';

  if (hasHooks) {
    riskLevel = 'high';
    trustTier = 'lifecycle_exec';
  } else if (hasMcpRemote && hasMcpStdio) {
    riskLevel = 'high';
    trustTier = 'network_tool';
  } else if (hasMcpRemote) {
    riskLevel = params.mcp.sensitiveEnvKeys.length > 0 ? 'high' : 'medium';
    trustTier = 'network_tool';
  } else if (hasMcpStdio) {
    riskLevel = 'medium';
    trustTier = 'local_tool';
  } else if (hasSidecar || params.rules.heavy) {
    riskLevel = 'medium';
    trustTier = hasSidecar ? 'local_tool' : 'readonly';
  }

  return { capabilities: caps, riskLevel, trustTier };
}

function buildJunctionRemediation(
  kind: SkillJunctionKind,
  displayPath: string,
  entryName: string,
): SkillJunctionRemediation {
  if (kind === 'broken_link') {
    return {
      mode: 'remove_dead_link',
      title: '清理失效的技能符号链接 / Junction',
      summary: `${displayPath} 指向的目标目录或文件已不存在（死链），Antigravity 将无法加载且可能引发扫描告警。`,
      steps: [
        '确认原技能源目录是否已移动或删除。',
        '若不再需要，移除该失效链接条目（Windows Junction 请使用 rmdir 而非 rm -rf）。',
        '若仍需该技能，请将有效技能目录以实体目录副本方式复制到 skills/ 下。',
      ],
      powerShellHint: `# 仅删除失效联结本身（不触碰源目录）\ncmd /c rmdir "${entryName}"`,
    };
  }
  return {
    mode: 'materialize_copy',
    title: '将 NTFS Junction / 符号链接实体化为常规目录',
    summary: `Windows 上 Antigravity（Go 1.23+ filepath.WalkDir）会静默跳过 NTFS Junction 与符号链接，导致 ${displayPath} 中的技能看似存在却永不生效。`,
    steps: [
      '保留原技能源目录作为单一事实源，绝不破坏原始文件。',
      '先仅移除 skills/ 下的联结入口（Windows 下用 cmd /c rmdir，不会删除源目录内容）。',
      '使用 robocopy /MIR 或文件复制将源技能目录实体化拷贝到该位置，或改为在更新源目录后执行只读单向同步。',
    ],
    powerShellHint: `# 非破坏实体化参考（先删除联结入口，再单向拷贝实体文件）\ncmd /c rmdir "<skills-link-dir>"\nrobocopy "<source-skill-dir>" "<skills-link-dir>" /E /XJ`,
  };
}

/**
 * 专项 Windows NTFS Junction / Symlink / 死链技能目录体检：
 * 扫描 `~/.gemini/skills`、`~/.gemini/config/skills`、工作区 `.agents/skills` 以及已发现插件的 `skills/` 目录。
 */
export async function auditSkillJunctions(options: {
  roots: ReadonlyArray<{
    dirPath: string;
    rootLabel: string;
    scope: PluginScope;
    workspaceId: string | null;
    workspaceName: string | null;
    pluginId: string | null;
    pluginName: string | null;
  }>;
  platform?: NodeJS.Platform;
  checkFileOwner?: ReparsePointChecker;
}): Promise<SkillJunctionAuditReport> {
  const platform = options.platform ?? process.platform;
  const win32 = platform === 'win32';
  const findings: SkillJunctionFinding[] = [];
  let checkedRoots = 0;

  const inspectNode = async (params: {
    fullPath: string;
    relPath: string;
    root: (typeof options.roots)[number];
  }): Promise<{ isLinkOrReparse: boolean; isDirectory: boolean }> => {
    const { fullPath, relPath, root } = params;
    const st = await lstat(fullPath).catch(() => null);
    if (!st) return { isLinkOrReparse: false, isDirectory: false };

    let isSymlink = st.isSymbolicLink();
    let isReparse = false;
    if (options.checkFileOwner) {
      const owner = await options.checkFileOwner(fullPath).catch(() => null);
      if (owner?.isReparsePoint) isReparse = true;
    }

    if (!isSymlink && !isReparse) {
      return { isLinkOrReparse: false, isDirectory: st.isDirectory() };
    }

    // 检测链接目标是否存活（stat 跟随链接）
    const targetStat = await stat(fullPath).catch(() => null);
    const targetExists = targetStat !== null;
    const rawLink = isSymlink ? await readlink(fullPath).catch(() => null) : null;

    let kind: SkillJunctionKind;
    if (!targetExists) {
      kind = 'broken_link';
    } else if (isReparse && !isSymlink) {
      kind = 'ntfs_junction';
    } else if (targetStat.isDirectory()) {
      // Windows 上 Node lstat 对 NTFS Junction 返回 isSymbolicLink() === true 且 readlink 通常返回带盘符的绝对路径
      kind = win32 && rawLink && /^[A-Za-z]:[\\/]/.test(rawLink) ? 'ntfs_junction' : 'symlink_dir';
    } else {
      kind = 'symlink_file';
    }

    const displayPath = relPath === '.' ? root.rootLabel : `${root.rootLabel}/${relPath}`;
    const entryName = relPath === '.' ? basename(fullPath) : basename(relPath);
    const severity: 'error' | 'warning' = kind === 'broken_link' ? 'error' : 'warning';
    const reason =
      kind === 'broken_link'
        ? '检测到失效的技能符号链接/联结（目标路径不存在），技能将无法加载。'
        : kind === 'ntfs_junction'
          ? '检测到 Windows NTFS Junction 重解析点，Antigravity 后端在 Windows 下可能静默跳过该技能目录。'
          : kind === 'symlink_dir'
            ? '检测到目录符号链接，Antigravity 扫描技能目录时可能跳过符号链接导致技能静默失效。'
            : '检测到文件符号链接，按跨平台与 Workspace Trust 安全策略可能被跳过。';

    findings.push({
      id: makeOpaqueId('sj', normalizePathForCompare(fullPath)),
      kind,
      severity,
      scope: root.scope,
      workspaceId: root.workspaceId,
      workspaceName: root.workspaceName,
      pluginId: root.pluginId,
      pluginName: root.pluginName,
      rootLabel: root.rootLabel,
      entryName,
      displayPath,
      targetExists,
      reason,
      remediation: buildJunctionRemediation(kind, displayPath, entryName),
    });

    return { isLinkOrReparse: true, isDirectory: false };
  };

  for (const root of options.roots) {
    const rootStat = await lstat(root.dirPath).catch(() => null);
    if (!rootStat) continue;
    checkedRoots += 1;

    const rootCheck = await inspectNode({
      fullPath: root.dirPath,
      relPath: '.',
      root,
    });
    if (rootCheck.isLinkOrReparse || !rootCheck.isDirectory) {
      continue;
    }

    const visit = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > MAX_SKILL_JUNCTION_DEPTH) return;
      let names: string[];
      try {
        names = (await readdir(dir)).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (SKIPPED_DIRS.has(name.toLowerCase())) continue;
        const fullPath = join(dir, name);
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        const node = await inspectNode({ fullPath, relPath, root });
        if (!node.isLinkOrReparse && node.isDirectory) {
          await visit(fullPath, relPath, depth + 1);
        }
      }
    };

    await visit(root.dirPath, '', 0);
  }

  findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
    return a.displayPath.localeCompare(b.displayPath);
  });

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    checkedRoots,
    findingCount: findings.length,
    errorCount,
    warningCount,
    healthy: findings.length === 0,
    findings,
  };
}

function normalizeWorkspaces(
  rawList: readonly (string | GovernanceWorkspaceInput)[] | undefined,
): Array<{ id: string; path: string; label: string }> {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: Array<{ id: string; path: string; label: string }> = [];
  for (const item of rawList) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim() || !isAbsolute(rawPath.trim())) continue;
    const resolved = resolve(rawPath.trim());
    const key = normalizePathForCompare(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    const id = typeof item === 'object' && item?.id?.trim()
      ? item.id.trim()
      : makeOpaqueId('ws', key);
    const label = typeof item === 'object' && item?.label?.trim()
      ? item.label.trim()
      : basename(resolved) || resolved;
    out.push({ id, path: resolved, label });
  }
  return out;
}

/**
 * 纯静态扫描社区插件并执行安全能力 X-Ray 与 Windows NTFS Junction 技能目录体检。
 */
export async function scanPluginGovernance(
  options: ScanPluginGovernanceOptions = {},
): Promise<PluginGovernanceReport> {
  const geminiDir = resolve(options.geminiDir ?? defaultGeminiDir());
  const globalPluginsDir = resolve(options.globalPluginsDir ?? join(geminiDir, 'config', 'plugins'));
  const pluginsConfigPath = resolve(options.pluginsConfigPath ?? join(geminiDir, 'config', 'plugins.json'));
  const heavyThreshold = Math.max(200, Math.floor(options.heavyRuleTokensThreshold ?? PLUGIN_HEAVY_RULES_TOKEN_THRESHOLD));
  const workspaces = normalizeWorkspaces(options.workspaces);
  const enablement = await readPluginEnablementConfig(pluginsConfigPath);

  const plugins: PluginXRayItem[] = [];
  const skillRootsToAudit: Array<{
    dirPath: string;
    rootLabel: string;
    scope: PluginScope;
    workspaceId: string | null;
    workspaceName: string | null;
    pluginId: string | null;
    pluginName: string | null;
  }> = [
    {
      dirPath: join(geminiDir, 'skills'),
      rootLabel: '~/.gemini/skills',
      scope: 'global',
      workspaceId: null,
      workspaceName: null,
      pluginId: null,
      pluginName: null,
    },
    {
      dirPath: join(geminiDir, 'config', 'skills'),
      rootLabel: '~/.gemini/config/skills',
      scope: 'global',
      workspaceId: null,
      workspaceName: null,
      pluginId: null,
      pluginName: null,
    },
  ];

  for (const ws of workspaces) {
    skillRootsToAudit.push({
      dirPath: join(ws.path, '.agents', 'skills'),
      rootLabel: `${ws.label}/.agents/skills`,
      scope: 'workspace',
      workspaceId: ws.id,
      workspaceName: ws.label,
      pluginId: null,
      pluginName: null,
    });
  }

  const scanPluginsRoot = async (params: {
    pluginsDir: string;
    scope: PluginScope;
    workspaceId: string | null;
    workspaceName: string | null;
    displayPrefix: string;
  }): Promise<void> => {
    const baseStat = await lstat(params.pluginsDir).catch(() => null);
    if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return;

    let dirNames: string[];
    try {
      dirNames = (await readdir(params.pluginsDir)).sort();
    } catch {
      return;
    }

    for (const dirName of dirNames.slice(0, 300)) {
      if (dirName.startsWith('.')) continue;
      const pluginDir = join(params.pluginsDir, dirName);
      const st = await lstat(pluginDir).catch(() => null);
      if (!st) continue;

      const pluginId = makeOpaqueId('plugin', normalizePathForCompare(pluginDir));
      const displayPath = `${params.displayPrefix}/${dirName}`;
      const warnings: string[] = [];

      let isSymlinkDir = st.isSymbolicLink();
      if (!isSymlinkDir && options.checkFileOwner) {
        const owner = await options.checkFileOwner(pluginDir).catch(() => null);
        if (owner?.isReparsePoint) isSymlinkDir = true;
      }

      if (isSymlinkDir) {
        warnings.push('插件目录为符号链接或 NTFS 重解析点，按安全边界已跳过深度遍历。');
        plugins.push({
          id: pluginId,
          dirName,
          name: dirName,
          displayName: dirName,
          version: null,
          description: null,
          author: null,
          scope: params.scope,
          workspaceId: params.workspaceId,
          workspaceName: params.workspaceName,
          displayPath,
          enabled: resolvePluginEnabledState(dirName, dirName, null, enablement),
          isSymlinkDir: true,
          manifestValid: false,
          manifestError: '插件根目录为符号链接/重解析点',
          riskLevel: 'medium',
          trustTier: 'local_tool',
          capabilities: [],
          hooks: { hasHooksJson: false, parseError: null, hookEvents: [], hookCommands: [], hookFileCount: 0 },
          mcp: { hasMcpConfig: false, parseError: null, servers: [], externalDomains: [], localCommands: [], sensitiveEnvKeys: [], hasUiScheme: false },
          rules: { ruleFileCount: 0, totalChars: 0, estimatedTokens: 0, budgetSharePct: 0, heavy: false },
          sidecars: { hasSidecarsDir: false, sidecarFileCount: 0, declaredAuxPane: false, uiSchemes: [] },
          skills: { hasSkillsDir: false, skillFileCount: 0, reparseFindingCount: 0 },
          warnings,
        });
        continue;
      }

      if (!st.isDirectory()) continue;

      // 1. plugin.json / manifest.json
      let manifestObj: Record<string, unknown> | null = null;
      let manifestValid = false;
      let manifestError: string | null = null;
      const manifestRaw =
        (await readSafeTextFile(join(pluginDir, 'plugin.json'))) ??
        (await readSafeTextFile(join(pluginDir, 'manifest.json')));

      if (manifestRaw !== null) {
        const parsed = parseJsonWithLocation(manifestRaw);
        if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
          manifestObj = parsed.value as Record<string, unknown>;
          manifestValid = true;
        } else {
          manifestError = parsed.ok ? 'plugin.json 顶层必须为 JSON 对象' : sanitizeError(parsed.message);
          warnings.push(`plugin.json 解析失败：${manifestError}`);
        }
      } else {
        warnings.push('未发现 plugin.json 清单文件，按目录结构执行静态能力扫描。');
      }

      const name = cleanShortText(manifestObj?.name ?? manifestObj?.id, 120) ?? dirName;
      const displayName = cleanShortText(manifestObj?.displayName ?? manifestObj?.title, 160) ?? name;
      const version = cleanShortText(manifestObj?.version, 48);
      const description = cleanShortText(manifestObj?.description, 300);
      const authorRaw = manifestObj?.author;
      const author = typeof authorRaw === 'string'
        ? cleanShortText(authorRaw, 120)
        : authorRaw && typeof authorRaw === 'object' && !Array.isArray(authorRaw)
          ? cleanShortText((authorRaw as Record<string, unknown>).name, 120)
          : null;

      // 2. 并行审计 hooks / mcp / rules / sidecars / skills
      const [hooks, mcp, rules] = await Promise.all([
        auditPluginHooks(pluginDir),
        auditPluginMcp(pluginDir),
        auditPluginRules(pluginDir, heavyThreshold),
      ]);
      const sidecars = await auditPluginSidecars(pluginDir, manifestObj, mcp.hasUiScheme);

      const pluginSkillsDir = join(pluginDir, 'skills');
      const skillsStat = await lstat(pluginSkillsDir).catch(() => null);
      const hasSkillsDir = skillsStat !== null;
      let skillFileCount = 0;
      if (skillsStat && !skillsStat.isSymbolicLink() && skillsStat.isDirectory()) {
        const walk = await walkRegularPluginFiles(pluginSkillsDir, 3, 200);
        skillFileCount = walk.files.filter((f) => {
          const ext = extname(f.fullPath).toLowerCase();
          return ext === '.md' || ext === '.mdc' || ext === '.json' || ext === '.yaml' || ext === '.yml';
        }).length;
      }
      if (hasSkillsDir) {
        skillRootsToAudit.push({
          dirPath: pluginSkillsDir,
          rootLabel: `${displayPath}/skills`,
          scope: params.scope,
          workspaceId: params.workspaceId,
          workspaceName: params.workspaceName,
          pluginId,
          pluginName: displayName,
        });
      }

      if (hooks.parseError) warnings.push(`hooks.json 语法错误：${hooks.parseError}`);
      if (mcp.parseError) warnings.push(`mcp_config.json 语法错误：${mcp.parseError}`);
      if (rules.heavy) {
        warnings.push(
          `插件规则估算占用 ${rules.estimatedTokens} Tokens（占 20K 预算 ${rules.budgetSharePct}%），建议按场景开关。`,
        );
      }

      const skillsAudit: PluginSkillsAudit = {
        hasSkillsDir,
        skillFileCount,
        reparseFindingCount: 0,
      };
      const { capabilities, riskLevel, trustTier } = classifyPluginCapabilitiesAndRisk({
        hooks,
        mcp,
        rules,
        sidecars,
        skills: skillsAudit,
      });

      plugins.push({
        id: pluginId,
        dirName,
        name,
        displayName,
        version,
        description,
        author,
        scope: params.scope,
        workspaceId: params.workspaceId,
        workspaceName: params.workspaceName,
        displayPath,
        enabled: resolvePluginEnabledState(dirName, name, manifestObj, enablement),
        isSymlinkDir: false,
        manifestValid,
        manifestError,
        riskLevel,
        trustTier,
        capabilities,
        hooks,
        mcp,
        rules,
        sidecars,
        skills: skillsAudit,
        warnings,
      });
    }
  };

  await scanPluginsRoot({
    pluginsDir: globalPluginsDir,
    scope: 'global',
    workspaceId: null,
    workspaceName: null,
    displayPrefix: '~/.gemini/config/plugins',
  });

  for (const ws of workspaces) {
    await scanPluginsRoot({
      pluginsDir: join(ws.path, '.agents', 'plugins'),
      scope: 'workspace',
      workspaceId: ws.id,
      workspaceName: ws.label,
      displayPrefix: `${ws.label}/.agents/plugins`,
    });
  }

  // 3. Windows NTFS Junction / Symlink 技能目录专项体检
  const skillJunctionAudit: SkillJunctionAuditReport =
    options.includeSkillJunctionAudit === false
      ? { checkedRoots: 0, findingCount: 0, errorCount: 0, warningCount: 0, healthy: true, findings: [] }
      : await auditSkillJunctions({
          roots: skillRootsToAudit,
          platform: options.platform,
          checkFileOwner: options.checkFileOwner,
        });

  // 回填每个插件自身的技能重解析点计数
  for (const finding of skillJunctionAudit.findings) {
    if (!finding.pluginId) continue;
    const matched = plugins.find((p) => p.id === finding.pluginId);
    if (matched) {
      matched.skills.reparseFindingCount += 1;
      matched.warnings.push(`插件 skills/ 含重解析点或死链（${finding.entryName}），Windows 下可能静默失效。`);
    }
  }

  // 按风险等级（高 -> 中 -> 低）再按名称排序
  const riskOrder: Record<PluginRiskLevel, number> = { high: 0, medium: 1, low: 2 };
  plugins.sort((a, b) => {
    if (riskOrder[a.riskLevel] !== riskOrder[b.riskLevel]) {
      return riskOrder[a.riskLevel] - riskOrder[b.riskLevel];
    }
    return a.displayName.localeCompare(b.displayName);
  });

  const totalRuleChars = plugins.reduce((sum, p) => sum + p.rules.totalChars, 0);
  const totalRuleTokens = plugins.reduce((sum, p) => sum + p.rules.estimatedTokens, 0);
  const totalRuleBudgetSharePct = Math.round((totalRuleTokens / RULE_TOKEN_BUDGET_LIMIT) * 1000) / 10;
  const uniqueExternalDomains = [
    ...new Set(plugins.flatMap((p) => p.mcp.externalDomains)),
  ].sort();

  return {
    scannedAt: new Date().toISOString(),
    ruleBudgetLimit: RULE_TOKEN_BUDGET_LIMIT,
    summary: {
      totalPlugins: plugins.length,
      enabledPlugins: plugins.filter((p) => p.enabled).length,
      disabledPlugins: plugins.filter((p) => !p.enabled).length,
      highRiskCount: plugins.filter((p) => p.riskLevel === 'high').length,
      mediumRiskCount: plugins.filter((p) => p.riskLevel === 'medium').length,
      lowRiskCount: plugins.filter((p) => p.riskLevel === 'low').length,
      totalRuleChars,
      totalRuleTokens,
      totalRuleBudgetSharePct,
      uniqueExternalDomains,
      skillJunctionIssues: skillJunctionAudit.findingCount,
    },
    plugins,
    skillJunctionAudit,
  };
}
