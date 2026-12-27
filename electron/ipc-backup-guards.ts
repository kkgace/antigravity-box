/**
 * AntigravityBox — P0-4 安全备份与迁移 IPC 路径守卫（纯 Node，便于单测）。
 * 遵循 C-01 / H-01 / M-02 安全基线：
 * 1. 严禁渲染层直接传入任何文件系统路径（写路径或读路径均必须由主进程原生系统对话框选定）；
 * 2. 导入预览向渲染层颁发有时效的不透明 `previewToken`（绑定磁盘 `.zip` 路径与 SHA-256 指纹），
 *    确认恢复时仅凭 `previewToken` 执行并二次校验文件未被调包或篡改。
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type {
  BackupCreateOptions,
  BackupCreateResult,
  BackupScope,
  McpSecretMode,
  RestoreConflictStrategy,
  RestoreExecutionResult,
  RestorePreviewResult,
} from '../core/backup-migration.js';

export interface BackupSaveDialogResult {
  canceled: boolean;
  filePath?: string;
}

export interface BackupOpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface BackupDialogHost {
  showSaveDialog: (options: {
    title: string;
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<BackupSaveDialogResult>;
  showOpenDialog: (options: {
    title: string;
    properties: Array<'openFile'>;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<BackupOpenDialogResult>;
}

export interface BackupMigrationBackend {
  createBackupArchive(
    targetZipPath: string,
    options: Omit<BackupCreateOptions, 'targetZipPath' | 'geminiDir' | 'stateDir'>,
  ): Promise<BackupCreateResult>;
  previewBackupRestore(
    zipPath: string,
    options?: { selectedScopes?: BackupScope[] },
  ): Promise<RestorePreviewResult>;
  restoreBackupArchive(
    zipPath: string,
    options: {
      conflictStrategy: RestoreConflictStrategy;
      selectedScopes?: BackupScope[];
      expectedArchiveSha256?: string;
    },
  ): Promise<RestoreExecutionResult>;
}

const FORBIDDEN_RENDERER_PATH_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filePath',
  'filePaths',
  'targetPath',
  'targetZipPath',
  'zipPath',
  'outputPath',
  'destPath',
  'destination',
  'dir',
  'directory',
]);

/** H-01 / M-02: 严禁渲染层绕过主进程原生对话框传入任意文件系统路径。 */
export function assertNoRendererPathPayload(payload: Record<string, unknown> | null | undefined): void {
  if (!payload || typeof payload !== 'object') return;
  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_RENDERER_PATH_KEYS.has(key) && payload[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件路径，必须通过主进程原生文件对话框选择');
    }
  }
}

export function buildDefaultBackupFilename(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  return `antigravity-backup-${stamp}.zip`;
}

export interface BackupPreviewTokenRecord {
  zipPath: string;
  archiveSha256: string;
  createdAt: number;
}

const PREVIEW_TOKEN_TTL_MS = 15 * 60_000;
const MAX_PREVIEW_TOKENS = 16;

export class BackupPreviewTokenStore {
  private readonly tokens = new Map<string, BackupPreviewTokenRecord>();

  private prune(nowMs: number): void {
    for (const [token, rec] of this.tokens.entries()) {
      if (nowMs - rec.createdAt > PREVIEW_TOKEN_TTL_MS) {
        this.tokens.delete(token);
      }
    }
    while (this.tokens.size > MAX_PREVIEW_TOKENS) {
      const oldestKey = this.tokens.keys().next().value;
      if (!oldestKey) break;
      this.tokens.delete(oldestKey);
    }
  }

  issue(zipPath: string, archiveSha256: string, nowMs = Date.now()): string {
    this.prune(nowMs);
    const token = randomUUID();
    this.tokens.set(token, { zipPath, archiveSha256, createdAt: nowMs });
    return token;
  }

  get(token: unknown, nowMs = Date.now()): BackupPreviewTokenRecord | null {
    this.prune(nowMs);
    if (typeof token !== 'string' || !token.trim()) return null;
    const rec = this.tokens.get(token.trim());
    if (!rec) return null;
    if (nowMs - rec.createdAt > PREVIEW_TOKEN_TTL_MS) {
      this.tokens.delete(token.trim());
      return null;
    }
    return rec;
  }

  delete(token: unknown): void {
    if (typeof token === 'string' && token.trim()) {
      this.tokens.delete(token.trim());
    }
  }
}

function parseOptionalTimestampMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error('无效的时间范围参数');
}

function parseScopesInput(raw: unknown): BackupScope[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('请至少勾选一个备份模块');
  }
  const valid = new Set<BackupScope>(['conversations', 'global_config', 'box_data']);
  const out: BackupScope[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !valid.has(item as BackupScope)) {
      throw new Error(`无效的备份模块: ${String(item)}`);
    }
    if (!out.includes(item as BackupScope)) out.push(item as BackupScope);
  }
  return out;
}

/** 创建快照备份：强制通过主进程原生保存对话框获取 `.zip` 输出路径。 */
export async function handleBackupCreate(
  payload: Record<string, unknown> | null | undefined,
  backend: BackupMigrationBackend,
  dialogs: BackupDialogHost,
): Promise<Record<string, unknown>> {
  assertNoRendererPathPayload(payload);
  const scopes = parseScopesInput(payload?.scopes);
  const mcpSecretMode: McpSecretMode = payload?.mcpSecretMode === 'full_local'
    ? 'full_local'
    : 'redacted_template';
  const confirmFullMcpSecrets = payload?.confirmFullMcpSecrets === true;
  if (mcpSecretMode === 'full_local' && !confirmFullMcpSecrets) {
    throw new Error('选择「本机完整保留」MCP 密钥模式前必须经过二次确认');
  }

  const conversationSinceMs = parseOptionalTimestampMs(payload?.conversationSinceMs);
  const conversationUntilMs = parseOptionalTimestampMs(payload?.conversationUntilMs);
  if (conversationSinceMs !== null && conversationUntilMs !== null && conversationSinceMs > conversationUntilMs) {
    throw new Error('对话时间范围无效：起始时间不能晚于结束时间');
  }

  const saveRes = await dialogs.showSaveDialog({
    title: '保存 AntigravityBox 安全备份 (.zip)',
    defaultPath: buildDefaultBackupFilename(),
    filters: [{ name: 'AntigravityBox 备份归档 (ZIP)', extensions: ['zip'] }],
  });
  if (saveRes.canceled || !saveRes.filePath) {
    return { canceled: true };
  }

  const created = await backend.createBackupArchive(saveRes.filePath, {
    scopes,
    mcpSecretMode,
    confirmFullMcpSecrets,
    conversationSinceMs,
    conversationUntilMs,
  });

  return {
    canceled: false,
    archiveName: basename(created.zipPath),
    zipBytes: created.zipBytes,
    entryCount: created.entryCount,
    totalUncompressedBytes: created.totalUncompressedBytes,
    scopes: created.scopes,
    mcpSecretMode: created.mcpSecretMode,
    redactedMcpFieldCount: created.redactedMcpFieldCount,
    skippedCount: created.skippedEntries.length,
    createdAt: created.manifest.createdAt,
  };
}

/** 预览导入差异：强制通过主进程原生打开对话框选择 `.zip`，返回不透明 `previewToken` 与差异报告。 */
export async function handleBackupPreviewRestore(
  payload: Record<string, unknown> | null | undefined,
  backend: BackupMigrationBackend,
  dialogs: BackupDialogHost,
  tokenStore: BackupPreviewTokenStore,
): Promise<Record<string, unknown>> {
  assertNoRendererPathPayload(payload);
  const selectedScopes = Array.isArray(payload?.selectedScopes) && payload.selectedScopes.length > 0
    ? parseScopesInput(payload.selectedScopes)
    : undefined;

  const pick = await dialogs.showOpenDialog({
    title: '选择要恢复的 AntigravityBox 备份归档 (.zip)',
    properties: ['openFile'],
    filters: [{ name: 'AntigravityBox 备份归档 (ZIP)', extensions: ['zip'] }],
  });
  if (pick.canceled || !Array.isArray(pick.filePaths) || pick.filePaths.length === 0 || !pick.filePaths[0]) {
    return { canceled: true };
  }

  const zipPath = pick.filePaths[0];
  const preview = await backend.previewBackupRestore(zipPath, { selectedScopes });
  const previewToken = tokenStore.issue(zipPath, preview.archiveSha256);

  return {
    canceled: false,
    previewToken,
    archiveName: basename(zipPath),
    preview,
  };
}

/** 执行确认恢复：仅凭主进程签发的 `previewToken` 与冲突策略恢复，拒绝渲染层直传路径。 */
export async function handleBackupExecuteRestore(
  payload: Record<string, unknown> | null | undefined,
  backend: BackupMigrationBackend,
  tokenStore: BackupPreviewTokenStore,
): Promise<Record<string, unknown>> {
  assertNoRendererPathPayload(payload);
  const token = payload?.previewToken;
  const record = tokenStore.get(token);
  if (!record) {
    throw new Error('导入预览已过期或无效，请重新选择备份归档并预览后再恢复');
  }

  const rawStrategy = payload?.conflictStrategy;
  if (rawStrategy !== 'skip' && rawStrategy !== 'keep_copy' && rawStrategy !== 'overwrite') {
    throw new Error('请选择有效的冲突处理策略（跳过 / 保留副本 / 覆盖）');
  }
  const selectedScopes = Array.isArray(payload?.selectedScopes) && payload.selectedScopes.length > 0
    ? parseScopesInput(payload.selectedScopes)
    : undefined;

  const result = await backend.restoreBackupArchive(record.zipPath, {
    conflictStrategy: rawStrategy,
    selectedScopes,
    expectedArchiveSha256: record.archiveSha256,
  });

  tokenStore.delete(token);
  return {
    restored: true,
    conflictStrategy: result.conflictStrategy,
    writtenCount: result.writtenCount,
    newCount: result.newCount,
    overwrittenCount: result.overwrittenCount,
    copiedCount: result.copiedCount,
    skippedCount: result.skippedCount,
    writtenBytes: result.writtenBytes,
    copiedFiles: result.copiedFiles,
    trashSnapshotId: result.trashSnapshotId,
    movedToSystemTrash: result.movedToSystemTrash,
  };
}
