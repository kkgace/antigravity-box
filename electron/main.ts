/**
 * AntigravityBox — Electron 主进程入口。
 * 管理主控制台窗口、托盘快捷面板、单实例互斥锁、全局快捷键、后台轮询定时器
 * 与 core 后端接线。启用上下文隔离与沙箱，渲染进程零 Node 权限。
 */
import { app, BrowserWindow, Tray, Menu, ipcMain, nativeTheme, shell, dialog, globalShortcut } from 'electron';
import { join, dirname } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Backend } from './backend.js';
import { createRouter } from './ipc-router.js';
import { HudService } from './hud.js';
import { autoCheckIfDue } from './update.js';
import { checkQuotaThresholdNotification, checkDailyBudgetNotification, notifyUpdateAvailable, type NotifyDeps } from './notifications.js';
import { defaultGeminiDir, stateDir } from '../windows/paths.js';
import { isApplicationRunning } from '../core/discovery.js';
import { launchWithDebugPort } from '../windows/lifecycle.js';

const here = dirname(fileURLToPath(import.meta.url));
const rendererRoot = join(here, '..', 'renderer');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let backend: Backend | null = null;
  let hud: HudService | null = null;
  let route: ((command: string, payload: any) => Promise<Record<string, unknown>>) | null = null;
  let mainWindow: BrowserWindow | null = null;
  let trayWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;

  let quotaTimer: ReturnType<typeof setInterval> | null = null;
  let followTimer: ReturnType<typeof setInterval> | null = null;
  let followArmed = false;
  let updateTimer: ReturnType<typeof setInterval> | null = null;
  let notifyTimer: ReturnType<typeof setInterval> | null = null;
  let notifyEnabled = true;
  let dailyBudgetUsd = 0;
  let privacyMaskEnabled = false;

  const notifyDeps: NotifyDeps = {
    enabled: () => notifyEnabled,
    onActivate: () => showMainWindow(),
  };

  function broadcastToWindows(channel: string, payload: unknown) {
    for (const win of [mainWindow, trayWindow]) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send(channel, payload); } catch { /* 窗口正在销毁 */ }
      }
    }
  }

  function broadcastHudStatus(status: Record<string, unknown>) {
    broadcastToWindows('agbox:hud-status', status);
  }

  function broadcastPrivacyMask(enabled: boolean) {
    privacyMaskEnabled = enabled;
    broadcastToWindows('agbox:privacy-mask', enabled);
  }

  function togglePrivacyMask() {
    const next = !privacyMaskEnabled;
    broadcastPrivacyMask(next);
    void backend?.savePreferences({ privacyMaskEnabled: next }).catch(() => {});
    void refreshTrayTooltip();
  }

  /** 将当前主配额余量与今日消费同步到系统托盘悬停提示（隐私模式下自动隐藏敏感数字）。 */
  async function refreshTrayTooltip() {
    if (!tray || !backend) return;
    if (privacyMaskEnabled) {
      tray.setToolTip('AntigravityBox · 隐私保护中');
      return;
    }
    try {
      const [acctRes, usageRes] = await Promise.all([
        backend.accountList({ forceLive: false }).catch(() => null),
        backend.usageSummary({ period: 'today' }).catch(() => null) as Promise<Record<string, any> | null>,
      ]);
      const accounts = Array.isArray((acctRes as any)?.accounts) ? (acctRes as any).accounts : [];
      const active = accounts.find((a: any) => a.id === (acctRes as any)?.activeId) ?? accounts[0];
      const parts: string[] = ['AntigravityBox'];
      const groups = Array.isArray(active?.quotaGroups) ? active.quotaGroups : [];
      const firstWin = groups[0]?.windows?.find((w: any) => w.period === '5h') ?? groups[0]?.windows?.[0];
      if (firstWin && typeof firstWin.remaining === 'number' && Number.isFinite(firstWin.remaining)) {
        const pct = Math.round(firstWin.remaining * 100);
        const label = groups[0]?.displayName || '配额';
        parts.push(`${label} ${firstWin.period === '5h' ? '5h' : '周'} ${pct}%`);
      }
      const todayUsd = Number(
        usageRes?.periods?.today?.summary?.totals?.estimated_usd
        ?? usageRes?.selected?.summary?.totals?.estimated_usd
        ?? usageRes?.totals?.estimated_usd
        ?? NaN,
      );
      if (Number.isFinite(todayUsd)) {
        parts.push(`今日 $${todayUsd.toFixed(2)}`);
      }
      tray.setToolTip(parts.join(' · '));
    } catch {
      tray.setToolTip('AntigravityBox');
    }
  }

  function createMainWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 1100,
      height: 740,
      minWidth: 900,
      minHeight: 620,
      show: false,
      title: 'AntigravityBox',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d23' : '#f3f4f8',
      webPreferences: {
        preload: join(here, '..', 'electron', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
      icon: join(rendererRoot, 'icon.png'),
      autoHideMenuBar: true,
    });
    win.setMenuBarVisibility(false);
    win.loadFile(join(rendererRoot, 'index.html'));
    win.once('ready-to-show', () => win.show());
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) void shell.openExternal(url);
      return { action: 'deny' };
    });
    return win;
  }

  function createTrayWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 390,
      height: 540,
      show: false,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      title: 'AntigravityBox 快捷面板',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d23' : '#f7f8fb',
      webPreferences: {
        preload: join(here, '..', 'electron', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win.loadFile(join(rendererRoot, 'tray.html'));
    win.on('blur', () => { if (win.isVisible()) win.hide(); });
    return win;
  }

  function toggleTrayPanel() {
    if (!trayWindow) return;
    if (trayWindow.isVisible()) { trayWindow.hide(); return; }
    trayWindow.show();
    trayWindow.focus();
  }

  function showMainWindow() {
    if (!mainWindow) mainWindow = createMainWindow();
    mainWindow.show();
    mainWindow.focus();
  }

  function createTray() {
    try {
      tray = new Tray(join(rendererRoot, 'icon.png'));
    } catch {
      return;
    }
    tray.setToolTip('AntigravityBox');
    tray.on('click', () => toggleTrayPanel());
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主界面', click: () => showMainWindow() },
      { label: '快捷面板', click: () => toggleTrayPanel() },
      { label: '切换隐私保护', click: () => togglePrivacyMask() },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
  }

  async function maybeAutoLaunchAntigravity(cfg: Awaited<ReturnType<Backend['config']>>) {
    if (!backend || !cfg.autoLaunchAntigravity) return;
    try {
      const running = await isApplicationRunning(backend.target.appPath);
      if (running) return;
      const exePath = join(backend.target.appPath, 'Antigravity.exe');
      if (!existsSync(exePath)) return;
      const proxyOpts = await backend.buildLaunchProxyOptions().catch(() => ({}));
      await launchWithDebugPort(exePath, proxyOpts);
    } catch {
      /* 自启动失败不阻断工具箱本身运行 */
    }
  }

  /** 根据用户偏好更新定时轮询、自启动与跟随状态、更新检查、主题与快捷键。 */
  function applyRuntimePreferences(cfg: Awaited<ReturnType<Backend['config']>>) {
    privacyMaskEnabled = cfg.privacyMaskEnabled === true;

    if (quotaTimer) { clearInterval(quotaTimer); quotaTimer = null; }
    const minutes = Number(cfg.quotaRefreshIntervalMinutes ?? 0);
    // 手动模式（0 分钟）严格不建后台自动配额拉取定时器
    if (minutes >= 1) {
      quotaTimer = setInterval(() => {
        void backend?.accountsManager.refreshAllQuotas()
          .then(() => backend?.recordQuotaSnapshot().catch(() => {}))
          .then(() => refreshTrayTooltip())
          .catch(() => {});
      }, minutes * 60_000);
    }

    if (followTimer) { clearInterval(followTimer); followTimer = null; }
    followArmed = false;
    if (cfg.followAntigravity && backend) {
      followTimer = setInterval(() => {
        void (async () => {
          if (!backend) return;
          const running = await isApplicationRunning(backend.target.appPath).catch(() => false);
          if (running) followArmed = true;
          else if (followArmed) { followArmed = false; app.quit(); }
        })();
      }, 5000);
    }

    if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
    if (cfg.updateAutoCheck && backend) {
      const check = () => {
        void autoCheckIfDue(cfg.updateRepo, app.getVersion(), true)
          .then((result) => {
            if (result?.status === 'available' && result.latestVersion) {
              notifyUpdateAvailable(notifyDeps, result.latestVersion);
            }
          })
          .catch(() => {});
      };
      check();
      updateTimer = setInterval(check, 24 * 3600_000);
    }

    nativeTheme.themeSource = cfg.themeMode === 'light' || cfg.themeMode === 'dark' ? cfg.themeMode : 'system';

    globalShortcut.unregister('Control+Shift+B');
    globalShortcut.unregister('Control+Shift+M');
    if (cfg.hotkeyEnabled !== false) {
      try { globalShortcut.register('Control+Shift+B', () => toggleTrayPanel()); } catch { /* 快捷键冲突时忽略 */ }
    }
    try { globalShortcut.register('Control+Shift+M', () => togglePrivacyMask()); } catch { /* 快捷键冲突时忽略 */ }

    notifyEnabled = cfg.notificationsEnabled !== false;
    dailyBudgetUsd = Number(cfg.dailyBudgetUsd ?? 0) || 0;
    if (notifyTimer) { clearInterval(notifyTimer); notifyTimer = null; }
    if (backend) {
      notifyTimer = setInterval(() => {
        if (notifyEnabled) {
          void checkQuotaThresholdNotification(backend!, notifyDeps).catch(() => {});
          if (dailyBudgetUsd > 0) {
            void checkDailyBudgetNotification(backend!, notifyDeps, dailyBudgetUsd).catch(() => {});
          }
        }
        void refreshTrayTooltip();
      }, 60_000);
    }
    void refreshTrayTooltip();
  }

  app.on('second-instance', () => {
    if (!mainWindow) mainWindow = createMainWindow();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    backend = new Backend();

    ipcMain.handle('agbox:invoke', async (_event, command: unknown, payload: unknown) => {
      if (typeof command !== 'string') return { ok: false, error: 'invalid command' };
      if (!route) return { ok: false, error: 'backend not ready' };
      return route(command, payload);
    });
    ipcMain.handle('agbox:openExternal', async (_event, url: unknown) => {
      if (typeof url === 'string' && /^https:\/\//.test(url)) await shell.openExternal(url);
      return { ok: true };
    });
    ipcMain.handle('agbox:revealPath', async (_event, targetPath: unknown) => {
      if (typeof targetPath !== 'string') return { ok: false };
      await shell.openPath(targetPath);
      return { ok: true };
    });
    ipcMain.handle('agbox:theme', () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
    ipcMain.handle('agbox:getAutostart', () => app.getLoginItemSettings().openAtLogin);
    ipcMain.handle('agbox:setAutostart', (_e, enabled: unknown) => {
      app.setLoginItemSettings({ openAtLogin: enabled === true });
      return { openAtLogin: enabled === true };
    });
    ipcMain.handle('agbox:openMainWindow', () => { showMainWindow(); return { ok: true }; });
    ipcMain.handle('agbox:quitApp', () => { app.quit(); return { ok: true }; });
    ipcMain.handle('agbox:exportJson', async (_e, defaultName: unknown, content: unknown, filter: unknown) => {
      if (typeof defaultName !== 'string' || typeof content !== 'string') return { ok: false, error: 'invalid export payload' };
      const target = mainWindow && mainWindow.isVisible() ? mainWindow : (mainWindow ?? trayWindow);
      if (!target) return { ok: false, error: 'no window' };
      const safeFilter = filter && typeof filter === 'object'
        ? (filter as { name?: unknown; extensions?: unknown[] })
        : null;
      const filters = safeFilter && typeof safeFilter.name === 'string' && Array.isArray(safeFilter.extensions)
        ? [{ name: safeFilter.name, extensions: safeFilter.extensions.filter(x => typeof x === 'string') as string[] }]
        : [{ name: 'JSON', extensions: ['json'] }];
      const result = await dialog.showSaveDialog(target, {
        defaultPath: defaultName,
        filters,
      });
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      await writeFile(result.filePath, content, 'utf8');
      return { ok: true, canceled: false };
    });

    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: 'AntigravityBox',
        submenu: [
          { label: '打开主界面', accelerator: 'CmdOrCtrl+,', click: () => showMainWindow() },
          { label: '切换隐私保护', accelerator: 'CmdOrCtrl+Shift+M', click: () => togglePrivacyMask() },
          { type: 'separator' },
          { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
        ],
      },
    ]));

    mainWindow = createMainWindow();
    trayWindow = createTrayWindow();
    createTray();

    hud = new HudService(
      backend.target.appPath,
      backend.target.profile,
      defaultGeminiDir(),
      stateDir(),
      broadcastHudStatus,
    );
    backend.remoteSessionsProvider = () => hud?.getRemoteSessionsSnapshot() ?? [];

    route = createRouter(backend, hud, {
      getDialogTarget: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      onPrivacyMaskChanged: broadcastPrivacyMask,
    });

    backend.onRuntimePreferencesChanged = () => {
      void backend!.config().then(applyRuntimePreferences).catch(() => {});
    };
    void backend.config().then(async (cfg) => {
      applyRuntimePreferences(cfg);
      await maybeAutoLaunchAntigravity(cfg);
    }).catch(() => {});

    setTimeout(() => { void backend?.recordQuotaSnapshot().catch(() => {}); }, 4000);
    void hud.start().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[AntigravityBox] HUD 引擎启动失败:', message);
    });
  });

  app.on('window-all-closed', () => {
    if (tray === null) app.quit();
  });

  app.on('before-quit', () => {
    if (quotaTimer) { clearInterval(quotaTimer); quotaTimer = null; }
    if (followTimer) { clearInterval(followTimer); followTimer = null; }
    if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
    if (notifyTimer) { clearInterval(notifyTimer); notifyTimer = null; }
    globalShortcut.unregisterAll();
    void hud?.stop();
    void backend?.shutdown();
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[AntigravityBox]', reason instanceof Error ? reason.message : reason);
  });
}
