/**
 * AntigravityBox — P0-3 `agy` CLI 状态栏安全稀疏安装、状态探测与一键卸载器。
 *
 * 目标配置：`~/.gemini/antigravity-cli/settings.json`（支持自定义路径便于隔离测试）。
 *
 * 安全基线：
 * 1. 写入前强制经过 `windows/paths.ts#assertNoReparsePointChain` 校验符号链接与 NTFS 重解析点；
 * 2. 写前在 `stateDir/agy-statusline-backups/` 落盘可撤回备份快照，再走 `atomicText` 原子替换；
 * 3. 严格保留 `settings.json` 中的全部未知键、缩进与换行风格；
 * 4. 通过 `managedBy: "antigravity-box"` 与托管命令签名精准识别归属，安装/卸载绝不误删用户自定义 `statusLine`。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import { parseJsonWithLocation } from './customizations.js';
import { isPathUnder, isWindows, pathsEqual } from './platform/index.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  defaultGeminiDir,
  isRegularUserFile,
  pathsEqualCanonical,
  stateDir as platformStateDir,
  type ReparsePointChecker,
} from '../windows/paths.js';
import {
  readStatuslineSnapshot,
  resolveStatuslineSnapshotPath,
  type StatuslineSnapshot,
  type StatuslineSnapshotReadStatus,
} from './statusline-snapshot.js';
import {
  DEFAULT_STATUSLINE_THEME,
  STATUSLINE_THEMES,
  normalizeStatuslineTheme,
  renderCliStatusline,
  stripAnsi,
  type StatuslineTheme,
} from './cli-statusline.js';

export const STATUSLINE_MANAGED_BY = 'antigravity-box' as const;
export const MAX_STATUSLINE_BACKUP_SNAPSHOTS = 20;
const STATUSLINE_BACKUP_DIRNAME = 'agy-statusline-backups';
const MANAGED_CLI_SCRIPT_RE = /(?:^|[\s"'\\/])cli-statusline\.js(?:["'\s]|$)/i;

export interface StatuslineSettingsLocation {
  rootDir: string;
  fullPath: string;
  displayPath: string;
}

export interface StatuslineCommonOptions {
  geminiDir?: string;
  settingsPath?: string;
  trustedRoot?: string;
  stateDir?: string;
  snapshotPath?: string;
  cliScriptPath?: string;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  checkFileOwner?: ReparsePointChecker;
}

export interface CliStatuslineStatus {
  installed: boolean;
  managedByAntigravityBox: boolean;
  hasCustomStatusline: boolean;
  theme: StatuslineTheme | null;
  command: string | null;
  settingsPath: string;
  displayPath: string;
  settingsExists: boolean;
  snapshotPath: string;
  snapshotStatus: StatuslineSnapshotReadStatus;
  snapshotUpdatedAtMs: number | null;
  snapshotAgeMs: number | null;
  cliScriptPath: string;
  cliScriptExists: boolean;
  backupCount: number;
  latestBackupId: string | null;
  warnings: string[];
}

export interface InstallCliStatuslineOptions extends StatuslineCommonOptions {
  theme?: StatuslineTheme | string;
  /** 默认 false：若检测到用户已配置非 AntigravityBox 托管的自定义 statusLine，拒绝覆盖。 */
  overwriteCustom?: boolean;
}

export interface InstallCliStatuslineResult {
  installed: boolean;
  updated: boolean;
  status: 'installed' | 'updated' | 'conflict_custom_exists';
  theme: StatuslineTheme;
  command: string;
  settingsPath: string;
  displayPath: string;
  snapshotId: string | null;
  backupPath: string | null;
  existedBefore: boolean;
  message: string;
}

export interface UninstallCliStatuslineOptions extends StatuslineCommonOptions {}

export interface UninstallCliStatuslineResult {
  uninstalled: boolean;
  existed: boolean;
  status: 'uninstalled' | 'not_installed' | 'skipped_custom_statusline';
  settingsPath: string;
  displayPath: string;
  snapshotId: string | null;
  backupPath: string | null;
  message: string;
}

export interface RollbackCliStatuslineOptions extends StatuslineCommonOptions {
  snapshotId?: string;
}

export interface RollbackCliStatuslineResult {
  restored: boolean;
  snapshotId: string | null;
  settingsPath: string;
  displayPath: string;
  removedCreatedFile: boolean;
  message: string;
}

export interface PreviewCliStatuslineOptions {
  theme?: StatuslineTheme | string;
  noColor?: boolean;
  snapshot?: StatuslineSnapshot | null;
  snapshotPath?: string;
  stateDir?: string;
  gitBranch?: string | null;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PreviewCliStatuslineResult {
  theme: StatuslineTheme;
  ansi: string;
  plain: string;
  snapshotStatus: StatuslineSnapshotReadStatus;
  stale: boolean;
  usingSampleData: boolean;
  themes: Record<StatuslineTheme, { ansi: string; plain: string }>;
}

interface StatuslineBackupRecord {
  snapshotId: string;
  action: 'install' | 'uninstall';
  targetPath: string;
  displayPath: string;
  existedBefore: boolean;
  originalSha256: string | null;
  snapshotFileName: string | null;
  createdAt: string;
}

interface StatuslineBackupHistory {
  schema: 1;
  snapshots: StatuslineBackupRecord[];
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

/** 解析默认编译后的 `dist/core/cli-statusline.js` 绝对路径。 */
export function resolveDefaultCliStatuslineScriptPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), 'cli-statusline.js');
}

/**
 * 解析 `~/.gemini/antigravity-cli/settings.json` 及其受信任根目录。
 * 当调用方仅传入自定义 `settingsPath` 时，将其祖先目录设为 `rootDir` 以确保重解析点链覆盖父目录。
 */
export function resolveAgyStatuslineSettingsLocation(
  options: Pick<StatuslineCommonOptions, 'geminiDir' | 'settingsPath' | 'trustedRoot'> = {},
): StatuslineSettingsLocation {
  const defaultRoot = resolve(options.geminiDir ?? defaultGeminiDir());
  if (options.settingsPath && options.settingsPath.trim()) {
    const fullPath = resolve(options.settingsPath.trim());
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
      rootDir = basename(parent).toLowerCase() === 'antigravity-cli' && grandParent !== parent
        ? grandParent
        : parent;
    }
    const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
    const displayPath = rel && !rel.startsWith('..')
      ? `~/.gemini/${rel}`
      : '~/.gemini/antigravity-cli/settings.json';
    return { rootDir, fullPath, displayPath };
  }

  const rootDir = options.trustedRoot?.trim() ? resolve(options.trustedRoot.trim()) : defaultRoot;
  return {
    rootDir,
    fullPath: join(rootDir, 'antigravity-cli', 'settings.json'),
    displayPath: '~/.gemini/antigravity-cli/settings.json',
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

/** 构造用于 `settings.json#statusLine.command` 的安全命令字符串。 */
export function buildCliStatuslineCommand(options: {
  cliScriptPath?: string;
  nodePath?: string;
  theme?: StatuslineTheme | string;
} = {}): string {
  const theme = normalizeStatuslineTheme(options.theme);
  const scriptPath = assertSafeCommandToken(
    resolve(options.cliScriptPath ?? resolveDefaultCliStatuslineScriptPath()),
    'CLI 状态栏脚本路径',
  );
  const rawNode = options.nodePath?.trim();
  const nodeBin = rawNode
    ? assertSafeCommandToken(rawNode, 'Node 可执行路径')
    : 'node';
  const quotedNode = /\s/.test(nodeBin) ? `"${nodeBin}"` : nodeBin;
  return `${quotedNode} "${scriptPath}" --theme=${theme}`;
}

/** 判断 `settings.json` 中的 `statusLine` 配置是否由 AntigravityBox 托管。 */
export function isManagedStatuslineEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const obj = entry as Record<string, unknown>;
  if (obj.managedBy === STATUSLINE_MANAGED_BY) {
    return true;
  }
  if (typeof obj.command === 'string' && MANAGED_CLI_SCRIPT_RE.test(obj.command)) {
    return true;
  }
  return false;
}

function extractThemeFromStatuslineEntry(entry: unknown): StatuslineTheme | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const obj = entry as Record<string, unknown>;
  if (typeof obj.theme === 'string') {
    return normalizeStatuslineTheme(obj.theme);
  }
  if (typeof obj.command === 'string') {
    const match = obj.command.match(/--theme(?:=|\s+)([a-z]+)/i);
    if (match?.[1]) {
      return normalizeStatuslineTheme(match[1]);
    }
  }
  return DEFAULT_STATUSLINE_THEME;
}

function resolveStateDir(options: Pick<StatuslineCommonOptions, 'stateDir'>): string {
  return resolve(options.stateDir?.trim() || platformStateDir());
}

async function loadBackupHistory(stateDir: string): Promise<StatuslineBackupHistory> {
  const indexPath = join(resolve(stateDir), STATUSLINE_BACKUP_DIRNAME, 'history.json');
  const existing = await readOptionalJson<StatuslineBackupHistory>(
    indexPath,
    'agy-statusline-backup-history.json',
  );
  if (existing && existing.schema === 1 && Array.isArray(existing.snapshots)) {
    return existing;
  }
  return { schema: 1, snapshots: [] };
}

async function writeReversibleBackup(params: {
  stateDir: string;
  action: 'install' | 'uninstall';
  targetPath: string;
  displayPath: string;
  originalRaw: string | null;
}): Promise<{ snapshotId: string; backupPath: string | null }> {
  const backupDir = join(resolve(params.stateDir), STATUSLINE_BACKUP_DIRNAME);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(backupDir).catch(() => {});
  }

  const snapshotId = `agy-statusline-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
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
    targetPath: params.targetPath,
    displayPath: params.displayPath,
    existedBefore: params.originalRaw !== null,
    originalSha256: params.originalRaw !== null ? sha256Hex(params.originalRaw) : null,
    snapshotFileName,
    createdAt: new Date().toISOString(),
  });
  if (history.snapshots.length > MAX_STATUSLINE_BACKUP_SNAPSHOTS) {
    history.snapshots = history.snapshots.slice(
      history.snapshots.length - MAX_STATUSLINE_BACKUP_SNAPSHOTS,
    );
  }
  await atomicJson(join(backupDir, 'history.json'), history);
  return { snapshotId, backupPath };
}

/**
 * 在确保父目录存在前逐层校验祖先节点无符号链接或 NTFS 重解析点，
 * 避免 `mkdir(..., { recursive: true })` 穿过重解析点创建目录。
 */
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
 * 探测 `agy` CLI 状态栏当前安装状态、快照新鲜度与备份历史（供 IPC 与设置页读取）。
 */
export async function getStatuslineStatus(
  options: StatuslineCommonOptions = {},
): Promise<CliStatuslineStatus> {
  const loc = resolveAgyStatuslineSettingsLocation(options);
  const cliScriptPath = resolve(options.cliScriptPath ?? resolveDefaultCliStatuslineScriptPath());
  const snapshotPath = resolveStatuslineSnapshotPath({
    snapshotPath: options.snapshotPath,
    stateDir: options.stateDir,
    env: options.env,
  });
  const warnings: string[] = [];

  const [snapRead, cliScriptStat, history] = await Promise.all([
    readStatuslineSnapshot({
      snapshotPath: options.snapshotPath,
      stateDir: options.stateDir,
      env: options.env,
    }),
    lstat(cliScriptPath).catch(() => null),
    loadBackupHistory(resolveStateDir(options)).catch(() => ({ schema: 1 as const, snapshots: [] })),
  ]);

  let installed = false;
  let managedByAntigravityBox = false;
  let hasCustomStatusline = false;
  let theme: StatuslineTheme | null = null;
  let command: string | null = null;
  let settingsExists = false;

  const st = await lstat(loc.fullPath).catch(() => null);
  if (st) {
    settingsExists = true;
    try {
      const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
        requireRegularFile: true,
        checkFileOwner: options.checkFileOwner,
      });
      const raw = await readFile(verified.realTarget, 'utf8');
      const parsed = parseJsonWithLocation(raw);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        warnings.push('settings.json 存在 JSON 语法或根结构异常');
      } else {
        const rootObj = parsed.value as Record<string, unknown>;
        if ('statusLine' in rootObj && rootObj.statusLine !== undefined && rootObj.statusLine !== null) {
          const entry = rootObj.statusLine;
          if (isManagedStatuslineEntry(entry)) {
            installed = true;
            managedByAntigravityBox = true;
            theme = extractThemeFromStatuslineEntry(entry);
            command = typeof (entry as Record<string, unknown>).command === 'string'
              ? String((entry as Record<string, unknown>).command)
              : null;
          } else {
            hasCustomStatusline = true;
            command = typeof entry === 'string'
              ? entry
              : typeof (entry as Record<string, unknown>)?.command === 'string'
                ? String((entry as Record<string, unknown>).command)
                : null;
          }
        }
      }
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  const latestBackup = history.snapshots.length > 0
    ? history.snapshots[history.snapshots.length - 1]
    : null;

  return {
    installed,
    managedByAntigravityBox,
    hasCustomStatusline,
    theme,
    command,
    settingsPath: loc.fullPath,
    displayPath: loc.displayPath,
    settingsExists,
    snapshotPath,
    snapshotStatus: snapRead.status,
    snapshotUpdatedAtMs: snapRead.snapshot?.updatedAtMs ?? null,
    snapshotAgeMs: snapRead.ageMs,
    cliScriptPath,
    cliScriptExists: Boolean(cliScriptStat && isRegularUserFile(cliScriptStat)),
    backupCount: history.snapshots.length,
    latestBackupId: latestBackup?.snapshotId ?? null,
    warnings,
  };
}

/**
 * 安全稀疏安装或更新 `agy` CLI `statusLine` 配置至 `settings.json`：
 * - 完整保留所有未知字段与原缩进/换行；
 * - 写入前校验重解析点链并落盘可撤回备份；
 * - 若发现用户自定义的非托管 `statusLine` 且未传 `overwriteCustom: true`，安全中止不覆盖。
 */
export async function installCliStatusline(
  options: InstallCliStatuslineOptions = {},
): Promise<InstallCliStatuslineResult> {
  const theme = normalizeStatuslineTheme(options.theme);
  const command = buildCliStatuslineCommand({
    cliScriptPath: options.cliScriptPath,
    nodePath: options.nodePath,
    theme,
  });
  const loc = resolveAgyStatuslineSettingsLocation(options);
  const stateDirPath = resolveStateDir(options);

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
      throw new Error('目标 settings.json 不是常规文件，已拒绝写入');
    }
    originalRaw = await readFile(verified.realTarget, 'utf8');
    const parsed = parseJsonWithLocation(originalRaw);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      throw new Error('现有 settings.json 存在 JSON 语法或结构错误，请先修复后再安装状态栏');
    }
    rootObj = parsed.value as Record<string, unknown>;
    indent = detectJsonIndent(originalRaw);
    eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
  }

  const existingStatusLine = rootObj.statusLine;
  const hasExisting = existingStatusLine !== undefined && existingStatusLine !== null;
  const wasManaged = hasExisting && isManagedStatuslineEntry(existingStatusLine);

  if (hasExisting && !wasManaged && options.overwriteCustom !== true) {
    return {
      installed: false,
      updated: false,
      status: 'conflict_custom_exists',
      theme,
      command,
      settingsPath: verified.realTarget,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
      existedBefore: originalRaw !== null,
      message: '检测到用户自定义 statusLine 配置，未覆盖（如需替换请开启覆盖选项，原配置将自动备份）',
    };
  }

  const nextRoot: Record<string, unknown> = {
    ...rootObj,
    statusLine: {
      type: 'command',
      command,
      managedBy: STATUSLINE_MANAGED_BY,
      theme,
    },
  };

  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;

  const backup = await writeReversibleBackup({
    stateDir: stateDirPath,
    action: 'install',
    targetPath: verified.realTarget,
    displayPath: loc.displayPath,
    originalRaw,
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
    updated: wasManaged,
    status: wasManaged ? 'updated' : 'installed',
    theme,
    command,
    settingsPath: verified.realTarget,
    displayPath: loc.displayPath,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
    existedBefore: originalRaw !== null,
    message: wasManaged
      ? `已更新 agy CLI 状态栏主题为 ${theme}`
      : `已安全安装 AntigravityBox agy CLI 状态栏（主题：${theme}）`,
  };
}

/**
 * 安全稀疏卸载 `agy` CLI `statusLine` 配置：
 * - 仅当 `statusLine` 由 AntigravityBox 托管时才移除该键；
 * - 绝不误删用户自定义的其他 `statusLine` 配置，且完整保留 `settings.json` 所有其他字段。
 */
export async function uninstallCliStatusline(
  options: UninstallCliStatuslineOptions = {},
): Promise<UninstallCliStatuslineResult> {
  const loc = resolveAgyStatuslineSettingsLocation(options);
  const stateDirPath = resolveStateDir(options);

  const existingStat = await lstat(loc.fullPath).catch(() => null);
  if (!existingStat) {
    return {
      uninstalled: false,
      existed: false,
      status: 'not_installed',
      settingsPath: loc.fullPath,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
      message: '未找到 settings.json，无需卸载',
    };
  }

  const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  const originalRaw = await readFile(verified.realTarget, 'utf8');
  const parsed = parseJsonWithLocation(originalRaw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    throw new Error('现有 settings.json 存在 JSON 语法或结构错误，无法自动卸载');
  }
  const rootObj = parsed.value as Record<string, unknown>;

  if (!('statusLine' in rootObj) || rootObj.statusLine === undefined || rootObj.statusLine === null) {
    return {
      uninstalled: false,
      existed: true,
      status: 'not_installed',
      settingsPath: verified.realTarget,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
      message: 'settings.json 中未配置 statusLine，无需卸载',
    };
  }

  if (!isManagedStatuslineEntry(rootObj.statusLine)) {
    return {
      uninstalled: false,
      existed: true,
      status: 'skipped_custom_statusline',
      settingsPath: verified.realTarget,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
      message: '当前 statusLine 为用户自定义配置（非 AntigravityBox 托管），已安全保留未删除',
    };
  }

  const nextRoot: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rootObj)) {
    if (k === 'statusLine') continue;
    nextRoot[k] = v;
  }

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
    settingsPath: verified.realTarget,
    displayPath: loc.displayPath,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
    message: '已安全移除 AntigravityBox 托管的 agy CLI 状态栏配置',
  };
}

/**
 * 从最近一次（或指定 `snapshotId`）备份快照撤回 `settings.json` 改动。
 * 回滚前同样执行重解析点链校验。
 */
export async function rollbackCliStatuslineBackup(
  options: RollbackCliStatuslineOptions = {},
): Promise<RollbackCliStatuslineResult> {
  const loc = resolveAgyStatuslineSettingsLocation(options);
  const stateDirPath = resolveStateDir(options);
  const history = await loadBackupHistory(stateDirPath);
  const targetRecord = options.snapshotId
    ? history.snapshots.find((s) => s.snapshotId === options.snapshotId)
    : history.snapshots[history.snapshots.length - 1];

  if (!targetRecord) {
    return {
      restored: false,
      snapshotId: null,
      settingsPath: loc.fullPath,
      displayPath: loc.displayPath,
      removedCreatedFile: false,
      message: '未找到可撤回的状态栏安装备份快照',
    };
  }

  if (!(await pathsEqualCanonical(targetRecord.targetPath, loc.fullPath))) {
    throw new Error('备份快照目标路径与当前 settings.json 不一致，已拒绝回滚');
  }

  if (!targetRecord.existedBefore) {
    const curStat = await lstat(loc.fullPath).catch(() => null);
    if (!curStat) {
      return {
        restored: true,
        snapshotId: targetRecord.snapshotId,
        settingsPath: loc.fullPath,
        displayPath: loc.displayPath,
        removedCreatedFile: false,
        message: '目标 settings.json 已不存在，回滚完成',
      };
    }
    const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
      requireRegularFile: true,
      checkFileOwner: options.checkFileOwner,
    });
    await unlink(verified.realTarget);
    return {
      restored: true,
      snapshotId: targetRecord.snapshotId,
      settingsPath: verified.realTarget,
      displayPath: loc.displayPath,
      removedCreatedFile: true,
      message: '已移除安装时新建的 settings.json 并完成回滚',
    };
  }

  if (!targetRecord.snapshotFileName) {
    throw new Error('备份快照缺少原始文件内容，无法回滚');
  }
  const backupFilePath = join(
    stateDirPath,
    STATUSLINE_BACKUP_DIRNAME,
    targetRecord.snapshotFileName,
  );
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

  return {
    restored: true,
    snapshotId: targetRecord.snapshotId,
    settingsPath: verified.realTarget,
    displayPath: loc.displayPath,
    removedCreatedFile: false,
    message: '已从备份快照完整恢复原 settings.json',
  };
}

/**
 * 渲染状态栏预览（支持全部 4 套主题与纯文本输出，供设置页 IPC 直接调用）。
 * 若本地尚无真实快照，自动使用脱敏示例指标供预览。
 */
export async function previewCliStatusline(
  options: PreviewCliStatuslineOptions = {},
): Promise<PreviewCliStatuslineResult> {
  const nowMs = options.nowMs ?? Date.now();
  const theme = normalizeStatuslineTheme(options.theme);

  let snapshot: StatuslineSnapshot | null = options.snapshot ?? null;
  let snapshotStatus: StatuslineSnapshotReadStatus = snapshot ? 'fresh' : 'missing';
  let stale = false;
  let ageMs: number | null = snapshot ? Math.max(0, nowMs - snapshot.updatedAtMs) : null;
  let usingSampleData = false;

  if (!snapshot) {
    const readRes = await readStatuslineSnapshot({
      snapshotPath: options.snapshotPath,
      stateDir: options.stateDir,
      env: options.env,
      nowMs,
    });
    snapshot = readRes.snapshot;
    snapshotStatus = readRes.status;
    stale = readRes.stale;
    ageMs = readRes.ageMs;
  }

  const effectiveSnapshot: StatuslineSnapshot = snapshot ?? (() => {
    usingSampleData = true;
    return {
      version: 1,
      updatedAtMs: nowMs,
      quota5hPct: 82,
      quota7dPct: 64,
      resetAtMs: nowMs + 2 * 3600 * 1000,
      contextPct: 38,
      cacheTtlSec: 210,
      todayCostUsd: 1.45,
      modelShort: 'sonnet-4.5',
      activeWarnings: [],
    };
  })();

  const effectiveStatus: StatuslineSnapshotReadStatus = usingSampleData ? 'fresh' : snapshotStatus;
  const gitBranch = options.gitBranch ?? 'main';
  const themes = {} as Record<StatuslineTheme, { ansi: string; plain: string }>;

  for (const t of STATUSLINE_THEMES) {
    const ansi = renderCliStatusline({
      snapshot: effectiveSnapshot,
      snapshotStatus: effectiveStatus,
      stale: usingSampleData ? false : stale,
      ageMs: usingSampleData ? 0 : ageMs,
      gitBranch,
      theme: t,
      noColor: options.noColor,
      env: options.env ?? {},
      nowMs,
    });
    themes[t] = { ansi, plain: stripAnsi(ansi) };
  }

  return {
    theme,
    ansi: themes[theme].ansi,
    plain: themes[theme].plain,
    snapshotStatus,
    stale,
    usingSampleData,
    themes,
  };
}
