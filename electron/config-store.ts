/**
 * AntigravityBox — 统一配置持久化服务（Electron 主进程 Backend 与 HudService 共用）。
 * M-09 加固：
 * 1. 按 stateDir 维护共享串行 Promise 队列锁，消除 Backend / HudService 并发读写覆盖；
 * 2. 对 runtime-preferences.json 与 config.json 实施严格字段白名单与类型校验，过滤未知键；
 * 3. 提供安全同步冷启动读取与异步队列化读写，避免冷启动早期缓存竞态。
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { atomicJson, readOptionalJson } from '../core/files.js';
import { normalizePathForCompare } from '../core/platform/paths.js';
import { OWN_REPO_SLUG } from '../core/repo-config.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import { resolveAllowedUpdateRepo } from './update-core.js';

export const DEFAULT_PROMPT_PICKER_SHORTCUT = 'CommandOrControl+Shift+P';
export const DEFAULT_LOCAL_MCP_PORT = 17891;
export const MIN_LOCAL_MCP_PORT = 1024;
export const MAX_LOCAL_MCP_PORT = 65535;

export interface RuntimePreferencesData {
  language?: string;
  hudEnabled?: boolean;
  skinEnhance?: boolean;
  bootSplash?: boolean;
  quotaRefreshIntervalMinutes?: number;
  followAntigravity?: boolean;
  autoLaunchAntigravity?: boolean;
  privacyMaskEnabled?: boolean;
  updateAutoCheck?: boolean;
  updateRepo?: string;
  themeMode?: 'system' | 'light' | 'dark';
  notificationsEnabled?: boolean;
  quotaResetNotifyEnabled?: boolean;
  dailyBudgetUsd?: number;
  projectWeeklyShareAlertPct?: number;
  projectWeeklyUsdAlert?: number;
  insightsSubscriptionMonthlyUsd?: number;
  hotkeyEnabled?: boolean;
  syncAgyCliOnSwitch?: boolean;
  customWorkspaces?: string[];
  agentNotifyEnabled?: boolean;
  notifySilentWhenFocused?: boolean;
  agentNotifyLongTaskEnabled?: boolean;
  agentNotifyLongTaskMinSec?: number;
  agentNotifyApprovalEnabled?: boolean;
  agentNotifyApprovalWaitSec?: number;
  agentNotifyErrorEnabled?: boolean;
  agentNotifySoundEnabled?: boolean;
  webhookEnabled?: boolean;
  webhookPreset?: 'custom' | 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'bark';
  webhookUrl?: string;
  webhookTemplate?: string;
  promptPickerShortcut?: string;
  localMcpEnabled?: boolean;
  localMcpPort?: number;
  localMcpToken?: string;
  localMcpContextSaverEnabled?: boolean;
  localMcpAllowedWorkspaces?: string[];
}

export interface ConfigJsonPatch {
  schema?: number;
  appLanguage?: string;
  hudEnabled?: boolean;
  skinEnhance?: boolean;
  quotaRefreshMinutes?: number;
  antigravityProxyMode?: 'off' | 'system' | 'manual';
  antigravityProxyManualUrl?: string;
}

export const ALLOWED_RUNTIME_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'language',
  'hudEnabled',
  'skinEnhance',
  'bootSplash',
  'quotaRefreshIntervalMinutes',
  'followAntigravity',
  'autoLaunchAntigravity',
  'privacyMaskEnabled',
  'updateAutoCheck',
  'updateRepo',
  'themeMode',
  'notificationsEnabled',
  'quotaResetNotifyEnabled',
  'dailyBudgetUsd',
  'projectWeeklyShareAlertPct',
  'projectWeeklyUsdAlert',
  'insightsSubscriptionMonthlyUsd',
  'hotkeyEnabled',
  'syncAgyCliOnSwitch',
  'customWorkspaces',
  'agentNotifyEnabled',
  'notifySilentWhenFocused',
  'agentNotifyLongTaskEnabled',
  'agentNotifyLongTaskMinSec',
  'agentNotifyApprovalEnabled',
  'agentNotifyApprovalWaitSec',
  'agentNotifyErrorEnabled',
  'agentNotifySoundEnabled',
  'webhookEnabled',
  'webhookPreset',
  'webhookUrl',
  'webhookTemplate',
  'promptPickerShortcut',
  'localMcpEnabled',
  'localMcpPort',
  'localMcpToken',
  'localMcpContextSaverEnabled',
  'localMcpAllowedWorkspaces',
]);

export const ALLOWED_CONFIG_JSON_PATCH_KEYS: ReadonlySet<string> = new Set([
  'schema',
  'appLanguage',
  'hudEnabled',
  'skinEnhance',
  'quotaRefreshMinutes',
  'antigravityProxyMode',
  'antigravityProxyManualUrl',
]);

function normalizeLanguageValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

const SHORTCUT_MODIFIERS = new Set([
  'command',
  'cmd',
  'control',
  'ctrl',
  'commandorcontrol',
  'cmdorctrl',
  'alt',
  'option',
  'altgr',
  'shift',
  'super',
  'meta',
]);

/** 校验 Electron 全局快捷键字符串：空字符串表示关闭；非空须为 修饰键+主键 合法格式。 */
export function sanitizePromptPickerShortcut(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.length > 64 || /[\r\n\0\s]/.test(trimmed)) return undefined;
  const parts = trimmed.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 5) return undefined;
  const keyPart = parts[parts.length - 1] ?? '';
  const modParts = parts.slice(0, -1);
  if (!keyPart || !modParts.every((m) => SHORTCUT_MODIFIERS.has(m.toLowerCase()))) return undefined;
  if (!/^(?:[A-Za-z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Tab|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Insert|Delete|Home|End|PageUp|PageDown|Up|Down|Left|Right)$/i.test(keyPart)) {
    return undefined;
  }
  return parts.join('+');
}

/** 校验本地只读 MCP 端口（严格限定 1024-65535 整数）。 */
export function sanitizeLocalMcpPort(raw: unknown): number | undefined {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : raw;
  if (typeof num !== 'number' || !Number.isInteger(num)) return undefined;
  if (num < MIN_LOCAL_MCP_PORT || num > MAX_LOCAL_MCP_PORT) return undefined;
  return num;
}

function sanitizeAbsoluteDirectoryList(rawList: unknown[]): string[] {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed.length > 512 ||
      /[\x00-\x1f\x7f]/.test(trimmed) ||
      trimmed.startsWith('\\\\') ||
      trimmed.startsWith('//') ||
      trimmed.startsWith('\\??\\') ||
      /^\/\/[?.]\//.test(trimmed) ||
      !isAbsolute(trimmed)
    ) {
      continue;
    }
    const resolved = resolve(trimmed);
    const key = normalizePathForCompare(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(resolved);
      if (cleaned.length >= 50) break;
    }
  }
  return cleaned;
}

/** 严格按白名单与类型清洗 runtime-preferences.json 载荷。 */
export function sanitizeRuntimePreferencesPatch(
  raw: Record<string, unknown>,
  options?: { strictUpdateRepo?: boolean },
): RuntimePreferencesData {
  const out: RuntimePreferencesData = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

  if (options?.strictUpdateRepo && raw.updateRepo !== undefined) {
    if (!resolveAllowedUpdateRepo(raw.updateRepo)) {
      throw new Error(`仅允许使用官方更新仓库 ${OWN_REPO_SLUG}`);
    }
    out.updateRepo = OWN_REPO_SLUG;
  } else if (raw.updateRepo !== undefined && resolveAllowedUpdateRepo(raw.updateRepo)) {
    out.updateRepo = OWN_REPO_SLUG;
  }

  const lang = normalizeLanguageValue(raw.language);
  if (lang !== undefined) out.language = lang;

  if (typeof raw.hudEnabled === 'boolean') out.hudEnabled = raw.hudEnabled;
  if (typeof raw.skinEnhance === 'boolean') out.skinEnhance = raw.skinEnhance;
  if (typeof raw.bootSplash === 'boolean') out.bootSplash = raw.bootSplash;
  if (typeof raw.followAntigravity === 'boolean') out.followAntigravity = raw.followAntigravity;
  if (typeof raw.autoLaunchAntigravity === 'boolean') out.autoLaunchAntigravity = raw.autoLaunchAntigravity;
  if (typeof raw.privacyMaskEnabled === 'boolean') out.privacyMaskEnabled = raw.privacyMaskEnabled;
  if (typeof raw.updateAutoCheck === 'boolean') out.updateAutoCheck = raw.updateAutoCheck;
  if (typeof raw.notificationsEnabled === 'boolean') out.notificationsEnabled = raw.notificationsEnabled;
  if (typeof raw.quotaResetNotifyEnabled === 'boolean') out.quotaResetNotifyEnabled = raw.quotaResetNotifyEnabled;
  if (typeof raw.hotkeyEnabled === 'boolean') out.hotkeyEnabled = raw.hotkeyEnabled;
  if (typeof raw.syncAgyCliOnSwitch === 'boolean') out.syncAgyCliOnSwitch = raw.syncAgyCliOnSwitch;

  if (typeof raw.quotaRefreshIntervalMinutes === 'number' && Number.isFinite(raw.quotaRefreshIntervalMinutes)) {
    out.quotaRefreshIntervalMinutes = Math.max(0, Math.min(1440, raw.quotaRefreshIntervalMinutes));
  }
  if (raw.themeMode === 'system' || raw.themeMode === 'light' || raw.themeMode === 'dark') {
    out.themeMode = raw.themeMode;
  }
  if (typeof raw.dailyBudgetUsd === 'number' && Number.isFinite(raw.dailyBudgetUsd)) {
    out.dailyBudgetUsd = raw.dailyBudgetUsd > 0 ? Math.round(raw.dailyBudgetUsd * 100) / 100 : 0;
  }
  if (typeof raw.insightsSubscriptionMonthlyUsd === 'number' && Number.isFinite(raw.insightsSubscriptionMonthlyUsd)) {
    out.insightsSubscriptionMonthlyUsd = raw.insightsSubscriptionMonthlyUsd > 0
      ? Math.min(100_000, Math.round(raw.insightsSubscriptionMonthlyUsd * 100) / 100)
      : 0;
  }
  if (typeof raw.projectWeeklyShareAlertPct === 'number' && Number.isFinite(raw.projectWeeklyShareAlertPct)) {
    out.projectWeeklyShareAlertPct = raw.projectWeeklyShareAlertPct > 0
      ? Math.max(1, Math.min(100, Math.round(raw.projectWeeklyShareAlertPct)))
      : 0;
  }
  if (typeof raw.projectWeeklyUsdAlert === 'number' && Number.isFinite(raw.projectWeeklyUsdAlert)) {
    out.projectWeeklyUsdAlert = raw.projectWeeklyUsdAlert > 0
      ? Math.min(100_000, Math.round(raw.projectWeeklyUsdAlert * 100) / 100)
      : 0;
  }
  if (Array.isArray(raw.customWorkspaces)) {
    out.customWorkspaces = sanitizeAbsoluteDirectoryList(raw.customWorkspaces);
  }

  if (typeof raw.agentNotifyEnabled === 'boolean') out.agentNotifyEnabled = raw.agentNotifyEnabled;
  if (typeof raw.notifySilentWhenFocused === 'boolean') out.notifySilentWhenFocused = raw.notifySilentWhenFocused;
  if (typeof raw.agentNotifyLongTaskEnabled === 'boolean') out.agentNotifyLongTaskEnabled = raw.agentNotifyLongTaskEnabled;
  if (typeof raw.agentNotifyLongTaskMinSec === 'number' && Number.isFinite(raw.agentNotifyLongTaskMinSec)) {
    out.agentNotifyLongTaskMinSec = Math.max(5, Math.min(3600, Math.round(raw.agentNotifyLongTaskMinSec)));
  }
  if (typeof raw.agentNotifyApprovalEnabled === 'boolean') out.agentNotifyApprovalEnabled = raw.agentNotifyApprovalEnabled;
  if (typeof raw.agentNotifyApprovalWaitSec === 'number' && Number.isFinite(raw.agentNotifyApprovalWaitSec)) {
    out.agentNotifyApprovalWaitSec = Math.max(3, Math.min(600, Math.round(raw.agentNotifyApprovalWaitSec)));
  }
  if (typeof raw.agentNotifyErrorEnabled === 'boolean') out.agentNotifyErrorEnabled = raw.agentNotifyErrorEnabled;
  if (typeof raw.agentNotifySoundEnabled === 'boolean') out.agentNotifySoundEnabled = raw.agentNotifySoundEnabled;
  if (typeof raw.webhookEnabled === 'boolean') out.webhookEnabled = raw.webhookEnabled;
  if (
    raw.webhookPreset === 'custom' ||
    raw.webhookPreset === 'feishu' ||
    raw.webhookPreset === 'wecom' ||
    raw.webhookPreset === 'dingtalk' ||
    raw.webhookPreset === 'telegram' ||
    raw.webhookPreset === 'bark'
  ) {
    out.webhookPreset = raw.webhookPreset;
  }
  if (typeof raw.webhookUrl === 'string') {
    const trimmed = raw.webhookUrl.trim();
    if (trimmed.length <= 4096 && !/[\r\n\0]/.test(trimmed)) {
      out.webhookUrl = trimmed;
    }
  }
  if (typeof raw.webhookTemplate === 'string') {
    if (raw.webhookTemplate.length <= 4096 && !/\0/.test(raw.webhookTemplate)) {
      out.webhookTemplate = raw.webhookTemplate;
    }
  }
  if (raw.promptPickerShortcut !== undefined) {
    const shortcut = sanitizePromptPickerShortcut(raw.promptPickerShortcut);
    if (shortcut !== undefined) out.promptPickerShortcut = shortcut;
  }
  if (typeof raw.localMcpEnabled === 'boolean') {
    out.localMcpEnabled = raw.localMcpEnabled;
  }
  if (raw.localMcpPort !== undefined) {
    const port = sanitizeLocalMcpPort(raw.localMcpPort);
    if (port !== undefined) out.localMcpPort = port;
  }
  if (typeof raw.localMcpToken === 'string') {
    const trimmed = raw.localMcpToken.trim();
    if (trimmed.length <= 4096 && !/[\r\n\0]/.test(trimmed)) {
      out.localMcpToken = trimmed;
    }
  }
  if (typeof raw.localMcpContextSaverEnabled === 'boolean') {
    out.localMcpContextSaverEnabled = raw.localMcpContextSaverEnabled;
  }
  if (Array.isArray(raw.localMcpAllowedWorkspaces)) {
    out.localMcpAllowedWorkspaces = sanitizeAbsoluteDirectoryList(raw.localMcpAllowedWorkspaces);
  }

  return out;
}

/** 严格按白名单清洗 config.json 增量补丁。 */
export function sanitizeConfigJsonPatch(raw: Record<string, unknown>): ConfigJsonPatch {
  const out: ConfigJsonPatch = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

  if (typeof raw.schema === 'number' && Number.isInteger(raw.schema) && raw.schema >= 1 && raw.schema <= 10) {
    out.schema = raw.schema;
  }
  const appLang = normalizeLanguageValue(raw.appLanguage);
  if (appLang !== undefined) out.appLanguage = appLang;
  if (typeof raw.hudEnabled === 'boolean') out.hudEnabled = raw.hudEnabled;
  if (typeof raw.skinEnhance === 'boolean') out.skinEnhance = raw.skinEnhance;
  if (typeof raw.quotaRefreshMinutes === 'number' && Number.isFinite(raw.quotaRefreshMinutes)) {
    out.quotaRefreshMinutes = Math.max(0, Math.min(1440, Math.floor(raw.quotaRefreshMinutes)));
  }
  if (
    raw.antigravityProxyMode === 'off' ||
    raw.antigravityProxyMode === 'system' ||
    raw.antigravityProxyMode === 'manual'
  ) {
    out.antigravityProxyMode = raw.antigravityProxyMode;
  }
  if (typeof raw.antigravityProxyManualUrl === 'string') {
    out.antigravityProxyManualUrl = raw.antigravityProxyManualUrl.trim();
  }

  return out;
}

function readJsonSyncSafe<T>(filePath: string): T | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export class ConfigStore {
  readonly stateDir: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(stateDir: string) {
    this.stateDir = resolve(stateDir);
  }

  get runtimePreferencesPath(): string {
    return join(this.stateDir, 'runtime-preferences.json');
  }

  get configJsonPath(): string {
    return join(this.stateDir, 'config.json');
  }

  get pricingPreferencesPath(): string {
    return join(this.stateDir, 'pricing-preferences.json');
  }

  /** 将读写操作排入该 stateDir 专属串行队列，保证不会互相覆盖且单次异常不阻塞后续队列。 */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 同步冷启动安全读取（用于构造函数早期初始化缓存，绝不抛错）。 */
  readRuntimePreferencesSync(): RuntimePreferencesData {
    const raw = readJsonSyncSafe<Record<string, unknown>>(this.runtimePreferencesPath);
    return raw ? sanitizeRuntimePreferencesPatch(raw) : {};
  }

  readPricingPreferencesSync(): { enabled: boolean } | null {
    const raw = readJsonSyncSafe<Record<string, unknown>>(this.pricingPreferencesPath);
    return raw ? { enabled: raw.enabled === true } : null;
  }

  async readRuntimePreferences(): Promise<RuntimePreferencesData> {
    return this.enqueue(async () => {
      const raw = await readOptionalJson<Record<string, unknown>>(
        this.runtimePreferencesPath,
        'runtime-preferences.json',
      );
      return raw ? sanitizeRuntimePreferencesPatch(raw) : {};
    });
  }

  async readConfigJson(): Promise<Record<string, unknown> | null> {
    return this.enqueue(async () => {
      const raw = await readOptionalJson<Record<string, unknown>>(this.configJsonPath, 'config.json');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    });
  }

  async readPricingPreferences(): Promise<{ enabled: boolean } | null> {
    return this.enqueue(async () => {
      const raw = await readOptionalJson<Record<string, unknown>>(
        this.pricingPreferencesPath,
        'pricing-preferences.json',
      );
      return raw ? { enabled: raw.enabled === true } : null;
    });
  }

  async savePricingPreferences(enabled: boolean): Promise<void> {
    return this.enqueue(async () => {
      await ensurePrivateDirAcl(this.stateDir);
      await atomicJson(this.pricingPreferencesPath, { enabled: enabled === true });
    });
  }

  /**
   * 原子合并并持久化 runtime-preferences.json（严格白名单），
   * 可选同步写入 config.json（与 HUD 诊断兼容）。
   */
  async updateRuntimePreferences(
    patch: Record<string, unknown>,
    options?: {
      strictUpdateRepo?: boolean;
      syncConfigJsonIfSchema2?: boolean;
    },
  ): Promise<RuntimePreferencesData> {
    const cleanPatch = sanitizeRuntimePreferencesPatch(patch, {
      strictUpdateRepo: options?.strictUpdateRepo,
    });
    return this.enqueue(async () => {
      const rawCurrent = await readOptionalJson<Record<string, unknown>>(
        this.runtimePreferencesPath,
        'runtime-preferences.json',
      );
      const current = rawCurrent ? sanitizeRuntimePreferencesPatch(rawCurrent) : {};
      const next: RuntimePreferencesData = {
        ...current,
        ...cleanPatch,
        updateRepo: OWN_REPO_SLUG,
      };
      await ensurePrivateDirAcl(this.stateDir);
      await atomicJson(this.runtimePreferencesPath, next);

      if (options?.syncConfigJsonIfSchema2) {
        const cfg = await readOptionalJson<Record<string, unknown>>(this.configJsonPath, 'config.json');
        if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && (cfg.schema === undefined || cfg.schema === 2)) {
          const cfgPatch = sanitizeConfigJsonPatch({
            ...(typeof cleanPatch.hudEnabled === 'boolean' ? { hudEnabled: cleanPatch.hudEnabled } : {}),
            ...(typeof cleanPatch.skinEnhance === 'boolean' ? { skinEnhance: cleanPatch.skinEnhance } : {}),
            ...(typeof cleanPatch.language === 'string' ? { appLanguage: cleanPatch.language } : {}),
          });
          if (Object.keys(cfgPatch).length > 0) {
            await atomicJson(this.configJsonPath, { ...cfg, ...cfgPatch });
          }
        }
      }
      return next;
    });
  }

  /** 串行队列保护下原子更新 config.json（仅接受白名单字段，异常向上传播不吞错）。 */
  async updateConfigJson(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cleanPatch = sanitizeConfigJsonPatch(patch);
    return this.enqueue(async () => {
      const rawCurrent = await readOptionalJson<Record<string, unknown>>(this.configJsonPath, 'config.json');
      const current = rawCurrent && typeof rawCurrent === 'object' && !Array.isArray(rawCurrent) ? rawCurrent : {};
      const next = { ...current, ...cleanPatch };
      await ensurePrivateDirAcl(this.stateDir);
      await atomicJson(this.configJsonPath, next);
      return next;
    });
  }
}

const storesByDir = new Map<string, ConfigStore>();

/** 按规范化 stateDir 返回共享的 ConfigStore 单例，确保 Backend 与 HudService 共用同一串行队列。 */
export function getConfigStore(stateDir: string): ConfigStore {
  const resolved = resolve(stateDir);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  let store = storesByDir.get(key);
  if (!store) {
    store = new ConfigStore(resolved);
    storesByDir.set(key, store);
  }
  return store;
}
