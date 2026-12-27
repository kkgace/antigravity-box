/**
 * AntigravityBox — HUD / L2 界面增强服务（Electron 主进程）。
 * 负责通过 CDP Isolated World 注入独立对话 HUD（hud-runtime.js）与 L2 外观增强层（skin.js），
 * 绝不改写 Antigravity 安装文件。
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Controller, type ConnectedRemoteRpcTarget, type RemoteSessionState } from '../core/controller.js';
import { exportConversationsFromDir } from '../core/conversation-export.js';
import type {
  HudAgentActivitySignal,
  HudDomProbeHealthReport,
  HudExportRequest,
  HudExportResult,
  HudInsertPromptResult,
  HudPromptPickerRequest,
} from '../core/hud/types.js';
import { resolveInitialRuntimeLanguage, resolveLocale, setActiveLocale } from '../core/i18n.js';
import { getConfigStore, type ConfigStore } from './config-store.js';

export interface HudRuntimePreferences {
  language?: string;
  hudEnabled?: boolean;
  skinEnhance?: boolean;
}

type ClipboardWriter = { writeText(text: string): void };

async function resolveElectronClipboard(): Promise<ClipboardWriter | null> {
  try {
    const mod = (await import('electron')) as unknown as {
      clipboard?: ClipboardWriter;
      default?: { clipboard?: ClipboardWriter } | string;
    };
    const clip = mod?.clipboard
      ?? (typeof mod?.default === 'object' && mod.default !== null ? mod.default.clipboard : undefined);
    return typeof clip?.writeText === 'function' ? clip : null;
  } catch {
    return null;
  }
}

export class HudService {
  private controller?: Controller;
  private started = false;
  private lastStatus?: Record<string, unknown>;
  private readonly configStore: ConfigStore;
  private openPromptPickerHandler: ((req: HudPromptPickerRequest) => void | Promise<void>) | null = null;

  constructor(
    private appPath: string,
    private profile: string,
    private geminiDir: string,
    private dirs: string,
    private onStatus?: (status: Record<string, unknown>) => void,
    configStore?: ConfigStore,
    private onAgentActivity?: (signal: HudAgentActivitySignal) => void,
  ) {
    this.configStore = configStore ?? getConfigStore(dirs);
  }

  public setOpenPromptPickerHandler(handler: ((req: HudPromptPickerRequest) => void | Promise<void>) | null): void {
    this.openPromptPickerHandler = handler;
  }

  /** 状态快照广播给主窗口/托盘；渲染层据此展示连接模式。 */
  private handleStatus = (status: Record<string, unknown>) => {
    this.lastStatus = { ...status };
    try { this.onStatus?.(this.lastStatus); } catch { /* 广播失败不阻断控制器 */ }
  };

  private async loadPreferences(): Promise<HudRuntimePreferences> {
    const raw = await this.configStore.readRuntimePreferences();
    return {
      ...(typeof raw.language === 'string' ? { language: raw.language } : {}),
      ...(typeof raw.hudEnabled === 'boolean' ? { hudEnabled: raw.hudEnabled } : {}),
      ...(typeof raw.skinEnhance === 'boolean' ? { skinEnhance: raw.skinEnhance } : {}),
    };
  }

  private async savePreferences(patch: HudRuntimePreferences): Promise<void> {
    await this.configStore.updateRuntimePreferences(patch as Record<string, unknown>, {
      syncConfigJsonIfSchema2: true,
    });
  }

  async start(): Promise<Record<string, unknown>> {
    if (this.started) return this.status();
    await mkdir(this.dirs, { recursive: true });

    const prefs = await this.loadPreferences();
    const configObj = await this.configStore.readConfigJson();
    const requested = typeof prefs.language === 'string' && prefs.language
      ? prefs.language
      : (typeof configObj?.appLanguage === 'string' && configObj.appLanguage ? configObj.appLanguage : 'system');

    // 旧配置若包含遗留汉化字段（如 translationEnabled / autoDictionarySync），静默忽略
    const initialLang = resolveInitialRuntimeLanguage({
      configuredLanguage: requested,
    });
    const resolvedLocale = initialLang.resolvedLocale;
    setActiveLocale(resolvedLocale);

    const controller = new Controller({
      appPath: this.appPath,
      profile: this.profile,
      geminiDir: this.geminiDir,
      stateDir: this.dirs,
      locale: resolvedLocale,
      configuredLanguage: initialLang.configuredLanguage,
      hudEnabled: prefs.hudEnabled !== false,
      skinEnabled: prefs.skinEnhance === true,
      onHudExportConversation: (req) => this.handleHudExportConversation(req),
      onAgentActivity: (signal) => {
        try { this.onAgentActivity?.(signal); } catch { /* 通知观测失败不阻断 HUD */ }
      },
      onHudOpenPromptPicker: (req) => this.openPromptPickerHandler?.(req),
      onStatus: this.handleStatus,
    });
    this.controller = controller;

    await controller.start();
    this.started = true;
    return this.status();
  }

  async status(): Promise<Record<string, unknown>> {
    const snap = this.controller?.snapshot();
    return (snap as unknown as Record<string, unknown>) ?? this.lastStatus
      ?? { mode: this.started ? 'starting' : 'off', message: '', windows: 0, locale: 'zh-Hans' };
  }

  /** HUD 开关（上游 hud_set）。 */
  async setHudEnabled(enabled: boolean): Promise<Record<string, unknown>> {
    if (!this.controller) throw new Error('HUD 服务尚未启动');
    await this.controller.configureHud(enabled);
    await this.savePreferences({ hudEnabled: enabled });
    return this.status();
  }

  /** Google L2 界面增强层独立开关（不影响 HUD 状态）。 */
  async setSkinEnabled(enabled: boolean): Promise<Record<string, unknown>> {
    if (!this.controller) throw new Error('HUD 服务尚未启动');
    await this.controller.configureSkin(enabled);
    await this.savePreferences({ skinEnhance: enabled });
    return this.status();
  }

  /** 重新应用 HUD 与 L2 皮肤注入。 */
  async reapply(): Promise<Record<string, unknown>> {
    if (!this.controller) throw new Error('HUD 服务尚未启动');
    await this.controller.reapply();
    return this.status();
  }

  /** 语言切换：同步 HUD 与后端状态文案语言。 */
  async setLanguage(requested: string): Promise<{ locale: string }> {
    if (!this.controller) throw new Error('HUD 服务尚未启动');
    const target = (requested || 'system').trim() || 'system';
    const resolvedLocale = resolveLocale(target);
    setActiveLocale(resolvedLocale);
    await this.savePreferences({ language: target });
    await this.controller.setLocale(resolvedLocale, target);
    return { locale: resolvedLocale };
  }

  /** 计费配置变化后通知所有 HUD 页面刷新显示。 */
  async refreshHudForPricingChange(): Promise<void> {
    await this.controller?.refreshHudForPricingChange().catch(() => {});
  }

  /** 在当前已连接的 Antigravity 聊天输入框安全插入纯文本（绝不自动发送）。 */
  async insertPromptText(
    text: string,
    opts?: { targetId?: string; paneSlotId?: string },
  ): Promise<HudInsertPromptResult> {
    if (!this.controller || !this.started) {
      return { ok: false, inserted: false, reason: 'hud_not_started' };
    }
    return this.controller.insertPromptText(text, opts);
  }

  /** 静默读取已连接 HUD 的 DOM 选择器自检报告（未运行时返回 null，绝不阻塞或抛错）。 */
  async queryDomProbeHealth(): Promise<HudDomProbeHealthReport | null> {
    if (!this.controller || !this.started) {
      return null;
    }
    return this.controller.queryDomProbeHealth().catch(() => null);
  }

  /** HUD 快捷导出回调：在主进程只读提取当前会话并写入系统剪贴板，不阻塞聊天页。 */
  private async handleHudExportConversation(req: HudExportRequest): Promise<HudExportResult> {
    try {
      const prefs = await this.configStore.readRuntimePreferences().catch(() => ({} as Record<string, unknown>));
      const redactPrivacy = prefs.privacyMaskEnabled === true;
      const conversationsDir = join(this.geminiDir, 'antigravity', 'conversations');
      const result = await exportConversationsFromDir(conversationsDir, [req.conversationId], {
        format: req.format === 'json' ? 'json' : 'markdown',
        includeThinking: true,
        collapseToolOutput: true,
        includeSubagents: true,
        redactPrivacy,
      });
      const clip = await resolveElectronClipboard();
      if (!clip) {
        return {
          ok: false,
          conversationId: req.conversationId,
          paneSlotId: req.paneSlotId,
          requestId: req.requestId,
          format: result.format,
          error: 'clipboard_unavailable',
        };
      }
      clip.writeText(result.content);
      return {
        ok: true,
        conversationId: req.conversationId,
        paneSlotId: req.paneSlotId,
        requestId: req.requestId,
        format: result.format,
        turnCount: result.turnCount,
        subagentCount: result.subagentCount,
      };
    } catch (err) {
      return {
        ok: false,
        conversationId: req.conversationId,
        paneSlotId: req.paneSlotId,
        requestId: req.requestId,
        format: req.format,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  getRemoteSessionsSnapshot(nowMs = Date.now()): RemoteSessionState[] {
    return this.controller?.getRemoteSessionsSnapshot(nowMs) ?? [];
  }

  getConnectedRemoteRpcTargets(): ConnectedRemoteRpcTarget[] {
    return this.controller?.getConnectedRemoteRpcTargets() ?? [];
  }

  async stop(): Promise<void> {
    if (this.controller) { await this.controller.stop().catch(() => {}); }
    this.controller = undefined;
    this.started = false;
  }
}
