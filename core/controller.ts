import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isValidExecutionContextId, type CDP } from './cdp.js';
import {
  allowedTarget,
  type Endpoint,
  type PageServiceKind,
} from './discovery.js';
import { sanitizeError } from './files.js';
import { normalizeLocale, translate } from './i18n.js';
import type { RemoteWindowVerification } from './ssh-context.js';
import type { LiveLanguageServerStatus, QuotaData } from './accounts.js';
import {
  StaleExecutionContextError,
  type RemoteSessionConnectionState,
  type RemoteSessionState,
  type ConnectedRemoteRpcTarget,
  type AssistantStatus as BaseAssistantStatus,
  type ConnectionState,
  type HudState,
  type PageSession,
} from './controller/types.js';
import { PreflightProbe } from './controller/preflight-probe.js';
import { HudCoordinator } from './controller/hud-coordinator.js';
import type {
  HudAgentActivitySignal,
  HudDomProbeHealthReport,
  HudExportRequest,
  HudExportResult,
  HudInsertPromptResult,
  HudPromptPickerRequest,
} from './hud/types.js';
import { CdpSessionManager } from './controller/cdp-session-manager.js';

export type AssistantStatus = BaseAssistantStatus & {
  skinDegraded?: boolean;
  skinRuntimeError?: string | null;
};

export interface ControllerStructuredWarning {
  level: 'warn';
  scope: 'controller';
  code: string;
  message: string;
  detail?: string;
}

export type {
  RemoteSessionConnectionState,
  RemoteSessionState,
  ConnectedRemoteRpcTarget,
  ConnectionState,
  HudState,
  PageSession,
};

export function deriveOrthogonalStatusStates(input: {
  mode: string;
  windows: number;
  hudEnabled: boolean;
}): {
  connectionState: ConnectionState;
  hudState: HudState;
} {
  const { mode, windows, hudEnabled } = input;
  let connectionState: ConnectionState;
  if (mode === 'stopped') connectionState = 'stopped';
  else if (mode === 'error') connectionState = 'error';
  else if (mode === 'debug-port-missing') connectionState = 'debug_port_missing';
  else if (windows > 0) connectionState = 'connected';
  else if (mode === 'waiting-window') connectionState = 'waiting_window';
  else if (mode === 'starting') connectionState = 'starting';
  else connectionState = 'waiting_app';

  const hudState: HudState = !hudEnabled
    ? 'disabled'
    : connectionState === 'connected'
      ? 'active'
      : 'idle';

  return { connectionState, hudState };
}

export class Controller {
  private locale = 'zh-Hans';
  private configuredLanguage = 'zh-Hans';
  private hudEnabled = true;
  private skinEnabled = false;
  public skinRuntime = '';
  public skinRuntimeId = '';
  private skinRuntimeError: string | null = null;
  private controlChain: Promise<void> = Promise.resolve();

  private readonly sessions: CdpSessionManager;
  private readonly hud: HudCoordinator;
  private readonly preflightProbe: PreflightProbe;

  status: AssistantStatus;

  /** @internal 兼容测试直接检查/注入内部句柄 */
  public get pages() { return this.sessions.pages; }
  public get endpoint() { return this.sessions.endpoint; }
  public set endpoint(value: Endpoint | undefined) { this.sessions.endpoint = value; }
  public get browser() { return this.sessions.browser; }
  public set browser(value: CDP | undefined) { this.sessions.browser = value; }
  public get remoteSessions() { return this.sessions.remoteRegistry.remoteSessions; }
  public get hudRuntime() { return this.hud.hudRuntime; }
  public set hudRuntime(value: string) { this.hud.hudRuntime = value; }
  public get hudRuntimeId() { return this.hud.hudRuntimeId; }
  public set hudRuntimeId(value: string) { this.hud.hudRuntimeId = value; }
  public get reconnectionDelay() { return this.sessions.reconnectionDelay; }
  public set reconnectionDelay(value: number) { this.sessions.reconnectionDelay = value; }
  public get unverifiedLocalRetries() { return this.sessions.unverifiedLocalRetries; }
  public get pendingRemoteTargets() { return this.sessions.pendingRemoteTargets; }

  private effectiveStatusLocale(): string {
    return this.locale;
  }

  private effectiveHudLocale(): string {
    return this.locale;
  }

  private t(key: string, params?: Record<string, string | number | boolean | null | undefined>): string {
    return translate(this.effectiveStatusLocale(), key, params, { namespace: 'backend' });
  }

  private enqueueControl<T>(task: () => Promise<T>): Promise<T> {
    const run = this.controlChain.catch(() => {}).then(task);
    this.controlChain = run.then(() => {}, () => {});
    return run;
  }

  constructor(private options: {
    appPath: string;
    profile: string;
    fixture?: { port: number; origin: string };
    stateDir?: string;
    geminiDir?: string;
    inspectPort?: number; // Deprecated: never opens a main-process inspector.
    hudEnabled?: boolean;
    skinEnabled?: boolean;
    locale?: string;
    configuredLanguage?: string;
    readSkinRuntime?: () => Promise<string>;
    onWarning?: (warning: ControllerStructuredWarning) => void;
    isAppRunning?: () => Promise<boolean>;
    discoverEndpoint?: (appPath: string, profile: string) => Promise<Endpoint | undefined>;
    inspectAppBundle?: (appPath: string) => Promise<{ version: string; legacyPatch: boolean }>;
    verifyPage?: (url: string, appPath: string) => Promise<boolean>;
    inspectPage?: (url: string, appPath: string) => Promise<PageServiceKind>;
    verifyRemoteWindow?: (params: {
      appVersion: string;
      antigravityPid: number;
      url: string;
      cdp: CDP;
      browserContextId?: string;
      localBrowserContextIds: ReadonlySet<string>;
    }) => Promise<RemoteWindowVerification>;
    onHudExportConversation?: (req: HudExportRequest) => Promise<HudExportResult>;
    onAgentActivity?: (signal: HudAgentActivitySignal) => void;
    onHudOpenPromptPicker?: (req: HudPromptPickerRequest) => void | Promise<void>;
    onStatus: (status: AssistantStatus) => void;
  }) {
    const initialLocale = normalizeLocale(options.locale ?? '') ?? 'zh-Hans';
    this.locale = initialLocale;
    this.configuredLanguage = options.configuredLanguage ?? initialLocale;
    this.hudEnabled = options.hudEnabled !== false;
    this.skinEnabled = options.skinEnabled === true;

    const effectiveLocale = this.effectiveStatusLocale();
    const initialOrthogonal = deriveOrthogonalStatusStates({
      mode: 'starting',
      windows: 0,
      hudEnabled: this.hudEnabled,
    });
    this.status = {
      schema: 1,
      mode: 'starting',
      connectionState: initialOrthogonal.connectionState,
      hudState: initialOrthogonal.hudState,
      message: this.t('status.starting'),
      windows: 0,
      sshWindows: 0,
      sshWindowsCount: 0,
      activeSshHosts: [],
      focusedContextKey: 'local',
      remoteObservedVersion: 0,
      errors: [],
      rssMB: 0,
      updatedAt: '',
      pid: process.pid,
      hudEnabled: this.hudEnabled,
      skinEnabled: this.skinEnabled,
      skinDegraded: false,
      skinRuntimeError: null,
      locale: effectiveLocale,
      configuredLanguage: this.configuredLanguage,
    };

    this.sessions = new CdpSessionManager({
      appPath: options.appPath,
      profile: options.profile,
      fixture: options.fixture,
      isAppRunning: options.isAppRunning,
      discoverEndpoint: options.discoverEndpoint,
      inspectAppBundle: options.inspectAppBundle,
      verifyPage: options.verifyPage,
      inspectPage: options.inspectPage,
      verifyRemoteWindow: options.verifyRemoteWindow,
      getStatus: () => this.status,
      isHudEnabled: () => this.hudEnabled,
      isSkinEnabled: () => this.skinEnabled,
      getBootScript: url => this.boot(url),
      getSkinBootScript: url => this.bootSkin(url),
      onTargetAttached: async session => {
        if (this.hudEnabled) {
          await this.hud.attachBridge(session);
        }
      },
      onTargetDetached: targetId => this.hud.detachTarget(targetId),
      onTargetContextCleared: targetId => this.hud.detachTargetPanes(targetId),
      onTargetOriginChanged: (targetId, origin) => this.hud.updateTargetOrigin(targetId, origin),
      onHudBridgeBinding: (targetId, payload) => this.hud.handleRawBindingPayload(targetId, payload),
      onQueueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      onSyncCompleted: () => this.handleSyncCompleted(),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    });

    this.hud = new HudCoordinator({
      geminiDir: options.geminiDir,
      stateDir: options.stateDir,
      getEndpoint: () => this.sessions.endpoint,
      getFixture: () => this.options.fixture,
      getEffectiveHudLocale: () => this.effectiveHudLocale(),
      isHudEnabled: () => this.hudEnabled,
      isStopped: () => this.sessions.stopped,
      activeAppPath: () => this.sessions.activeAppPath(),
      checkPageService: (url, appPath) => this.sessions.checkPageService(url, appPath),
      ensureIsolatedContext: (session, frameId) => this.sessions.ensureIsolatedContext(session, frameId),
      evaluateInIsolatedWorld: (session, contextId, navGeneration, expression) =>
        this.sessions.evaluateInIsolatedWorld(session, contextId, navGeneration, expression),
      scheduleSync: delayMs => this.sessions.scheduleSync(delayMs),
      onExportConversation: options.onHudExportConversation,
      onAgentActivity: options.onAgentActivity,
      onOpenPromptPicker: options.onHudOpenPromptPicker,
      t: (key, params) => this.t(key, params),
    });

    this.preflightProbe = new PreflightProbe({
      getPages: () => this.sessions.pages.values(),
      getEndpoint: () => this.sessions.endpoint,
      discoverEndpoint: () => this.sessions.discoverEndpoint(this.options.appPath, this.options.profile),
      getActiveSshWindowsSummary: () => this.getActiveSshWindowsSummary(),
      invokeIsolatedEvaluate: (cdp, expression, contextId) => this.sessions.invokeIsolatedEvaluate(cdp, expression, contextId),
      t: (key, params) => this.t(key, params),
    });
  }

  private clearBootCaches(): void {
    this.hud.clearBootCache();
  }

  private boot(url: string): string {
    if (!this.hudEnabled) return '';
    return this.hud.bootHud(url, true);
  }

  private publish(mode?: string, message?: string): void {
    if (mode) this.status.mode = mode;
    if (message) this.status.message = message;
    const effectiveLocale = this.effectiveStatusLocale();
    const windowCount = this.sessions.pages.size;
    const orthogonal = deriveOrthogonalStatusStates({
      mode: this.status.mode,
      windows: windowCount,
      hudEnabled: this.hudEnabled,
    });
    this.status.connectionState = orthogonal.connectionState;
    this.status.hudState = orthogonal.hudState;
    this.status.hudEnabled = this.hudEnabled;
    this.status.skinEnabled = this.skinEnabled;
    this.status.skinDegraded = this.skinEnabled && Boolean(this.skinRuntimeError);
    this.status.skinRuntimeError = this.skinEnabled ? this.skinRuntimeError : null;
    this.status.locale = effectiveLocale;
    this.status.configuredLanguage = this.configuredLanguage;
    this.status.windows = windowCount;
    const sshSummary = this.getActiveSshWindowsSummary();
    this.status.sshWindows = sshSummary.count;
    this.status.sshWindowsCount = sshSummary.count;
    this.status.activeSshHosts = sshSummary.hosts;
    this.status.focusedContextKey = this.getFocusedContextKey();
    this.status.remoteObservedVersion = this.getRemoteObservedVersion();
    this.status.rssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
    this.status.updatedAt = new Date().toISOString();
    this.options.onStatus({ ...this.status });
  }

  private handleSyncCompleted(): void {
    const idle = !this.hudEnabled && !this.skinEnabled;
    const defaultMode = idle
      ? 'paused'
      : this.sessions.pages.size
        ? 'connected'
        : 'waiting-window';
    const defaultMsg = idle
      ? this.t('status.paused_keep')
      : this.sessions.pages.size
        ? this.t('status.connected_watch')
        : this.t('status.waiting_supported_window');
    this.publish(defaultMode, defaultMsg);
  }

  private clearSkinRuntimeError(): void {
    this.skinRuntimeError = null;
    this.status.errors = this.status.errors.filter(e => !e.startsWith('skin_runtime_degraded:'));
  }

  private recordSkinRuntimeFailure(detail: string): void {
    const cleanDetail = sanitizeError(detail || 'unknown error');
    const errorEntry = `skin_runtime_degraded: ${cleanDetail}`;
    this.skinRuntimeError = cleanDetail;
    this.status.errors = this.status.errors.filter(e => !e.startsWith('skin_runtime_degraded:'));
    if (this.skinEnabled) {
      this.status.errors.push(errorEntry);
    }
    const warning: ControllerStructuredWarning = {
      level: 'warn',
      scope: 'controller',
      code: 'SKIN_RUNTIME_LOAD_FAILED',
      message: 'Failed to load skin runtime; L2 skin enhancement degraded',
      detail: cleanDetail,
    };
    if (this.options.onWarning) {
      try { this.options.onWarning(warning); } catch {}
    } else {
      console.warn(JSON.stringify(warning));
    }
  }

  private async loadSkinRuntime(): Promise<boolean> {
    if (this.skinRuntime && this.skinRuntimeId) {
      this.clearSkinRuntimeError();
      return true;
    }
    try {
      if (!this.skinRuntime) {
        const reader = this.options.readSkinRuntime ?? (() => readFile(new URL('./skin.js', import.meta.url), 'utf8'));
        const loaded = await reader();
        if (typeof loaded !== 'string' || !loaded.trim()) {
          throw new Error('skin runtime source is empty');
        }
        this.skinRuntime = loaded;
      }
      if (!this.skinRuntimeId) {
        this.skinRuntimeId = createHash('sha256').update(this.skinRuntime).digest('hex');
      }
      this.clearSkinRuntimeError();
      return true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err ?? 'unknown error');
      this.recordSkinRuntimeFailure(detail);
      return false;
    }
  }

  private bootSkin(url: string): string {
    if (!this.skinEnabled || !this.skinRuntime) return '';
    return `globalThis.__AGBOX_SKIN_BOOT__=${JSON.stringify({ runtimeId: this.skinRuntimeId || 'runtime', url })};\n${this.skinRuntime}`;
  }

  /** 按当前开关在目标隔离世界挂载或卸载 L2 皮肤；关闭且未挂载时零 CDP 调用。 */
  private async syncSessionSkin(session: PageSession): Promise<void> {
    if (session.detaching || this.sessions.stopped) return;
    if (!this.skinEnabled && !session.skinMounted) return;
    const ctxId = session.contextId;
    const navGen = session.navigationGeneration ?? 0;
    if (!isValidExecutionContextId(ctxId)) return;
    if (this.skinEnabled) {
      const loaded = await this.loadSkinRuntime();
      if (!loaded) {
        this.publish();
        return;
      }
      const source = this.bootSkin(session.url);
      if (!source) return;
      try {
        await this.sessions.evaluateInIsolatedWorld(session, ctxId, navGen, source);
        session.skinMounted = true;
      } catch (err) {
        if (err instanceof StaleExecutionContextError) return;
      }
      return;
    }
    try {
      await this.sessions.evaluateInIsolatedWorld(session, ctxId, navGen, 'globalThis.__AGBOX_SKIN_V1__?.dispose?.()');
    } catch {
      // 上下文失效或页面已关闭时直接清理本地标记
    }
    session.skinMounted = false;
  }

  public async start(): Promise<void> {
    const bootTasks: Promise<unknown>[] = [this.hud.loadRuntime()];
    if (this.skinEnabled) {
      bootTasks.push(this.loadSkinRuntime());
    }
    await Promise.all(bootTasks);
    if (this.skinEnabled && this.skinRuntimeError) {
      this.publish();
    }
    this.sessions.watchProfiles();
    await this.sessions.tryConnect();
  }

  public async sync(): Promise<void> {
    return this.sessions.sync();
  }

  /** @internal 兼容测试调用 */
  public refreshRegistration(session: PageSession): Promise<void> {
    return this.sessions.refreshRegistration(session);
  }

  /** @internal 页面引导入口：按开关挂载独立 HUD 与 L2 皮肤增强。 */
  public queueBootstrap(session: PageSession, reportUnhandledError = true): Promise<void> {
    if (session.detaching) return Promise.resolve();
    session.updateChain = session.updateChain
      .catch(() => {})
      .then(async () => {
        if (this.sessions.stopped || session.detaching || this.sessions.pages.get(session.targetId) !== session) return;
        const tree = await session.cdp.send('Page.getFrameTree');
        const frame = tree.frameTree.frame;
        if (!allowedTarget({ type: 'page', url: frame.url }, this.options.fixture?.origin)) return;
        const isRemote = session.sourceKind === 'remote';
        if (!this.hudEnabled) {
          if (!this.options.fixture && this.sessions.endpoint && !isRemote) {
            const activeApp = this.sessions.activeAppPath();
            if (!(await this.sessions.checkPageService(frame.url, activeApp))) {
              throw new Error(this.t('controller.err.page_unverified'));
            }
          }
          session.url = frame.url;
          if (!isValidExecutionContextId(session.contextId)) {
            const created = await this.sessions.ensureIsolatedContext(session, frame.id);
            if (!created) {
              if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
              return;
            }
          }
          await this.sessions.installObserveFocusListener(session);
          if (this.skinEnabled) {
            await this.sessions.applySkinRegistration(session).catch(() => {});
            await this.syncSessionSkin(session);
          }
          return;
        }
        await this.hud.bootstrapSession(session, frame);
        await this.syncSessionSkin(session);
      });
    if (reportUnhandledError) {
      session.updateChain.catch(() => {
        if (!this.status.errors.includes(this.t('controller.err.window_connect_failed'))) {
          this.status.errors.push(this.t('controller.err.window_connect_failed'));
        }
        this.publish();
      });
    }
    return session.updateChain;
  }

  /** @internal 兼容测试调用 */
  public disconnectPages(): Promise<void> {
    return this.sessions.disconnectPages();
  }

  private async transitionActiveSessionsToObserveOnly(): Promise<void> {
    await this.sessions.waitForSyncIdle();
    this.hud.clearActivePanes();
    for (const [id, session] of [...this.sessions.pages.entries()]) {
      if (session.detaching) continue;
      try {
        await session.updateChain.catch(() => {});
        this.hud.detachTarget(id);
        if (session.registration) {
          await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.registration }).catch(() => {});
          session.registration = undefined;
        }
        const observeCtxId = session.contextId;
        const observeNavGen = session.navigationGeneration ?? 0;
        if (isValidExecutionContextId(observeCtxId)) {
          await this.sessions
            .evaluateInIsolatedWorld(session, observeCtxId, observeNavGen, 'globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.()')
            .catch(() => {});
          await this.sessions.installObserveFocusListener(session);
          if (this.skinEnabled) {
            await this.syncSessionSkin(session);
          }
        }
      } catch {
        this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
        await this.sessions.detach(session);
        this.sessions.pages.delete(id);
      }
    }
  }

  private async mountHudOnActiveSessions(): Promise<void> {
    await this.sessions.waitForSyncIdle();
    const hudLocale = this.effectiveHudLocale();
    for (const [id, session] of [...this.sessions.pages.entries()]) {
      if (session.detaching) continue;
      let shouldDetach = false;
      try {
        const hudTask = session.updateChain.catch(() => {}).then(async () => {
          if (session.detaching || this.sessions.stopped || this.sessions.pages.get(id) !== session) return;
          const tree = await session.cdp.send('Page.getFrameTree');
          const frame = tree.frameTree.frame;
          if (!allowedTarget({ type: 'page', url: frame.url }, this.options.fixture?.origin)) {
            shouldDetach = true;
            return;
          }
          session.url = frame.url;
          await this.hud.attachBridge(session);
          await this.sessions.applyDocumentRegistration(session);
          let navGeneration = session.navigationGeneration ?? 0;
          if (!isValidExecutionContextId(session.contextId)) {
            const created = await this.sessions.ensureIsolatedContext(session, frame.id);
            if (!created) {
              if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
              return;
            }
            navGeneration = created.navGeneration;
          }
          const hudContextId = session.contextId;
          navGeneration = session.navigationGeneration ?? 0;
          if (!isValidExecutionContextId(hudContextId)) {
            if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
            return;
          }
          try {
            await this.hud.ensureMounted(session, hudContextId, navGeneration, {
              locale: hudLocale,
              standalone: true,
            });
            await this.syncSessionSkin(session);
          } catch (err) {
            if (err instanceof StaleExecutionContextError) {
              if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
              return;
            }
            throw err;
          }
        });
        session.updateChain = hudTask;
        await hudTask;
        if (shouldDetach) {
          this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
          await this.sessions.detach(session);
          this.sessions.pages.delete(id);
        }
      } catch {
        this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
        await this.sessions.detach(session);
        this.sessions.pages.delete(id);
      }
    }
  }

  public reapply(): Promise<void> {
    return this.enqueueControl(async () => {
      this.sessions.resetRetryState();
      this.clearBootCaches();
      if (this.sessions.pages.size) {
        if (this.hudEnabled) {
          await this.mountHudOnActiveSessions();
        } else {
          await this.transitionActiveSessionsToObserveOnly();
        }
      }
      try {
        if (this.sessions.browser) await this.sessions.sync();
        else {
          this.sessions.clearReconnectionTimer();
          await this.sessions.tryConnect();
        }
      } catch {
        this.sessions.closeBrowser();
        this.sessions.clearReconnectionTimer();
        await this.sessions.tryConnect();
      }
    });
  }

  public setLocale(nextLocale: string, configuredLanguage?: string): Promise<void> {
    return this.enqueueControl(async () => {
      const resolved = normalizeLocale(nextLocale) ?? 'en';
      this.locale = resolved;
      this.configuredLanguage = configuredLanguage ?? resolved;
      this.status.errors = this.skinEnabled && this.skinRuntimeError
        ? [`skin_runtime_degraded: ${this.skinRuntimeError}`]
        : [];
      this.clearBootCaches();
      if (this.hudEnabled) {
        const effectiveHudLocale = this.effectiveHudLocale();
        await Promise.allSettled(
          [...this.sessions.pages.values()].map(async session => {
            await this.sessions.refreshRegistration(session);
            const ctxId = session.contextId;
            const navGen = session.navigationGeneration ?? 0;
            if (isValidExecutionContextId(ctxId) && !session.detaching) {
              await this.sessions.evaluateInIsolatedWorld(
                session,
                ctxId,
                navGen,
                `globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.(${JSON.stringify(effectiveHudLocale)})`
              );
            }
          })
        );
        await this.hud.refreshAllForLocaleChange();
      }
      if ((this.hudEnabled || this.skinEnabled) && !this.sessions.browser && this.status.mode === 'debug-port-missing') {
        this.publish('debug-port-missing', this.t('status.debug_port_missing'));
        return;
      }
      this.publish();
    });
  }

  public configureHud(enabled: boolean): Promise<void> {
    return this.enqueueControl(async () => {
      this.hudEnabled = enabled;
      this.options.hudEnabled = enabled;
      this.clearBootCaches();
      if (enabled) {
        await this.mountHudOnActiveSessions();
        if (this.sessions.browser) await this.sessions.sync();
        else await this.sessions.tryConnect();
        await this.hud.refreshAllForLocaleChange();
        this.publish();
        return;
      }
      await this.transitionActiveSessionsToObserveOnly();
      if (this.sessions.browser) await this.sessions.sync();
      else await this.sessions.tryConnect();
      this.handleSyncCompleted();
    });
  }

  /** 独立开关 Google L2 界面增强层，不影响 HUD 状态。 */
  public configureSkin(enabled: boolean): Promise<void> {
    return this.enqueueControl(async () => {
      this.skinEnabled = enabled;
      this.options.skinEnabled = enabled;
      if (enabled) {
        const loaded = await this.loadSkinRuntime();
        if (!loaded) {
          this.publish();
          return;
        }
      } else {
        this.clearSkinRuntimeError();
      }
      await Promise.allSettled(
        [...this.sessions.pages.values()].map(async session => {
          if (session.detaching) return;
          const task = session.updateChain
            .catch(() => {})
            .then(async () => {
              if (session.detaching || this.sessions.stopped || this.sessions.pages.get(session.targetId) !== session) return;
              await this.sessions.applySkinRegistration(session).catch(() => {});
              if (enabled && !isValidExecutionContextId(session.contextId)) {
                const tree = await session.cdp.send('Page.getFrameTree').catch(() => null);
                const frame = tree?.frameTree?.frame;
                if (frame?.url && allowedTarget({ type: 'page', url: frame.url }, this.options.fixture?.origin)) {
                  session.url = frame.url;
                  await this.sessions.ensureIsolatedContext(session, frame.id).catch(() => {});
                }
              }
              await this.syncSessionSkin(session);
            });
          session.updateChain = task;
          await task;
        })
      );
      if (enabled && !this.sessions.browser) {
        await this.sessions.tryConnect();
      }
      this.publish();
    });
  }

  // --- Remote SSH registry delegations ---
  public getEnvironmentWindowCounts(): Map<string, number> {
    return this.sessions.remoteRegistry.getEnvironmentWindowCounts();
  }
  public getLocalWindowsCount(): number {
    return this.sessions.remoteRegistry.getLocalWindowsCount();
  }
  public getLocalFocusedAt(): number {
    return this.sessions.remoteRegistry.getLocalFocusedAt();
  }
  public getRemoteObservedVersion(): number {
    return this.sessions.remoteRegistry.getRemoteObservedVersion();
  }
  public getActiveSshWindowsSummary(): { count: number; hosts: string[] } {
    return this.sessions.remoteRegistry.getActiveSshWindowsSummary();
  }
  public getFocusedEnvironmentId(): string {
    return this.sessions.remoteRegistry.getFocusedEnvironmentId();
  }
  public getFocusedContextKey(): string {
    return this.sessions.remoteRegistry.getFocusedContextKey();
  }
  public getRemoteSessionsSnapshot(nowMs = Date.now()): RemoteSessionState[] {
    return this.sessions.remoteRegistry.getRemoteSessionsSnapshot(nowMs);
  }
  public getConnectedRemoteRpcTargets(): ConnectedRemoteRpcTarget[] {
    return this.sessions.remoteRegistry.getConnectedRemoteRpcTargets();
  }
  public applyObservedRemoteIdentity(params: {
    environmentId: string;
    remoteKey?: string;
    live: LiveLanguageServerStatus;
    observedAtMs?: number;
    quotaIncluded?: boolean;
    matchAccountId?: (email: string) => string | null;
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => any;
  }): boolean {
    return this.sessions.remoteRegistry.applyObservedRemoteIdentity(params);
  }
  public probeRemoteSessions(options?: {
    force?: boolean;
    onlyUnobserved?: boolean;
    includeQuota?: boolean;
    cacheTtlMs?: number;
    remoteKey?: string;
    environmentId?: string;
    nowMs?: number;
    matchAccountId?: (email: string) => string | null;
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => any;
    shouldContinue?: () => boolean;
  }): Promise<RemoteSessionState[]> {
    return this.sessions.remoteRegistry.probeRemoteSessions(options);
  }

  // --- Preflight & HUD delegations ---
  public hasRunningAgentTask(): Promise<{ busy: boolean; checked?: boolean; reason?: string }> {
    return this.preflightProbe.hasRunningAgentTask();
  }
  public maintenancePreflight() {
    return this.preflightProbe.maintenancePreflight();
  }
  public refreshHudForPricingChange(): Promise<void> {
    return this.hud.refreshAllForPricingChange();
  }
  public insertPromptText(
    text: string,
    opts?: { targetId?: string; paneSlotId?: string },
  ): Promise<HudInsertPromptResult> {
    return this.hud.insertPromptText(text, opts);
  }

  public queryDomProbeHealth(): Promise<HudDomProbeHealthReport | null> {
    return this.hud.queryDomProbeHealth();
  }

  public snapshot(): AssistantStatus {
    this.status.rssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
    this.status.updatedAt = new Date().toISOString();
    const sshSummary = this.getActiveSshWindowsSummary();
    this.status.sshWindows = sshSummary.count;
    this.status.sshWindowsCount = sshSummary.count;
    this.status.activeSshHosts = sshSummary.hosts;
    this.status.focusedContextKey = this.getFocusedContextKey();
    this.status.remoteObservedVersion = this.getRemoteObservedVersion();
    return { ...this.status, errors: [...this.status.errors], activeSshHosts: [...sshSummary.hosts] };
  }

  public async stop(): Promise<void> {
    this.sessions.stopped = true;
    this.sessions.disposeTimers();
    this.hud.dispose();
    await this.controlChain.catch(() => {});
    await this.sessions.quiescePages();
    this.sessions.closeBrowser();
    this.publish('stopped', this.status.errors.length ? this.t('status.stopped_with_errors') : this.t('status.stopped'));
  }
}
