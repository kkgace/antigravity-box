/**
 * AntigravityBox — 账号导入/导出/扫描 IPC 处理器守卫（H-01，纯 Node 便于单测）。
 * 强制由主进程原生系统文件对话框获取路径，严禁渲染进程直接传入任意文件系统路径静默读写凭据。
 */

export interface OpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface SaveDialogResult {
  canceled: boolean;
  filePath?: string;
}

export interface AccountTransferDialogHost {
  showOpenDialog: (options: {
    title: string;
    properties: Array<'openFile' | 'multiSelections'>;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<OpenDialogResult>;
  showSaveDialog: (options: {
    title: string;
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<SaveDialogResult>;
}

export interface AccountTransferBackend {
  importAccountsFromJson(rawPaths: unknown): Promise<Record<string, unknown>>;
  scanLocalAccounts(customPaths?: unknown): Promise<unknown>;
  importScannedAccounts(customPaths?: unknown): Promise<unknown>;
  exportAccountsBackup(targetPath: string, confirmed: boolean, accountIds?: string[]): Promise<{ count: number }>;
}

/** H-01: 账号 JSON 导入必须强制通过主进程原生打开文件对话框选定路径。 */
export async function handleAccountImportJson(
  payload: Record<string, unknown> | null | undefined,
  backend: AccountTransferBackend,
  dialogs: AccountTransferDialogHost,
): Promise<Record<string, unknown>> {
  if (payload && ('paths' in payload || 'path' in payload || 'files' in payload)) {
    throw new Error('不允许直接传入导入文件路径，必须通过系统文件对话框选择');
  }
  const pick = await dialogs.showOpenDialog({
    title: '导入账号备份 JSON',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'JSON 备份文件', extensions: ['json'] }],
  });
  if (pick.canceled || !Array.isArray(pick.filePaths) || pick.filePaths.length === 0) {
    return { canceled: true };
  }
  const res = await backend.importAccountsFromJson(pick.filePaths);
  return { canceled: false, ...res };
}

/** H-01: 本地第三方账号预扫描禁止渲染进程传入任意自定义路径，仅扫描内置白名单目录。 */
export async function handleAccountScanLocal(
  payload: Record<string, unknown> | null | undefined,
  backend: AccountTransferBackend,
): Promise<Record<string, unknown>> {
  if (payload && ('paths' in payload || 'files' in payload || 'path' in payload)) {
    throw new Error('不允许自定义本地扫描路径，仅支持扫描内置白名单目录');
  }
  return await backend.scanLocalAccounts(undefined) as Record<string, unknown>;
}

/** H-01: 本地扫描导入禁止渲染进程传入任意自定义路径，仅导入内置白名单目录。 */
export async function handleAccountImportLocalScan(
  payload: Record<string, unknown> | null | undefined,
  backend: AccountTransferBackend,
): Promise<Record<string, unknown>> {
  if (payload && ('paths' in payload || 'files' in payload || 'path' in payload)) {
    throw new Error('不允许自定义本地导入路径，仅支持导入内置白名单目录');
  }
  return await backend.importScannedAccounts(undefined) as Record<string, unknown>;
}

/** H-01: 账号凭据备份导出必须强制通过主进程原生保存文件对话框，严禁渲染进程传路径静默落盘。 */
export async function handleAccountExportBackup(
  payload: Record<string, unknown> | null | undefined,
  backend: AccountTransferBackend,
  dialogs: AccountTransferDialogHost,
): Promise<Record<string, unknown>> {
  if (payload && ('path' in payload || 'paths' in payload || 'targetPath' in payload)) {
    throw new Error('不允许直接传入导出路径，必须通过系统保存对话框确认目标位置');
  }
  const rawIds = payload?.accountIds;
  const accountIds = Array.isArray(rawIds)
    ? rawIds.filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined;
  const stamp = new Date().toISOString().slice(0, 10);
  const saveRes = await dialogs.showSaveDialog({
    title: '导出账号备份（含登录凭证，请妥善保管）',
    defaultPath: `antigravity-accounts-${stamp}.json`,
    filters: [{ name: 'JSON 文件', extensions: ['json'] }],
  });
  if (saveRes.canceled || !saveRes.filePath) {
    return { canceled: true };
  }
  // 只有经主进程原生保存对话框获得用户亲选路径后才以 confirmed=true 执行导出。
  const res = await backend.exportAccountsBackup(saveRes.filePath, true, accountIds);
  return { canceled: false, count: res.count };
}
