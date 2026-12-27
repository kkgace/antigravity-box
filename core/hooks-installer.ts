/**
 * AntigravityBox — P1-1 `PreToolUse` 安全网 Hook 稀疏安全安装、策略切换与一键卸载/回滚器。
 *
 * 目标配置：`~/.gemini/config/hooks.json`（支持自定义路径便于隔离测试）。
 *
 * 硬安全基线：
 * 1. **默认关闭**：`getSafetyNetStatus` 为纯只读探测，除非用户显式调用安装，否则绝不写入宿主 `hooks.json`；
 * 2. 所有写入与回滚前强制经 `assertNoReparsePointChain` 校验符号链接与 NTFS 重解析点；
 * 3. 写前在 `stateDir/safety-hooks-backups/` 落盘带 SHA-256 校验的可撤回备份，再经 `atomicText` 原子替换；
 * 4. 完整保留 `hooks.json` 中用户已有的其他钩子（含同级 `PreToolUse` 用户条目）与全部未知字段，
 *    仅稀疏增删带 `managedBy: "antigravity-box"` 托管标记的条目。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonWithLocation } from './customizations.js';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import { isPathUnder, isWindows, pathsEqual } from './platform/index.js';
import {
  DEFAULT_AUDIT_MAX_BYTES,
  DEFAULT_AUDIT_MAX_LINES,
  DEFAULT_SAFETY_NET_CONFIG,
  DEFAULT_SAFETY_NET_PROFILE,
  SAFETY_NET_CONFIG_FILENAME,
  normalizeSafetyNetProfile,
  parseSafetyNetConfigObject,
  resolveSafetyAuditLogPath,
  type SafetyNetConfig,
  type SafetyNetProfile,
} from './safety-net-hook.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  defaultGeminiDir,
  isRegularUserFile,
  pathsEqualCanonical,
  resolveCanonicalPath,
  stateDir as platformStateDir,
  type ReparsePointChecker,
} from '../windows/paths.js';

export const SAFETY_HOOK_MANAGED_BY = 'antigravity-box' as const;
export const SAFETY_HOOK_ENTRY_ID = 'antigravity-box-safety-net' as const;
export const MAX_SAFETY_HOOK_BACKUPS = 20;

const BACKUP_DIRNAME = 'safety-hooks-backups';
const MANAGED_HOOK_SCRIPT_RE = /(?:^|[\s"'\\/])safety-net-hook\.js(?:["'\s]|$)/i;

export interface SafetyHooksLocation {
  rootDir: string;
  fullPath: string;
  displayPath: string;
}

export interface SafetyHooksCommonOptions {
  geminiDir?: string;
  hooksPath?: string;
  trustedRoot?: string;
  stateDir?: string;
  hookScriptPath?: string;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  checkFileOwner?: ReparsePointChecker;
}

export interface SafetyNetHookStatus {
  installed: boolean;
  enabled: boolean;
  managedByAntigravityBox: boolean;
  profile: SafetyNetProfile;
  command: string | null;
  hooksPath: string;
  displayPath: string;
  hooksFileExists: boolean;
  otherPreToolUseCount: number;
  hookScriptPath: string;
  hookScriptExists: boolean;
  configPath: string;
  auditLogPath: string;
  backupCount: number;
  latestBackupId: string | null;
  warnings: string[];
}

export interface InstallSafetyNetHookOptions extends SafetyHooksCommonOptions {
  profile?: SafetyNetProfile | string;
  allowRuleIds?: readonly string[];
}

export interface InstallSafetyNetHookResult {
  installed: boolean;
  updated: boolean;
  status: 'installed' | 'updated';
  profile: SafetyNetProfile;
  command: string;
  hooksPath: string;
  displayPath: string;
  snapshotId: string | null;
  backupPath: string | null;
  existedBefore: boolean;
  message: string;
}

export interface UpdateSafetyNetProfileOptions extends SafetyHooksCommonOptions {
  profile: SafetyNetProfile | string;
  allowRuleIds?: readonly string[];
}

export interface UpdateSafetyNetProfileResult {
  updated: boolean;
  profile: SafetyNetProfile;
  hooksSynced: boolean;
  snapshotId: string | null;
  displayPath: string;
  message: string;
}

export interface UninstallSafetyNetHookOptions extends SafetyHooksCommonOptions {}

export interface UninstallSafetyNetHookResult {
  uninstalled: boolean;
  existed: boolean;
  status: 'uninstalled' | 'not_installed';
  hooksPath: string;
  displayPath: string;
  snapshotId: string | null;
  backupPath: string | null;
  preservedOtherHooks: number;
  message: string;
}

export interface RollbackSafetyNetHooksOptions extends SafetyHooksCommonOptions {
  snapshotId?: string;
}

export interface RollbackSafetyNetHooksResult {
  restored: boolean;
  snapshotId: string | null;
  hooksPath: string;
  displayPath: string;
  removedCreatedFile: boolean;
  message: string;
}

interface SafetyHooksBackupRecord {
  snapshotId: string;
  action: 'install' | 'update' | 'uninstall';
  targetPath: string;
  displayPath: string;
  existedBefore: boolean;
  originalSha256: string | null;
  snapshotFileName: string | null;
  createdAt: string;
}

interface SafetyHooksBackupHistory {
  schema: 1;
  snapshots: SafetyHooksBackupRecord[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function detectJsonIndent(rawText: string): string | number {
  const match = rawText.match(/\r?\n([ \t]+)"/);
  if (!match?.[1]) return 2;
  if (match[1].startsWith('\t')) return '\t';
  const spaces = match[1].length;
  return spaces >= 1 && spaces <= 8 ? spaces : 2;
}

function resolveStateDir(options: Pick<SafetyHooksCommonOptions, 'stateDir'>): string {
  return resolve(options.stateDir?.trim() || platformStateDir());
}

/** 解析默认编译后的 `dist/core/safety-net-hook.js` 路径。 */
export function resolveDefaultSafetyNetHookScriptPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), 'safety-net-hook.js');
}

/** 解析 AntigravityBox 本地安全网配置文件路径（`stateDir/safety-net-config.json`）。 */
export function resolveSafetyNetConfigPath(
  options: Pick<SafetyHooksCommonOptions, 'stateDir'> = {},
): string {
  return join(resolveStateDir(options), SAFETY_NET_CONFIG_FILENAME);
}

/** 解析目标 `~/.gemini/config/hooks.json` 及其受信任根目录。 */
export function resolveSafetyHooksLocation(
  options: Pick<SafetyHooksCommonOptions, 'geminiDir' | 'hooksPath' | 'trustedRoot'> = {},
): SafetyHooksLocation {
  const defaultRoot = resolve(options.geminiDir ?? defaultGeminiDir());
  if (options.hooksPath && options.hooksPath.trim()) {
    const fullPath = resolve(options.hooksPath.trim());
    let rootDir: string;
    if (options.trustedRoot && options.trustedRoot.trim()) {
      rootDir = resolve(options.trustedRoot.trim());
    } else if (options.geminiDir && options.geminiDir.trim()) {
      rootDir = resolve(options.geminiDir.trim());
    } else if (isPathUnder(fullPath, defaultRoot)) {
      rootDir = defaultRoot;
    } else {
      const parent = dirname(fullPath);
      const grandParent = dirname(parent);
      rootDir = basename(parent).toLowerCase() === 'config' && grandParent !== parent
        ? grandParent
        : parent;
    }
    const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
    const displayPath = rel && !rel.startsWith('..')
      ? `~/.gemini/${rel}`
      : '~/.gemini/config/hooks.json';
    return { rootDir, fullPath, displayPath };
  }

  const rootDir = options.trustedRoot?.trim() ? resolve(options.trustedRoot.trim()) : defaultRoot;
  return {
    rootDir,
    fullPath: join(rootDir, 'config', 'hooks.json'),
    displayPath: '~/.gemini/config/hooks.json',
  };
}

function assertSafeCommandToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} 不能为空`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f"'\r\n]/.test(trimmed)) {
    throw new Error(`${label} 包含非法引号或控制字符，已拒绝生成命令`);
  }
  return trimmed;
}

/** 构造安全的 `PreToolUse` Hook 命令字符串。 */
export function buildSafetyNetHookCommand(options: {
  hookScriptPath?: string;
  configPath?: string;
  auditLogPath?: string;
  nodePath?: string;
  profile?: SafetyNetProfile | string;
} = {}): string {
  const profile = normalizeSafetyNetProfile(options.profile);
  const scriptPath = assertSafeCommandToken(
    resolve(options.hookScriptPath ?? resolveDefaultSafetyNetHookScriptPath()),
    '安全网 Hook 脚本路径',
  );
  const rawNode = options.nodePath?.trim();
  const nodeBin = rawNode
    ? assertSafeCommandToken(rawNode, 'Node 可执行路径')
    : 'node';
  const quotedNode = /\s/.test(nodeBin) ? `"${nodeBin}"` : nodeBin;
  const parts = [`${quotedNode}`, `"${scriptPath}"`, `--profile=${profile}`];
  if (options.configPath?.trim()) {
    const cfg = assertSafeCommandToken(resolve(options.configPath.trim()), '安全网配置路径');
    parts.push(`--config="${cfg}"`);
  }
  if (options.auditLogPath?.trim()) {
    const audit = assertSafeCommandToken(resolve(options.auditLogPath.trim()), '审计日志路径');
    parts.push(`--audit-log="${audit}"`);
  }
  return parts.join(' ');
}

/** 判断某条 `PreToolUse` Hook 记录是否属于 AntigravityBox 托管条目。 */
export function isManagedSafetyHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const obj = entry as Record<string, unknown>;
  if (obj.managedBy === SAFETY_HOOK_MANAGED_BY || obj.id === SAFETY_HOOK_ENTRY_ID) {
    return true;
  }
  if (typeof obj.command === 'string' && MANAGED_HOOK_SCRIPT_RE.test(obj.command)) {
    return true;
  }
  if (Array.isArray(obj.hooks)) {
    return obj.hooks.some((sub) => {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return false;
      const rec = sub as Record<string, unknown>;
      return (
        rec.managedBy === SAFETY_HOOK_MANAGED_BY ||
        rec.id === SAFETY_HOOK_ENTRY_ID ||
        (typeof rec.command === 'string' && MANAGED_HOOK_SCRIPT_RE.test(rec.command))
      );
    });
  }
  return false;
}

function extractEntryCommandAndProfile(entry: unknown): { command: string | null; profile: SafetyNetProfile | null } {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { command: null, profile: null };
  }
  const obj = entry as Record<string, unknown>;
  let command: string | null = typeof obj.command === 'string' ? obj.command : null;
  if (!command && Array.isArray(obj.hooks)) {
    for (const sub of obj.hooks) {
      if (sub && typeof sub === 'object' && typeof (sub as Record<string, unknown>).command === 'string') {
        command = String((sub as Record<string, unknown>).command);
        break;
      }
    }
  }
  let profile: SafetyNetProfile | null = null;
  if (typeof obj.profile === 'string') {
    profile = normalizeSafetyNetProfile(obj.profile);
  } else if (command) {
    const match = command.match(/--profile(?:=|\s+)(strict|balanced|audit_only)/i);
    if (match?.[1]) {
      profile = normalizeSafetyNetProfile(match[1]);
    }
  }
  return { command, profile };
}

function createManagedPreToolUseEntry(params: {
  profile: SafetyNetProfile;
  command: string;
}): Record<string, unknown> {
  return {
    id: SAFETY_HOOK_ENTRY_ID,
    managedBy: SAFETY_HOOK_MANAGED_BY,
    profile: params.profile,
    matcher: '*',
    hooks: [
      {
        type: 'command',
        command: params.command,
        managedBy: SAFETY_HOOK_MANAGED_BY,
      },
    ],
  };
}

/** 兼容 `{ hooks: { PreToolUse: [...] } }` 与顶层 `{ PreToolUse: [...] }` 两种宿主格式。 */
function locatePreToolUseContainer(rootObj: Record<string, unknown>): {
  mode: 'nested_hooks' | 'top_level';
  list: unknown[];
} {
  if (rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks)) {
    const hooksObj = rootObj.hooks as Record<string, unknown>;
    const existing = Array.isArray(hooksObj.PreToolUse) ? hooksObj.PreToolUse : [];
    return { mode: 'nested_hooks', list: existing };
  }
  if (Array.isArray(rootObj.PreToolUse)) {
    return { mode: 'top_level', list: rootObj.PreToolUse };
  }
  return { mode: 'nested_hooks', list: [] };
}

function applyPreToolUseListSparsely(
  rootObj: Record<string, unknown>,
  mode: 'nested_hooks' | 'top_level',
  nextList: unknown[],
): Record<string, unknown> {
  if (mode === 'top_level') {
    return {
      ...rootObj,
      PreToolUse: nextList,
    };
  }
  const existingHooks =
    rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks)
      ? (rootObj.hooks as Record<string, unknown>)
      : {};
  return {
    ...rootObj,
    hooks: {
      ...existingHooks,
      PreToolUse: nextList,
    },
  };
}

async function loadLocalSafetyConfig(stateDir: string): Promise<SafetyNetConfig> {
  const cfgPath = join(resolve(stateDir), SAFETY_NET_CONFIG_FILENAME);
  const raw = await readOptionalJson<Record<string, unknown>>(cfgPath, SAFETY_NET_CONFIG_FILENAME);
  if (!raw) {
    return { ...DEFAULT_SAFETY_NET_CONFIG, allowRuleIds: [] };
  }
  return parseSafetyNetConfigObject(raw, { defaultEnabledWhenMissing: false }).config;
}

async function saveLocalSafetyConfig(stateDir: string, config: SafetyNetConfig): Promise<string> {
  const dir = resolve(stateDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(dir).catch(() => {});
  }
  const cfgPath = join(dir, SAFETY_NET_CONFIG_FILENAME);
  await atomicJson(cfgPath, {
    version: 1,
    enabled: Boolean(config.enabled),
    profile: normalizeSafetyNetProfile(config.profile),
    auditLogEnabled: config.auditLogEnabled !== false,
    auditMaxLines: config.auditMaxLines || DEFAULT_AUDIT_MAX_LINES,
    auditMaxBytes: config.auditMaxBytes || DEFAULT_AUDIT_MAX_BYTES,
    allowRuleIds: Array.isArray(config.allowRuleIds) ? [...config.allowRuleIds] : [],
  } satisfies SafetyNetConfig);
  return cfgPath;
}

async function loadBackupHistory(stateDir: string): Promise<SafetyHooksBackupHistory> {
  const indexPath = join(resolve(stateDir), BACKUP_DIRNAME, 'history.json');
  const existing = await readOptionalJson<SafetyHooksBackupHistory>(
    indexPath,
    'safety-hooks-backup-history.json',
  );
  if (existing && existing.schema === 1 && Array.isArray(existing.snapshots)) {
    return existing;
  }
  return { schema: 1, snapshots: [] };
}

async function writeReversibleBackup(params: {
  stateDir: string;
  action: 'install' | 'update' | 'uninstall';
  targetPath: string;
  displayPath: string;
  originalRaw: string | null;
}): Promise<{ snapshotId: string; backupPath: string | null }> {
  const backupDir = join(resolve(params.stateDir), BACKUP_DIRNAME);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(backupDir).catch(() => {});
  }

  const snapshotId = `safety-hooks-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  let snapshotFileName: string | null = null;
  let backupPath: string | null = null;
  if (params.originalRaw !== null) {
    snapshotFileName = `${snapshotId}.json.bak`;
    backupPath = join(backupDir, snapshotFileName);
    await atomicText(backupPath, params.originalRaw);
  }

  const history = await loadBackupHistory(params.stateDir);
  history.snapshots.push({
    snapshotId,
    action: params.action,
    targetPath: resolve(params.targetPath),
    displayPath: params.displayPath,
    existedBefore: params.originalRaw !== null,
    originalSha256: params.originalRaw !== null ? sha256Hex(params.originalRaw) : null,
    snapshotFileName,
    createdAt: new Date().toISOString(),
  });
  if (history.snapshots.length > MAX_SAFETY_HOOK_BACKUPS) {
    history.snapshots = history.snapshots.slice(
      history.snapshots.length - MAX_SAFETY_HOOK_BACKUPS,
    );
  }
  await atomicJson(join(backupDir, 'history.json'), history);
  return { snapshotId, backupPath };
}

/** 逐层创建并校验父目录无符号链接或 NTFS 重解析点，避免 `mkdir` 穿透重解析点。 */
async function ensureSafeParentDirectoryChain(
  rootDir: string,
  targetPath: string,
  checkFileOwner?: ReparsePointChecker,
): Promise<{ resolvedRoot: string; resolvedTarget: string; realTarget: string }> {
  const rootStat = await lstat(rootDir).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootStat) {
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
  }
  await assertNoReparsePointChain(rootDir, rootDir, {
    allowRootItself: true,
    checkFileOwner,
  });

  const parentDir = dirname(targetPath);
  const relParent = relative(rootDir, parentDir);
  if (relParent.startsWith('..')) {
    throw new Error('路径校验失败：目标父目录超出受信任根目录范围');
  }
  const parentSegments = relParent ? relParent.split(sep).filter(Boolean) : [];
  let cursor = rootDir;
  for (const seg of parentSegments) {
    cursor = join(cursor, seg);
    const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) {
      await mkdir(cursor, { mode: 0o700 });
    }
    await assertNoReparsePointChain(rootDir, cursor, {
      allowRootItself: true,
      checkFileOwner,
    });
  }

  return await assertNoReparsePointChain(rootDir, targetPath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner,
  });
}

/**
 * 纯只读探测 `PreToolUse` 安全网 Hook 安装状态（默认关闭，绝不主动创建或修改宿主 `hooks.json`）。
 */
export async function getSafetyNetStatus(
  options: SafetyHooksCommonOptions = {},
): Promise<SafetyNetHookStatus> {
  const loc = resolveSafetyHooksLocation(options);
  const stateDirPath = resolveStateDir(options);
  const hookScriptPath = resolve(options.hookScriptPath ?? resolveDefaultSafetyNetHookScriptPath());
  const configPath = resolveSafetyNetConfigPath({ stateDir: stateDirPath });
  const auditLogPath = resolveSafetyAuditLogPath({ stateDir: stateDirPath, env: options.env });
  const warnings: string[] = [];

  const [localCfg, hookScriptStat, history] = await Promise.all([
    loadLocalSafetyConfig(stateDirPath).catch(() => ({ ...DEFAULT_SAFETY_NET_CONFIG, allowRuleIds: [] })),
    lstat(hookScriptPath).catch(() => null),
    loadBackupHistory(stateDirPath).catch(() => ({ schema: 1 as const, snapshots: [] })),
  ]);

  let installed = false;
  let managedByAntigravityBox = false;
  let hooksFileExists = false;
  let command: string | null = null;
  let detectedProfile: SafetyNetProfile | null = null;
  let otherPreToolUseCount = 0;

  const st = await lstat(loc.fullPath).catch(() => null);
  if (st) {
    hooksFileExists = true;
    try {
      const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
        requireRegularFile: true,
        checkFileOwner: options.checkFileOwner,
      });
      const raw = await readFile(verified.realTarget, 'utf8');
      const parsed = parseJsonWithLocation(raw);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        warnings.push('hooks.json 存在 JSON 语法或根结构异常');
      } else {
        const rootObj = parsed.value as Record<string, unknown>;
        const container = locatePreToolUseContainer(rootObj);
        for (const item of container.list) {
          if (isManagedSafetyHookEntry(item)) {
            installed = true;
            managedByAntigravityBox = true;
            const info = extractEntryCommandAndProfile(item);
            command = info.command;
            if (info.profile) detectedProfile = info.profile;
          } else {
            otherPreToolUseCount += 1;
          }
        }
      }
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  const canonicalFullPath = await resolveCanonicalPath(loc.fullPath);
  const matchingSnapshots = [];
  for (const s of history.snapshots) {
    if (
      pathsEqual(resolve(s.targetPath), resolve(loc.fullPath))
      || pathsEqual(resolve(s.targetPath), canonicalFullPath)
      || (await pathsEqualCanonical(s.targetPath, canonicalFullPath))
    ) {
      matchingSnapshots.push(s);
    }
  }
  const latestBackup = matchingSnapshots.length > 0
    ? matchingSnapshots[matchingSnapshots.length - 1]!
    : null;

  return {
    installed,
    enabled: installed && localCfg.enabled,
    managedByAntigravityBox,
    profile: detectedProfile ?? localCfg.profile ?? DEFAULT_SAFETY_NET_PROFILE,
    command,
    hooksPath: loc.fullPath,
    displayPath: loc.displayPath,
    hooksFileExists,
    otherPreToolUseCount,
    hookScriptPath,
    hookScriptExists: Boolean(hookScriptStat && isRegularUserFile(hookScriptStat)),
    configPath,
    auditLogPath,
    backupCount: matchingSnapshots.length,
    latestBackupId: latestBackup?.snapshotId ?? null,
    warnings,
  };
}

/**
 * 显式稀疏安装或更新 AntigravityBox `PreToolUse` 安全网 Hook 至 `~/.gemini/config/hooks.json`：
 * - 完整保留 `hooks.json` 中全部用户自定义钩子与未知字段；
 * - 写前经重解析点链校验并落盘可撤回 SHA-256 备份，再经 `atomicText` 写入。
 */
export async function installSafetyNetHook(
  options: InstallSafetyNetHookOptions = {},
): Promise<InstallSafetyNetHookResult> {
  const loc = resolveSafetyHooksLocation(options);
  const stateDirPath = resolveStateDir(options);
  const existingCfg = await loadLocalSafetyConfig(stateDirPath).catch(() => ({
    ...DEFAULT_SAFETY_NET_CONFIG,
    allowRuleIds: [],
  }));
  const profile = normalizeSafetyNetProfile(options.profile ?? existingCfg.profile);
  const configPath = resolveSafetyNetConfigPath({ stateDir: stateDirPath });
  const auditLogPath = resolveSafetyAuditLogPath({ stateDir: stateDirPath, env: options.env });
  const command = buildSafetyNetHookCommand({
    hookScriptPath: options.hookScriptPath,
    configPath,
    auditLogPath,
    nodePath: options.nodePath,
    profile,
  });

  const verified = await ensureSafeParentDirectoryChain(
    loc.rootDir,
    loc.fullPath,
    options.checkFileOwner,
  );

  const existingStat = await lstat(verified.realTarget).catch(() => null);
  let originalRaw: string | null = null;
  let rootObj: Record<string, unknown> = {};
  let indent: string | number = 2;
  let eol = '\n';

  if (existingStat) {
    if (!isRegularUserFile(existingStat)) {
      throw new Error('目标 hooks.json 不是常规文件，已拒绝写入');
    }
    originalRaw = await readFile(verified.realTarget, 'utf8');
    const parsed = parseJsonWithLocation(originalRaw);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      throw new Error('现有 hooks.json 存在 JSON 语法或结构错误，请先修复后再安装安全网 Hook');
    }
    rootObj = parsed.value as Record<string, unknown>;
    indent = detectJsonIndent(originalRaw);
    eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
  }

  const container = locatePreToolUseContainer(rootObj);
  const hadManaged = container.list.some(isManagedSafetyHookEntry);
  const preservedOthers = container.list.filter((entry) => !isManagedSafetyHookEntry(entry));
  const managedEntry = createManagedPreToolUseEntry({ profile, command });
  const nextList = [...preservedOthers, managedEntry];
  const nextRoot = applyPreToolUseListSparsely(rootObj, container.mode, nextList);
  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;

  const backup = await writeReversibleBackup({
    stateDir: stateDirPath,
    action: hadManaged ? 'update' : 'install',
    targetPath: verified.realTarget,
    displayPath: loc.displayPath,
    originalRaw,
  });

  // 同步落盘启用后的本地安全网配置文件
  await saveLocalSafetyConfig(stateDirPath, {
    ...existingCfg,
    enabled: true,
    profile,
    allowRuleIds: options.allowRuleIds ? [...options.allowRuleIds] : existingCfg.allowRuleIds,
  });

  // 写入前二次校验重解析点链，收窄 TOCTOU 窗口
  await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verified.realTarget, serialized);

  return {
    installed: true,
    updated: hadManaged,
    status: hadManaged ? 'updated' : 'installed',
    profile,
    command,
    hooksPath: verified.realTarget,
    displayPath: loc.displayPath,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
    existedBefore: originalRaw !== null,
    message: hadManaged
      ? `已更新 PreToolUse 安全网 Hook 策略为 ${profile}`
      : `已安全安装 AntigravityBox PreToolUse 安全网 Hook（策略：${profile}）`,
  };
}

/**
 * 切换安全网策略档位（`strict` / `balanced` / `audit_only`）：
 * - 始终更新本地 `safety-net-config.json`；
 * - 若宿主 `hooks.json` 已安装托管条目，同步稀疏更新该条目；若未安装，绝不主动写入 `hooks.json`。
 */
export async function updateSafetyNetProfile(
  options: UpdateSafetyNetProfileOptions,
): Promise<UpdateSafetyNetProfileResult> {
  const profile = normalizeSafetyNetProfile(options.profile);
  const stateDirPath = resolveStateDir(options);
  const existingCfg = await loadLocalSafetyConfig(stateDirPath).catch(() => ({
    ...DEFAULT_SAFETY_NET_CONFIG,
    allowRuleIds: [],
  }));
  const status = await getSafetyNetStatus(options);

  if (status.installed) {
    const res = await installSafetyNetHook({
      ...options,
      profile,
      allowRuleIds: options.allowRuleIds ?? existingCfg.allowRuleIds,
    });
    return {
      updated: true,
      profile,
      hooksSynced: true,
      snapshotId: res.snapshotId,
      displayPath: res.displayPath,
      message: `已将安全网策略切换为 ${profile} 并同步至 hooks.json`,
    };
  }

  await saveLocalSafetyConfig(stateDirPath, {
    ...existingCfg,
    enabled: false,
    profile,
    allowRuleIds: options.allowRuleIds ? [...options.allowRuleIds] : existingCfg.allowRuleIds,
  });

  return {
    updated: true,
    profile,
    hooksSynced: false,
    snapshotId: null,
    displayPath: status.displayPath,
    message: `已保存默认安全网策略为 ${profile}（Hook 当前未安装，未改动宿主 hooks.json）`,
  };
}

/**
 * 稀疏卸载 AntigravityBox 托管的 `PreToolUse` 安全网条目：
 * - 仅移除带 `antigravity-box` 托管标记的条目，绝不删改用户其他钩子与未知字段；
 * - 同时将本地 `safety-net-config.json` 置为 `enabled: false`。
 */
export async function uninstallSafetyNetHook(
  options: UninstallSafetyNetHookOptions = {},
): Promise<UninstallSafetyNetHookResult> {
  const loc = resolveSafetyHooksLocation(options);
  const stateDirPath = resolveStateDir(options);
  const existingCfg = await loadLocalSafetyConfig(stateDirPath).catch(() => ({
    ...DEFAULT_SAFETY_NET_CONFIG,
    allowRuleIds: [],
  }));

  await saveLocalSafetyConfig(stateDirPath, {
    ...existingCfg,
    enabled: false,
  });

  const existingStat = await lstat(loc.fullPath).catch(() => null);
  if (!existingStat) {
    return {
      uninstalled: false,
      existed: false,
      status: 'not_installed',
      hooksPath: loc.fullPath,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
      preservedOtherHooks: 0,
      message: '未找到 hooks.json，安全网已处于关闭状态',
    };
  }

  const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  const originalRaw = await readFile(verified.realTarget, 'utf8');
  const parsed = parseJsonWithLocation(originalRaw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    throw new Error('现有 hooks.json 存在 JSON 语法或结构错误，无法自动卸载');
  }
  const rootObj = parsed.value as Record<string, unknown>;
  const container = locatePreToolUseContainer(rootObj);
  const hadManaged = container.list.some(isManagedSafetyHookEntry);
  const preservedOthers = container.list.filter((entry) => !isManagedSafetyHookEntry(entry));

  if (!hadManaged) {
    return {
      uninstalled: false,
      existed: true,
      status: 'not_installed',
      hooksPath: verified.realTarget,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
      preservedOtherHooks: preservedOthers.length,
      message: 'hooks.json 中未发现 AntigravityBox 托管条目，已保留用户全部配置',
    };
  }

  const nextRoot = applyPreToolUseListSparsely(rootObj, container.mode, preservedOthers);
  const indent = detectJsonIndent(originalRaw);
  const eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;

  const backup = await writeReversibleBackup({
    stateDir: stateDirPath,
    action: 'uninstall',
    targetPath: verified.realTarget,
    displayPath: loc.displayPath,
    originalRaw,
  });

  await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verified.realTarget, serialized);

  return {
    uninstalled: true,
    existed: true,
    status: 'uninstalled',
    hooksPath: verified.realTarget,
    displayPath: loc.displayPath,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
    preservedOtherHooks: preservedOthers.length,
    message: '已安全移除 AntigravityBox 托管的 PreToolUse 安全网条目，其余用户钩子已完整保留',
  };
}

/**
 * 从最近一次（或指定 `snapshotId`）备份快照撤回 `hooks.json` 改动。
 * 回滚前同样强制执行重解析点链与 SHA-256 校验。
 */
export async function rollbackSafetyNetHooksBackup(
  options: RollbackSafetyNetHooksOptions = {},
): Promise<RollbackSafetyNetHooksResult> {
  const loc = resolveSafetyHooksLocation(options);
  const stateDirPath = resolveStateDir(options);
  const history = await loadBackupHistory(stateDirPath);
  const canonicalFullPath = await resolveCanonicalPath(loc.fullPath);
  const matching = [];
  for (const s of history.snapshots) {
    if (
      pathsEqual(resolve(s.targetPath), resolve(loc.fullPath))
      || pathsEqual(resolve(s.targetPath), canonicalFullPath)
      || (await pathsEqualCanonical(s.targetPath, canonicalFullPath))
    ) {
      matching.push(s);
    }
  }
  const targetRecord = options.snapshotId
    ? matching.find((s) => s.snapshotId === options.snapshotId)
    : matching[matching.length - 1];

  if (!targetRecord) {
    return {
      restored: false,
      snapshotId: null,
      hooksPath: loc.fullPath,
      displayPath: loc.displayPath,
      removedCreatedFile: false,
      message: '未找到可撤回的 hooks.json 备份快照',
    };
  }

  if (!(await pathsEqualCanonical(targetRecord.targetPath, canonicalFullPath))) {
    throw new Error('备份快照目标路径与当前 hooks.json 不一致，已拒绝回滚');
  }

  const existingCfg = await loadLocalSafetyConfig(stateDirPath).catch(() => ({
    ...DEFAULT_SAFETY_NET_CONFIG,
    allowRuleIds: [],
  }));

  if (!targetRecord.existedBefore) {
    const curStat = await lstat(loc.fullPath).catch(() => null);
    if (!curStat) {
      await saveLocalSafetyConfig(stateDirPath, { ...existingCfg, enabled: false });
      return {
        restored: true,
        snapshotId: targetRecord.snapshotId,
        hooksPath: loc.fullPath,
        displayPath: loc.displayPath,
        removedCreatedFile: false,
        message: '目标 hooks.json 已不存在，回滚完成',
      };
    }
    const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
      requireRegularFile: true,
      checkFileOwner: options.checkFileOwner,
    });
    await unlink(verified.realTarget);
    await saveLocalSafetyConfig(stateDirPath, { ...existingCfg, enabled: false });
    return {
      restored: true,
      snapshotId: targetRecord.snapshotId,
      hooksPath: verified.realTarget,
      displayPath: loc.displayPath,
      removedCreatedFile: true,
      message: '已移除安装时新建的 hooks.json 并完成回滚',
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

  const verified = await ensureSafeParentDirectoryChain(
    loc.rootDir,
    loc.fullPath,
    options.checkFileOwner,
  );
  await atomicText(verified.realTarget, originalRaw);

  // 根据恢复后的 hooks.json 同步本地配置开关状态
  const restoredStatus = await getSafetyNetStatus(options);
  await saveLocalSafetyConfig(stateDirPath, {
    ...existingCfg,
    enabled: restoredStatus.installed,
    profile: restoredStatus.profile,
  });

  return {
    restored: true,
    snapshotId: targetRecord.snapshotId,
    hooksPath: verified.realTarget,
    displayPath: loc.displayPath,
    removedCreatedFile: false,
    message: '已从备份快照完整恢复原 hooks.json',
  };
}
