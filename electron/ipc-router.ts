/**
 * AntigravityBox — IPC 命令路由器（Electron 主进程）。
 * 统一将渲染层请求分发到 Backend 与 HudService，所有异常均脱敏后返回，绝不泄漏明文凭证或本机绝对路径。
 */
import { writeFile } from 'node:fs/promises';
import { app, BrowserWindow, clipboard, dialog, nativeImage, shell } from 'electron';
import { Backend } from './backend.js';
import { HudService } from './hud.js';
import { sanitizeError } from '../core/files.js';
import {
  getGoogleThemePluginStatus,
  installGoogleThemePlugin,
  uninstallGoogleThemePlugin,
} from '../core/skin-plugin.js';
import {
  handleAccountExportBackup,
  handleAccountImportJson,
  handleAccountImportLocalScan,
  handleAccountScanLocal,
  type AccountTransferDialogHost,
} from './ipc-account-guards.js';
import {
  BackupPreviewTokenStore,
  handleBackupCreate,
  handleBackupExecuteRestore,
  handleBackupPreviewRestore,
  type BackupDialogHost,
} from './ipc-backup-guards.js';
import {
  assertNoCustomizationsPathPayload,
  handleCustomizationsMcpRollback,
  handleCustomizationsMcpUpdate,
  handleCustomizationsOpenItem,
  handleCustomizationsScan,
  handleCustomizationsWorkspaceAdd,
  handleCustomizationsWorkspaceRemove,
  type CustomizationsDialogHost,
  type CustomizationsShellHost,
} from './ipc-customizations-guards.js';
import {
  handleInsightsSavePng,
  validateInsightsPngPayload,
  type InsightsPngDialogHost,
} from './ipc-insights-guards.js';
import {
  deliverPromptTextSafely,
  exportPromptsViaDialog,
  importPromptsViaDialog,
  type PromptDialogHost,
} from './ipc-prompt-guards.js';
import {
  HANDOFF_IPC_DOMAIN,
  createHandoffIpcHandlers,
} from './ipc-handoff-guards.js';
import {
  STATUSLINE_IPC_DOMAIN,
  createStatuslineIpcDomain,
} from './ipc-statusline-domain.js';
import { createSafetyIpcDomain } from './ipc-safety-guards.js';
import { createGovernanceIpcDomain } from './ipc-governance-guards.js';
import { createWorkSummaryIpcDomain } from './ipc-work-summary-domain.js';
import { resolveDefaultCliStatuslineScriptPath } from '../core/agy-statusline-installer.js';
import { extractPromptVariables } from '../core/prompt-library.js';
import {
  createIpcDomainRegistry,
  type IpcCommandDispatcher,
  type IpcDomainHandler,
  type IpcDomainModule,
  type IpcDomainRegistry,
} from './ipc-domain-registry.js';
import { redactWindowsPaths, sanitizeExportPayload } from './security.js';

export type { IpcCommandDispatcher, IpcDomainHandler, IpcDomainModule, IpcDomainRegistry };

export interface IpcRouterContext {
  readonly backend: Backend;
  readonly hud?: HudService;
  readonly hooks: RouterHooks;
  readonly getDialogTarget: () => BrowserWindow | undefined;
}

export type IpcDomainModuleFactory = (ctx: IpcRouterContext) => IpcDomainModule;

export interface RouterHooks {
  getDialogTarget?: () => BrowserWindow | null;
  backupDialogs?: BackupDialogHost;
  customizationsDialogs?: CustomizationsDialogHost;
  customizationsShell?: CustomizationsShellHost;
  insightsPngDialogs?: InsightsPngDialogHost;
  promptDialogs?: PromptDialogHost;
  onPrivacyMaskChanged?: (enabled: boolean) => void;
  onAntigravityLaunching?: () => Promise<number | undefined> | number | undefined;
  onAntigravityLaunchFailed?: (token?: number) => void;
  onPreviewBootSplash?: () => Promise<void> | void;
  launchAntigravity?: () => Promise<{ launched: boolean; alreadyRunning: boolean }>;
  getAgentNotifyLogs?: () => unknown[];
  openPromptPicker?: (context?: { targetId?: string; paneSlotId?: string }) => void;
  closePromptPicker?: () => void;
  getPromptShortcutStatus?: () => { shortcut: string; enabled: boolean; registered: boolean; error: string | null };
  /** 可选扩展 IPC 功能域模块（静态模块或基于路由上下文的工厂函数），供 Wave 1/Wave 2 或测试按需挂载。 */
  domains?: readonly (IpcDomainModule | IpcDomainModuleFactory)[];
}

/** 内置扩展功能域挂载点：Wave 1 注册 P0-1 Handoff 与 P0-3 CLI Statusline，Wave 2 注册 P1-1 Safety / P1-2 Governance / P1-3 Work Summary。 */
const BUILTIN_EXTENSION_DOMAINS: readonly IpcDomainModuleFactory[] = [
  ({ backend, hud }) => ({
    domain: HANDOFF_IPC_DOMAIN.domain,
    handlers: createHandoffIpcHandlers({
      getConversationsDir: () => backend.getConversationsDir(),
      getGeminiDir: () => backend.geminiDir,
      getCustomizationsReport: (workspaceId) =>
        backend.scanCustomizations({ selectedWorkspaceId: workspaceId ?? null }).catch(() => null),
      getWorkspacePaths: (workspaceId) =>
        backend.getWorkspacePaths(workspaceId).catch(() => []),
      writeClipboard: (text) => clipboard.writeText(text),
      insertIntoChat: async (text, opts) => {
        if (!hud) return { ok: false, inserted: false, reason: 'hud_not_started' };
        return hud.insertPromptText(text, opts);
      },
    }),
  }),
  ({ backend }) =>
    createStatuslineIpcDomain({
      getStateDir: () => backend.stateDir,
      getGeminiDir: () => backend.geminiDir,
      getCliScriptPath: () => resolveDefaultCliStatuslineScriptPath(),
    }),
  ({ backend }) =>
    createSafetyIpcDomain({
      getStateDir: () => backend.stateDir,
      getGeminiDir: () => backend.geminiDir,
      getWorkspaces: () => backend.listTrustedWorkspaces(),
    }),
  ({ backend }) =>
    createGovernanceIpcDomain({
      getStateDir: () => backend.stateDir,
      getGeminiDir: () => backend.geminiDir,
      listWorkspaces: () => backend.listTrustedWorkspaces(),
    }),
  ({ backend, getDialogTarget }) =>
    createWorkSummaryIpcDomain({
      getStateDir: () => backend.stateDir,
      getConversationsDir: () => backend.getConversationsDir(),
      getPrivacyMasked: () => backend.getPrivacyMaskEnabledSync(),
      writeClipboard: (text) => clipboard.writeText(text),
      saveMarkdownFile: async (content, suggestedFileName) => {
        const checked = sanitizeExportPayload(suggestedFileName, content);
        if (!checked.ok) throw new Error(checked.error);
        const target = getDialogTarget();
        const dlgOpts = {
          defaultPath: checked.fileName,
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        };
        const dlgRes = target
          ? await dialog.showSaveDialog(target, dlgOpts)
          : await dialog.showSaveDialog(dlgOpts);
        if (dlgRes.canceled || !dlgRes.filePath) {
          return { saved: false, cancelled: true };
        }
        await writeFile(dlgRes.filePath, checked.content, 'utf8');
        return { saved: true, cancelled: false };
      },
    }),
];
void STATUSLINE_IPC_DOMAIN;

function sanitize(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return redactWindowsPaths(sanitizeError(msg), '[路径]').slice(0, 200);
}

export function createRouterRegistry(
  backend: Backend,
  hud?: HudService,
  hooks: RouterHooks = {},
): IpcDomainRegistry {
  const backupPreviewTokens = new BackupPreviewTokenStore();
  const resolveDialogTarget = (): BrowserWindow | undefined =>
    hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
  const resolveBackupDialogs = (): BackupDialogHost => {
    if (hooks.backupDialogs) return hooks.backupDialogs;
    const target = resolveDialogTarget();
    return {
      showSaveDialog: (opts) => target ? dialog.showSaveDialog(target, opts) : dialog.showSaveDialog(opts),
      showOpenDialog: (opts) => target ? dialog.showOpenDialog(target, opts) : dialog.showOpenDialog(opts),
    };
  };
  const resolveCustomizationsDialogs = (): CustomizationsDialogHost => {
    if (hooks.customizationsDialogs) return hooks.customizationsDialogs;
    const target = resolveDialogTarget();
    return {
      showOpenDirectoryDialog: (opts) => {
        const dlgOpts = { title: opts.title, properties: ['openDirectory' as const] };
        return target ? dialog.showOpenDialog(target, dlgOpts) : dialog.showOpenDialog(dlgOpts);
      },
    };
  };
  const resolveCustomizationsShell = (): CustomizationsShellHost => {
    if (hooks.customizationsShell) return hooks.customizationsShell;
    return {
      openPath: (targetPath) => shell.openPath(targetPath),
      showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
    };
  };

  const handlers: Record<string, IpcDomainHandler> = {
    ping: async () => ({ pid: process.pid }),
    status: async () => {
      const base = await backend.status();
      const hudStatus = hud ? await hud.status().catch(() => null) : null;
      if (!hudStatus) return base;
      const merged: Record<string, unknown> = {
        ...(base.status as Record<string, unknown>),
        ...hudStatus,
        // appVersion / activeAccountEmail 若后台探测到更完整的本地数据则保留非空值
        appVersion: (hudStatus.appVersion as string) || (base.status as Record<string, unknown>).appVersion || '',
        activeAccountEmail: (base.status as Record<string, unknown>).activeAccountEmail || '',
        activeFiveHourQuota: (base.status as Record<string, unknown>).activeFiveHourQuota ?? null,
        activeSubscriptionTier: (base.status as Record<string, unknown>).activeSubscriptionTier ?? 'FREE',
        liveAccountEmail: (base.status as Record<string, unknown>).liveAccountEmail ?? null,
        accountsRevision: (base.status as Record<string, unknown>).accountsRevision ?? '',
        remoteSessions: (hudStatus.remoteSessions as unknown[]) ?? (base.status as Record<string, unknown>).remoteSessions ?? [],
        hudSupported: true,
      };
      return { status: merged };
    },
    dashboard_summary: async () => backend.dashboardSummary(),
    box_version: async () => ({ version: app.getVersion() }),

    account_list: async (p) => backend.accountList({ forceLive: p?.force === true }),
    account_get: async (p) => {
      const acc = await backend.accountsManager.getAccount(String(p?.id ?? ''));
      return { ok: !!acc };
    },
    account_save_current: async () => {
      const account = await backend.accountsManager.saveCurrentAccount();
      return { account: { id: account.id, email: account.email, name: account.name ?? null } };
    },
    account_rename: async (p) => {
      const account = await backend.accountsManager.renameAccount(String(p?.id), String(p?.name ?? ''));
      return { id: account.id, name: account.name ?? null };
    },
    account_delete: async (p) => ({ removed: await backend.accountsManager.deleteAccount(String(p?.id)) }),
    account_reorder: async (p) => {
      const index = await backend.accountsManager.reorderAccounts(Array.isArray(p?.ids) ? p.ids.map(String) : []);
      return { order: index.accounts.map(a => a.id) };
    },
    account_import_json: async (p) => {
      const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const dialogs: AccountTransferDialogHost = {
        showOpenDialog: (opts) => target ? dialog.showOpenDialog(target, opts) : dialog.showOpenDialog(opts),
        showSaveDialog: (opts) => target ? dialog.showSaveDialog(target, opts) : dialog.showSaveDialog(opts),
      };
      return handleAccountImportJson(p, backend, dialogs);
    },
    account_scan_local: async (p) => handleAccountScanLocal(p, backend),
    account_import_local_scan: async (p) => handleAccountImportLocalScan(p, backend),
    account_export_backup: async (p) => {
      const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const dialogs: AccountTransferDialogHost = {
        showOpenDialog: (opts) => target ? dialog.showOpenDialog(target, opts) : dialog.showOpenDialog(opts),
        showSaveDialog: (opts) => target ? dialog.showSaveDialog(target, opts) : dialog.showSaveDialog(opts),
      };
      return handleAccountExportBackup(p, backend, dialogs);
    },

    quota_refresh: async (p) => {
      const id = String(p?.id ?? '');
      backend.invalidateProbeCache();
      const updated = await backend.accountsManager.refreshQuota(id);
      backend.invalidateProbeCache();
      void backend.recordQuotaSnapshot().catch(() => {});
      return { id: updated.id, refreshed: true };
    },
    quota_refresh_all: async () => {
      backend.invalidateProbeCache();
      const result = await backend.accountsManager.refreshAllQuotas();
      backend.invalidateProbeCache();
      void backend.recordQuotaSnapshot().catch(() => {});
      return result as unknown as Record<string, unknown>;
    },
    quota_equivalence: async (p) => backend.quotaEquivalence({
      accountId: typeof p?.accountId === 'string' ? p.accountId : undefined,
      environmentId: typeof p?.environmentId === 'string' ? p.environmentId : undefined,
      separateFamilies: p?.separateFamilies !== false,
      force: p?.force === true,
    }) as unknown as Record<string, unknown>,

    account_oauth_begin: async () => {
      const { id, url } = await backend.oauthLogin.begin();
      return { id, url };
    },
    account_oauth_status: async (p) => backend.oauthLogin.status(String(p?.id)) as unknown as Record<string, unknown>,
    account_oauth_cancel: async (p) => backend.oauthLogin.cancel(String(p?.id)) as unknown as Record<string, unknown>,

    usage_summary: async (p) => {
      const summary = await backend.usageSummary({
        force: p?.force === true,
        accountId: typeof p?.accountId === 'string' && p.accountId ? p.accountId : undefined,
        environmentId: typeof p?.environmentId === 'string' && p.environmentId ? p.environmentId : undefined,
        period: typeof p?.period === 'string' ? p.period : 'today',
        startDate: p?.startDate,
        endDate: p?.endDate,
        startSec: p?.startSec,
        endExclusiveSec: p?.endExclusiveSec,
        cycleWindow: p?.cycleWindow,
        cycleFamily: p?.cycleFamily,
        cycleResetTime: p?.cycleResetTime,
      });
      return { summary };
    },
    usage_events: async (p) => {
      const events = await backend.usageEvents({
        period: typeof p?.period === 'string' ? p.period : 'all',
        query: typeof p?.query === 'string' ? p.query : '',
        offset: Number(p?.offset ?? 0),
        limit: Math.min(1000, Math.max(1, Number(p?.limit ?? 200))),
        snapshotId: typeof p?.snapshotId === 'string' ? p.snapshotId : undefined,
        pinSnapshot: p?.pinSnapshot === true,
        force: p?.force === true,
        accountId: typeof p?.accountId === 'string' && p.accountId ? p.accountId : undefined,
        environmentId: typeof p?.environmentId === 'string' && p.environmentId ? p.environmentId : undefined,
        startDate: p?.startDate,
        endDate: p?.endDate,
        startSec: p?.startSec,
        endExclusiveSec: p?.endExclusiveSec,
        cycleWindow: p?.cycleWindow,
        cycleFamily: p?.cycleFamily,
        cycleResetTime: p?.cycleResetTime,
        cursor: typeof p?.cursor === 'string' && p.cursor.trim() ? p.cursor.trim() : undefined,
      });
      return { events };
    },
    usage_session_diagnostics: async (p) => {
      const diagnostics = await backend.usageSessionDiagnostics({
        period: typeof p?.period === 'string' ? p.period : 'all',
        query: typeof p?.query === 'string' ? p.query : '',
        sortBy: typeof p?.sortBy === 'string' ? p.sortBy : undefined,
        tagFilter: typeof p?.tagFilter === 'string' ? p.tagFilter : undefined,
        limit: p?.limit !== undefined ? Math.min(500, Math.max(1, Number(p.limit) || 200)) : 200,
        force: p?.force === true,
        accountId: typeof p?.accountId === 'string' && p.accountId ? p.accountId : undefined,
        environmentId: typeof p?.environmentId === 'string' && p.environmentId ? p.environmentId : undefined,
        startDate: p?.startDate,
        endDate: p?.endDate,
        startSec: p?.startSec,
        endExclusiveSec: p?.endExclusiveSec,
        cycleWindow: p?.cycleWindow,
        cycleFamily: p?.cycleFamily,
        cycleResetTime: p?.cycleResetTime,
      });
      return { diagnostics };
    },
    usage_project_attribution: async (p) => {
      const { report } = await backend.usageProjectAttribution({
        period: typeof p?.period === 'string' ? p.period : 'week',
        mergeWorktrees: p?.mergeWorktrees !== false,
        sortBy: typeof p?.sortBy === 'string' ? p.sortBy : 'cost',
        accountId: typeof p?.accountId === 'string' && p.accountId ? p.accountId : undefined,
        environmentId: typeof p?.environmentId === 'string' && p.environmentId ? p.environmentId : undefined,
        force: p?.force === true,
        privacyMasked: p?.privacyMasked === true,
      });
      return { report };
    },
    usage_export_project_report: async (p) => {
      // 安全边界：严禁渲染层传任意文件路径，导出落盘严格走主进程原生 showSaveDialog。
      if (
        p &&
        typeof p === 'object' &&
        ('path' in p || 'filePath' in p || 'outputPath' in p || 'targetPath' in p || 'savePath' in p || 'dest' in p || 'destination' in p)
      ) {
        throw new Error('renderer cannot specify output path');
      }
      const result = await backend.exportProjectAttributionReport({
        format: p?.format === 'markdown' || p?.format === 'md' ? 'markdown' : 'csv',
        period: typeof p?.period === 'string' ? p.period : 'week',
        mergeWorktrees: p?.mergeWorktrees !== false,
        sortBy: typeof p?.sortBy === 'string' ? p.sortBy : 'cost',
        accountId: typeof p?.accountId === 'string' && p.accountId ? p.accountId : undefined,
        environmentId: typeof p?.environmentId === 'string' && p.environmentId ? p.environmentId : undefined,
        locale: typeof p?.locale === 'string' ? p.locale : undefined,
        privacyMasked: p?.privacyMasked === true,
      });
      const mode = p?.mode === 'clipboard' ? 'clipboard' : 'save';
      if (mode === 'clipboard') {
        clipboard.writeText(result.content);
        return {
          copied: true,
          format: result.format,
          suggestedFileName: result.suggestedFileName,
          projectCount: result.projectCount,
          hostCount: result.hostCount,
          privacyMasked: result.privacyMasked,
        };
      }
      const checked = sanitizeExportPayload(result.suggestedFileName, result.content);
      if (!checked.ok) throw new Error(checked.error);
      const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const filters = result.format === 'markdown'
        ? [{ name: 'Markdown', extensions: ['md'] }]
        : [{ name: 'CSV', extensions: ['csv'] }];
      const dlgOpts = { defaultPath: checked.fileName, filters };
      const dlgRes = target ? await dialog.showSaveDialog(target, dlgOpts) : await dialog.showSaveDialog(dlgOpts);
      if (dlgRes.canceled || !dlgRes.filePath) {
        return {
          saved: false,
          canceled: true,
          format: result.format,
          suggestedFileName: checked.fileName,
          projectCount: result.projectCount,
          hostCount: result.hostCount,
          privacyMasked: result.privacyMasked,
        };
      }
      await writeFile(dlgRes.filePath, checked.content, 'utf8');
      return {
        saved: true,
        canceled: false,
        format: result.format,
        suggestedFileName: checked.fileName,
        projectCount: result.projectCount,
        hostCount: result.hostCount,
        privacyMasked: result.privacyMasked,
      };
    },
    insights_report: async (p) => {
      const report = await backend.insightsReport({
        period: typeof p?.period === 'string' ? p.period : 'month',
        subscriptionMonthlyUsd: p?.subscriptionMonthlyUsd,
        force: p?.force === true,
      });
      return { report };
    },
    insights_save_png: async (p) => {
      const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const dialogs: InsightsPngDialogHost = hooks.insightsPngDialogs ?? {
        showSaveDialog: (opts) => target ? dialog.showSaveDialog(target, opts) : dialog.showSaveDialog(opts),
      };
      return handleInsightsSavePng(p, dialogs);
    },
    insights_copy_png: async (p) => {
      const checked = validateInsightsPngPayload(p);
      if (!checked.ok) throw new Error(checked.error);
      const image = nativeImage.createFromBuffer(checked.buffer);
      if (image.isEmpty()) throw new Error('无法解码 PNG 图像数据');
      clipboard.writeImage(image);
      return { copied: true, bytes: checked.buffer.length };
    },
    usage_cancel: async () => ({ cancelled: backend.usageManager.cancelRead() }),
    usage_snapshot_release: async (p) => {
      backend.usageManager.releaseSnapshot(String(p?.id));
      return {};
    },
    usage_ledger_review: async () => ({ ledger: await backend.usageManager.ledgerReview() }),
    api_pricing_get: async () => {
      const table = await backend.pricingTable();
      const status = await backend.pricingSyncStatus().catch(() => null);
      return { ...table, status };
    },
    pricing_sync_status: async () => ({ status: await backend.pricingSyncStatus() }),
    pricing_sync_now: async () => {
      const res = await backend.pricingSyncNow();
      if (hud) void hud.refreshHudForPricingChange().catch(() => {});
      return { ...res, status: await backend.pricingSyncStatus() } as unknown as Record<string, unknown>;
    },

    // AntigravityBox 扩展 — 会话库浏览（只读，指标脱敏）。
    conversations_list: async () => backend.conversationOverview(),
    conversations_events: async (p) => ({ events: await backend.conversationEvents(String(p?.file ?? '')) }),
    conversations_search: async (p) => {
      const search = await backend.searchConversations({
        query: typeof p?.query === 'string' ? p.query : '',
        model: typeof p?.model === 'string' ? p.model : undefined,
        sinceTs: typeof p?.sinceTs === 'number' && Number.isFinite(p.sinceTs) ? p.sinceTs : undefined,
        untilTs: typeof p?.untilTs === 'number' && Number.isFinite(p.untilTs) ? p.untilTs : undefined,
        hasSubagents:
          p?.hasSubagents === true || p?.hasSubagents === false ||
          p?.hasSubagents === 'only' || p?.hasSubagents === 'none' || p?.hasSubagents === 'all'
            ? p.hasSubagents
            : 'all',
        limit: typeof p?.limit === 'number' && Number.isFinite(p.limit) ? p.limit : 50,
        offset: typeof p?.offset === 'number' && Number.isFinite(p.offset) ? p.offset : 0,
        sync: p?.sync !== false,
      });
      return { search };
    },
    conversations_export: async (p) => {
      // 安全守卫（C-01/H-01/M-02）：严禁渲染进程传任意目标落盘路径
      if (
        p &&
        typeof p === 'object' &&
        ('path' in p || 'filePath' in p || 'outputPath' in p || 'targetPath' in p || 'savePath' in p || 'dest' in p || 'destination' in p)
      ) {
        throw new Error('renderer cannot specify output path');
      }
      const files: string[] = Array.isArray(p?.files)
        ? p.files.map((item: unknown) => String(item ?? ''))
        : (typeof p?.file === 'string' && p.file.trim() ? [p.file] : []);
      const format = p?.format === 'json' ? 'json' : 'markdown';
      const result = await backend.exportConversations(files, {
        format,
        includeThinking: p?.includeThinking !== false,
        collapseToolOutput: p?.collapseToolOutput !== false,
        includeSubagents: p?.includeSubagents !== false,
        redactPrivacy: p?.redactPrivacy === true,
      });

      const mode = p?.mode === 'save' || p?.mode === 'clipboard' ? p.mode : 'return';
      if (mode === 'clipboard') {
        clipboard.writeText(result.content);
        return {
          copied: true,
          format: result.format,
          suggestedFileName: result.suggestedFileName,
          conversationCount: result.conversationCount,
          subagentCount: result.subagentCount,
          turnCount: result.turnCount,
          degraded: result.degraded,
          warnings: result.warnings,
        };
      }
      if (mode === 'save') {
        const checked = sanitizeExportPayload(result.suggestedFileName, result.content);
        if (!checked.ok) throw new Error(checked.error);
        const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
        const filters = result.format === 'json'
          ? [{ name: 'JSON', extensions: ['json'] }]
          : [{ name: 'Markdown', extensions: ['md'] }];
        const dlgOpts = { defaultPath: checked.fileName, filters };
        const dlgRes = target ? await dialog.showSaveDialog(target, dlgOpts) : await dialog.showSaveDialog(dlgOpts);
        if (dlgRes.canceled || !dlgRes.filePath) {
          return {
            saved: false,
            canceled: true,
            format: result.format,
            suggestedFileName: checked.fileName,
            conversationCount: result.conversationCount,
            subagentCount: result.subagentCount,
            turnCount: result.turnCount,
          };
        }
        await writeFile(dlgRes.filePath, checked.content, 'utf8');
        return {
          saved: true,
          canceled: false,
          format: result.format,
          suggestedFileName: checked.fileName,
          conversationCount: result.conversationCount,
          subagentCount: result.subagentCount,
          turnCount: result.turnCount,
          degraded: result.degraded,
          warnings: result.warnings,
        };
      }
      return { ...result };
    },

    // AntigravityBox 扩展 — 配额历史（总览页 24h/7d 曲线）。
    quota_history: async (p) => backend.quotaHistory(Number(p?.hours ?? 24)),
    quota_snapshot: async () => backend.recordQuotaSnapshot(),

    // 网络代理管理。
    proxy_get: async (p) => ({ proxy: await backend.getProxy(p?.force === true) }),
    proxy_set: async (p) => {
      const proxy = await backend.setProxy(p?.mode, p?.manualUrl);
      const inspect = await backend.inspectRunningProxy().catch(() => null);
      return { proxy, inspect };
    },
    proxy_inspect: async () => ({ inspect: await backend.inspectRunningProxy() }),

    // 隐私脱敏全局状态。
    privacy_mask_set: async (p) => {
      const enabled = p?.enabled === true;
      const cfg = await backend.savePreferences({ privacyMaskEnabled: enabled });
      hooks.onPrivacyMaskChanged?.(enabled);
      return { privacyMaskEnabled: cfg.privacyMaskEnabled };
    },

    update_check: async (p) => {
      const { checkForUpdate } = await import('./update.js');
      const cfg = await backend.config();
      return checkForUpdate(cfg.updateRepo, app.getVersion(), p?.force === true) as unknown as Record<string, unknown>;
    },
    update_download: async () => {
      const { downloadAndVerifyUpdate } = await import('./update.js');
      const cfg = await backend.config();
      return downloadAndVerifyUpdate(cfg.updateRepo) as unknown as Record<string, unknown>;
    },
    update_install: async () => {
      const { installPendingUpdate } = await import('./update.js');
      return installPendingUpdate() as unknown as Record<string, unknown>;
    },

    account_switch_preflight: async () => {
      const { isApplicationRunning } = await import('../core/discovery.js');
      const running = await isApplicationRunning(backend.target.appPath);
      return { appRunning: running, switchSupported: backend.target.supportsAccountSwitch };
    },
    account_switch: async (p) => {
      const cfg = await backend.config().catch(() => null);
      const syncCli = typeof p?.syncAgyCli === 'boolean' ? p.syncAgyCli : cfg?.syncAgyCliOnSwitch !== false;
      const result = await backend.switchService.switchAccount(
        String(p?.id),
        p?.target === 'app' ? 'app' : 'all',
        { syncCli },
      );
      await backend.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
      backend.usageManager.invalidateCache();
      return result as unknown as Record<string, unknown>;
    },
    account_switch_and_restart: async (p) => {
      const id = String(p?.id ?? '').trim();
      if (!id) throw new Error('缺少目标账号 ID');
      const cfg = await backend.config().catch(() => null);
      const rawTimeout = Number(p?.waitExitTimeoutMs);
      const waitExitTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 120_000
        ? Math.floor(rawTimeout)
        : undefined;
      let splashToken: number | undefined;
      const result = await backend.switchAccountAndRestart(id, {
        waitExitTimeoutMs,
        ...(typeof p?.syncAgyCli === 'boolean' ? { syncAgyCli: p.syncAgyCli } : {}),
        onBeforeLaunch: async () => {
          if (cfg?.bootSplash !== false) {
            splashToken = await hooks.onAntigravityLaunching?.();
          }
        },
        onLaunchFailed: () => {
          hooks.onAntigravityLaunchFailed?.(splashToken);
        },
        onAfterRelaunch: async () => {
          if (hud) await hud.reapply().catch(() => {});
        },
      });
      // 脱敏结果中的本机绝对路径（仅保留路径计数与脱敏提示）
      const safeCliSync = result.cliSync
        ? {
            status: result.cliSync.status,
            enabled: result.cliSync.enabled,
            syncedCount: result.cliSync.syncedPaths.length,
            skippedCount: result.cliSync.skippedPaths.length,
            keychainSynced: result.cliSync.keychainSynced,
            message: redactWindowsPaths(result.cliSync.message, '[路径]'),
            warnings: result.cliSync.warnings.map(w => ({
              code: w.code,
              message: redactWindowsPaths(w.message, '[路径]'),
            })),
          }
        : null;
      return {
        flowOk: result.ok,
        aborted: result.aborted,
        switched: result.switched,
        relaunched: result.relaunched,
        stage: result.stage,
        reason: result.reason ?? null,
        switchedTo: result.switchedTo ?? null,
        remainingPids: result.remainingPids ?? [],
        cliSync: safeCliSync,
        warnings: result.warnings.map(w => redactWindowsPaths(w, '[路径]')),
        message: redactWindowsPaths(result.message, '[路径]'),
        ...(result.error ? { flowError: redactWindowsPaths(result.error, '[路径]') } : {}),
        status: {
          ...result.status,
          cliSync: safeCliSync,
          warnings: result.status.warnings.map(w => redactWindowsPaths(w, '[路径]')),
          message: redactWindowsPaths(result.status.message, '[路径]'),
          error: result.status.error ? redactWindowsPaths(result.status.error, '[路径]') : null,
        },
      };
    },
    account_switch_flow_status: async () => {
      const flow = backend.getSwitchFlowStatus();
      return {
        flow: {
          ...flow,
          cliSync: flow.cliSync
            ? {
                status: flow.cliSync.status,
                enabled: flow.cliSync.enabled,
                syncedCount: flow.cliSync.syncedPaths.length,
                skippedCount: flow.cliSync.skippedPaths.length,
                keychainSynced: flow.cliSync.keychainSynced,
                message: redactWindowsPaths(flow.cliSync.message, '[路径]'),
              }
            : null,
          warnings: flow.warnings.map(w => redactWindowsPaths(w, '[路径]')),
          message: redactWindowsPaths(flow.message, '[路径]'),
          error: flow.error ? redactWindowsPaths(flow.error, '[路径]') : null,
        },
      };
    },
    agy_cli_sync_get: async () => backend.getAgyCliSyncConfig(),
    agy_cli_sync_set: async (p) => backend.setAgyCliSyncEnabled(p?.enabled === true),
    account_switch_rollback: async () => {
      const result = await backend.switchService.rollback();
      await backend.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
      backend.usageManager.invalidateCache();
      return result as unknown as Record<string, unknown>;
    },
    account_recovery_info: async () => backend.switchService.recoveryInfo() as unknown as Record<string, unknown>,
    account_recovery_clear: async (p) => backend.switchService.clearRecovery(String(p?.digest ?? '')) as unknown as Record<string, unknown>,

    auto_switch_get: async () => ({ config: await backend.accountsManager.getAutoSwitchConfig() }),
    auto_switch_set: async (p) => ({ config: await backend.accountsManager.setAutoSwitchConfig(p?.config ?? {}) }),
    auto_switch_recommend: async () => backend.autoSwitchRecommend() as unknown as Record<string, unknown>,

    config_get: async () => backend.config(),
    config_set: async (p) => {
      const rawPatch = (p?.patch ?? {}) as Record<string, unknown>;
      // P1-1 / P2-2 / P2-1 安全边界：严禁通过通用偏好接口从渲染层直接写入工作区路径或本地 MCP Token
      const {
        customWorkspaces: _ignoredWorkspaces,
        localMcpToken: _ignoredMcpToken,
        localMcpAllowedWorkspaces: _ignoredMcpWorkspaces,
        ...patch
      } = rawPatch;
      const cfg = await backend.savePreferences(patch);
      if (typeof patch.language === 'string' && hud) {
        await hud.setLanguage(patch.language).catch(() => {});
      }
      if (typeof patch.privacyMaskEnabled === 'boolean') {
        hooks.onPrivacyMaskChanged?.(patch.privacyMaskEnabled);
      }
      return cfg;
    },
    webhook_test_push: async (p) => backend.testWebhookPush({
      url: p?.url,
      preset: p?.preset,
      template: p?.template,
    }),
    agent_notify_logs: async () => ({
      logs: hooks.getAgentNotifyLogs?.() ?? [],
    }),

    maintenance_scan: async (p) => backend.maintenanceScan({ retentionDays: p?.retentionDays }) as unknown as Record<string, unknown>,
    maintenance_history: async () => ({ history: await backend.maintenance.history() }),
    maintenance_clear: async (p) => backend.maintenanceClear(
      p?.token,
      Array.isArray(p?.names) && p.names.length > 0 ? p.names.map(String) : undefined,
    ) as unknown as Record<string, unknown>,
    maintenance_restore: async (p) => backend.maintenanceRestore(String(p?.snapshotId ?? '')) as unknown as Record<string, unknown>,

    // P0-4 安全备份与迁移：强制原生 .zip 对话框 + 预览令牌绑定，严禁渲染层传任意读写路径。
    backup_create: async (p) => handleBackupCreate(p, backend, resolveBackupDialogs()),
    backup_preview_restore: async (p) => handleBackupPreviewRestore(p, backend, resolveBackupDialogs(), backupPreviewTokens),
    backup_execute_restore: async (p) => handleBackupExecuteRestore(p, backend, backupPreviewTokens),

    // P1-1 Rules / Skills / Agents / Hooks / MCP 统一静态体检与安全配置中心（路径白名单 + 原生选目录）。
    customizations_scan: async (p) => handleCustomizationsScan(p, backend),
    customizations_workspace_add: async (p) => handleCustomizationsWorkspaceAdd(p, backend, resolveCustomizationsDialogs()),
    customizations_workspace_remove: async (p) => handleCustomizationsWorkspaceRemove(p, backend),
    customizations_mcp_update: async (p) => handleCustomizationsMcpUpdate(p, backend),
    customizations_mcp_rollback: async (p) => handleCustomizationsMcpRollback(p, backend),
    customizations_open_item: async (p) => handleCustomizationsOpenItem(p, backend, resolveCustomizationsShell()),

    // P2-2 内置纯本地只读 MCP Server（默认关闭、仅 127.0.0.1、DPAPI Token 不跨 IPC 明文暴露）。
    local_mcp_status: async () => ({ mcp: await backend.getLocalMcpStatus() }),
    local_mcp_set_enabled: async (p) => ({
      mcp: await backend.setLocalMcpEnabled(
        p?.enabled === true,
        p?.port !== undefined && p?.port !== null && p?.port !== '' ? Number(p.port) : undefined,
      ),
    }),
    local_mcp_rotate_token: async () => {
      const res = await backend.rotateLocalMcpToken();
      return { rotated: res.rotated, mcp: res.status };
    },
    local_mcp_copy_snippet: async () => {
      const res = await backend.buildLocalMcpSnippetForClipboard();
      clipboard.writeText(res.snippet);
      return { copied: true, endpoint: res.endpoint, maskedSnippet: res.maskedSnippet };
    },
    local_mcp_install_global: async () => {
      const res = await backend.installLocalMcpToGlobalConfig();
      return {
        installed: res.installed,
        displayPath: res.displayPath,
        snapshotId: res.snapshotId,
        mcp: res.status,
      };
    },
    local_mcp_remove_global: async () => {
      const res = await backend.removeLocalMcpFromGlobalConfig();
      return {
        removed: res.removed,
        existed: res.existed,
        displayPath: res.displayPath,
        snapshotId: res.snapshotId,
        mcp: res.status,
      };
    },
    local_mcp_context_saver_set: async (p) => ({
      mcp: await backend.setLocalMcpContextSaverEnabled(p?.enabled === true),
    }),
    local_mcp_workspace_add: async (p) => {
      assertNoCustomizationsPathPayload(p);
      const dialogs = resolveCustomizationsDialogs();
      const pick = await dialogs.showOpenDirectoryDialog({
        title: '选择允许省额只读 MCP 访问的工作区目录',
      });
      if (pick.canceled || !Array.isArray(pick.filePaths) || pick.filePaths.length === 0 || !pick.filePaths[0]) {
        return { canceled: true };
      }
      const res = await backend.addLocalMcpAllowedWorkspace(pick.filePaths[0]);
      return {
        canceled: false,
        added: res.added,
        workspace: res.workspace,
        mcp: res.status,
      };
    },
    local_mcp_workspace_remove: async (p) => {
      assertNoCustomizationsPathPayload(p);
      const workspaceId = typeof p?.workspaceId === 'string' ? p.workspaceId.trim() : '';
      if (!workspaceId) throw new Error('缺少工作区标识');
      const res = await backend.removeLocalMcpAllowedWorkspace(workspaceId);
      return {
        removed: res.removed,
        mcp: res.status,
      };
    },

    set_application_channel: async () => ({
      applicationChannel: 'stable',
      applicationLabel: backend.target.label,
      accountSwitchSupported: backend.target.supportsAccountSwitch,
      bothApplicationsInstalled: false,
      availableChannels: ['stable'],
    }),

    // HUD / L2 界面增强服务（CDP Isolated World 注入，零修改 Antigravity）。
    hud_status: async () => hud ? hud.status() : { mode: 'off', message: 'HUD 服务未启动', windows: 0 },
    reapply: async () => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return hud.reapply();
    },
    toggle: async () => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      const status = await hud.status();
      return hud.setHudEnabled(status.hudEnabled !== true);
    },
    hud_set: async (p) => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return hud.setHudEnabled(p?.enabled === true);
    },
    skin_status: async () => {
      const plugin = await getGoogleThemePluginStatus(backend.geminiDir);
      const hudStat = hud ? await hud.status().catch(() => null) : null;
      const cfg = await backend.config().catch(() => null);
      return {
        ...plugin,
        skinEnhance: typeof hudStat?.skinEnabled === 'boolean' ? hudStat.skinEnabled : cfg?.skinEnhance === true,
        bootSplash: cfg?.bootSplash !== false,
      };
    },
    skin_plugin_install: async () => ({ ...(await installGoogleThemePlugin(backend.geminiDir)) }),
    skin_plugin_uninstall: async () => ({ ...(await uninstallGoogleThemePlugin(backend.geminiDir)) }),
    skin_enhance_set: async (p) => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return hud.setSkinEnabled(p?.enabled === true);
    },
    skin_splash_preview: async () => {
      await hooks.onPreviewBootSplash?.();
      return { shown: true };
    },
    antigravity_launch: async () => {
      if (!hooks.launchAntigravity) throw new Error('启动服务尚未就绪');
      return await hooks.launchAntigravity();
    },
    language_set: async (p) => {
      const target = String(p?.language ?? 'system').trim() || 'system';
      if (hud) {
        try {
          return await hud.setLanguage(target);
        } catch {
          // HUD 尚未启动时回退写入偏好并更新后端语言
        }
      }
      await backend.savePreferences({ language: target });
      const { resolveLocale, setActiveLocale } = await import('../core/i18n.js');
      const locale = resolveLocale(target);
      setActiveLocale(locale);
      return { locale };
    },
    hud_safe_relaunch: async () => {
      const { safeRelaunchForDebug } = await import('../windows/lifecycle.js');
      const [proxyOpts, cfg] = await Promise.all([
        backend.buildLaunchProxyOptions().catch(() => ({})),
        backend.config().catch(() => null),
      ]);
      let splashToken: number | undefined;
      const result = await safeRelaunchForDebug(backend.target.appPath, {
        ...proxyOpts,
        profile: backend.target.profile,
        onBeforeLaunch: async () => {
          if (cfg?.bootSplash !== false) {
            splashToken = await hooks.onAntigravityLaunching?.();
          }
        },
      });
      if (!result.ok) {
        hooks.onAntigravityLaunchFailed?.(splashToken);
      } else if (hud) {
        await hud.reapply().catch(() => {});
      }
      return result;
    },

    // P2-1 + P0-2: Windows 环境深度体检（含 HUD DOM 选择器探针）、一键脱敏诊断报告与引导式调试快捷方式。
    doctor_run: async () => {
      const [hudStatus, hudDomProbeHealth] = hud
        ? await Promise.all([
            hud.status().catch(() => null),
            hud.queryDomProbeHealth().catch(() => null),
          ])
        : [null, null];
      const report = await backend.runDoctor({ hudStatus, hudDomProbeHealth });
      return { report };
    },
    doctor_copy_report: async (p) => {
      const [hudStatus, hudDomProbeHealth] = hud
        ? await Promise.all([
            hud.status().catch(() => null),
            hud.queryDomProbeHealth().catch(() => null),
          ])
        : [null, null];
      const { reportText } = await backend.buildDoctorReport({
        hudStatus,
        hudDomProbeHealth,
        forceRefresh: p?.force === true,
      });
      clipboard.writeText(reportText);
      return {
        copied: true,
        bytes: Buffer.byteLength(reportText, 'utf8'),
        reportText,
      };
    },
    doctor_create_shortcut: async (p) => {
      const rawTarget = typeof p?.target === 'string' ? p.target.trim() : '';
      if (rawTarget !== 'desktop' && rawTarget !== 'start_menu') {
        throw new Error('仅允许在桌面 (desktop) 或开始菜单 (start_menu) 创建调试快捷方式');
      }
      const res = await backend.createDoctorDebugShortcut(rawTarget);
      return {
        created: res.created,
        target: res.target,
        shortcutName: res.shortcutName,
        displayLocation: res.displayLocation,
        arguments: res.arguments,
      };
    },

    prompts_list: async (p) => {
      const res = await backend.promptLibrary.list({
        query: typeof p?.query === 'string' ? p.query : undefined,
        category: typeof p?.category === 'string' ? p.category : undefined,
        tag: typeof p?.tag === 'string' ? p.tag : undefined,
        pinnedOnly: p?.pinnedOnly === true,
      });
      return {
        templates: res.templates.map((tpl) => ({
          ...tpl,
          variables: extractPromptVariables(tpl.content),
        })),
        categories: res.categories,
        tags: res.tags,
        totalCount: res.totalCount,
      };
    },
    prompts_save: async (p) => {
      const saved = await backend.promptLibrary.save({
        ...(typeof p?.id === 'string' ? { id: p.id } : {}),
        title: p?.title,
        category: p?.category,
        tags: p?.tags,
        content: p?.content,
        pinned: typeof p?.pinned === 'boolean' ? p.pinned : undefined,
      });
      return {
        template: {
          ...saved,
          variables: extractPromptVariables(saved.content),
        },
      };
    },
    prompts_delete: async (p) => ({
      deleted: await backend.promptLibrary.delete(String(p?.id ?? '')),
    }),
    prompts_restore_defaults: async () => {
      const res = await backend.promptLibrary.restoreDefaults();
      return {
        restored: res.restored,
        total: res.total,
      };
    },
    prompts_insert: async (p) => {
      const result = await deliverPromptTextSafely(
        {
          id: typeof p?.id === 'string' ? p.id : undefined,
          text: typeof p?.text === 'string' ? p.text : undefined,
          variables: p?.variables && typeof p.variables === 'object' ? p.variables : undefined,
          mode: p?.mode === 'clipboard' ? 'clipboard' : 'auto',
          targetId: typeof p?.targetId === 'string' ? p.targetId : undefined,
          paneSlotId: typeof p?.paneSlotId === 'string' ? p.paneSlotId : undefined,
        },
        {
          library: backend.promptLibrary,
          insertIntoChat: async (text, opts) => {
            if (!hud) return { ok: false, inserted: false, reason: 'hud_not_started' };
            return hud.insertPromptText(text, opts);
          },
          writeClipboard: (text) => clipboard.writeText(text),
        },
      );
      return result as unknown as Record<string, unknown>;
    },
    prompts_export: async (p) => {
      const dialogs: PromptDialogHost = hooks.promptDialogs ?? resolveBackupDialogs();
      return exportPromptsViaDialog(backend.promptLibrary, dialogs, p);
    },
    prompts_import: async (p) => {
      const dialogs: PromptDialogHost = hooks.promptDialogs ?? resolveBackupDialogs();
      return importPromptsViaDialog(backend.promptLibrary, dialogs, p);
    },
    prompts_open_picker: async (p) => {
      hooks.openPromptPicker?.({
        ...(typeof p?.targetId === 'string' ? { targetId: p.targetId } : {}),
        ...(typeof p?.paneSlotId === 'string' ? { paneSlotId: p.paneSlotId } : {}),
      });
      return { opened: true };
    },
    prompts_close_picker: async () => {
      hooks.closePromptPicker?.();
      return { closed: true };
    },
    prompts_shortcut_status: async () => {
      const status = hooks.getPromptShortcutStatus?.();
      if (status) return { status };
      const cfg = await backend.config();
      return {
        status: {
          shortcut: cfg.promptPickerShortcut,
          enabled: Boolean(cfg.promptPickerShortcut),
          registered: false,
          error: null,
        },
      };
    },
  };

  const registry = createIpcDomainRegistry();
  registry.register({
    domain: 'core',
    handlers,
  });

  const routerContext: IpcRouterContext = {
    backend,
    hud,
    hooks,
    getDialogTarget: resolveDialogTarget,
  };
  for (const entry of [...BUILTIN_EXTENSION_DOMAINS, ...(hooks.domains ?? [])]) {
    const mod = typeof entry === 'function' ? entry(routerContext) : entry;
    registry.register(mod);
  }

  return registry;
}

export function createRouter(
  backend: Backend,
  hud?: HudService,
  hooks: RouterHooks = {},
): IpcCommandDispatcher {
  const registry = createRouterRegistry(backend, hud, hooks);
  return registry.createDispatcher({ sanitizeError: sanitize });
}
