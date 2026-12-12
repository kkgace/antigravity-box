/**
 * AntigravityBox — IPC 命令路由器（Electron 主进程）。
 * 统一将渲染层请求分发到 Backend 与 HudService，所有异常均脱敏后返回，绝不泄漏明文凭证或本机绝对路径。
 */
import { app, BrowserWindow, dialog } from 'electron';
import { Backend } from './backend.js';
import { HudService } from './hud.js';
import { sanitizeError } from '../core/files.js';

type Handler = (payload: any) => Promise<Record<string, unknown>>;

export interface RouterHooks {
  getDialogTarget?: () => BrowserWindow | null;
  onPrivacyMaskChanged?: (enabled: boolean) => void;
}

function sanitize(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return sanitizeError(msg)
    .replace(/[A-Za-z]:\\(?:[^\\s'"]+\\)*[^\\s'"]+/g, '[路径]')
    .slice(0, 200);
}

export function createRouter(backend: Backend, hud?: HudService, hooks: RouterHooks = {}) {
  const handlers: Record<string, Handler> = {
    ping: async () => ({ pid: process.pid }),
    status: async () => {
      const base = await backend.status();
      const hudStatus = hud ? await hud.status().catch(() => null) : null;
      if (!hudStatus) return base;
      const merged = {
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
      let paths = Array.isArray(p?.paths) ? p.paths.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0) : [];
      if (paths.length === 0) {
        const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
        const pick = await (target
          ? dialog.showOpenDialog(target, {
              title: '导入账号备份 JSON',
              properties: ['openFile', 'multiSelections'],
              filters: [{ name: 'JSON 备份文件', extensions: ['json'] }],
            })
          : dialog.showOpenDialog({
              title: '导入账号备份 JSON',
              properties: ['openFile', 'multiSelections'],
              filters: [{ name: 'JSON 备份文件', extensions: ['json'] }],
            }));
        if (pick.canceled || pick.filePaths.length === 0) return { canceled: true };
        paths = pick.filePaths;
      }
      const res = await backend.importAccountsFromJson(paths);
      return { canceled: false, ...res };
    },
    account_scan_local: async (p) => {
      const customPaths = p?.paths !== undefined ? p.paths : p?.files;
      return await backend.scanLocalAccounts(customPaths) as unknown as Record<string, unknown>;
    },
    account_import_local_scan: async (p) => {
      const customPaths = p?.paths !== undefined ? p.paths : p?.files;
      return await backend.importScannedAccounts(customPaths) as unknown as Record<string, unknown>;
    },
    account_export_backup: async (p) => {
      let targetPath = typeof p?.path === 'string' ? p.path.trim() : '';
      let confirmed = p?.confirmed === true;
      const accountIds = Array.isArray(p?.accountIds)
        ? p.accountIds.filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined;
      if (!targetPath) {
        const target = hooks.getDialogTarget?.() ?? BrowserWindow.getFocusedWindow() ?? undefined;
        const stamp = new Date().toISOString().slice(0, 10);
        const saveRes = await (target
          ? dialog.showSaveDialog(target, {
              title: '导出账号备份（含登录凭证，请妥善保管）',
              defaultPath: `antigravity-accounts-${stamp}.json`,
              filters: [{ name: 'JSON 文件', extensions: ['json'] }],
            })
          : dialog.showSaveDialog({
              title: '导出账号备份（含登录凭证，请妥善保管）',
              defaultPath: `antigravity-accounts-${stamp}.json`,
              filters: [{ name: 'JSON 文件', extensions: ['json'] }],
            }));
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true };
        targetPath = saveRes.filePath;
        confirmed = true;
      }
      const res = await backend.exportAccountsBackup(targetPath, confirmed, accountIds);
      return { canceled: false, count: res.count };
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

    // AntigravityBox 扩展 — 配额历史（总览页 24h/7d 曲线）。
    quota_history: async (p) => backend.quotaHistory(Number(p?.hours ?? 24)),
    quota_snapshot: async () => backend.recordQuotaSnapshot(),

    // AntigravityBox 扩展 — 个人词典层（写入后 HUD 词典经 fs.watch 自动重载）。
    dict_personal_get: async () => backend.personalDictionary(),
    dict_personal_save: async (p) => backend.savePersonalDictionary((p?.entries ?? {}) as Record<string, string>),

    // 远端纯数据词典订阅（默认关闭）。
    dictionary_sync_status: async () => ({ status: hud ? await hud.getDictionarySyncStatus() : null }),
    dictionary_sync_set: async (p) => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return { status: await hud.setDictionarySyncEnabled(p?.enabled === true) };
    },
    dictionary_sync_check: async () => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return (await hud.syncDictionaryNow()) as unknown as Record<string, unknown>;
    },
    dictionary_sync_clear: async () => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return { status: await hud.clearDictionaryCache() };
    },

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
      const result = await backend.switchService.switchAccount(String(p?.id), p?.target === 'app' ? 'app' : 'all');
      await backend.syncAccountContextToUsage({ forceProbe: false }).catch(() => {});
      backend.usageManager.invalidateCache();
      return result as unknown as Record<string, unknown>;
    },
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
      const patch = (p?.patch ?? {}) as Record<string, unknown>;
      const cfg = await backend.savePreferences(patch);
      if (typeof patch.privacyMaskEnabled === 'boolean') {
        hooks.onPrivacyMaskChanged?.(patch.privacyMaskEnabled);
      }
      return cfg;
    },

    maintenance_scan: async (p) => backend.maintenanceScan({ retentionDays: p?.retentionDays }) as unknown as Record<string, unknown>,
    maintenance_history: async () => ({ history: await backend.maintenance.history() }),
    maintenance_clear: async (p) => backend.maintenanceClear(
      p?.token,
      Array.isArray(p?.names) && p.names.length > 0 ? p.names.map(String) : undefined,
    ) as unknown as Record<string, unknown>,
    maintenance_restore: async (p) => backend.maintenanceRestore(String(p?.snapshotId ?? '')) as unknown as Record<string, unknown>,

    set_application_channel: async () => ({
      applicationChannel: 'stable',
      applicationLabel: backend.target.label,
      accountSwitchSupported: backend.target.supportsAccountSwitch,
      bothApplicationsInstalled: false,
      availableChannels: ['stable'],
    }),

    // HUD / 汉化引擎（CDP Isolated World 注入，零修改 Antigravity）。
    hud_status: async () => hud ? hud.status() : { mode: 'off', message: 'HUD 服务未启动', windows: 0 },
    reapply: async () => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return hud.reapply();
    },
    translation_set: async (p) => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return hud.setTranslationEnabled(p?.enabled !== false);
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
    language_set: async (p) => {
      if (!hud) throw new Error('HUD 服务尚未启动');
      return hud.setLanguage(String(p?.language ?? 'system'));
    },
    hud_safe_relaunch: async () => {
      const { safeRelaunchForDebug } = await import('../windows/lifecycle.js');
      const proxyOpts = await backend.buildLaunchProxyOptions().catch(() => ({}));
      const result = await safeRelaunchForDebug(backend.target.appPath, {
        ...proxyOpts,
        profile: backend.target.profile,
      });
      if (result.ok && hud) {
        await hud.reapply().catch(() => {});
      }
      return result;
    },
  };

  return async function route(command: string, payload: any): Promise<Record<string, unknown>> {
    const handler = handlers[command];
    if (!handler) return { ok: false, error: `unknown command: ${command}` };
    try {
      const result = await handler(payload ?? {});
      return { ok: true, ...(result ?? {}) };
    } catch (error) {
      return { ok: false, error: sanitize(error) };
    }
  };
}
