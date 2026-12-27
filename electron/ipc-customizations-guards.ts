/**
 * AntigravityBox — P1-1 Rules / Skills / Agents / Hooks / MCP 配置中心 IPC 安全守卫（纯 Node，便于单测）。
 *
 * 硬安全边界：
 * 1. 严禁渲染层直接传入任意本地路径进行读/写/打开，所有路径均映射为主进程内不透明 ID；
 * 2. 添加自定义工作区必须通过主进程原生 `showOpenDialog({ properties: ['openDirectory'] })` 选择；
 * 3. 打开/定位配置文件必须命中最近一次扫描生成的白名单，并拒绝可执行/脚本后缀与符号链接/重解析点。
 */
import type {
  CustomizationsScanReport,
  DiscoveredWorkspace,
  RollbackMcpConfigResult,
  UpdateMcpServerResult,
} from '../core/customizations.js';

export interface CustomizationsDialogHost {
  showOpenDirectoryDialog: (options: {
    title: string;
  }) => Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface CustomizationsShellHost {
  openPath: (targetPath: string) => Promise<string>;
  showItemInFolder: (targetPath: string) => void;
}

export interface CustomizationsBackend {
  scanCustomizations(options?: { selectedWorkspaceId?: string | null }): Promise<CustomizationsScanReport>;
  addCustomWorkspace(directoryPath: string): Promise<{ added: boolean; workspace: DiscoveredWorkspace | null; report: CustomizationsScanReport }>;
  removeCustomWorkspace(workspaceId: string): Promise<{ removed: boolean; report: CustomizationsScanReport }>;
  updateMcpServer(options: {
    configId: string;
    serverName: string;
    disabled?: boolean;
    disabledTools?: string[];
  }): Promise<UpdateMcpServerResult & { report: CustomizationsScanReport }>;
  rollbackLastMcpConfig(options?: { configId?: string }): Promise<RollbackMcpConfigResult & { report: CustomizationsScanReport }>;
  resolveCustomizationOpenTarget(
    itemId: string,
    mode: 'editor' | 'reveal',
  ): Promise<{ ok: true; realPath: string; displayPath: string } | { ok: false; error: string }>;
}

const FORBIDDEN_PATH_PAYLOAD_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filePath',
  'filePaths',
  'targetPath',
  'configPath',
  'workspacePath',
  'dir',
  'directory',
  'rootDir',
]);

/** 严禁渲染层绕过主进程白名单或原生系统目录选择器直接传入文件路径。 */
export function assertNoCustomizationsPathPayload(payload: Record<string, unknown> | null | undefined): void {
  if (!payload || typeof payload !== 'object') return;
  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_PATH_PAYLOAD_KEYS.has(key) && payload[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件系统路径');
    }
  }
}

export async function handleCustomizationsScan(
  payload: Record<string, unknown> | null | undefined,
  backend: CustomizationsBackend,
): Promise<Record<string, unknown>> {
  assertNoCustomizationsPathPayload(payload);
  const selectedWorkspaceId = typeof payload?.selectedWorkspaceId === 'string' && payload.selectedWorkspaceId.trim()
    ? payload.selectedWorkspaceId.trim()
    : null;
  const report = await backend.scanCustomizations({ selectedWorkspaceId });
  return { report };
}

export async function handleCustomizationsWorkspaceAdd(
  payload: Record<string, unknown> | null | undefined,
  backend: CustomizationsBackend,
  dialogs: CustomizationsDialogHost,
): Promise<Record<string, unknown>> {
  assertNoCustomizationsPathPayload(payload);
  const pick = await dialogs.showOpenDirectoryDialog({
    title: '选择要纳入体检的工作区目录',
  });
  if (pick.canceled || !Array.isArray(pick.filePaths) || pick.filePaths.length === 0 || !pick.filePaths[0]) {
    return { canceled: true };
  }
  const result = await backend.addCustomWorkspace(pick.filePaths[0]);
  return {
    canceled: false,
    added: result.added,
    workspace: result.workspace,
    report: result.report,
  };
}

export async function handleCustomizationsWorkspaceRemove(
  payload: Record<string, unknown> | null | undefined,
  backend: CustomizationsBackend,
): Promise<Record<string, unknown>> {
  assertNoCustomizationsPathPayload(payload);
  const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId.trim() : '';
  if (!workspaceId) {
    throw new Error('缺少工作区标识');
  }
  const result = await backend.removeCustomWorkspace(workspaceId);
  return {
    removed: result.removed,
    report: result.report,
  };
}

export async function handleCustomizationsMcpUpdate(
  payload: Record<string, unknown> | null | undefined,
  backend: CustomizationsBackend,
): Promise<Record<string, unknown>> {
  assertNoCustomizationsPathPayload(payload);
  const configId = typeof payload?.configId === 'string' ? payload.configId.trim() : '';
  const serverName = typeof payload?.serverName === 'string' ? payload.serverName.trim() : '';
  if (!configId || !serverName) {
    throw new Error('缺少 MCP 配置或服务标识');
  }
  const disabled = typeof payload?.disabled === 'boolean' ? payload.disabled : undefined;
  const disabledTools = Array.isArray(payload?.disabledTools)
    ? payload.disabledTools.map((x) => String(x ?? ''))
    : undefined;
  if (disabled === undefined && disabledTools === undefined) {
    throw new Error('未提供可修改的 MCP 配置项');
  }
  const result = await backend.updateMcpServer({
    configId,
    serverName,
    ...(disabled !== undefined ? { disabled } : {}),
    ...(disabledTools !== undefined ? { disabledTools } : {}),
  });
  return {
    updated: result.updated,
    snapshotId: result.snapshotId,
    configId: result.configId,
    serverName: result.serverName,
    disabled: result.disabled,
    disabledTools: result.disabledTools,
    report: result.report,
  };
}

export async function handleCustomizationsMcpRollback(
  payload: Record<string, unknown> | null | undefined,
  backend: CustomizationsBackend,
): Promise<Record<string, unknown>> {
  assertNoCustomizationsPathPayload(payload);
  const configId = typeof payload?.configId === 'string' && payload.configId.trim()
    ? payload.configId.trim()
    : undefined;
  const result = await backend.rollbackLastMcpConfig({ configId });
  return {
    rolledBack: result.rolledBack,
    snapshotId: result.snapshotId,
    configId: result.configId,
    displayPath: result.displayPath,
    serverName: result.serverName,
    report: result.report,
  };
}

export async function handleCustomizationsOpenItem(
  payload: Record<string, unknown> | null | undefined,
  backend: CustomizationsBackend,
  shellHost: CustomizationsShellHost,
): Promise<Record<string, unknown>> {
  assertNoCustomizationsPathPayload(payload);
  const itemId = typeof payload?.itemId === 'string' ? payload.itemId.trim() : '';
  if (!itemId) {
    throw new Error('缺少配置项标识');
  }
  const mode: 'editor' | 'reveal' = payload?.mode === 'reveal' ? 'reveal' : 'editor';
  const target = await backend.resolveCustomizationOpenTarget(itemId, mode);
  if (!target.ok) {
    throw new Error(target.error);
  }
  if (mode === 'reveal') {
    shellHost.showItemInFolder(target.realPath);
  } else {
    const errMsg = await shellHost.openPath(target.realPath);
    if (errMsg && errMsg.trim()) {
      throw new Error(`无法打开配置文件：${errMsg.trim()}`);
    }
  }
  return {
    opened: true,
    mode,
    displayPath: target.displayPath,
  };
}
