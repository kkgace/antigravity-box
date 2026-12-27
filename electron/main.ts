/**
 * AntigravityBox — Electron 主进程入口。
 * 管理主控制台窗口、托盘快捷面板、单实例互斥锁、全局快捷键、后台轮询定时器
 * 与 core 后端接线。启用上下文隔离与沙箱，渲染进程零 Node 权限。
 */
import { app, BrowserWindow, Tray, Menu, ipcMain, nativeTheme, shell, dialog, globalShortcut, screen } from 'electron';
import { join, dirname } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Backend } from './backend.js';
import { createRouter } from './ipc-router.js';
import { HudService } from './hud.js';
import { autoCheckIfDue } from './update.js';
import {
  checkQuotaThresholdNotification,
  checkQuotaResetNotification,
  checkDailyBudgetNotification,
  checkProjectWeeklyAlertNotification,
  dispatchAgentNotification,
  notifyUpdateAvailable,
  playGentleChimeWindows,
  type NotifyDeps,
} from './notifications.js';
import { AgentTaskNotifier } from '../core/agent-notifier.js';
import type { HudAgentActivitySignal } from '../core/hud/types.js';
import { detectAntigravityForegroundFocus } from '../windows/foreground.js';
import { disposeResidentPsWorker } from '../windows/ps-worker.js';
import { cacheDir, defaultGeminiDir, stateDir } from '../windows/paths.js';
import {
  assertTrustedSender,
  isTrustedRendererUrl,
  redactWindowsPaths,
  sanitizeExportPayload,
  validateExternalHttpsUrl,
  validateRevealPath,
} from './security.js';
import { isApplicationRunning } from '../core/discovery.js';
import { launchWithDebugPort } from '../windows/lifecycle.js';
import { createElectronSplashManager, type SplashLifecycleController } from './splash.js';
import { resolveLocale } from '../core/i18n.js';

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
  let promptPickerWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let splash: SplashLifecycleController | null = null;
  let isQuitting = false;
  let shutdownCompleted = false;
  let registeredPromptPickerShortcut: string | null = null;
  let promptPickerShortcutStatus: { shortcut: string; enabled: boolean; registered: boolean; error: string | null } = {
    shortcut: 'CommandOrControl+Shift+P',
    enabled: true,
    registered: false,
    error: null,
  };
  const QUIT_SHUTDOWN_TIMEOUT_MS = 3000;

  function hardenWindowNavigation(win: BrowserWindow, allowExternalWindowOpen: boolean) {
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (allowExternalWindowOpen) {
        const safeUrl = validateExternalHttpsUrl(url);
        if (safeUrl) void shell.openExternal(safeUrl);
      }
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (!isTrustedRendererUrl(url, rendererRoot)) {
        event.preventDefault();
      }
    });
    win.webContents.on('will-redirect', (event, url) => {
      if (!isTrustedRendererUrl(url, rendererRoot)) {
        event.preventDefault();
      }
    });
  }

  function getAliveMainWindow(): BrowserWindow | null {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  }

  function getAliveTrayWindow(): BrowserWindow | null {
    return trayWindow && !trayWindow.isDestroyed() ? trayWindow : null;
  }

  function getAlivePromptPickerWindow(): BrowserWindow | null {
    return promptPickerWindow && !promptPickerWindow.isDestroyed() ? promptPickerWindow : null;
  }

  let quotaTimer: ReturnType<typeof setInterval> | null = null;
  let followTimer: ReturnType<typeof setInterval> | null = null;
  let followArmed = false;
  let updateTimer: ReturnType<typeof setInterval> | null = null;
  let notifyTimer: ReturnType<typeof setInterval> | null = null;
  let agentNotifyTickTimer: ReturnType<typeof setInterval> | null = null;
  let agentNotifier: AgentTaskNotifier | null = null;
  let notifyEnabled = true;
  let notifySilentWhenFocused = true;
  let quotaResetNotifyEnabled = true;
  let dailyBudgetUsd = 0;
  let projectWeeklyShareAlertPct = 0;
  let projectWeeklyUsdAlert = 0;
  let privacyMaskEnabled = false;

  const notifyDeps: NotifyDeps = {
    enabled: () => notifyEnabled,
    onActivate: () => showMainWindow(),
    shouldSilenceForFocus: async () => {
      if (!notifySilentWhenFocused || !backend) return false;
      const focus = await detectAntigravityForegroundFocus({ appPath: backend.target.appPath });
      return Boolean(focus.available && focus.isAntigravityFocused);
    },
    playSound: () => playGentleChimeWindows(),
  };

  function broadcastToWindows(channel: string, payload: unknown) {
    for (const win of [mainWindow, trayWindow]) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send(channel, payload); } catch { /* 窗口正在销毁 */ }
      }
    }
  }

  function broadcastHudStatus(status: Record<string, unknown>) {
    splash?.notifyHudStatus(status);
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
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null;
    });
    hardenWindowNavigation(win, true);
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
    hardenWindowNavigation(win, false);
    win.on('blur', () => {
      if (!win.isDestroyed() && win.isVisible()) win.hide();
    });
    // H-07: 托盘窗口在应用运行期仅隐藏不销毁，避免误调 window.close() 后再次点击托盘崩溃。
    win.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        if (!win.isDestroyed()) win.hide();
      }
    });
    win.on('closed', () => {
      if (trayWindow === win) trayWindow = null;
    });
    return win;
  }

  function createPromptPickerWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 540,
      height: 460,
      show: false,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      title: 'AntigravityBox Prompt 片段浮窗',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d23' : '#f7f8fb',
      webPreferences: {
        preload: join(here, '..', 'electron', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win.loadFile(join(rendererRoot, 'prompt-picker.html'));
    hardenWindowNavigation(win, false);
    win.on('blur', () => {
      if (!win.isDestroyed() && win.isVisible()) win.hide();
    });
    win.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        if (!win.isDestroyed()) win.hide();
      }
    });
    win.on('closed', () => {
      if (promptPickerWindow === win) promptPickerWindow = null;
    });
    return win;
  }

  function positionPromptPickerWindow(win: BrowserWindow) {
    try {
      const point = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(point);
      const area = display.workArea;
      const size = win.getSize();
      const w = size[0] ?? 540;
      const h = size[1] ?? 460;
      const x = Math.round(area.x + (area.width - w) / 2);
      const y = Math.round(area.y + Math.max(48, (area.height - h) * 0.24));
      win.setPosition(x, y, false);
    } catch { /* 多屏坐标探测失败时沿用默认位置 */ }
  }

  function openPromptPickerWindow(context?: { targetId?: string; paneSlotId?: string }) {
    let win = getAlivePromptPickerWindow();
    if (!win) {
      win = createPromptPickerWindow();
      promptPickerWindow = win;
    }
    const tw = getAliveTrayWindow();
    if (tw && tw.isVisible()) tw.hide();
    const payload = {
      ...(context?.targetId ? { targetId: context.targetId } : {}),
      ...(context?.paneSlotId ? { paneSlotId: context.paneSlotId } : {}),
      openedAt: Date.now(),
    };
    const showAndNotify = () => {
      if (!win || win.isDestroyed()) return;
      positionPromptPickerWindow(win);
      win.show();
      win.focus();
      try { win.webContents.send('agbox:prompt-picker-open', payload); } catch { /* 忽略通知失败 */ }
    };
    if (win.webContents.isLoadingMainFrame()) {
      win.webContents.once('did-finish-load', showAndNotify);
    } else {
      showAndNotify();
    }
  }

  function closePromptPickerWindow() {
    const win = getAlivePromptPickerWindow();
    if (win && win.isVisible()) win.hide();
  }

  function toggleTrayPanel() {
    let win = getAliveTrayWindow();
    if (!win) {
      win = createTrayWindow();
      trayWindow = win;
    }
    if (win.isVisible()) { win.hide(); return; }
    win.show();
    win.focus();
  }

  function showMainWindow() {
    let win = getAliveMainWindow();
    if (!win) {
      win = createMainWindow();
      mainWindow = win;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    const tw = getAliveTrayWindow();
    if (tw && tw.isVisible()) tw.hide();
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
      { label: '快捷 Prompt 片段', click: () => openPromptPickerWindow() },
      { label: '启动 Antigravity', click: () => { void launchAntigravityFromBox().catch(() => {}); } },
      { label: '切换隐私保护', click: () => togglePrivacyMask() },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
  }

  async function getSplashDisplayOptions() {
    const cfg = await backend?.config().catch(() => null);
    const locale = resolveLocale(cfg?.language ?? 'system') === 'en' ? 'en' as const : 'zh' as const;
    const theme = nativeTheme.shouldUseDarkColors ? 'dark' as const : 'light' as const;
    return { cfg, opts: { theme, locale } };
  }

  async function launchAntigravityFromBox(): Promise<{ launched: boolean; alreadyRunning: boolean }> {
    if (!backend) throw new Error('后端尚未就绪');
    const running = await isApplicationRunning(backend.target.appPath);
    if (running) return { launched: false, alreadyRunning: true };
    const exePath = join(backend.target.appPath, 'Antigravity.exe');
    if (!existsSync(exePath)) throw new Error('未找到 Antigravity 安装程序');
    const { cfg, opts } = await getSplashDisplayOptions();
    const token = cfg?.bootSplash !== false ? splash?.showForBoot(opts) : undefined;
    try {
      const proxyOpts = await backend.buildLaunchProxyOptions().catch(() => ({}));
      await launchWithDebugPort(exePath, proxyOpts);
      return { launched: true, alreadyRunning: false };
    } catch (err) {
      splash?.abortBoot(token);
      throw err;
    }
  }

  async function maybeAutoLaunchAntigravity(cfg: Awaited<ReturnType<Backend['config']>>) {
    if (!backend || !cfg.autoLaunchAntigravity) return;
    try {
      await launchAntigravityFromBox();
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
          .then(() => {
            if (notifyEnabled && quotaResetNotifyEnabled && backend) {
              void checkQuotaResetNotification(backend, notifyDeps, quotaResetNotifyEnabled).catch(() => {});
            }
            return refreshTrayTooltip();
          })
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
    if (registeredPromptPickerShortcut) {
      try { globalShortcut.unregister(registeredPromptPickerShortcut); } catch { /* 忽略反注册失败 */ }
      registeredPromptPickerShortcut = null;
    }
    if (cfg.hotkeyEnabled !== false) {
      try { globalShortcut.register('Control+Shift+B', () => toggleTrayPanel()); } catch { /* 快捷键冲突时忽略 */ }
    }
    try { globalShortcut.register('Control+Shift+M', () => togglePrivacyMask()); } catch { /* 快捷键冲突时忽略 */ }

    const desiredPromptShortcut = typeof cfg.promptPickerShortcut === 'string' ? cfg.promptPickerShortcut.trim() : '';
    if (!desiredPromptShortcut) {
      promptPickerShortcutStatus = { shortcut: '', enabled: false, registered: false, error: null };
    } else {
      try {
        const ok = globalShortcut.register(desiredPromptShortcut, () => openPromptPickerWindow());
        if (ok) {
          registeredPromptPickerShortcut = desiredPromptShortcut;
          promptPickerShortcutStatus = { shortcut: desiredPromptShortcut, enabled: true, registered: true, error: null };
        } else {
          console.warn(`[AntigravityBox] Prompt 片段快捷键注册冲突，已降级: ${desiredPromptShortcut}`);
          promptPickerShortcutStatus = {
            shortcut: desiredPromptShortcut,
            enabled: true,
            registered: false,
            error: 'shortcut_conflict',
          };
        }
      } catch {
        console.warn(`[AntigravityBox] Prompt 片段快捷键注册失败，已降级: ${desiredPromptShortcut}`);
        promptPickerShortcutStatus = {
          shortcut: desiredPromptShortcut,
          enabled: true,
          registered: false,
          error: 'shortcut_register_failed',
        };
      }
    }

    notifyEnabled = cfg.notificationsEnabled !== false;
    notifySilentWhenFocused = cfg.notifySilentWhenFocused !== false;
    quotaResetNotifyEnabled = cfg.quotaResetNotifyEnabled !== false;
    dailyBudgetUsd = Number(cfg.dailyBudgetUsd ?? 0) || 0;
    projectWeeklyShareAlertPct = Number(cfg.projectWeeklyShareAlertPct ?? 0) || 0;
    projectWeeklyUsdAlert = Number(cfg.projectWeeklyUsdAlert ?? 0) || 0;
    if (agentNotifier && backend) {
      void backend.getWebhookPlainUrl().then((plainWebhookUrl) => {
        agentNotifier?.updateConfig({
          notificationsEnabled: notifyEnabled,
          agentNotifyEnabled: cfg.agentNotifyEnabled !== false,
          notifySilentWhenFocused,
          agentNotifyLongTaskEnabled: cfg.agentNotifyLongTaskEnabled !== false,
          agentNotifyLongTaskMinSec: Number(cfg.agentNotifyLongTaskMinSec ?? 30),
          agentNotifyApprovalEnabled: cfg.agentNotifyApprovalEnabled !== false,
          agentNotifyApprovalWaitSec: Number(cfg.agentNotifyApprovalWaitSec ?? 15),
          agentNotifyErrorEnabled: cfg.agentNotifyErrorEnabled !== false,
          agentNotifySoundEnabled: cfg.agentNotifySoundEnabled === true,
          webhookEnabled: cfg.webhookEnabled === true && Boolean(plainWebhookUrl),
          webhookPreset: cfg.webhookPreset ?? 'custom',
          webhookUrl: plainWebhookUrl,
          webhookTemplate: typeof cfg.webhookTemplate === 'string' ? cfg.webhookTemplate : '',
        });
      }).catch(() => {});
    }
    if (notifyTimer) { clearInterval(notifyTimer); notifyTimer = null; }
    if (backend) {
      if (notifyEnabled && quotaResetNotifyEnabled) {
        void checkQuotaResetNotification(backend, notifyDeps, quotaResetNotifyEnabled).catch(() => {});
      }
      notifyTimer = setInterval(() => {
        if (notifyEnabled) {
          void checkQuotaThresholdNotification(backend!, notifyDeps).catch(() => {});
          if (quotaResetNotifyEnabled) {
            void checkQuotaResetNotification(backend!, notifyDeps, quotaResetNotifyEnabled).catch(() => {});
          }
          if (dailyBudgetUsd > 0) {
            void checkDailyBudgetNotification(backend!, notifyDeps, dailyBudgetUsd).catch(() => {});
          }
          if (projectWeeklyShareAlertPct > 0 || projectWeeklyUsdAlert > 0) {
            void checkProjectWeeklyAlertNotification(backend!, notifyDeps, {
              projectWeeklyShareAlertPct,
              projectWeeklyUsdAlert,
              privacyMasked: privacyMaskEnabled,
            }).catch(() => {});
          }
        }
        void refreshTrayTooltip();
      }, 60_000);
    }
    void refreshTrayTooltip();
  }

  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    backend = new Backend();

    ipcMain.handle('agbox:invoke', async (event, command: unknown, payload: unknown) => {
      assertTrustedSender(event, rendererRoot);
      if (typeof command !== 'string') return { ok: false, error: 'invalid command' };
      if (!route) return { ok: false, error: 'backend not ready' };
      return route(command, payload);
    });
    ipcMain.handle('agbox:openExternal', async (event, url: unknown) => {
      assertTrustedSender(event, rendererRoot);
      const safeUrl = validateExternalHttpsUrl(url);
      if (!safeUrl) return { ok: false, error: '仅允许打开合法的 HTTPS 外部链接' };
      await shell.openExternal(safeUrl);
      return { ok: true };
    });
    ipcMain.handle('agbox:revealPath', async (event, targetPath: unknown) => {
      assertTrustedSender(event, rendererRoot);
      const allowedRoots = [
        backend?.stateDir ?? stateDir(),
        cacheDir(),
        backend?.target.profile ?? '',
        backend?.geminiDir ?? defaultGeminiDir(),
      ].filter(Boolean);
      const checked = await validateRevealPath(targetPath, allowedRoots);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      // C-01: 使用 showItemInFolder 仅在资源管理器中定位目标，绝不调用 ShellExecute 执行任意文件。
      shell.showItemInFolder(checked.realPath);
      return { ok: true };
    });
    ipcMain.handle('agbox:theme', (event) => {
      assertTrustedSender(event, rendererRoot);
      return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    });
    ipcMain.handle('agbox:getAutostart', (event) => {
      assertTrustedSender(event, rendererRoot);
      return app.getLoginItemSettings().openAtLogin;
    });
    ipcMain.handle('agbox:setAutostart', (event, enabled: unknown) => {
      assertTrustedSender(event, rendererRoot);
      app.setLoginItemSettings({ openAtLogin: enabled === true });
      return { openAtLogin: enabled === true };
    });
    ipcMain.handle('agbox:openMainWindow', (event) => {
      assertTrustedSender(event, rendererRoot);
      showMainWindow();
      return { ok: true };
    });
    ipcMain.handle('agbox:quitApp', (event) => {
      assertTrustedSender(event, rendererRoot);
      app.quit();
      return { ok: true };
    });
    ipcMain.handle('agbox:exportJson', async (event, defaultName: unknown, content: unknown, filter: unknown) => {
      assertTrustedSender(event, rendererRoot);
      const checked = sanitizeExportPayload(defaultName, content);
      if (!checked.ok) return { ok: false, error: checked.error };
      const aliveMain = getAliveMainWindow();
      const aliveTray = getAliveTrayWindow();
      const target = aliveMain && aliveMain.isVisible() ? aliveMain : (aliveMain ?? aliveTray);
      if (!target || target.isDestroyed()) return { ok: false, error: 'no window' };
      const safeFilter = filter && typeof filter === 'object'
        ? (filter as { name?: unknown; extensions?: unknown[] })
        : null;
      const validExts = safeFilter && Array.isArray(safeFilter.extensions)
        ? safeFilter.extensions
            .filter((x): x is string => typeof x === 'string' && /^[a-z0-9]{1,12}$/i.test(x.trim()))
            .map(x => x.trim().toLowerCase())
        : [];
      const filters = safeFilter && typeof safeFilter.name === 'string' && validExts.length > 0
        ? [{ name: safeFilter.name.slice(0, 64), extensions: validExts }]
        : [{ name: 'JSON', extensions: ['json'] }];
      const result = await dialog.showSaveDialog(target, {
        defaultPath: checked.fileName,
        filters,
      });
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      await writeFile(result.filePath, checked.content, 'utf8');
      return { ok: true, canceled: false };
    });

    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: 'AntigravityBox',
        submenu: [
          { label: '打开主界面', accelerator: 'CmdOrCtrl+,', click: () => showMainWindow() },
          { label: '启动 Antigravity', click: () => { void launchAntigravityFromBox().catch(() => {}); } },
          { label: '切换隐私保护', accelerator: 'CmdOrCtrl+Shift+M', click: () => togglePrivacyMask() },
          { type: 'separator' },
          { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
        ],
      },
    ]));

    splash = createElectronSplashManager(rendererRoot);
    mainWindow = createMainWindow();
    trayWindow = createTrayWindow();
    promptPickerWindow = createPromptPickerWindow();
    createTray();

    agentNotifier = new AgentTaskNotifier(undefined, {
      checkFocused: () => detectAntigravityForegroundFocus({ appPath: backend!.target.appPath }),
      sendDesktopNotification: (event) => {
        dispatchAgentNotification(notifyDeps, event.title, event.body, { playSound: false });
        broadcastToWindows('agbox:agent-alert', {
          title: event.title,
          body: event.body,
          eventType: event.type,
          projectLabel: event.meta.project,
          durationSec: event.meta.durationSec,
          tokensTotal: event.meta.tokens,
          timestamp: event.meta.timestamp,
        });
        if (tray && !privacyMaskEnabled) {
          try { tray.setToolTip(`AntigravityBox · ${event.title}`); } catch { /* 忽略托盘更新异常 */ }
        }
      },
      playSound: () => playGentleChimeWindows(),
    });
    agentNotifyTickTimer = setInterval(() => {
      void agentNotifier?.tick().catch(() => {});
    }, 3000);

    const handleHudAgentActivity = (signal: HudAgentActivitySignal) => {
      if (!agentNotifier || !signal?.conversationId) return;
      const status = signal.waitingApproval
        ? 'waiting_approval'
        : (signal.hasError || signal.turnError)
        ? 'error'
        : (signal.isStreaming || signal.isSubagentRunning)
        ? 'running'
        : 'idle';
      void agentNotifier.observe({
        sessionId: `${signal.targetId}::${signal.paneSlotId}::${signal.conversationId}`,
        conversationId: signal.conversationId,
        status,
        turnDurationSec: signal.turnDurationSec,
        tokensTotal: signal.tokensTotal,
        nowMs: signal.timestamp,
      }).catch(() => {});
    };

    hud = new HudService(
      backend.target.appPath,
      backend.target.profile,
      defaultGeminiDir(),
      backend.stateDir,
      broadcastHudStatus,
      backend.configStore,
      handleHudAgentActivity,
    );
    hud.setOpenPromptPickerHandler((req) => {
      openPromptPickerWindow({
        targetId: req.targetId,
        paneSlotId: req.paneSlotId,
      });
    });
    backend.remoteSessionsProvider = () => hud?.getRemoteSessionsSnapshot() ?? [];

    route = createRouter(backend, hud, {
      getDialogTarget: () => getAliveMainWindow(),
      openPromptPicker: (context) => openPromptPickerWindow(context),
      closePromptPicker: () => closePromptPickerWindow(),
      getPromptShortcutStatus: () => ({ ...promptPickerShortcutStatus }),
      backupDialogs: {
        showSaveDialog: async (opts) => {
          const aliveMain = getAliveMainWindow();
          const aliveTray = getAliveTrayWindow();
          const target = aliveMain && aliveMain.isVisible() ? aliveMain : (aliveMain ?? aliveTray);
          const safeDefault = opts.defaultPath.replace(/[\\/]/g, '_').replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_');
          const safeOpts = {
            title: opts.title,
            defaultPath: safeDefault.toLowerCase().endsWith('.zip') ? safeDefault : `${safeDefault}.zip`,
            filters: [{ name: 'AntigravityBox Backup (ZIP)', extensions: ['zip'] }],
          };
          return target && !target.isDestroyed()
            ? dialog.showSaveDialog(target, safeOpts)
            : dialog.showSaveDialog(safeOpts);
        },
        showOpenDialog: async (opts) => {
          const aliveMain = getAliveMainWindow();
          const aliveTray = getAliveTrayWindow();
          const target = aliveMain && aliveMain.isVisible() ? aliveMain : (aliveMain ?? aliveTray);
          const safeOpts = {
            title: opts.title,
            properties: ['openFile' as const],
            filters: [{ name: 'AntigravityBox Backup (ZIP)', extensions: ['zip'] }],
          };
          return target && !target.isDestroyed()
            ? dialog.showOpenDialog(target, safeOpts)
            : dialog.showOpenDialog(safeOpts);
        },
      },
      customizationsDialogs: {
        showOpenDirectoryDialog: async (opts) => {
          const aliveMain = getAliveMainWindow();
          const aliveTray = getAliveTrayWindow();
          const target = aliveMain && aliveMain.isVisible() ? aliveMain : (aliveMain ?? aliveTray);
          const safeOpts = {
            title: opts.title,
            properties: ['openDirectory' as const],
          };
          return target && !target.isDestroyed()
            ? dialog.showOpenDialog(target, safeOpts)
            : dialog.showOpenDialog(safeOpts);
        },
      },
      customizationsShell: {
        openPath: (targetPath) => shell.openPath(targetPath),
        showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      },
      onPrivacyMaskChanged: broadcastPrivacyMask,
      onAntigravityLaunching: async () => {
        const { opts } = await getSplashDisplayOptions();
        return splash?.showForBoot(opts);
      },
      onAntigravityLaunchFailed: (token) => splash?.abortBoot(token),
      onPreviewBootSplash: async () => {
        const { opts } = await getSplashDisplayOptions();
        splash?.showPreview(opts);
      },
      launchAntigravity: () => launchAntigravityFromBox(),
      getAgentNotifyLogs: () => agentNotifier?.getRecentLogs() ?? [],
    });

    backend.onRuntimePreferencesChanged = () => {
      void backend!.config().then(applyRuntimePreferences).catch(() => {});
    };
    backend.onSwitchFlowProgress = (flowStatus) => {
      broadcastToWindows('agbox:switch-flow-status', {
        ...flowStatus,
        cliSync: flowStatus.cliSync
          ? {
              status: flowStatus.cliSync.status,
              enabled: flowStatus.cliSync.enabled,
              syncedCount: flowStatus.cliSync.syncedPaths.length,
              skippedCount: flowStatus.cliSync.skippedPaths.length,
              keychainSynced: flowStatus.cliSync.keychainSynced,
              message: redactWindowsPaths(flowStatus.cliSync.message, '[路径]'),
            }
          : null,
        warnings: flowStatus.warnings.map(w => redactWindowsPaths(w, '[路径]')),
        message: redactWindowsPaths(flowStatus.message, '[路径]'),
        error: flowStatus.error ? redactWindowsPaths(flowStatus.error, '[路径]') : null,
      });
    };
    void backend.config().then(async (cfg) => {
      applyRuntimePreferences(cfg);
      await backend?.syncLocalMcpOnStartup().catch(() => {});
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

  app.on('before-quit', (event) => {
    if (shutdownCompleted) return;
    event.preventDefault();
    if (isQuitting) return;
    isQuitting = true;
    if (quotaTimer) { clearInterval(quotaTimer); quotaTimer = null; }
    if (followTimer) { clearInterval(followTimer); followTimer = null; }
    if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
    if (notifyTimer) { clearInterval(notifyTimer); notifyTimer = null; }
    if (agentNotifyTickTimer) { clearInterval(agentNotifyTickTimer); agentNotifyTickTimer = null; }
    globalShortcut.unregisterAll();
    splash?.dispose();

    let timer: ReturnType<typeof setTimeout> | null = null;
    void Promise.race([
      Promise.allSettled([
        hud ? hud.stop() : Promise.resolve(),
        backend ? backend.shutdown() : Promise.resolve(),
        disposeResidentPsWorker(1500),
      ]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, QUIT_SHUTDOWN_TIMEOUT_MS);
      }),
    ]).finally(() => {
      if (timer) { clearTimeout(timer); timer = null; }
      try { tray?.destroy(); } catch { /* 忽略托盘销毁异常 */ }
      shutdownCompleted = true;
      app.exit(0);
    });
  });

  app.on('will-quit', () => {
    void disposeResidentPsWorker(800).catch(() => {});
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[AntigravityBox]', reason instanceof Error ? reason.message : reason);
  });
}
