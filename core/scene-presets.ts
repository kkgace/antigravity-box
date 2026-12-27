/**
 * AntigravityBox — P1-2 开发场景预设管理、切换前差异预览、原子稀疏切换与一键回滚模块。
 *
 * 状态文件：`scene-presets.json`（存于 `stateDir`，无敏感凭据，供 Wave 4 纳入备份清单）。
 *
 * 安全基线：
 * 1. 所有写入 `~/.gemini/config/plugins.json` 与 `~/.gemini/config/mcp_config.json` 严格经过
 *    `windows/paths.ts#assertNoReparsePointChain` 重解析点/符号链接链校验；
 * 2. 写前在 `<stateDir>/scene-preset-backups/` 落盘带 SHA-256 校验的多文件可撤回快照，
 *    再通过 `atomicText` 原子替换；
 * 3. 稀疏写回仅修改插件启用态与目标 MCP 服务的 `disabled` 布尔字段，100% 保留所有未知 JSON 字段、缩进与换行符。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import { parseJsonWithLocation } from './customizations.js';
import { isWindows, pathsEqual } from './platform/index.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  defaultGeminiDir,
  isRegularUserFile,
  pathsEqualCanonical,
  stateDir as platformStateDir,
  type ReparsePointChecker,
} from '../windows/paths.js';

export const SCENE_PRESETS_FILENAME = 'scene-presets.json' as const;
const SCENE_PRESETS_BACKUP_DIRNAME = 'scene-preset-backups' as const;
export const MAX_SCENE_PRESETS = 50;
export const MAX_SCENE_PRESET_ROLLBACKS = 20;

const PRESET_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export interface ScenePreset {
  id: string;
  name: string;
  description: string;
  builtin?: boolean;
  /** 该场景下期望启用的插件目录/名称集合（已安装列表中未在此集合的插件将被设为禁用）。 */
  enabledPlugins: string[];
  /** 该场景下期望禁用的 MCP 服务名称集合（配置中未在此集合的 MCP 服务将被设为启用）。 */
  disabledMcpServers: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ScenePresetsStoreFile {
  schema: 1;
  activePresetId: string | null;
  lastAppliedAt: string | null;
  presets: ScenePreset[];
}

export interface ScenePresetPluginDiff {
  pluginName: string;
  fromEnabled: boolean;
  toEnabled: boolean;
  changed: boolean;
}

export interface ScenePresetMcpDiff {
  configDisplayPath: string;
  serverName: string;
  fromDisabled: boolean;
  toDisabled: boolean;
  changed: boolean;
}

export interface ScenePresetDiffPreview {
  preset: ScenePreset;
  pluginChanges: ScenePresetPluginDiff[];
  mcpChanges: ScenePresetMcpDiff[];
  changedPluginCount: number;
  changedMcpCount: number;
  totalChanges: number;
  affectedFiles: Array<{
    kind: 'plugins' | 'mcp';
    displayPath: string;
    exists: boolean;
    willCreate: boolean;
    willModify: boolean;
  }>;
  warnings: string[];
}

export interface ScenePresetRollbackSummary {
  available: boolean;
  count: number;
  latest: {
    snapshotId: string;
    presetId: string;
    presetName: string;
    createdAt: string;
    fileCount: number;
  } | null;
}

export interface ScenePresetApplyResult {
  applied: true;
  snapshotId: string | null;
  presetId: string;
  presetName: string;
  changedPluginCount: number;
  changedMcpCount: number;
  totalChanges: number;
  modifiedFiles: string[];
}

export interface ScenePresetRollbackResult {
  rolledBack: true;
  snapshotId: string;
  presetId: string;
  presetName: string;
  restoredFiles: string[];
  removedCreatedFiles: string[];
  activePresetId: string | null;
}

export interface ScenePresetsCommonOptions {
  stateDir?: string;
  geminiDir?: string;
  pluginsDir?: string;
  pluginsConfigPath?: string;
  mcpConfigPath?: string;
  checkFileOwner?: ReparsePointChecker;
}

interface SnapshotFileEntry {
  kind: 'plugins' | 'mcp';
  rootDir: string;
  targetPath: string;
  displayPath: string;
  existedBefore: boolean;
  originalSha256: string | null;
  snapshotFileName: string | null;
}

interface ScenePresetRollbackRecord {
  snapshotId: string;
  presetId: string;
  presetName: string;
  previousActivePresetId: string | null;
  createdAt: string;
  files: SnapshotFileEntry[];
  rolledBackAt: string | null;
}

interface ScenePresetRollbackHistory {
  schema: 1;
  snapshots: ScenePresetRollbackRecord[];
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function detectJsonIndent(rawText: string): string | number {
  const match = rawText.match(/\r?\n([ \t]+)"/);
  if (!match?.[1]) return 2;
  if (match[1].startsWith('\t')) return '\t';
  const spaces = match[1].length;
  return spaces >= 1 && spaces <= 8 ? spaces : 2;
}

function resolveStateDir(options: Pick<ScenePresetsCommonOptions, 'stateDir'>): string {
  return resolve(options.stateDir?.trim() || platformStateDir());
}

export function resolveScenePresetsPath(options: Pick<ScenePresetsCommonOptions, 'stateDir'> = {}): string {
  return join(resolveStateDir(options), SCENE_PRESETS_FILENAME);
}

function resolveTargets(options: ScenePresetsCommonOptions) {
  const geminiDir = resolve(options.geminiDir?.trim() || defaultGeminiDir());
  const pluginsDir = resolve(options.pluginsDir?.trim() || join(geminiDir, 'config', 'plugins'));
  const pluginsConfigPath = resolve(
    options.pluginsConfigPath?.trim() || join(geminiDir, 'config', 'plugins.json'),
  );
  const mcpConfigPath = resolve(
    options.mcpConfigPath?.trim() || join(geminiDir, 'config', 'mcp_config.json'),
  );
  return {
    geminiDir,
    pluginsDir,
    pluginsConfigPath,
    mcpConfigPath,
    pluginsDisplayPath: '~/.gemini/config/plugins.json',
    mcpDisplayPath: '~/.gemini/config/mcp_config.json',
  };
}

/** 返回默认内置 3 套开发场景预设（仅作开箱模版，用户可自由编辑或新建）。 */
export function getDefaultScenePresets(nowIso = new Date().toISOString()): ScenePreset[] {
  return [
    {
      id: 'preset_lightweight_coding',
      name: '日常轻量编码',
      description: '仅保留低开销基础能力，减少常驻规则 Token 与冗余 MCP 占用。',
      builtin: true,
      enabledPlugins: ['agbox-google-theme'],
      disabledMcpServers: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'preset_fullstack_debug',
      name: '全栈联调',
      description: '适合前后端联调、数据库与浏览器工具并发协同的高能力场景。',
      builtin: true,
      enabledPlugins: ['agbox-google-theme'],
      disabledMcpServers: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'preset_docs_review',
      name: '文档复盘',
      description: '专注阅读、代码审查与文档整理，尽量屏蔽写操作与高消耗工具。',
      builtin: true,
      enabledPlugins: ['agbox-google-theme'],
      disabledMcpServers: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

function normalizeNameList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const cleaned = list
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((s) => s.length > 0 && s.length <= 160 && !/[\x00-\x1f\x7f]/.test(s));
  return [...new Set(cleaned)].sort();
}

function sanitizePresetRecord(raw: unknown, nowIso: string): ScenePreset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const name = typeof rec.name === 'string' ? rec.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
  if (!id || !PRESET_ID_RE.test(id) || !name) return null;
  const description = typeof rec.description === 'string'
    ? rec.description.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300)
    : '';
  return {
    id,
    name: name.slice(0, 80),
    description,
    ...(rec.builtin === true ? { builtin: true } : {}),
    enabledPlugins: normalizeNameList(rec.enabledPlugins),
    disabledMcpServers: normalizeNameList(rec.disabledMcpServers),
    createdAt: typeof rec.createdAt === 'string' && rec.createdAt ? rec.createdAt : nowIso,
    updatedAt: typeof rec.updatedAt === 'string' && rec.updatedAt ? rec.updatedAt : nowIso,
  };
}

/** 读取命名场景预设列表（首次无文件时返回内置 3 套模板，不主动落盘）。 */
export async function loadScenePresetsStore(
  options: Pick<ScenePresetsCommonOptions, 'stateDir'> = {},
): Promise<ScenePresetsStoreFile> {
  const filePath = resolveScenePresetsPath(options);
  const raw = await readOptionalJson<Partial<ScenePresetsStoreFile>>(filePath, SCENE_PRESETS_FILENAME);
  const nowIso = new Date().toISOString();
  if (raw && raw.schema === 1 && Array.isArray(raw.presets)) {
    const presets: ScenePreset[] = [];
    const seen = new Set<string>();
    for (const item of raw.presets) {
      const cleaned = sanitizePresetRecord(item, nowIso);
      if (!cleaned || seen.has(cleaned.id)) continue;
      seen.add(cleaned.id);
      presets.push(cleaned);
    }
    const activePresetId =
      typeof raw.activePresetId === 'string' && presets.some((p) => p.id === raw.activePresetId)
        ? raw.activePresetId
        : null;
    return {
      schema: 1,
      activePresetId,
      lastAppliedAt: typeof raw.lastAppliedAt === 'string' ? raw.lastAppliedAt : null,
      presets,
    };
  }
  return {
    schema: 1,
    activePresetId: null,
    lastAppliedAt: null,
    presets: getDefaultScenePresets(nowIso),
  };
}

async function saveScenePresetsStore(
  store: ScenePresetsStoreFile,
  options: Pick<ScenePresetsCommonOptions, 'stateDir'>,
): Promise<void> {
  const dir = resolveStateDir(options);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(dir).catch(() => {});
  }
  await atomicJson(resolveScenePresetsPath(options), store);
}

export interface SaveScenePresetInput {
  id?: string;
  name: string;
  description?: string;
  enabledPlugins: readonly string[];
  disabledMcpServers: readonly string[];
}

/** 新增或更新一个命名场景预设并原子持久化到 `scene-presets.json`。 */
export async function saveScenePreset(
  input: SaveScenePresetInput,
  options: Pick<ScenePresetsCommonOptions, 'stateDir'> = {},
): Promise<{ preset: ScenePreset; created: boolean; store: ScenePresetsStoreFile }> {
  const name = typeof input?.name === 'string'
    ? input.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80)
    : '';
  if (!name) {
    throw new Error('场景预设名称不能为空');
  }
  const description = typeof input?.description === 'string'
    ? input.description.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300)
    : '';

  const store = await loadScenePresetsStore(options);
  const nowIso = new Date().toISOString();
  const requestedId = typeof input.id === 'string' ? input.id.trim() : '';
  if (requestedId && !PRESET_ID_RE.test(requestedId)) {
    throw new Error('场景预设标识格式无效');
  }

  const existingIdx = requestedId
    ? store.presets.findIndex((p) => p.id === requestedId)
    : -1;

  const enabledPlugins = normalizeNameList(input.enabledPlugins);
  const disabledMcpServers = normalizeNameList(input.disabledMcpServers);

  if (existingIdx >= 0) {
    const prev = store.presets[existingIdx]!;
    const updated: ScenePreset = {
      ...prev,
      name,
      description,
      enabledPlugins,
      disabledMcpServers,
      updatedAt: nowIso,
    };
    store.presets[existingIdx] = updated;
    await saveScenePresetsStore(store, options);
    return { preset: updated, created: false, store };
  }

  if (store.presets.length >= MAX_SCENE_PRESETS) {
    throw new Error(`场景预设数量已达上限（${MAX_SCENE_PRESETS}）`);
  }

  const id = requestedId || `preset_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const createdPreset: ScenePreset = {
    id,
    name,
    description,
    enabledPlugins,
    disabledMcpServers,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  store.presets.push(createdPreset);
  await saveScenePresetsStore(store, options);
  return { preset: createdPreset, created: true, store };
}

/** 删除指定 ID 的场景预设。 */
export async function deleteScenePreset(
  presetId: string,
  options: Pick<ScenePresetsCommonOptions, 'stateDir'> = {},
): Promise<{ deleted: boolean; store: ScenePresetsStoreFile }> {
  const id = typeof presetId === 'string' ? presetId.trim() : '';
  if (!id || !PRESET_ID_RE.test(id)) {
    throw new Error('场景预设标识格式无效');
  }
  const store = await loadScenePresetsStore(options);
  const next = store.presets.filter((p) => p.id !== id);
  if (next.length === store.presets.length) {
    return { deleted: false, store };
  }
  store.presets = next;
  if (store.activePresetId === id) {
    store.activePresetId = null;
  }
  await saveScenePresetsStore(store, options);
  return { deleted: true, store };
}

/* ---------------- 实时配置读取与稀疏更新辅助 ---------------- */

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
  const segments = relParent ? relParent.split(sep).filter(Boolean) : [];
  let cursor = rootDir;
  for (const seg of segments) {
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

async function discoverInstalledPluginNames(pluginsDir: string): Promise<string[]> {
  const st = await lstat(pluginsDir).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  try {
    const names = (await readdir(pluginsDir)).sort();
    const out: string[] = [];
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const entryStat = await lstat(join(pluginsDir, name)).catch(() => null);
      if (entryStat && !entryStat.isSymbolicLink() && entryStat.isDirectory()) {
        out.push(name);
      }
    }
    return out;
  } catch {
    return [];
  }
}

interface ParsedJsonFileState {
  exists: boolean;
  raw: string | null;
  obj: Record<string, unknown>;
  parseError: string | null;
}

async function readJsonObjectFile(filePath: string): Promise<ParsedJsonFileState> {
  const st = await lstat(filePath).catch(() => null);
  if (!st) {
    return { exists: false, raw: null, obj: {}, parseError: null };
  }
  if (!isRegularUserFile(st)) {
    return { exists: true, raw: null, obj: {}, parseError: '目标文件为符号链接或非常规文件' };
  }
  const raw = await readFile(filePath, 'utf8');
  const parsed = parseJsonWithLocation(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return {
      exists: true,
      raw,
      obj: {},
      parseError: parsed.ok ? 'JSON 顶层必须为对象' : parsed.message,
    };
  }
  return { exists: true, raw, obj: parsed.value as Record<string, unknown>, parseError: null };
}

function resolveCurrentPluginEnabled(pluginName: string, pluginsObj: Record<string, unknown>): boolean {
  if (pluginsObj.plugins && typeof pluginsObj.plugins === 'object' && !Array.isArray(pluginsObj.plugins)) {
    const entry = (pluginsObj.plugins as Record<string, unknown>)[pluginName];
    if (typeof entry === 'boolean') return entry;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (typeof rec.enabled === 'boolean') return rec.enabled;
      if (typeof rec.disabled === 'boolean') return !rec.disabled;
    }
  }
  if (Array.isArray(pluginsObj.disabledPlugins) && pluginsObj.disabledPlugins.includes(pluginName)) {
    return false;
  }
  if (Array.isArray(pluginsObj.enabledPlugins)) {
    return pluginsObj.enabledPlugins.includes(pluginName);
  }
  return true;
}

function buildSparsePluginsJson(
  existingRaw: string | null,
  existingObj: Record<string, unknown>,
  changes: readonly ScenePresetPluginDiff[],
): string {
  const nextRoot: Record<string, unknown> = { ...existingObj };

  const existingPluginsMap =
    existingObj.plugins && typeof existingObj.plugins === 'object' && !Array.isArray(existingObj.plugins)
      ? { ...(existingObj.plugins as Record<string, unknown>) }
      : {};

  for (const ch of changes) {
    const prevEntry = existingPluginsMap[ch.pluginName];
    if (typeof prevEntry === 'boolean') {
      existingPluginsMap[ch.pluginName] = ch.toEnabled;
    } else if (prevEntry && typeof prevEntry === 'object' && !Array.isArray(prevEntry)) {
      const rec = { ...(prevEntry as Record<string, unknown>) };
      rec.enabled = ch.toEnabled;
      if ('disabled' in rec) rec.disabled = !ch.toEnabled;
      existingPluginsMap[ch.pluginName] = rec;
    } else {
      existingPluginsMap[ch.pluginName] = { enabled: ch.toEnabled };
    }
  }
  nextRoot.plugins = existingPluginsMap;

  // 若原文件已有 disabledPlugins / enabledPlugins 数组，同步稀疏维护以防新旧客户端字段冲突
  if (Array.isArray(existingObj.disabledPlugins)) {
    const disabledSet = new Set(
      existingObj.disabledPlugins.filter((x): x is string => typeof x === 'string'),
    );
    for (const ch of changes) {
      if (ch.toEnabled) disabledSet.delete(ch.pluginName);
      else disabledSet.add(ch.pluginName);
    }
    nextRoot.disabledPlugins = [...disabledSet].sort();
  }
  if (Array.isArray(existingObj.enabledPlugins)) {
    const enabledSet = new Set(
      existingObj.enabledPlugins.filter((x): x is string => typeof x === 'string'),
    );
    for (const ch of changes) {
      if (ch.toEnabled) enabledSet.add(ch.pluginName);
      else enabledSet.delete(ch.pluginName);
    }
    nextRoot.enabledPlugins = [...enabledSet].sort();
  }

  const indent = existingRaw ? detectJsonIndent(existingRaw) : 2;
  const eol = existingRaw && existingRaw.includes('\r\n') ? '\r\n' : '\n';
  return JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;
}

function buildSparseMcpJson(
  existingRaw: string,
  existingObj: Record<string, unknown>,
  containerKey: 'mcpServers' | 'servers',
  changes: readonly ScenePresetMcpDiff[],
): string {
  const prevServers = existingObj[containerKey] as Record<string, unknown>;
  const nextServers: Record<string, unknown> = { ...prevServers };

  for (const ch of changes) {
    if (!ch.changed) continue;
    const prevEntry = prevServers[ch.serverName];
    if (!prevEntry || typeof prevEntry !== 'object' || Array.isArray(prevEntry)) continue;
    // 严格稀疏写回：仅修改 disabled 字段，保留该服务内全部其他未知字段
    nextServers[ch.serverName] = {
      ...(prevEntry as Record<string, unknown>),
      disabled: ch.toDisabled,
    };
  }

  const nextRoot: Record<string, unknown> = {
    ...existingObj,
    [containerKey]: nextServers,
  };

  const indent = detectJsonIndent(existingRaw);
  const eol = existingRaw.includes('\r\n') ? '\r\n' : '\n';
  return JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;
}

/**
 * 切换场景预设前的纯只读差异预览（不写盘）：
 * 计算将启停的插件与 MCP 服务明细、受影响文件及缺失项告警。
 */
export async function previewScenePresetSwitch(
  presetId: string,
  options: ScenePresetsCommonOptions = {},
): Promise<ScenePresetDiffPreview> {
  const id = typeof presetId === 'string' ? presetId.trim() : '';
  if (!id || !PRESET_ID_RE.test(id)) {
    throw new Error('场景预设标识格式无效');
  }
  const store = await loadScenePresetsStore(options);
  const preset = store.presets.find((p) => p.id === id);
  if (!preset) {
    throw new Error(`未找到场景预设 "${id}"`);
  }

  const targets = resolveTargets(options);
  const warnings: string[] = [];

  const [installedPlugins, pluginsJsonState, mcpJsonState] = await Promise.all([
    discoverInstalledPluginNames(targets.pluginsDir),
    readJsonObjectFile(targets.pluginsConfigPath),
    readJsonObjectFile(targets.mcpConfigPath),
  ]);

  if (pluginsJsonState.parseError) {
    warnings.push(`${targets.pluginsDisplayPath} 读取异常：${pluginsJsonState.parseError}`);
  }
  if (mcpJsonState.parseError) {
    warnings.push(`${targets.mcpDisplayPath} 读取异常：${mcpJsonState.parseError}`);
  }

  // 合并已安装插件与 plugins.json 中已声明插件
  const knownPlugins = new Set<string>(installedPlugins);
  if (pluginsJsonState.obj.plugins && typeof pluginsJsonState.obj.plugins === 'object' && !Array.isArray(pluginsJsonState.obj.plugins)) {
    for (const k of Object.keys(pluginsJsonState.obj.plugins as Record<string, unknown>)) {
      knownPlugins.add(k);
    }
  }
  const enabledSet = new Set(preset.enabledPlugins);
  for (const desired of enabledSet) {
    if (!knownPlugins.has(desired)) {
      warnings.push(`预设引用的插件 "${desired}" 当前未安装，切换时将跳过。`);
    }
  }

  const pluginChanges: ScenePresetPluginDiff[] = [...knownPlugins]
    .sort()
    .map((pluginName) => {
      const fromEnabled = resolveCurrentPluginEnabled(pluginName, pluginsJsonState.obj);
      const toEnabled = enabledSet.has(pluginName);
      return {
        pluginName,
        fromEnabled,
        toEnabled,
        changed: fromEnabled !== toEnabled,
      };
    });

  // 解析 MCP 服务列表
  const mcpChanges: ScenePresetMcpDiff[] = [];
  const disabledMcpSet = new Set(preset.disabledMcpServers);
  const containerKey: 'mcpServers' | 'servers' | null =
    'mcpServers' in mcpJsonState.obj
      ? 'mcpServers'
      : 'servers' in mcpJsonState.obj
        ? 'servers'
        : null;

  const knownMcpNames = new Set<string>();
  if (containerKey && mcpJsonState.obj[containerKey] && typeof mcpJsonState.obj[containerKey] === 'object' && !Array.isArray(mcpJsonState.obj[containerKey])) {
    const serverMap = mcpJsonState.obj[containerKey] as Record<string, unknown>;
    for (const [serverName, rawEntry] of Object.entries(serverMap)) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
      knownMcpNames.add(serverName);
      const fromDisabled = (rawEntry as Record<string, unknown>).disabled === true;
      const toDisabled = disabledMcpSet.has(serverName);
      mcpChanges.push({
        configDisplayPath: targets.mcpDisplayPath,
        serverName,
        fromDisabled,
        toDisabled,
        changed: fromDisabled !== toDisabled,
      });
    }
  }
  mcpChanges.sort((a, b) => a.serverName.localeCompare(b.serverName));

  for (const desiredDisabled of disabledMcpSet) {
    if (!knownMcpNames.has(desiredDisabled)) {
      warnings.push(`预设引用的 MCP 服务 "${desiredDisabled}" 未在 mcp_config.json 中找到。`);
    }
  }

  const changedPluginCount = pluginChanges.filter((c) => c.changed).length;
  const changedMcpCount = mcpChanges.filter((c) => c.changed).length;
  const totalChanges = changedPluginCount + changedMcpCount;

  const affectedFiles: ScenePresetDiffPreview['affectedFiles'] = [];
  if (changedPluginCount > 0) {
    affectedFiles.push({
      kind: 'plugins',
      displayPath: targets.pluginsDisplayPath,
      exists: pluginsJsonState.exists,
      willCreate: !pluginsJsonState.exists,
      willModify: pluginsJsonState.exists,
    });
  }
  if (changedMcpCount > 0) {
    affectedFiles.push({
      kind: 'mcp',
      displayPath: targets.mcpDisplayPath,
      exists: mcpJsonState.exists,
      willCreate: false,
      willModify: true,
    });
  }

  return {
    preset,
    pluginChanges,
    mcpChanges,
    changedPluginCount,
    changedMcpCount,
    totalChanges,
    affectedFiles,
    warnings,
  };
}

/* ---------------- 回滚历史管理 ---------------- */

function getRollbackDir(stateDir: string): string {
  return join(resolve(stateDir), SCENE_PRESETS_BACKUP_DIRNAME);
}

function getRollbackHistoryPath(stateDir: string): string {
  return join(getRollbackDir(stateDir), 'history.json');
}

async function loadRollbackHistory(stateDir: string): Promise<ScenePresetRollbackHistory> {
  const raw = await readOptionalJson<ScenePresetRollbackHistory>(
    getRollbackHistoryPath(stateDir),
    'scene-preset-rollback-history.json',
  );
  if (raw && raw.schema === 1 && Array.isArray(raw.snapshots)) {
    return raw;
  }
  return { schema: 1, snapshots: [] };
}

export async function getScenePresetRollbackSummary(
  options: Pick<ScenePresetsCommonOptions, 'stateDir'> = {},
): Promise<ScenePresetRollbackSummary> {
  const history = await loadRollbackHistory(resolveStateDir(options));
  const active = history.snapshots.filter((s) => !s.rolledBackAt);
  const latest = active[active.length - 1] ?? null;
  return {
    available: active.length > 0,
    count: active.length,
    latest: latest
      ? {
          snapshotId: latest.snapshotId,
          presetId: latest.presetId,
          presetName: latest.presetName,
          createdAt: latest.createdAt,
          fileCount: latest.files.length,
        }
      : null,
  };
}

/**
 * 原子稀疏应用命名场景预设：
 * - 写入前对全部目标路径执行 `assertNoReparsePointChain` 重解析点与符号链接链校验；
 * - 落盘带 SHA-256 校验的多文件回滚快照；
 * - 仅稀疏修改插件启停态与 MCP `disabled` 字段，完整保留全部未知字段、缩进与换行；
 * - 通过 `atomicText` 原子替换并更新 `scene-presets.json` 中的 `activePresetId`。
 */
export async function applyScenePreset(
  presetId: string,
  options: ScenePresetsCommonOptions = {},
): Promise<ScenePresetApplyResult> {
  const preview = await previewScenePresetSwitch(presetId, options);
  const store = await loadScenePresetsStore(options);
  const stateDirPath = resolveStateDir(options);
  const targets = resolveTargets(options);

  if (preview.totalChanges === 0) {
    store.activePresetId = preview.preset.id;
    store.lastAppliedAt = new Date().toISOString();
    await saveScenePresetsStore(store, options);
    return {
      applied: true,
      snapshotId: null,
      presetId: preview.preset.id,
      presetName: preview.preset.name,
      changedPluginCount: 0,
      changedMcpCount: 0,
      totalChanges: 0,
      modifiedFiles: [],
    };
  }

  const plannedWrites: Array<{
    kind: 'plugins' | 'mcp';
    rootDir: string;
    targetPath: string;
    realTarget: string;
    displayPath: string;
    existedBefore: boolean;
    originalRaw: string | null;
    nextRaw: string;
  }> = [];

  if (preview.changedPluginCount > 0) {
    const verified = await ensureSafeParentDirectoryChain(
      targets.geminiDir,
      targets.pluginsConfigPath,
      options.checkFileOwner,
    );
    const state = await readJsonObjectFile(verified.realTarget);
    if (state.parseError) {
      throw new Error(`${targets.pluginsDisplayPath} 存在 JSON 语法或结构错误：${state.parseError}`);
    }
    const nextRaw = buildSparsePluginsJson(state.raw, state.obj, preview.pluginChanges);
    plannedWrites.push({
      kind: 'plugins',
      rootDir: targets.geminiDir,
      targetPath: targets.pluginsConfigPath,
      realTarget: verified.realTarget,
      displayPath: targets.pluginsDisplayPath,
      existedBefore: state.exists,
      originalRaw: state.raw,
      nextRaw,
    });
  }

  if (preview.changedMcpCount > 0) {
    const verified = await assertNoReparsePointChain(targets.geminiDir, targets.mcpConfigPath, {
      requireRegularFile: true,
      checkFileOwner: options.checkFileOwner,
    });
    const state = await readJsonObjectFile(verified.realTarget);
    if (state.parseError || state.raw === null) {
      throw new Error(`${targets.mcpDisplayPath} 存在 JSON 语法或结构错误：${state.parseError ?? '无法读取'}`);
    }
    const containerKey: 'mcpServers' | 'servers' | null =
      'mcpServers' in state.obj ? 'mcpServers' : 'servers' in state.obj ? 'servers' : null;
    if (!containerKey) {
      throw new Error(`${targets.mcpDisplayPath} 中未找到 mcpServers 或 servers 对象`);
    }
    const nextRaw = buildSparseMcpJson(state.raw, state.obj, containerKey, preview.mcpChanges);
    plannedWrites.push({
      kind: 'mcp',
      rootDir: targets.geminiDir,
      targetPath: targets.mcpConfigPath,
      realTarget: verified.realTarget,
      displayPath: targets.mcpDisplayPath,
      existedBefore: true,
      originalRaw: state.raw,
      nextRaw,
    });
  }

  // 1. 先落盘可撤回多文件快照
  const rollbackDir = getRollbackDir(stateDirPath);
  await mkdir(rollbackDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(rollbackDir).catch(() => {});
  }
  const snapshotId = `scene-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const snapshotFiles: SnapshotFileEntry[] = [];

  for (let i = 0; i < plannedWrites.length; i++) {
    const w = plannedWrites[i]!;
    let snapshotFileName: string | null = null;
    if (w.originalRaw !== null) {
      snapshotFileName = `${snapshotId}-${i}-${w.kind}.json.bak`;
      await atomicText(join(rollbackDir, snapshotFileName), w.originalRaw);
    }
    snapshotFiles.push({
      kind: w.kind,
      rootDir: w.rootDir,
      targetPath: w.realTarget,
      displayPath: w.displayPath,
      existedBefore: w.existedBefore,
      originalSha256: w.originalRaw !== null ? sha256Hex(w.originalRaw) : null,
      snapshotFileName,
    });
  }

  const history = await loadRollbackHistory(stateDirPath);
  history.snapshots.push({
    snapshotId,
    presetId: preview.preset.id,
    presetName: preview.preset.name,
    previousActivePresetId: store.activePresetId,
    createdAt: new Date().toISOString(),
    files: snapshotFiles,
    rolledBackAt: null,
  });
  if (history.snapshots.length > MAX_SCENE_PRESET_ROLLBACKS) {
    history.snapshots = history.snapshots.slice(history.snapshots.length - MAX_SCENE_PRESET_ROLLBACKS);
  }
  await atomicJson(getRollbackHistoryPath(stateDirPath), history);

  // 2. 二次校验重解析点链并原子落盘（收窄 TOCTOU 窗口）
  const modifiedFiles: string[] = [];
  for (const w of plannedWrites) {
    await assertNoReparsePointChain(w.rootDir, w.targetPath, {
      allowMissingLeaf: !w.existedBefore,
      requireRegularFile: true,
      checkFileOwner: options.checkFileOwner,
    });
    await atomicText(w.realTarget, w.nextRaw);
    modifiedFiles.push(w.displayPath);
  }

  store.activePresetId = preview.preset.id;
  store.lastAppliedAt = new Date().toISOString();
  await saveScenePresetsStore(store, options);

  return {
    applied: true,
    snapshotId,
    presetId: preview.preset.id,
    presetName: preview.preset.name,
    changedPluginCount: preview.changedPluginCount,
    changedMcpCount: preview.changedMcpCount,
    totalChanges: preview.totalChanges,
    modifiedFiles,
  };
}

/** 一键回滚最近一次（或指定 snapshotId）场景预设切换，完整恢复原文件内容与活跃预设状态。 */
export async function rollbackLastScenePreset(
  options: ScenePresetsCommonOptions & { snapshotId?: string } = {},
): Promise<ScenePresetRollbackResult> {
  const stateDirPath = resolveStateDir(options);
  const targets = resolveTargets(options);
  const history = await loadRollbackHistory(stateDirPath);

  let targetIdx = -1;
  for (let i = history.snapshots.length - 1; i >= 0; i--) {
    const snap = history.snapshots[i]!;
    if (snap.rolledBackAt) continue;
    if (options.snapshotId && snap.snapshotId !== options.snapshotId) continue;
    targetIdx = i;
    break;
  }
  if (targetIdx < 0) {
    throw new Error('暂无可撤回的场景预设切换记录');
  }

  const snap = history.snapshots[targetIdx]!;
  const rollbackDir = getRollbackDir(stateDirPath);
  const restoredFiles: string[] = [];
  const removedCreatedFiles: string[] = [];

  // 先预读并校验全部快照 SHA-256 与目标路径安全边界
  const preparedRestores: Array<{
    entry: SnapshotFileEntry;
    content: string | null;
    expectedTarget: string;
  }> = [];

  for (const entry of snap.files) {
    const expectedTarget =
      entry.kind === 'plugins' ? targets.pluginsConfigPath : targets.mcpConfigPath;
    if (!(await pathsEqualCanonical(entry.targetPath, expectedTarget))) {
      throw new Error(`回滚目标路径与当前受信任配置不一致（${entry.displayPath}），已拒绝恢复`);
    }

    if (!entry.existedBefore) {
      preparedRestores.push({ entry, content: null, expectedTarget });
      continue;
    }

    if (!entry.snapshotFileName) {
      throw new Error(`回滚快照缺少原始备份文件（${entry.displayPath}）`);
    }
    const backupPath = join(rollbackDir, entry.snapshotFileName);
    const st = await lstat(backupPath).catch(() => null);
    if (!st || !isRegularUserFile(st)) {
      throw new Error(`回滚快照文件缺失或已损坏（${entry.displayPath}）`);
    }
    const raw = await readFile(backupPath, 'utf8');
    if (entry.originalSha256 && sha256Hex(raw) !== entry.originalSha256) {
      throw new Error(`回滚快照 SHA-256 校验失败（${entry.displayPath}），已中止恢复`);
    }
    preparedRestores.push({ entry, content: raw, expectedTarget });
  }

  for (const item of preparedRestores) {
    if (item.content === null) {
      const curStat = await lstat(item.expectedTarget).catch(() => null);
      if (curStat) {
        const verified = await assertNoReparsePointChain(targets.geminiDir, item.expectedTarget, {
          requireRegularFile: true,
          checkFileOwner: options.checkFileOwner,
        });
        await unlink(verified.realTarget);
        removedCreatedFiles.push(item.entry.displayPath);
      }
    } else {
      const verified = await ensureSafeParentDirectoryChain(
        targets.geminiDir,
        item.expectedTarget,
        options.checkFileOwner,
      );
      await atomicText(verified.realTarget, item.content);
      restoredFiles.push(item.entry.displayPath);
    }
  }

  snap.rolledBackAt = new Date().toISOString();
  await atomicJson(getRollbackHistoryPath(stateDirPath), history);

  const store = await loadScenePresetsStore(options);
  store.activePresetId = snap.previousActivePresetId;
  await saveScenePresetsStore(store, options);

  return {
    rolledBack: true,
    snapshotId: snap.snapshotId,
    presetId: snap.presetId,
    presetName: snap.presetName,
    restoredFiles,
    removedCreatedFiles,
    activePresetId: store.activePresetId,
  };
}
