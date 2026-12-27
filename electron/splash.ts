/**
 * AntigravityBox — Google 开机动画透明穿透置顶窗（Electron 主进程适配器）。
 * 零抢焦点（focusable: false + showInactive）、零鼠标拦截（setIgnoreMouseEvents），
 * 仅在经 Box 启动/安全重启 Antigravity 或设置页手动预览时展示。
 */
import { BrowserWindow } from 'electron';
import { join } from 'node:path';
import {
  SplashLifecycleController,
  type SplashDisplayOptions,
} from '../core/splash-controller.js';
import { isTrustedRendererUrl } from './security.js';

export type { SplashDisplayOptions, SplashLifecycleController };

const FADE_OUT_CSS =
  '.stage { opacity: 0 !important; transform: translateY(-6px) scale(0.96) !important; }';

/** 为每次开机动画展示生成递增 replay 查询参数，确保重复打开未销毁窗口时强制重载文档以重播入场 CSS 动画。 */
export function buildSplashLoadOptions(
  opts: SplashDisplayOptions,
  seq: number,
): { query: { replay: string }; hash: string } {
  return {
    query: { replay: String(seq) },
    hash: `${opts.theme}-${opts.locale}`,
  };
}

/** 创建绑定到 Electron BrowserWindow 的开机动画管理器。 */
export function createElectronSplashManager(rendererRoot: string): SplashLifecycleController {
  let win: BrowserWindow | null = null;
  let readyShown = false;
  let replaySeq = 0;

  const open = (opts: SplashDisplayOptions) => {
    const loadOpts = buildSplashLoadOptions(opts, ++replaySeq);
    if (win && !win.isDestroyed()) {
      void win.loadFile(join(rendererRoot, 'splash.html'), loadOpts).catch(() => {});
      if (readyShown) {
        win.showInactive();
      }
      return;
    }

    readyShown = false;
    const next = new BrowserWindow({
      width: 420,
      height: 280,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win = next;
    next.setIgnoreMouseEvents(true, { forward: true });
    next.setAlwaysOnTop(true, 'screen-saver');
    next.center();
    next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    next.webContents.on('will-navigate', (event, url) => {
      if (!isTrustedRendererUrl(url, rendererRoot)) event.preventDefault();
    });
    next.webContents.on('will-redirect', (event, url) => {
      if (!isTrustedRendererUrl(url, rendererRoot)) event.preventDefault();
    });
    next.once('ready-to-show', () => {
      if (win === next && !next.isDestroyed()) {
        readyShown = true;
        next.showInactive();
      }
    });
    next.on('closed', () => {
      if (win === next) {
        win = null;
        readyShown = false;
      }
    });
    void next.loadFile(join(rendererRoot, 'splash.html'), loadOpts).catch(() => {});
  };

  const beginFadeOut = () => {
    if (win && !win.isDestroyed()) {
      void win.webContents.insertCSS(FADE_OUT_CSS).catch(() => {});
    }
  };

  const destroy = () => {
    const current = win;
    win = null;
    readyShown = false;
    if (current && !current.isDestroyed()) {
      current.destroy();
    }
  };

  return new SplashLifecycleController({ open, beginFadeOut, destroy });
}
