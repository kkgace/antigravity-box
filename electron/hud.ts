/**
 * AntigravityBox — HUD / L2 界面增强服务（Electron 主进程）。
 * 负责通过 CDP Isolated World 注入独立对话 HUD（hud-runtime.js）与 L2 外观增强层（skin.js），
 * 绝不改写 Antigravity 安装文件。
 */
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Controller, type ConnectedRemoteRpcTarget, type RemoteSessionState } from '../core/controller.js';
import { resolveInitialRuntimeLanguage, resolveLocale, setActiveLocale } from '../core/i18n.js';
import { atomicJson } from '../core/files.js';

export interface HudRuntimePreferences {
  language?: string;
  hudEnabled?: boolean;
  skinEnhance?: boolean;
}

async function readOptionalJson<T>(path: string): Promise<T | undefined> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : undefined;
  } catch {
    return undefined;
  }
}

export class HudService {
  private controller?: Controller;
  private started = false;
  private lastStatus?: Record<string, unknown>;

  constructor(
    private appPath: string,
    private profile: string,
    private geminiDir: string,
    private dirs: string,
    private onStatus?: (status: Record<string, unknown>) => void,
  ) {}

  /** 状态快照广播给主窗口/托盘；渲染层据此展示连接模式。 */
  private handleStatus = (status: Record<string, unknown>) => {
    this.lastStatus = { ...status };
    try { this.onStatus?.(this.lastStatus); } catch { /* 广播失败不阻断控制器 */ }
  };

  private async loadPreferences(): Promise<HudRuntimePreferences> {
    const raw = await readOptionalJson<Record<string, unknown>>(join(this.dirs, 'runtime-preferences.json'));
    if (!raw) return {};
    return {
      ...(typeof raw.language === 'string' ? { language: raw.language } : {}),
      ...(typeof raw.hudEnabled === 'boolean' ? { hudEnabled: raw.hudEnabled } : {}),
      ...(typeof raw.skinEnhance === 'boolean' ? { skinEnhance: raw.skinEnhance } : {}),
    };
  }

  private async savePreferences(patch: HudRuntimePreferences): Promise<void> {
    const current = (await readOptionalJson<Record<string, unknown>>(join(this.dirs, 'runtime-preferences.json'))) ?? {};
    const nextPrefs = { ...current, ...patch };
    await atomicJson(join(this.dirs, 'runtime-preferences.json'), nextPrefs);
    // 同步 config.json 供外部诊断与版本兼容读取
    const configPath = join(this.dirs, 'config.json');
    const cfg = await readOptionalJson<Record<string, unknown>>(configPath);
    if (cfg && (cfg.schema === undefined || cfg.schema === 2)) {
      await atomicJson(configPath, {
        ...cfg,
        ...(typeof patch.hudEnabled === 'boolean' ? { hudEnabled: patch.hudEnabled } : {}),
        ...(typeof patch.skinEnhance === 'boolean' ? { skinEnhance: patch.skinEnhance } : {}),
        ...(typeof patch.language === 'string' ? { appLanguage: patch.language } : {}),
      }).catch(() => {});
    }
  }

  async start(): Promise<Record<string, unknown>> {
    if (this.started) return this.status();
    await mkdir(this.dirs, { recursive: true });

    const prefs = await this.loadPreferences();
    const configObj = await readOptionalJson<Record<string, unknown>>(join(this.dirs, 'config.json'));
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
