/**
 * AntigravityBox — P1-2 社区插件治理中心 IPC 安全守卫与功能域模块（纯 Node，便于单测）。
 *
 * 遵循 Wave 0 `electron/ipc-domain-registry.ts` 协议：
 * - 导出 `GOVERNANCE_IPC_CHANNELS = Object.freeze({ ... } as const)`
 * - 导出 `createGovernanceIpcDomain(ctx): IpcDomainModule`
 *
 * 硬安全边界：
 * 1. 严禁渲染层直接传入任何文件系统路径（`path`/`workspacePath`/`geminiDir`/`stateDir` 等全部拦截）；
 * 2. 所有工作区与规则源均以主进程维护的不透明 ID 白名单索引，越界或伪造 ID 立即拒绝；
 * 3. 跨 IDE 规则导入强要求 `confirmed: true` 显式确认，响应文本自动脱敏绝对路径且绝不回显密钥值。
 */
import { makeOpaqueId } from '../core/customizations.js';
import { normalizePathForCompare } from '../core/platform/index.js';
import {
  scanPluginGovernance,
  type GovernanceWorkspaceInput,
} from '../core/plugin-governance.js';
import {
  applyScenePreset,
  deleteScenePreset,
  getScenePresetRollbackSummary,
  loadScenePresetsStore,
  previewScenePresetSwitch,
  rollbackLastScenePreset,
  saveScenePreset,
} from '../core/scene-presets.js';
import {
  applyCrossIdeRuleImport,
  buildCrossIdeSelectionPreview,
  rollbackLastRuleImport,
  scanCrossIdeRules,
  type ScanCrossIdeRulesResult,
} from '../core/rules-cross-sync.js';
import type { ReparsePointChecker } from '../windows/paths.js';
import type { IpcDomainHandler, IpcDomainModule } from './ipc-domain-registry.js';
import { redactWindowsPaths } from './security.js';

export const GOVERNANCE_IPC_CHANNELS = Object.freeze({
  scanPlugins: 'governance_plugins_scan',
  presetsList: 'governance_presets_list',
  presetSave: 'governance_preset_save',
  presetDelete: 'governance_preset_delete',
  presetPreview: 'governance_preset_preview',
  presetApply: 'governance_preset_apply',
  presetRollback: 'governance_preset_rollback',
  rulesSyncScan: 'governance_rules_sync_scan',
  rulesSyncPreview: 'governance_rules_sync_preview',
  rulesSyncImport: 'governance_rules_sync_import',
  rulesSyncRollback: 'governance_rules_sync_rollback',
} as const);

const FORBIDDEN_GOVERNANCE_PATH_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filePath',
  'filePaths',
  'targetPath',
  'sourcePath',
  'outputPath',
  'savePath',
  'backupPath',
  'dest',
  'destPath',
  'destination',
  'dir',
  'directory',
  'rootDir',
  'geminiDir',
  'stateDir',
  'workspacePath',
  'workspacePaths',
  'workspaceDir',
  'workspaceDirs',
  'pluginsDir',
  'pluginPath',
  'pluginsConfigPath',
  'mcpConfigPath',
  'settingsPath',
]);

const OPAQUE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SNAPSHOT_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;

export interface GovernanceWorkspaceRef {
  id: string;
  path: string;
  label: string;
}

export interface GovernanceIpcContext {
  getStateDir: () => string;
  getGeminiDir: () => string;
  /** 由主进程提供的受信任工作区列表（如来自 customizations 扫描/账本）；渲染层仅可通过不透明 workspaceId 引用。 */
  listWorkspaces?: () => Promise<readonly GovernanceWorkspaceRef[]> | readonly GovernanceWorkspaceRef[];
  checkFileOwner?: ReparsePointChecker;
}

/** 拒绝渲染层传入任意文件系统路径参数。 */
export function assertNoGovernancePathPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_GOVERNANCE_PATH_KEYS.has(key) && rec[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件系统路径');
    }
  }
}

function parseRequiredOpaqueId(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`缺少或无效的 ${fieldName}`);
  }
  const trimmed = raw.trim();
  if (!trimmed || !OPAQUE_ID_RE.test(trimmed)) {
    throw new Error(`无效的 ${fieldName}`);
  }
  return trimmed;
}

function parseOptionalOpaqueId(raw: unknown, fieldName: string): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  return parseRequiredOpaqueId(raw, fieldName);
}

function parseOptionalSnapshotId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error('无效的 snapshotId');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SNAPSHOT_ID_RE.test(trimmed)) {
    throw new Error('无效的 snapshotId');
  }
  return trimmed;
}

function parseStringArray(raw: unknown, fieldName: string, maxItems = 200): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`${fieldName} 必须为字符串数组`);
  }
  if (raw.length > maxItems) {
    throw new Error(`${fieldName} 数量超出上限（${maxItems}）`);
  }
  return raw.map((item) => {
    if (typeof item !== 'string') {
      throw new Error(`${fieldName} 元素必须为字符串`);
    }
    return item.trim();
  });
}

function parseSourceIds(raw: unknown): string[] {
  const list = parseStringArray(raw, 'sourceIds', 100);
  if (list.length === 0) {
    throw new Error('sourceIds 不能为空');
  }
  for (const id of list) {
    if (!OPAQUE_ID_RE.test(id)) {
      throw new Error(`无效的规则源标识：${id}`);
    }
  }
  return [...new Set(list)];
}

async function resolveWorkspaceRegistry(
  ctx: GovernanceIpcContext,
): Promise<Map<string, GovernanceWorkspaceRef>> {
  const map = new Map<string, GovernanceWorkspaceRef>();
  if (!ctx.listWorkspaces) return map;
  const rawList = await Promise.resolve(ctx.listWorkspaces());
  if (!Array.isArray(rawList)) return map;
  for (const item of rawList) {
    if (!item || typeof item.path !== 'string' || !item.path.trim()) continue;
    const id = typeof item.id === 'string' && OPAQUE_ID_RE.test(item.id.trim())
      ? item.id.trim()
      : makeOpaqueId('ws', normalizePathForCompare(item.path.trim()));
    map.set(id, {
      id,
      path: item.path.trim(),
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id,
    });
  }
  return map;
}

async function requireTrustedWorkspace(
  ctx: GovernanceIpcContext,
  rawWorkspaceId: unknown,
): Promise<GovernanceWorkspaceRef> {
  const workspaceId = parseRequiredOpaqueId(rawWorkspaceId, 'workspaceId');
  const registry = await resolveWorkspaceRegistry(ctx);
  const found = registry.get(workspaceId);
  if (!found) {
    throw new Error('目标工作区不在受信任白名单内，已拒绝访问');
  }
  return found;
}

export function createGovernanceIpcHandlers(
  ctx: GovernanceIpcContext,
): Record<
  (typeof GOVERNANCE_IPC_CHANNELS)[keyof typeof GOVERNANCE_IPC_CHANNELS],
  IpcDomainHandler
> {
  // 缓存每个受信任工作区最近一次跨 IDE 规则扫描白名单，严格防止渲染层伪造或越界 sourceId
  const lastRuleScanByWorkspace = new Map<string, ScanCrossIdeRulesResult>();

  return {
    [GOVERNANCE_IPC_CHANNELS.scanPlugins]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const selectedWorkspaceId = parseOptionalOpaqueId(rec.workspaceId, 'workspaceId');
      const registry = await resolveWorkspaceRegistry(ctx);

      let targetWorkspaces: GovernanceWorkspaceInput[] = [];
      if (selectedWorkspaceId) {
        const ws = registry.get(selectedWorkspaceId);
        if (!ws) {
          throw new Error('目标工作区不在受信任白名单内，已拒绝扫描');
        }
        targetWorkspaces = [{ id: ws.id, path: ws.path, label: ws.label }];
      } else {
        targetWorkspaces = [...registry.values()].map((ws) => ({
          id: ws.id,
          path: ws.path,
          label: ws.label,
        }));
      }

      const report = await scanPluginGovernance({
        geminiDir: ctx.getGeminiDir(),
        workspaces: targetWorkspaces,
        includeSkillJunctionAudit: rec.includeSkillJunctionAudit !== false,
        checkFileOwner: ctx.checkFileOwner,
      });

      const workspacesForRenderer = [...registry.values()].map((ws) => ({
        id: ws.id,
        label: ws.label,
      }));

      return {
        report,
        workspaces: workspacesForRenderer,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.presetsList]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const stateDir = ctx.getStateDir();
      const [store, rollback] = await Promise.all([
        loadScenePresetsStore({ stateDir }),
        getScenePresetRollbackSummary({ stateDir }),
      ]);
      return {
        activePresetId: store.activePresetId,
        lastAppliedAt: store.lastAppliedAt,
        presets: store.presets,
        rollback,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.presetSave]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('无效的场景预设参数');
      }
      const rec = payload as Record<string, unknown>;
      const id = parseOptionalOpaqueId(rec.id, 'presetId') ?? undefined;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const description = typeof rec.description === 'string' ? rec.description.trim() : '';
      const enabledPlugins = parseStringArray(rec.enabledPlugins, 'enabledPlugins', 200);
      const disabledMcpServers = parseStringArray(rec.disabledMcpServers, 'disabledMcpServers', 200);

      const stateDir = ctx.getStateDir();
      const res = await saveScenePreset(
        {
          ...(id ? { id } : {}),
          name,
          description,
          enabledPlugins,
          disabledMcpServers,
        },
        { stateDir },
      );
      const rollback = await getScenePresetRollbackSummary({ stateDir });
      return {
        preset: res.preset,
        created: res.created,
        activePresetId: res.store.activePresetId,
        presets: res.store.presets,
        rollback,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.presetDelete]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const presetId = parseRequiredOpaqueId(rec.presetId ?? rec.id, 'presetId');
      const stateDir = ctx.getStateDir();
      const res = await deleteScenePreset(presetId, { stateDir });
      const rollback = await getScenePresetRollbackSummary({ stateDir });
      return {
        deleted: res.deleted,
        activePresetId: res.store.activePresetId,
        presets: res.store.presets,
        rollback,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.presetPreview]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const presetId = parseRequiredOpaqueId(rec.presetId ?? rec.id, 'presetId');
      const preview = await previewScenePresetSwitch(presetId, {
        stateDir: ctx.getStateDir(),
        geminiDir: ctx.getGeminiDir(),
        checkFileOwner: ctx.checkFileOwner,
      });
      return {
        preview: {
          ...preview,
          warnings: preview.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
        },
      };
    },

    [GOVERNANCE_IPC_CHANNELS.presetApply]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const presetId = parseRequiredOpaqueId(rec.presetId ?? rec.id, 'presetId');
      const stateDir = ctx.getStateDir();
      const result = await applyScenePreset(presetId, {
        stateDir,
        geminiDir: ctx.getGeminiDir(),
        checkFileOwner: ctx.checkFileOwner,
      });
      const [store, rollback] = await Promise.all([
        loadScenePresetsStore({ stateDir }),
        getScenePresetRollbackSummary({ stateDir }),
      ]);
      return {
        result,
        activePresetId: store.activePresetId,
        lastAppliedAt: store.lastAppliedAt,
        presets: store.presets,
        rollback,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.presetRollback]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const snapshotId = parseOptionalSnapshotId(rec.snapshotId);
      const stateDir = ctx.getStateDir();
      const result = await rollbackLastScenePreset({
        stateDir,
        geminiDir: ctx.getGeminiDir(),
        ...(snapshotId ? { snapshotId } : {}),
        checkFileOwner: ctx.checkFileOwner,
      });
      const [store, rollback] = await Promise.all([
        loadScenePresetsStore({ stateDir }),
        getScenePresetRollbackSummary({ stateDir }),
      ]);
      return {
        result,
        activePresetId: store.activePresetId,
        presets: store.presets,
        rollback,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.rulesSyncScan]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const ws = await requireTrustedWorkspace(ctx, rec.workspaceId);
      const scan = await scanCrossIdeRules({
        workspacePath: ws.path,
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        geminiDir: ctx.getGeminiDir(),
        stateDir: ctx.getStateDir(),
        checkFileOwner: ctx.checkFileOwner,
      });
      lastRuleScanByWorkspace.set(ws.id, scan);
      return {
        report: {
          ...scan.report,
          warnings: scan.report.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
        },
      };
    },

    [GOVERNANCE_IPC_CHANNELS.rulesSyncPreview]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const ws = await requireTrustedWorkspace(ctx, rec.workspaceId);
      const sourceIds = parseSourceIds(rec.sourceIds);
      const scan =
        lastRuleScanByWorkspace.get(ws.id) ??
        (await scanCrossIdeRules({
          workspacePath: ws.path,
          workspaceId: ws.id,
          workspaceLabel: ws.label,
          geminiDir: ctx.getGeminiDir(),
          stateDir: ctx.getStateDir(),
          checkFileOwner: ctx.checkFileOwner,
        }));
      lastRuleScanByWorkspace.set(ws.id, scan);
      const preview = buildCrossIdeSelectionPreview(scan, sourceIds);
      return {
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        selectedItems: preview.selectedItems,
        budget: preview.budget,
      };
    },

    [GOVERNANCE_IPC_CHANNELS.rulesSyncImport]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const ws = await requireTrustedWorkspace(ctx, rec.workspaceId);
      const sourceIds = parseSourceIds(rec.sourceIds);
      const confirmed = rec.confirmed === true;

      // 若已有缓存扫描结果，优先验证白名单并防止越界 ID
      const cached = lastRuleScanByWorkspace.get(ws.id);
      if (cached) {
        for (const id of sourceIds) {
          if (!cached.entriesById.has(id)) {
            throw new Error(`规则源 "${id}" 不在白名单内，已拒绝导入`);
          }
        }
      }

      const result = await applyCrossIdeRuleImport({
        workspacePath: ws.path,
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        geminiDir: ctx.getGeminiDir(),
        stateDir: ctx.getStateDir(),
        sourceIds,
        confirmed,
        checkFileOwner: ctx.checkFileOwner,
      });

      const refreshed = await scanCrossIdeRules({
        workspacePath: ws.path,
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        geminiDir: ctx.getGeminiDir(),
        stateDir: ctx.getStateDir(),
        checkFileOwner: ctx.checkFileOwner,
      });
      lastRuleScanByWorkspace.set(ws.id, refreshed);

      return {
        result,
        report: {
          ...refreshed.report,
          warnings: refreshed.report.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
        },
      };
    },

    [GOVERNANCE_IPC_CHANNELS.rulesSyncRollback]: async (payload: unknown) => {
      assertNoGovernancePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const ws = await requireTrustedWorkspace(ctx, rec.workspaceId);
      const snapshotId = parseOptionalSnapshotId(rec.snapshotId);
      const result = await rollbackLastRuleImport({
        workspacePath: ws.path,
        stateDir: ctx.getStateDir(),
        ...(snapshotId ? { snapshotId } : {}),
        checkFileOwner: ctx.checkFileOwner,
      });

      const refreshed = await scanCrossIdeRules({
        workspacePath: ws.path,
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        geminiDir: ctx.getGeminiDir(),
        stateDir: ctx.getStateDir(),
        checkFileOwner: ctx.checkFileOwner,
      });
      lastRuleScanByWorkspace.set(ws.id, refreshed);

      return {
        result,
        report: {
          ...refreshed.report,
          warnings: refreshed.report.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
        },
      };
    },
  };
}

/** 遵循 Wave 0 `ipc-domain-registry.ts` 协议创建社区插件治理中心 IPC 功能域。 */
export function createGovernanceIpcDomain(ctx: GovernanceIpcContext): IpcDomainModule {
  return {
    domain: 'governance',
    handlers: createGovernanceIpcHandlers(ctx),
  };
}

export const GOVERNANCE_IPC_DOMAIN = Object.freeze({
  domain: 'governance',
  channels: GOVERNANCE_IPC_CHANNELS,
  createHandlers: createGovernanceIpcHandlers,
  createDomain: createGovernanceIpcDomain,
});
