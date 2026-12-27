/**
 * AntigravityBox — P0-3 `agy` CLI 零依赖状态栏 IPC 功能域（纯 Node，便于单测）。
 *
 * 硬安全边界：
 * 1. 严禁渲染层传入任意磁盘路径（`path` / `settingsPath` / `stateDir` / `cliScriptPath` / `nodePath` 等）；
 * 2. 始终由主进程后端注入受信任的 `stateDir`、`geminiDir` 与已编译 `dist/core/cli-statusline.js` 路径；
 * 3. 返回给渲染层的响应严格剥离本机绝对路径，仅保留脱敏展示路径与结构化状态。
 */
import {
  getStatuslineStatus,
  installCliStatusline,
  previewCliStatusline,
  resolveDefaultCliStatuslineScriptPath,
  rollbackCliStatuslineBackup,
  uninstallCliStatusline,
} from '../core/agy-statusline-installer.js';
import {
  normalizeStatuslineTheme,
  type StatuslineTheme,
} from '../core/cli-statusline.js';
import type { IpcDomainHandler, IpcDomainModule } from './ipc-domain-registry.js';
import { redactWindowsPaths } from './security.js';

export const STATUSLINE_IPC_CHANNELS = Object.freeze({
  status: 'agy_statusline_status',
  install: 'agy_statusline_install',
  uninstall: 'agy_statusline_uninstall',
  rollback: 'agy_statusline_rollback',
  preview: 'agy_statusline_preview',
} as const);

const FORBIDDEN_STATUSLINE_PATH_KEYS = new Set([
  'path',
  'paths',
  'filePath',
  'filePaths',
  'settingsPath',
  'trustedRoot',
  'stateDir',
  'snapshotPath',
  'cliScriptPath',
  'scriptPath',
  'nodePath',
  'geminiDir',
  'dir',
  'directory',
  'rootDir',
  'targetPath',
  'outputPath',
  'savePath',
  'backupPath',
  'dest',
  'destPath',
  'destination',
]);

const SNAPSHOT_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;

export interface StatuslineIpcContext {
  getStateDir: () => string;
  getGeminiDir: () => string;
  getCliScriptPath?: () => string;
  getNodePath?: () => string | undefined;
}

/** 拒绝渲染层传入任意磁盘路径参数，确保所有读写目标均由后端受信任路径决定。 */
export function assertNoStatuslinePathPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_STATUSLINE_PATH_KEYS.has(key) && rec[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件系统路径');
    }
  }
}

function parseOptionalSnapshotId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error('invalid snapshotId');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SNAPSHOT_ID_RE.test(trimmed)) {
    throw new Error('invalid snapshotId');
  }
  return trimmed;
}

function resolveTrustedOptions(ctx: StatuslineIpcContext) {
  const stateDir = ctx.getStateDir();
  const geminiDir = ctx.getGeminiDir();
  const cliScriptPath = ctx.getCliScriptPath?.() || resolveDefaultCliStatuslineScriptPath();
  const nodePath = ctx.getNodePath?.();
  return {
    stateDir,
    geminiDir,
    cliScriptPath,
    ...(nodePath ? { nodePath } : {}),
  };
}

function projectStatusForRenderer(raw: Awaited<ReturnType<typeof getStatuslineStatus>>) {
  return {
    installed: raw.installed,
    managedByAntigravityBox: raw.managedByAntigravityBox,
    hasCustomStatusline: raw.hasCustomStatusline,
    theme: raw.theme,
    displayPath: raw.displayPath,
    settingsExists: raw.settingsExists,
    snapshotStatus: raw.snapshotStatus,
    snapshotUpdatedAtMs: raw.snapshotUpdatedAtMs,
    snapshotAgeMs: raw.snapshotAgeMs,
    cliScriptExists: raw.cliScriptExists,
    backupCount: raw.backupCount,
    latestBackupId: raw.latestBackupId,
    warnings: raw.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
  };
}

export function createStatuslineIpcHandlers(
  ctx: StatuslineIpcContext,
): Record<(typeof STATUSLINE_IPC_CHANNELS)[keyof typeof STATUSLINE_IPC_CHANNELS], IpcDomainHandler> {
  return {
    [STATUSLINE_IPC_CHANNELS.status]: async (payload: unknown) => {
      assertNoStatuslinePathPayload(payload);
      const trusted = resolveTrustedOptions(ctx);
      const raw = await getStatuslineStatus(trusted);
      return { status: projectStatusForRenderer(raw) };
    },

    [STATUSLINE_IPC_CHANNELS.install]: async (payload: unknown) => {
      assertNoStatuslinePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const theme: StatuslineTheme = normalizeStatuslineTheme(
        typeof rec.theme === 'string' ? rec.theme : undefined,
      );
      const overwriteCustom = rec.overwriteCustom === true;
      const trusted = resolveTrustedOptions(ctx);
      const result = await installCliStatusline({
        ...trusted,
        theme,
        overwriteCustom,
      });
      const latest = await getStatuslineStatus(trusted);
      return {
        installed: result.installed,
        updated: result.updated,
        installStatus: result.status,
        theme: result.theme,
        displayPath: result.displayPath,
        snapshotId: result.snapshotId,
        existedBefore: result.existedBefore,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectStatusForRenderer(latest),
      };
    },

    [STATUSLINE_IPC_CHANNELS.uninstall]: async (payload: unknown) => {
      assertNoStatuslinePathPayload(payload);
      const trusted = resolveTrustedOptions(ctx);
      const result = await uninstallCliStatusline(trusted);
      const latest = await getStatuslineStatus(trusted);
      return {
        uninstalled: result.uninstalled,
        existed: result.existed,
        uninstallStatus: result.status,
        displayPath: result.displayPath,
        snapshotId: result.snapshotId,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectStatusForRenderer(latest),
      };
    },

    [STATUSLINE_IPC_CHANNELS.rollback]: async (payload: unknown) => {
      assertNoStatuslinePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const snapshotId = parseOptionalSnapshotId(rec.snapshotId);
      const trusted = resolveTrustedOptions(ctx);
      const result = await rollbackCliStatuslineBackup({
        ...trusted,
        ...(snapshotId ? { snapshotId } : {}),
      });
      const latest = await getStatuslineStatus(trusted);
      return {
        restored: result.restored,
        snapshotId: result.snapshotId,
        displayPath: result.displayPath,
        removedCreatedFile: result.removedCreatedFile,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectStatusForRenderer(latest),
      };
    },

    [STATUSLINE_IPC_CHANNELS.preview]: async (payload: unknown) => {
      assertNoStatuslinePathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const theme: StatuslineTheme = normalizeStatuslineTheme(
        typeof rec.theme === 'string' ? rec.theme : undefined,
      );
      const noColor = rec.noColor === true;
      const trusted = resolveTrustedOptions(ctx);
      const preview = await previewCliStatusline({
        stateDir: trusted.stateDir,
        theme,
        noColor,
      });
      return { preview };
    },
  };
}

export function createStatuslineIpcDomain(ctx: StatuslineIpcContext): IpcDomainModule {
  return {
    domain: 'statusline',
    handlers: createStatuslineIpcHandlers(ctx),
  };
}

export const STATUSLINE_IPC_DOMAIN = Object.freeze({
  domain: 'statusline',
  channels: STATUSLINE_IPC_CHANNELS,
  createHandlers: createStatuslineIpcHandlers,
  createDomain: createStatuslineIpcDomain,
});
