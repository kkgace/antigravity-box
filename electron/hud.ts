/**
 * AntigravityBox — HUD / 汉化引擎服务（Electron 主进程）。
 * 对应上游 main.ts 的 Controller 接线：词典分层加载 + 远端纯数据词典订阅 + 零词典冷启动 + 运行时偏好持久化。
 * 零修改原则：只通过 CDP Isolated World 注入，绝不改写 Antigravity 安装文件。
 */
import { readFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Controller, type ConnectedRemoteRpcTarget, type RemoteSessionState } from '../core/controller.js';
import {
  DictionaryStore,
  dictionaryFromEntries,
  loadDictionary,
  resolveDictionaryForLocale,
  validateEntries,
  validateTemplateRules,
  type Dictionary,
} from '../core/dictionary.js';
import { DictionaryFeedManager, type DictionarySyncCheckResult, type DictionarySyncStatus } from '../core/dictionary-feed.js';
import { resolveInitialRuntimeLanguage, resolveLocale, setActiveLocale } from '../core/i18n.js';
import { atomicJson } from '../core/files.js';

const here = dirname(fileURLToPath(import.meta.url));
// 词典目录候选（按序探测）：asar 打包后 fs.watch 不支持 asar 内路径，dict 经 asarUnpack
// 落在 app.asar.unpacked/dist/dict（真实文件系统，可监听热更新），必须先于 asar 路径探测；
// dev 树无 unpacked 目录，自然回退 dist/dict。
const dictBaseCandidates = [
  join(here, '..', '..', '..', 'app.asar.unpacked', 'dist', 'dict'),
  join(here, '..', 'dict'),
  join(here, '..', '..', 'dict'),
];

export interface HudRuntimePreferences {
  language?: string;
  translationEnabled?: boolean;
  hudEnabled?: boolean;
  autoDictionarySync?: boolean;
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
  private store?: DictionaryStore;
  private dictionaryFeed?: DictionaryFeedManager;
  private dictionaryFeedHydratePromise: Promise<void> | null = null;
  private autoSyncTimer?: ReturnType<typeof setTimeout>;
  private baseDir?: string;
  private started = false;
  private lastStatus?: Record<string, unknown>;
  private applyChain: Promise<void> = Promise.resolve();

  constructor(
    private appPath: string,
    private profile: string,
    private geminiDir: string,
    private dirs: string,
    private onStatus?: (status: Record<string, unknown>) => void,
  ) {}

  /** 上游 onStatus 语义：状态快照广播给主窗口/托盘；渲染层据此展示连接模式。 */
  private handleStatus = (status: Record<string, unknown>) => {
    this.lastStatus = { ...status };
    try { this.onStatus?.(this.lastStatus); } catch { /* 广播失败不阻断控制器 */ }
  };

  private async resolveDictBase(): Promise<string> {
    for (const candidate of dictBaseCandidates) {
      try {
        await readFile(join(candidate, 'base.json'), 'utf8');
        return candidate;
      } catch { /* 尝试下一个 */ }
    }
    throw new Error('未找到词典目录 dict/base.json — 请先运行 npm run build');
  }

  private async loadPreferences(): Promise<HudRuntimePreferences> {
    return (await readOptionalJson<HudRuntimePreferences>(join(this.dirs, 'runtime-preferences.json'))) ?? {};
  }

  private async savePreferences(patch: HudRuntimePreferences & { persistTranslationPreference?: boolean }): Promise<void> {
    const { persistTranslationPreference, ...cleanPatch } = patch;
    const current = await this.loadPreferences();
    const nextPrefs = { ...current, ...cleanPatch };
    await atomicJson(join(this.dirs, 'runtime-preferences.json'), nextPrefs);
    // 同步 config.json 供外部诊断与版本兼容读取
    const configPath = join(this.dirs, 'config.json');
    const cfg = await readOptionalJson<Record<string, unknown>>(configPath);
    if (cfg && (cfg.schema === undefined || cfg.schema === 2)) {
      await atomicJson(configPath, {
        ...cfg,
        ...(typeof patch.hudEnabled === 'boolean' ? { hudEnabled: patch.hudEnabled } : {}),
        ...(typeof patch.language === 'string' ? { appLanguage: patch.language } : {}),
        ...(persistTranslationPreference && typeof patch.translationEnabled === 'boolean'
          ? { translationEnabled: patch.translationEnabled }
          : {}),
        ...(typeof patch.autoDictionarySync === 'boolean' ? { autoDictionarySync: patch.autoDictionarySync } : {}),
      }).catch(() => {});
    }
  }

  /** 按需水合远端纯数据词典缓存（零词典冷启动时不主动读取）。 */
  private async ensureDictionaryFeedHydrated(): Promise<void> {
    if (!this.dictionaryFeed || !this.store || !this.baseDir) return;
    if (!this.dictionaryFeedHydratePromise) {
      const store = this.store;
      const baseDir = this.baseDir;
      const feed = this.dictionaryFeed;
      const prefs = await this.loadPreferences();
      const autoEnabled = typeof prefs.autoDictionarySync === 'boolean' ? prefs.autoDictionarySync : false;
      this.dictionaryFeedHydratePromise = (async () => {
        const hydrated = await feed.hydrateOnStartup(autoEnabled);
        if (hydrated.entries && store.baseDir === baseDir) {
          if (store.isLoaded) {
            await store.setRemoteLayer(hydrated.entries);
          } else {
            store.setInitialRemoteLayer(hydrated.entries);
          }
        }
      })().catch((err) => {
        this.dictionaryFeedHydratePromise = null;
        throw err;
      });
    }
    await this.dictionaryFeedHydratePromise;
  }

  /** 按需退出零词典延迟状态，加载完整分层词典并激活监听。 */
  async ensureDictionaryReady(): Promise<void> {
    if (!this.store || !this.controller) return;
    await this.ensureDictionaryFeedHydrated();
    const loaded = await this.store.ensureLoaded();
    await this.controller.update(loaded);
  }

  private scheduleAutoDictionarySync(reason = 'startup'): void {
    if (this.autoSyncTimer) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = undefined;
    }
    if (!this.dictionaryFeed) return;
    const status = this.dictionaryFeed.getStatus();
    if (!status.autoSyncEnabled) return;
    const now = Date.now();
    const nextCheckAt = status.lastCheckAt > 0
      ? status.lastCheckAt + (status.lastCheckSuccess ? 86_400_000 : 300_000)
      : now + 60_000;
    const delayMs = reason === 'enabled' ? 500 : Math.max(5_000, nextCheckAt - now);
    // 单次检查周期上限 24h，避免 setTimeout 32 位溢出
    const boundedDelay = Math.min(delayMs, 24 * 60 * 60 * 1000);
    this.autoSyncTimer = setTimeout(() => {
      if (!this.started || !this.dictionaryFeed) return;
      if (this.controller?.snapshot()?.translationEnabled === false) return;
      void this.dictionaryFeed.syncNow({ force: false }).catch(() => {}).finally(() => {
        if (this.started) this.scheduleAutoDictionarySync('periodic');
      });
    }, boundedDelay);
  }

  async start(): Promise<Record<string, unknown>> {
    if (this.started) return this.status();
    const baseDir = await this.resolveDictBase();
    this.baseDir = baseDir;
    await mkdir(this.dirs, { recursive: true });
    await mkdir(join(this.dirs, 'dictionary'), { recursive: true });

    const prefs = await this.loadPreferences();
    const configObj = await readOptionalJson<Record<string, unknown>>(join(this.dirs, 'config.json'));
    const requested = typeof prefs.language === 'string' && prefs.language
      ? prefs.language
      : (typeof configObj?.appLanguage === 'string' && configObj.appLanguage ? configObj.appLanguage : 'system');

    const initialLang = resolveInitialRuntimeLanguage({
      configuredLanguage: requested,
      legacyTranslationEnabled: typeof prefs.translationEnabled === 'boolean' ? prefs.translationEnabled : undefined,
    });
    const resolvedLocale = initialLang.resolvedLocale;
    setActiveLocale(resolvedLocale);
    const initialDictInfo = await resolveDictionaryForLocale(baseDir, resolvedLocale);

    const explicitTranslationDisabled =
      prefs.translationEnabled === false && resolvedLocale !== 'en';
    const initiallyPaused =
      explicitTranslationDisabled
      || resolvedLocale === 'en'
      || !initialDictInfo.hasTargetDictionary;

    const userDictDir = join(this.dirs, 'dictionary');
    const store = new DictionaryStore(initialDictInfo.baseDir, userDictDir);
    this.store = store;

    const loadFallbackDictionary = async (): Promise<Dictionary | undefined> => {
      try {
        const cachedRaw = JSON.parse(await readFile(join(this.dirs, 'last-valid-dictionary.json'), 'utf8'));
        return dictionaryFromEntries(
          validateEntries(cachedRaw.entries),
          cachedRaw.templateRules ? validateTemplateRules(cachedRaw.templateRules) : undefined,
        );
      } catch {
        return loadDictionary(store.baseDir, userDictDir).catch(() => undefined);
      }
    };

    const feed = new DictionaryFeedManager({
      stateDir: this.dirs,
      baseDir,
      onApplied: async (entries) => {
        await store.setRemoteLayer(store.baseDir === baseDir ? entries : null);
        await this.applyChain;
        await this.controller?.refreshBundleVerification();
      },
    });
    this.dictionaryFeed = feed;

    if (initiallyPaused) {
      // 零词典冷启动：关汉化或英文模式启动不解析 dict/base.json、不建 fs.watch、不水合远端词典
      store.startDeferred(loadFallbackDictionary);
    } else {
      await this.ensureDictionaryFeedHydrated();
      const fallback = await loadFallbackDictionary();
      await store.start(fallback);
    }

    if (!store.current) {
      store.current = dictionaryFromEntries({});
    }

    const controller = new Controller({
      appPath: this.appPath,
      profile: this.profile,
      geminiDir: this.geminiDir,
      stateDir: this.dirs,
      dictionary: store.current,
      hasTargetDictionary: resolvedLocale !== 'en' && initialDictInfo.hasTargetDictionary,
      initiallyPaused,
      locale: resolvedLocale,
      configuredLanguage: initialLang.configuredLanguage,
      hudEnabled: prefs.hudEnabled !== false,
      shortcutEnabled: true,
      selectDictionary: async (version: string) => {
        const dictionary = await store.selectVersion(version);
        await this.applyChain;
        return dictionary;
      },
      reloadDictionary: async () => {
        await store.reload();
        await this.applyChain;
        if (store.lastError) throw new Error(store.lastError);
      },
      onStatus: this.handleStatus,
    });
    this.controller = controller;

    store.on('updated', (dictionary) => {
      this.applyChain = this.applyChain.then(() => controller.update(dictionary)).catch(() => {});
      void atomicJson(join(this.dirs, 'last-valid-dictionary.json'), dictionary).catch(() => {});
    });
    store.on('invalid', (message) => controller.dictionaryError(String(message)));
    store.on('valid', () => controller.dictionaryError());
    if (store.lastError) controller.dictionaryError(store.lastError);

    await controller.start();
    this.started = true;
    if (!initiallyPaused) {
      this.scheduleAutoDictionarySync('startup');
    }
    return this.status();
  }

  async status(): Promise<Record<string, unknown>> {
    const snap = this.controller?.snapshot();
    return (snap as unknown as Record<string, unknown>) ?? this.lastStatus
      ?? { mode: this.started ? 'starting' : 'off', message: '', windows: 0, locale: 'zh-Hans' };
  }

  /** 独立的页面汉化开关（与 HUD 解耦，关闭时保持 HUD 悬浮运行）。 */
  async setTranslationEnabled(enabled: boolean): Promise<Record<string, unknown>> {
    if (!this.controller || !this.store || !this.baseDir) throw new Error('HUD 服务尚未启动');
    if (!enabled) {
      await this.savePreferences({ translationEnabled: false, persistTranslationPreference: true });
      await this.controller.pause();
      return this.status();
    }
    await this.ensureDictionaryReady();
    const currentSnap = this.controller.snapshot();
    if (currentSnap.locale === 'en') {
      await this.setLanguage('zh-Hans', { persistTranslationPreference: true });
    } else {
      await this.savePreferences({ translationEnabled: true, persistTranslationPreference: true });
      await this.controller.resume();
    }
    this.scheduleAutoDictionarySync('enabled');
    return this.status();
  }

  /** HUD 开关（上游 hud_set）。 */
  async setHudEnabled(enabled: boolean): Promise<Record<string, unknown>> {
    if (!this.controller) throw new Error('HUD 服务尚未启动');
    await this.controller.configureHud(enabled);
    await this.savePreferences({ hudEnabled: enabled });
    return this.status();
  }

  /** 重新应用注入（上游 reapply/resume，显式唤醒词典）。 */
  async reapply(): Promise<Record<string, unknown>> {
    if (!this.controller) throw new Error('HUD 服务尚未启动');
    await this.ensureDictionaryReady();
    await this.savePreferences({ translationEnabled: true, persistTranslationPreference: true });
    await this.controller.resume();
    await this.controller.sync();
    return this.status();
  }

  /** 语言切换（上游 language_set）：解析 locale → 词典链 → 控制器。 */
  async setLanguage(
    requested: string,
    options?: { persistTranslationPreference?: boolean },
  ): Promise<{ translationEnabled: boolean; locale: string }> {
    if (!this.controller || !this.store || !this.baseDir) throw new Error('HUD 服务尚未启动');
    const target = (requested || 'system').trim() || 'system';
    const resolvedLocale = resolveLocale(target);
    setActiveLocale(resolvedLocale);
    const nextDictInfo = await resolveDictionaryForLocale(this.baseDir, resolvedLocale);
    const prefs = await this.loadPreferences();
    const wantTranslation = options?.persistTranslationPreference ? true : prefs.translationEnabled !== false;
    const shouldTranslate = wantTranslation && resolvedLocale !== 'en' && nextDictInfo.hasTargetDictionary;
    if (shouldTranslate) {
      await this.ensureDictionaryFeedHydrated();
    }
    if (nextDictInfo.baseDir !== this.store.baseDir) {
      await this.store.setBaseDir(nextDictInfo.baseDir, nextDictInfo.baseDir === this.baseDir ? undefined : null);
    }
    if (shouldTranslate) {
      await this.store.ensureLoaded();
    }
    await this.savePreferences({
      language: target,
      translationEnabled: shouldTranslate,
      persistTranslationPreference: options?.persistTranslationPreference,
    });
    await this.controller.setLocale(resolvedLocale, target, {
      dictionary: this.store.current,
      hasTargetDictionary: nextDictInfo.hasTargetDictionary,
      translationEnabled: shouldTranslate,
    });
    return { translationEnabled: shouldTranslate, locale: resolvedLocale };
  }

  /** 触发词典热重载。 */
  async reloadDictionary(): Promise<void> {
    if (!this.store) return;
    await this.ensureDictionaryReady();
    await this.store.reload();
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

  async getDictionarySyncStatus(): Promise<DictionarySyncStatus | null> {
    if (!this.dictionaryFeed) return null;
    await this.ensureDictionaryFeedHydrated().catch(() => {});
    return this.dictionaryFeed.getStatus();
  }

  async setDictionarySyncEnabled(enabled: boolean): Promise<DictionarySyncStatus | null> {
    if (!this.dictionaryFeed) return null;
    await this.ensureDictionaryFeedHydrated();
    await this.dictionaryFeed.setAutoSyncEnabled(enabled);
    await this.savePreferences({ autoDictionarySync: enabled });
    if (enabled) this.scheduleAutoDictionarySync('enabled');
    return this.dictionaryFeed.getStatus();
  }

  async syncDictionaryNow(): Promise<(DictionarySyncCheckResult & { status: DictionarySyncStatus }) | null> {
    if (!this.dictionaryFeed) return null;
    await this.ensureDictionaryFeedHydrated();
    const res = await this.dictionaryFeed.syncNow({ force: true });
    return { ...res, status: this.dictionaryFeed.getStatus() };
  }

  async clearDictionaryCache(): Promise<DictionarySyncStatus | null> {
    if (!this.dictionaryFeed) return null;
    await this.ensureDictionaryFeedHydrated();
    return this.dictionaryFeed.clearRemoteCache();
  }

  async stop(): Promise<void> {
    if (this.autoSyncTimer) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = undefined;
    }
    this.store?.close?.();
    if (this.controller) { await this.controller.stop().catch(() => {}); }
    this.controller = undefined;
    this.started = false;
  }
}
