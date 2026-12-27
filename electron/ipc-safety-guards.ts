/**
 * AntigravityBox — P1-1 安全护栏中心 IPC 功能域与安全守卫（纯 Node，便于单测）。
 *
 * 遵循 Wave 0 `electron/ipc-domain-registry.ts` 协议，供 Wave 2 收口集成直接注册进
 * `BUILTIN_EXTENSION_DOMAINS`。
 *
 * 硬安全边界：
 * 1. 严禁渲染层传入任意磁盘路径（`path` / `workspacePath` / `hooksPath` / `dir` / `stateDir` 等）；
 * 2. 所有工作区操作仅接受不透明 `workspaceId` 并强制核验主进程工作区白名单，拒绝路径穿越与越界访问；
 * 3. 所有返回给渲染层的响应均剥离本机绝对路径与明文密钥，仅保留展示路径、相对路径与脱敏审计摘要；
 * 4. 严格默认关闭：仅当用户显式触发 `safety_hook_install` 时才稀疏写入宿主 `hooks.json`。
 */
import {
  getSafetyNetStatus,
  installSafetyNetHook,
  resolveDefaultSafetyNetHookScriptPath,
  rollbackSafetyNetHooksBackup,
  uninstallSafetyNetHook,
  updateSafetyNetProfile,
  type SafetyNetHookStatus,
} from '../core/hooks-installer.js';
import {
  SAFETY_NET_PROFILES,
  readSafetyAuditLog,
  type SafetyNetAction,
  type SafetyNetProfile,
} from '../core/safety-net-hook.js';
import {
  applyAiExcludeSuggestions,
  rollbackAiExcludeBackup,
  scanWorkspaceSecretShield,
  type WorkspaceSecretShieldReport,
} from '../core/secret-shield.js';
import type { ReparsePointChecker } from '../windows/paths.js';
import type { IpcDomainHandler, IpcDomainModule } from './ipc-domain-registry.js';
import { redactWindowsPaths } from './security.js';

export const SAFETY_IPC_CHANNELS = Object.freeze({
  secretScan: 'safety_secret_scan',
  aiExcludeApply: 'safety_aiexclude_apply',
  aiExcludeRollback: 'safety_aiexclude_rollback',
  hookStatus: 'safety_hook_status',
  hookInstall: 'safety_hook_install',
  hookUpdateProfile: 'safety_hook_update_profile',
  hookUninstall: 'safety_hook_uninstall',
  hookRollback: 'safety_hook_rollback',
  auditLogs: 'safety_audit_logs',
} as const);

const FORBIDDEN_SAFETY_PATH_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filePath',
  'filePaths',
  'workspacePath',
  'workspacePaths',
  'workspaceDir',
  'workspaceDirs',
  'dir',
  'directory',
  'rootDir',
  'trustedRoot',
  'hooksPath',
  'settingsPath',
  'configPath',
  'auditLogPath',
  'scriptPath',
  'hookScriptPath',
  'nodePath',
  'stateDir',
  'geminiDir',
  'targetPath',
  'outputPath',
  'savePath',
  'backupPath',
  'dest',
  'destPath',
  'destination',
]);

const OPAQUE_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;
const RULE_ID_RE = /^[a-zA-Z0-9._-]{2,64}$/;
const VALID_AUDIT_ACTIONS = new Set<string>(['all', 'allow', 'block', 'audit', 'degraded']);

export interface SafetyWorkspaceRef {
  id: string;
  label: string;
  path: string;
  source?: 'ledger' | 'custom';
  exists?: boolean;
}

export interface SafetyIpcContext {
  getStateDir: () => string;
  getGeminiDir: () => string;
  getWorkspaces: () => Promise<readonly SafetyWorkspaceRef[]> | readonly SafetyWorkspaceRef[];
  getHookScriptPath?: () => string;
  getNodePath?: () => string | undefined;
  checkFileOwner?: ReparsePointChecker;
}

/** 拒绝渲染层传入任何文件系统路径字段，防止绕过白名单直接读写任意本地目录。 */
export function assertNoSafetyPathPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_SAFETY_PATH_KEYS.has(key) && rec[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件系统路径');
    }
  }
}

/** 校验不透明工作区 ID，拒绝路径分隔符、相对跳转与非法控制字符。 */
export function validateSafetyWorkspaceId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('无效的工作区标识');
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    !OPAQUE_ID_RE.test(trimmed)
  ) {
    throw new Error('无效的工作区标识');
  }
  return trimmed;
}

function parseOptionalSnapshotId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error('invalid snapshotId');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!OPAQUE_ID_RE.test(trimmed) || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw new Error('invalid snapshotId');
  }
  return trimmed;
}

function parseStrictProfile(raw: unknown, allowUndefined: boolean): SafetyNetProfile | undefined {
  if (raw === undefined || raw === null || raw === '') {
    if (allowUndefined) return undefined;
    throw new Error('缺少或无效的安全网策略档位（仅支持 strict / balanced / audit_only）');
  }
  if (typeof raw !== 'string') {
    throw new Error('无效的安全网策略档位（仅支持 strict / balanced / audit_only）');
  }
  const lower = raw.trim().toLowerCase();
  if (!(SAFETY_NET_PROFILES as readonly string[]).includes(lower)) {
    throw new Error('无效的安全网策略档位（仅支持 strict / balanced / audit_only）');
  }
  return lower as SafetyNetProfile;
}

function parseOptionalAllowRuleIds(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error('invalid allowRuleIds');
  }
  if (raw.length > 64) {
    throw new Error('allowRuleIds exceeds limit');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !RULE_ID_RE.test(item.trim())) {
      throw new Error('invalid ruleId in allowRuleIds');
    }
    out.push(item.trim());
  }
  return [...new Set(out)];
}

function parseOptionalPatterns(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error('invalid patterns');
  }
  if (raw.length > 64) {
    throw new Error('patterns exceeds limit');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error('invalid pattern entry');
    }
    const trimmed = item.trim();
    // eslint-disable-next-line no-control-regex
    if (!trimmed || trimmed.length > 260 || /[\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('..') || /^[A-Za-z]:/.test(trimmed)) {
      throw new Error('invalid pattern entry');
    }
    out.push(trimmed);
  }
  return out;
}

function resolveTrustedHookOptions(ctx: SafetyIpcContext) {
  const stateDir = ctx.getStateDir();
  const geminiDir = ctx.getGeminiDir();
  const hookScriptPath = ctx.getHookScriptPath?.() || resolveDefaultSafetyNetHookScriptPath();
  const nodePath = ctx.getNodePath?.();
  return {
    stateDir,
    geminiDir,
    hookScriptPath,
    ...(nodePath ? { nodePath } : {}),
    ...(ctx.checkFileOwner ? { checkFileOwner: ctx.checkFileOwner } : {}),
  };
}

function projectHookStatusForRenderer(raw: SafetyNetHookStatus) {
  return {
    installed: raw.installed,
    enabled: raw.enabled,
    managedByAntigravityBox: raw.managedByAntigravityBox,
    profile: raw.profile,
    displayPath: raw.displayPath,
    hooksFileExists: raw.hooksFileExists,
    otherPreToolUseCount: raw.otherPreToolUseCount,
    hookScriptExists: raw.hookScriptExists,
    backupCount: raw.backupCount,
    latestBackupId: raw.latestBackupId,
    warnings: raw.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
  };
}

function projectSecretReportForRenderer(report: WorkspaceSecretShieldReport) {
  return {
    workspaceId: report.workspaceId ?? null,
    workspaceLabel: report.workspaceLabel,
    scannedAt: report.scannedAt,
    aiExcludeExists: report.aiExcludeExists,
    gitIgnoreExists: report.gitIgnoreExists,
    findings: report.findings,
    summary: report.summary,
    suggestedPatterns: report.suggestedPatterns,
    missingPatterns: report.missingPatterns,
    backupCount: report.backupCount,
    latestBackupId: report.latestBackupId,
    warnings: report.warnings.map((w) => redactWindowsPaths(w, '[路径]')),
  };
}

async function resolveWhitelistedWorkspace(
  ctx: SafetyIpcContext,
  rawWorkspaceId: unknown,
): Promise<SafetyWorkspaceRef> {
  const workspaceId = validateSafetyWorkspaceId(rawWorkspaceId);
  const workspaces = await Promise.resolve(ctx.getWorkspaces());
  const match = workspaces.find((w) => w && w.id === workspaceId);
  if (!match || typeof match.path !== 'string' || !match.path.trim()) {
    throw new Error('目标工作区不在受信任白名单中');
  }
  return match;
}

export function createSafetyIpcHandlers(
  ctx: SafetyIpcContext,
): Record<(typeof SAFETY_IPC_CHANNELS)[keyof typeof SAFETY_IPC_CHANNELS], IpcDomainHandler> {
  return {
    [SAFETY_IPC_CHANNELS.secretScan]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;
      const allWorkspaces = await Promise.resolve(ctx.getWorkspaces());
      const stateDir = ctx.getStateDir();

      const rawWsId = rec.workspaceId;
      let targetWorkspaces: readonly SafetyWorkspaceRef[];
      if (rawWsId !== undefined && rawWsId !== null && rawWsId !== '' && rawWsId !== 'all') {
        const matched = await resolveWhitelistedWorkspace(ctx, rawWsId);
        targetWorkspaces = [matched];
      } else {
        targetWorkspaces = allWorkspaces;
      }

      const reports = [];
      for (const ws of targetWorkspaces) {
        try {
          const report = await scanWorkspaceSecretShield(ws.path, {
            workspaceId: ws.id,
            workspaceLabel: ws.label,
            stateDir,
            checkFileOwner: ctx.checkFileOwner,
          });
          reports.push(projectSecretReportForRenderer(report));
        } catch (err) {
          reports.push({
            workspaceId: ws.id,
            workspaceLabel: ws.label,
            scannedAt: new Date().toISOString(),
            aiExcludeExists: false,
            gitIgnoreExists: false,
            findings: [],
            summary: {
              totalSensitiveFiles: 0,
              exposedCount: 0,
              gitignoreOnlyCount: 0,
              protectedCount: 0,
              highRiskCount: 0,
              scannedFiles: 0,
              skippedSymlinks: 0,
              truncated: false,
            },
            suggestedPatterns: [],
            missingPatterns: [],
            backupCount: 0,
            latestBackupId: null,
            warnings: [redactWindowsPaths(err instanceof Error ? err.message : String(err), '[路径]')],
          });
        }
      }

      return {
        workspaces: allWorkspaces.map((w) => ({
          id: w.id,
          label: w.label,
          source: w.source ?? 'custom',
          exists: w.exists !== false,
        })),
        reports,
      };
    },

    [SAFETY_IPC_CHANNELS.aiExcludeApply]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;
      const ws = await resolveWhitelistedWorkspace(ctx, rec.workspaceId);
      const patterns = parseOptionalPatterns(rec.patterns);
      const stateDir = ctx.getStateDir();

      const result = await applyAiExcludeSuggestions(ws.path, {
        ...(patterns ? { patterns } : {}),
        stateDir,
        checkFileOwner: ctx.checkFileOwner,
      });

      const updatedReport = await scanWorkspaceSecretShield(ws.path, {
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        stateDir,
        checkFileOwner: ctx.checkFileOwner,
      });

      return {
        applied: result.applied,
        created: result.created,
        addedPatterns: result.addedPatterns,
        snapshotId: result.snapshotId,
        displayPath: result.displayPath,
        message: redactWindowsPaths(result.message, '[路径]'),
        report: projectSecretReportForRenderer(updatedReport),
      };
    },

    [SAFETY_IPC_CHANNELS.aiExcludeRollback]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;
      const ws = await resolveWhitelistedWorkspace(ctx, rec.workspaceId);
      const snapshotId = parseOptionalSnapshotId(rec.snapshotId);
      const stateDir = ctx.getStateDir();

      const result = await rollbackAiExcludeBackup(ws.path, {
        ...(snapshotId ? { snapshotId } : {}),
        stateDir,
        checkFileOwner: ctx.checkFileOwner,
      });

      const updatedReport = await scanWorkspaceSecretShield(ws.path, {
        workspaceId: ws.id,
        workspaceLabel: ws.label,
        stateDir,
        checkFileOwner: ctx.checkFileOwner,
      });

      return {
        restored: result.restored,
        snapshotId: result.snapshotId,
        removedCreatedFile: result.removedCreatedFile,
        displayPath: result.displayPath,
        message: redactWindowsPaths(result.message, '[路径]'),
        report: projectSecretReportForRenderer(updatedReport),
      };
    },

    [SAFETY_IPC_CHANNELS.hookStatus]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const trusted = resolveTrustedHookOptions(ctx);
      const raw = await getSafetyNetStatus(trusted);
      return { status: projectHookStatusForRenderer(raw) };
    },

    [SAFETY_IPC_CHANNELS.hookInstall]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;
      const profile = parseStrictProfile(rec.profile, true) ?? 'balanced';
      const allowRuleIds = parseOptionalAllowRuleIds(rec.allowRuleIds);
      const trusted = resolveTrustedHookOptions(ctx);

      const result = await installSafetyNetHook({
        ...trusted,
        profile,
        ...(allowRuleIds ? { allowRuleIds } : {}),
      });
      const latest = await getSafetyNetStatus(trusted);

      return {
        installed: result.installed,
        updated: result.updated,
        installStatus: result.status,
        profile: result.profile,
        displayPath: result.displayPath,
        snapshotId: result.snapshotId,
        existedBefore: result.existedBefore,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectHookStatusForRenderer(latest),
      };
    },

    [SAFETY_IPC_CHANNELS.hookUpdateProfile]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;
      const profile = parseStrictProfile(rec.profile, false)!;
      const allowRuleIds = parseOptionalAllowRuleIds(rec.allowRuleIds);
      const trusted = resolveTrustedHookOptions(ctx);

      const result = await updateSafetyNetProfile({
        ...trusted,
        profile,
        ...(allowRuleIds ? { allowRuleIds } : {}),
      });
      const latest = await getSafetyNetStatus(trusted);

      return {
        updated: result.updated,
        profile: result.profile,
        hooksSynced: result.hooksSynced,
        snapshotId: result.snapshotId,
        displayPath: result.displayPath,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectHookStatusForRenderer(latest),
      };
    },

    [SAFETY_IPC_CHANNELS.hookUninstall]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const trusted = resolveTrustedHookOptions(ctx);
      const result = await uninstallSafetyNetHook(trusted);
      const latest = await getSafetyNetStatus(trusted);

      return {
        uninstalled: result.uninstalled,
        existed: result.existed,
        uninstallStatus: result.status,
        displayPath: result.displayPath,
        snapshotId: result.snapshotId,
        preservedOtherHooks: result.preservedOtherHooks,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectHookStatusForRenderer(latest),
      };
    },

    [SAFETY_IPC_CHANNELS.hookRollback]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;
      const snapshotId = parseOptionalSnapshotId(rec.snapshotId);
      const trusted = resolveTrustedHookOptions(ctx);

      const result = await rollbackSafetyNetHooksBackup({
        ...trusted,
        ...(snapshotId ? { snapshotId } : {}),
      });
      const latest = await getSafetyNetStatus(trusted);

      return {
        restored: result.restored,
        snapshotId: result.snapshotId,
        displayPath: result.displayPath,
        removedCreatedFile: result.removedCreatedFile,
        message: redactWindowsPaths(result.message, '[路径]'),
        status: projectHookStatusForRenderer(latest),
      };
    },

    [SAFETY_IPC_CHANNELS.auditLogs]: async (payload: unknown) => {
      assertNoSafetyPathPayload(payload);
      const rec = (payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {}) as Record<string, unknown>;

      let limit = 100;
      if (rec.limit !== undefined && rec.limit !== null) {
        const n = Number(rec.limit);
        if (!Number.isFinite(n) || n < 1) {
          throw new Error('invalid limit');
        }
        limit = Math.max(1, Math.min(500, Math.floor(n)));
      }

      let action: SafetyNetAction | 'all' = 'all';
      if (rec.action !== undefined && rec.action !== null && rec.action !== '') {
        if (typeof rec.action !== 'string' || !VALID_AUDIT_ACTIONS.has(rec.action)) {
          throw new Error('invalid action filter');
        }
        action = rec.action as SafetyNetAction | 'all';
      }

      let ruleId: string | undefined;
      if (rec.ruleId !== undefined && rec.ruleId !== null && rec.ruleId !== '') {
        if (typeof rec.ruleId !== 'string' || !RULE_ID_RE.test(rec.ruleId.trim())) {
          throw new Error('invalid ruleId filter');
        }
        ruleId = rec.ruleId.trim();
      }

      const audit = await readSafetyAuditLog({
        stateDir: ctx.getStateDir(),
        limit,
        action,
        ...(ruleId ? { ruleId } : {}),
      });

      return { audit };
    },
  };
}

export function createSafetyIpcDomain(ctx: SafetyIpcContext): IpcDomainModule {
  return {
    domain: 'safety',
    handlers: createSafetyIpcHandlers(ctx),
  };
}

export const SAFETY_IPC_DOMAIN = Object.freeze({
  domain: 'safety',
  channels: SAFETY_IPC_CHANNELS,
  createHandlers: createSafetyIpcHandlers,
  createDomain: createSafetyIpcDomain,
});
