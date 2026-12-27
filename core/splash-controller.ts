/**
 * AntigravityBox — 开机动画（Splash）纯状态机（零 Electron 依赖，供主进程与 Node 单测共用）。
 * 控制最短汇聚播放时长、旧窗口断开残影防误关、15s 兜底超时、预览自动收起与启动失败撤回。
 */

export interface SplashDisplayOptions {
  theme: 'light' | 'dark';
  locale: 'zh' | 'en';
}

export interface SplashViewAdapter {
  open(opts: SplashDisplayOptions): void;
  beginFadeOut(): void;
  destroy(): void;
}

export interface SplashControllerOptions {
  /** 最短展示时长（ms），确保四色点弹跳汇聚动画播完再淡出。 */
  minDisplayMs?: number;
  /** 冷启动兜底超时（ms），避免异常情况下置顶窗驻留。 */
  maxTimeoutMs?: number;
  /** 手动预览动画展示时长（ms）。 */
  previewDisplayMs?: number;
  /** 淡出过渡时长（ms）。 */
  fadeOutMs?: number;
  /** 注入时钟函数（用于单测）。 */
  now?: () => number;
}

export class SplashLifecycleController {
  private readonly minDisplayMs: number;
  private readonly maxTimeoutMs: number;
  private readonly previewDisplayMs: number;
  private readonly fadeOutMs: number;
  private readonly now: () => number;

  private activeToken = 0;
  private mode: 'idle' | 'boot' | 'preview' = 'idle';
  private shownAt = 0;
  private fadingOut = false;
  private currentWindows = 0;

  private minTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private fadeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly adapter: SplashViewAdapter,
    options: SplashControllerOptions = {},
  ) {
    this.minDisplayMs = Math.max(0, options.minDisplayMs ?? 1850);
    this.maxTimeoutMs = Math.max(100, options.maxTimeoutMs ?? 15_000);
    this.previewDisplayMs = Math.max(100, options.previewDisplayMs ?? 2600);
    this.fadeOutMs = Math.max(0, options.fadeOutMs ?? 300);
    this.now = options.now ?? (() => Date.now());
  }

  /** 启动或安全重启 Antigravity 时展示开机动画，返回本轮会话 token。 */
  showForBoot(opts: SplashDisplayOptions): number {
    return this.openWithMode('boot', opts, this.maxTimeoutMs);
  }

  /** 设置页点击「预览动画」时展示开机动画，播满 previewDisplayMs 自动淡出。 */
  showPreview(opts: SplashDisplayOptions): number {
    return this.openWithMode('preview', opts, this.previewDisplayMs);
  }

  /** 接收现有 HUD 状态广播：当 windows >= 1 且已播满最短时长时淡出关闭。 */
  notifyHudStatus(status: Record<string, unknown> | null | undefined): void {
    this.currentWindows = Math.max(0, Number(status?.windows ?? 0) || 0);
    if (this.mode !== 'boot' || this.fadingOut) return;
    if (this.currentWindows < 1) {
      if (this.minTimer) {
        clearTimeout(this.minTimer);
        this.minTimer = null;
      }
      return;
    }

    const elapsed = this.now() - this.shownAt;
    if (elapsed >= this.minDisplayMs) {
      this.dismiss();
      return;
    }
    if (!this.minTimer) {
      const waitMs = Math.max(0, this.minDisplayMs - elapsed);
      this.minTimer = setTimeout(() => {
        this.minTimer = null;
        // 再次核验 windows >= 1，避免旧窗口关闭瞬间的残影误关动画
        if (this.mode === 'boot' && !this.fadingOut && this.currentWindows >= 1) {
          this.dismiss();
        }
      }, waitMs);
    }
  }

  /** 启动失败时立即收起当前开机动画（若 token 匹配）。 */
  abortBoot(token?: number): void {
    if (this.mode !== 'boot') return;
    if (token !== undefined && token !== this.activeToken) return;
    this.dismiss();
  }

  /** 触发淡出过渡，fadeOutMs 后销毁窗口。 */
  dismiss(): void {
    if (this.mode === 'idle' || this.fadingOut) return;
    this.clearTimers();
    this.fadingOut = true;
    this.adapter.beginFadeOut();
    this.fadeTimer = setTimeout(() => {
      this.forceClose();
    }, this.fadeOutMs);
  }

  /** 应用退出前立即销毁窗口并清理全部定时器。 */
  dispose(): void {
    this.forceClose();
  }

  private openWithMode(
    nextMode: 'boot' | 'preview',
    opts: SplashDisplayOptions,
    timeoutMs: number,
  ): number {
    this.clearMinMaxTimers();
    if (this.fadingOut) {
      this.forceClose();
    }
    const token = ++this.activeToken;
    this.mode = nextMode;
    this.shownAt = this.now();
    this.currentWindows = 0;
    this.adapter.open(opts);

    this.maxTimer = setTimeout(() => {
      this.maxTimer = null;
      if (this.activeToken === token) {
        this.dismiss();
      }
    }, timeoutMs);
    return token;
  }

  private clearMinMaxTimers(): void {
    if (this.minTimer) {
      clearTimeout(this.minTimer);
      this.minTimer = null;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearMinMaxTimers();
    if (this.fadeTimer) {
      clearTimeout(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private forceClose(): void {
    this.clearTimers();
    const hadView = this.mode !== 'idle' || this.fadingOut;
    this.mode = 'idle';
    this.fadingOut = false;
    this.currentWindows = 0;
    if (hadView) {
      this.adapter.destroy();
    }
  }
}
