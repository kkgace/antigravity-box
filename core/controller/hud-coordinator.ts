import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { CdpHudBridge } from '../hud.js';
import type {
  HudAgentActivitySignal,
  HudDomProbeHealthReport,
  HudExportRequest,
  HudExportResult,
  HudInsertPromptResult,
  HudPromptPickerRequest,
} from '../hud/types.js';
import { isValidExecutionContextId } from '../cdp.js';
import type { Endpoint } from '../discovery.js';
import {
  WORLD,
  StaleExecutionContextError,
  type PageSession,
  type TranslateFn,
} from './types.js';

export interface HudCoordinatorDeps {
  geminiDir?: string;
  stateDir?: string;
  getEndpoint: () => Endpoint | undefined;
  getFixture: () => { port: number; origin: string } | undefined;
  getEffectiveHudLocale: () => string;
  isHudEnabled: () => boolean;
  isStopped: () => boolean;
  activeAppPath: () => string;
  checkPageService: (url: string, appPath: string) => Promise<boolean>;
  ensureIsolatedContext: (session: PageSession, frameId: string) => Promise<{ contextId: number; navGeneration: number } | undefined>;
  evaluateInIsolatedWorld: (session: PageSession, contextId: number, navGeneration: number, expression: string) => Promise<any>;
  scheduleSync: (delayMs?: number) => void;
  onExportConversation?: (req: HudExportRequest) => Promise<HudExportResult>;
  onAgentActivity?: (signal: HudAgentActivitySignal) => void;
  onOpenPromptPicker?: (req: HudPromptPickerRequest) => void | Promise<void>;
  t: TranslateFn;
}

export class HudCoordinator {
  public hudRuntime = '';
  public hudRuntimeId = '';
  public readonly hudBridge: CdpHudBridge;
  private readonly hudBootCache = new Map<string, string>();

  constructor(private readonly deps: HudCoordinatorDeps) {
    this.hudBridge = new CdpHudBridge({
      geminiDir: deps.geminiDir || process.env.GRAVITYBOX_GEMINI_DIR || process.env.GEMINI_DIR,
      stateDir: deps.stateDir,
      onExportConversation: deps.onExportConversation,
      onAgentActivity: deps.onAgentActivity,
      onOpenPromptPicker: deps.onOpenPromptPicker,
    });
  }

  public async loadRuntime(): Promise<void> {
    this.hudRuntime = await readFile(new URL('../hud-runtime.js', import.meta.url), 'utf8');
    this.hudRuntimeId = createHash('sha256').update(this.hudRuntime).digest('hex');
  }

  public clearBootCache(): void {
    this.hudBootCache.clear();
  }

  public bootHud(url: string, standalone = true): string {
    const page = new URL(url);
    const effectiveHudLocale = this.deps.getEffectiveHudLocale();
    const key = `hud:${page.origin}${page.pathname}:${this.hudRuntimeId}:${standalone}:${effectiveHudLocale}`;
    const cached = this.hudBootCache.get(key);
    if (cached) return cached;
    const hudBootPayload = {
      origin: page.origin,
      path: page.pathname,
      runtimeId: this.hudRuntimeId,
      hudEnabled: true,
      locale: effectiveHudLocale,
      standalone,
    };
    const source = `delete globalThis.__GRAVITYBOX_ATTACH_HUD__;globalThis.__GRAVITYBOX_HUD_BOOT__=${JSON.stringify(hudBootPayload)};\n${this.hudRuntime}`;
    if (this.hudBootCache.size < 32) this.hudBootCache.set(key, source);
    return source;
  }

  public async attachBridge(session: PageSession): Promise<void> {
    let targetOrigin = '';
    try {
      targetOrigin = new URL(session.url).origin;
    } catch {}
    await this.hudBridge.attachToTarget(session.targetId, session.cdp, () => session.contextId, WORLD, {
      sourceKind: session.sourceKind ?? 'local',
      ...(session.remoteKey ? { remoteKey: session.remoteKey } : {}),
      ...(session.hostLabel ? { hostLabel: session.hostLabel } : {}),
      ...(targetOrigin ? { origin: targetOrigin } : {}),
      ...(session.rpcClient ? { rpcClient: session.rpcClient } : {}),
    });
  }

  public detachTarget(targetId: string): void {
    this.hudBridge.detachTarget(targetId);
  }

  public detachTargetPanes(targetId: string): void {
    this.hudBridge.detachTargetPanes(targetId);
  }

  public updateTargetOrigin(targetId: string, origin: string): void {
    this.hudBridge.updateTargetOrigin(targetId, origin);
  }

  public clearActivePanes(): void {
    this.hudBridge.clearActivePanes();
  }

  public handleRawBindingPayload(targetId: string, payload: string): void {
    this.hudBridge.handleRawBindingPayload(targetId, payload);
  }

  public async refreshAllForLocaleChange(): Promise<void> {
    await this.hudBridge.refreshAllForLocaleChange();
  }

  public async refreshAllForPricingChange(): Promise<void> {
    if (!this.deps.isHudEnabled() || this.deps.isStopped()) return;
    await this.hudBridge.refreshAllForPricingChange();
  }

  public async insertPromptText(
    text: string,
    opts?: { targetId?: string; paneSlotId?: string },
  ): Promise<HudInsertPromptResult> {
    if (this.deps.isStopped()) {
      return { ok: false, inserted: false, reason: 'controller_stopped' };
    }
    return this.hudBridge.insertPromptText(text, opts);
  }

  public async queryDomProbeHealth(): Promise<HudDomProbeHealthReport | null> {
    if (this.deps.isStopped()) return null;
    return this.hudBridge.queryDomProbeHealth().catch(() => null);
  }

  public dispose(): void {
    this.hudBridge.dispose();
  }

  public async ensureMounted(
    session: PageSession,
    contextId: number,
    navGeneration: number,
    opts: { locale: string; standalone?: boolean; swallowNonStaleError?: boolean }
  ): Promise<void> {
    const standalone = opts.standalone !== false;
    const evalIsolated = (expression: string) =>
      this.deps.evaluateInIsolatedWorld(session, contextId, navGeneration, expression);
    const expectedHudRuntimeId = this.hudRuntimeId || 'runtime';
    const currentHud = await evalIsolated(
      'globalThis.__GRAVITYBOX_HUD_V1__ ? { active: Boolean(globalThis.__GRAVITYBOX_HUD_V1__.active), runtimeId: globalThis.__GRAVITYBOX_HUD_V1__.runtimeId } : null'
    ).catch(err => {
      if (err instanceof StaleExecutionContextError) throw err;
      return null;
    });
    if (!currentHud?.active || currentHud.runtimeId !== expectedHudRuntimeId) {
      const injectPromise = evalIsolated(this.bootHud(session.url, standalone));
      if (opts.swallowNonStaleError) {
        await injectPromise.catch(err => {
          if (err instanceof StaleExecutionContextError) throw err;
        });
      } else {
        await injectPromise;
      }
    }
    const syncExpr = `(globalThis.__GRAVITYBOX_ATTACH_HUD__?.(), globalThis.__GRAVITYBOX_HUD_V1__?.setStandalone?.(${standalone}), globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.(${JSON.stringify(opts.locale)}), globalThis.__GRAVITYBOX_HUD_V1__?.setEnabled?.(true), globalThis.__GRAVITYBOX_HUD_V1__?.syncAllSessions?.())`;
    const syncPromise = evalIsolated(syncExpr);
    if (opts.swallowNonStaleError) {
      await syncPromise.catch(err => {
        if (err instanceof StaleExecutionContextError) throw err;
      });
    } else {
      await syncPromise;
    }
  }

  public async disableSessionHud(
    session: PageSession,
    contextId: number,
    navGeneration: number,
    opts?: { detachBridge?: boolean }
  ): Promise<void> {
    if (opts?.detachBridge) {
      this.hudBridge.detachTarget(session.targetId);
    }
    await this.deps
      .evaluateInIsolatedWorld(session, contextId, navGeneration, 'globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.()')
      .catch(err => {
        if (err instanceof StaleExecutionContextError) throw err;
      });
  }

  /** 独立 HUD 页面引导：校验本地页面身份后在隔离世界中挂载并同步 HUD。 */
  public async bootstrapSession(session: PageSession, frame: { id: string; url: string }): Promise<void> {
    const isRemote = session.sourceKind === 'remote';
    const endpoint = this.deps.getEndpoint();
    if (!this.deps.getFixture() && endpoint && !isRemote) {
      const activeApp = this.deps.activeAppPath();
      if (!(await this.deps.checkPageService(frame.url, activeApp))) {
        throw new Error(this.deps.t('controller.err.page_unverified'));
      }
    }
    session.url = frame.url;
    await this.attachBridge(session);
    let navGeneration = session.navigationGeneration ?? 0;
    const existingContextId = session.contextId;
    let existingHud: { active?: boolean; runtimeId?: string } | undefined;
    if (isValidExecutionContextId(existingContextId)) {
      try {
        existingHud = await this.deps.evaluateInIsolatedWorld(
          session,
          existingContextId,
          navGeneration,
          'globalThis.__GRAVITYBOX_HUD_V1__ ? { active: Boolean(globalThis.__GRAVITYBOX_HUD_V1__.active), runtimeId: globalThis.__GRAVITYBOX_HUD_V1__.runtimeId } : null'
        );
      } catch (err) {
        if (err instanceof StaleExecutionContextError) {
          if (!session.detaching && !this.deps.isStopped()) this.deps.scheduleSync(300);
          return;
        }
        if (session.contextId === existingContextId) session.contextId = undefined;
      }
    } else {
      session.contextId = undefined;
    }
    if (!isValidExecutionContextId(session.contextId)) {
      const created = await this.deps.ensureIsolatedContext(session, frame.id);
      if (!created) {
        if (!session.detaching && !this.deps.isStopped()) this.deps.scheduleSync(300);
        return;
      }
      navGeneration = created.navGeneration;
    } else {
      navGeneration = session.navigationGeneration ?? 0;
    }
    const hudContextId = session.contextId;
    if (!isValidExecutionContextId(hudContextId)) {
      throw new Error(this.deps.t('cdp.connection_closed'));
    }
    const evalHudIsolated = (expression: string) =>
      this.deps.evaluateInIsolatedWorld(session, hudContextId, navGeneration, expression);
    try {
      const effectiveHudLocale = this.deps.getEffectiveHudLocale();
      const expectedHudRuntimeId = this.hudRuntimeId || 'runtime';
      if (!existingHud?.active || existingHud.runtimeId !== expectedHudRuntimeId) {
        await evalHudIsolated(this.bootHud(session.url, true));
      }
      await evalHudIsolated(
        `(globalThis.__GRAVITYBOX_HUD_V1__?.setStandalone?.(true),globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.(${JSON.stringify(effectiveHudLocale)}),globalThis.__GRAVITYBOX_HUD_V1__?.setEnabled?.(true),globalThis.__GRAVITYBOX_HUD_V1__?.syncAllSessions?.())`
      );
    } catch (err) {
      if (err instanceof StaleExecutionContextError) {
        if (!session.detaching && !this.deps.isStopped()) this.deps.scheduleSync(300);
        return;
      }
      throw err;
    }
  }
}
