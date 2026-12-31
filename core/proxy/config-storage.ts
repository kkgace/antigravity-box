/**
 * 代理感知网络层 — 运行时配置存储、DPAPI 凭据保护与配置文件加载、有效代理解析。
 *
 * 拆分自原 `core/proxy.ts`（按职责拆分，详见 core/proxy.ts 顶部门面说明）。
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bt } from '../i18n.js';
import {
  isDpapiEnvelope,
  protectStringDpapi,
  unprotectStringDpapi,
  type CredentialProtector,
} from '../../windows/dpapi.js';
import { clearSystemProxyCache, readSystemProxySnapshot } from './system-detect.js';
import { normalizeManualProxyUrl } from './url-rules.js';
import type { EffectiveProxyResolution, ProxyMode, ProxyRuntimeConfig, SystemProxySnapshot } from './types.js';

function isProxyMode(value: unknown): value is ProxyMode {
  return value === 'off' || value === 'system' || value === 'manual';
}

let runtimeProxyConfig: ProxyRuntimeConfig = {
  mode: 'off',
  manualUrl: '',
};

export function getRuntimeProxyConfig(): ProxyRuntimeConfig {
  return { ...runtimeProxyConfig };
}

export function setRuntimeProxyConfig(input: {
  mode: unknown;
  manualUrl?: unknown;
}): ProxyRuntimeConfig {
  if (!isProxyMode(input?.mode)) {
    throw new Error(bt('proxy.err.invalid_mode'));
  }
  const mode = input.mode;
  let manualUrl = runtimeProxyConfig.manualUrl;
  if (input.manualUrl !== undefined) {
    if (typeof input.manualUrl !== 'string') {
      throw new Error(bt('proxy.err.manual_url_must_be_string'));
    }
    const trimmed = input.manualUrl.trim();
    if (mode === 'manual') {
      manualUrl = normalizeManualProxyUrl(trimmed);
    } else if (trimmed) {
      try {
        manualUrl = normalizeManualProxyUrl(trimmed);
      } catch {
        manualUrl = trimmed;
      }
    } else {
      manualUrl = '';
    }
  } else if (mode === 'manual') {
    manualUrl = normalizeManualProxyUrl(manualUrl);
  }

  runtimeProxyConfig = { mode, manualUrl };
  clearSystemProxyCache();
  return { ...runtimeProxyConfig };
}

function hasDpapiEnvelope(value: string): boolean {
  return isDpapiEnvelope(value);
}

/** 判断代理 URL 是否包含用户名或口令。 */
export function proxyUrlHasCredentials(raw: string): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || hasDpapiEnvelope(trimmed)) return false;
  try {
    const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    const parsed = new URL(candidate);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return trimmed.includes('@');
  }
}

/**
 * 落盘前保护手动代理 URL：当 URL 包含用户名/口令时，在 Windows（或注入加密器）下使用 DPAPI 信封加密存储，
 * 避免代理凭据以明文落盘至 config.json。
 */
export async function protectProxyManualUrlForStorage(
  manualUrl: string,
  options?: {
    protector?: Pick<CredentialProtector, 'protect'>;
    platform?: NodeJS.Platform;
  },
): Promise<string> {
  const trimmed = String(manualUrl ?? '').trim();
  if (!trimmed) return '';
  if (hasDpapiEnvelope(trimmed)) return trimmed;
  if (!proxyUrlHasCredentials(trimmed)) return trimmed;
  if (options?.protector) {
    return await options.protector.protect(trimmed);
  }
  if ((options?.platform ?? process.platform) === 'win32') {
    return await protectStringDpapi(trimmed);
  }
  return trimmed;
}

/** 读取 config.json 中的手动代理 URL：自动解密 DPAPI 信封，同时向后兼容历史明文配置。 */
export async function unprotectProxyManualUrlFromStorage(
  stored: string,
  options?: {
    protector?: Pick<CredentialProtector, 'unprotect'>;
  },
): Promise<string> {
  const trimmed = String(stored ?? '').trim();
  if (!trimmed) return '';
  if (!hasDpapiEnvelope(trimmed)) return trimmed;
  if (options?.protector) {
    return (await options.protector.unprotect(trimmed)).trim();
  }
  return (await unprotectStringDpapi(trimmed)).trim();
}

/**
 * Load `antigravityProxyMode` and `antigravityProxyManualUrl` from `<stateDir>/config.json` on startup.
 * Fails safe to `'off'` if config is missing or unreadable; never crashes startup.
 * 若配置为 DPAPI 加密信封，同步阶段不将密文当作 URL，交由 `loadProxyConfigFromStateDirAsync` 异步解密加载。
 */
export function loadProxyConfigFromStateDir(stateDir: string): ProxyRuntimeConfig {
  const configPath = join(stateDir, 'config.json');
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    const rawMode = parsed?.antigravityProxyMode;
    const rawManual = typeof parsed?.antigravityProxyManualUrl === 'string'
      ? parsed.antigravityProxyManualUrl.trim()
      : '';
    const mode: ProxyMode = isProxyMode(rawMode) ? rawMode : 'off';
    let manualUrl = '';
    if (rawManual && !hasDpapiEnvelope(rawManual)) {
      try {
        manualUrl = normalizeManualProxyUrl(rawManual);
      } catch {
        manualUrl = rawManual;
      }
    }
    runtimeProxyConfig = { mode, manualUrl };
    clearSystemProxyCache();
    return { ...runtimeProxyConfig };
  } catch {
    runtimeProxyConfig = { mode: 'off', manualUrl: '' };
    clearSystemProxyCache();
    return { ...runtimeProxyConfig };
  }
}

/**
 * 异步加载 `<stateDir>/config.json` 中的代理配置：支持解密 Windows DPAPI 保护的含凭据代理 URL，
 * 并向后兼容读取历史明文配置（在下次保存时自动加密迁移）。
 */
export async function loadProxyConfigFromStateDirAsync(
  stateDir: string,
  options?: { protector?: Pick<CredentialProtector, 'unprotect'> },
): Promise<ProxyRuntimeConfig> {
  const configPath = join(stateDir, 'config.json');
  try {
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));
    const rawMode = parsed?.antigravityProxyMode;
    const rawManual = typeof parsed?.antigravityProxyManualUrl === 'string'
      ? parsed.antigravityProxyManualUrl.trim()
      : '';
    const mode: ProxyMode = isProxyMode(rawMode) ? rawMode : 'off';
    let manualUrl = '';
    if (rawManual) {
      const plain = await unprotectProxyManualUrlFromStorage(rawManual, options);
      if (plain) {
        try {
          manualUrl = normalizeManualProxyUrl(plain);
        } catch {
          manualUrl = plain;
        }
      }
    }
    runtimeProxyConfig = { mode, manualUrl };
    clearSystemProxyCache();
    return { ...runtimeProxyConfig };
  } catch {
    runtimeProxyConfig = { mode: 'off', manualUrl: '' };
    clearSystemProxyCache();
    return { ...runtimeProxyConfig };
  }
}

export async function resolveEffectiveProxy(options?: {
  config?: ProxyRuntimeConfig;
  systemSnapshot?: SystemProxySnapshot;
  forceRefreshSystem?: boolean;
  execScutil?: () => Promise<string>;
}): Promise<EffectiveProxyResolution> {
  const cfg = options?.config ?? runtimeProxyConfig;

  if (cfg.mode === 'off') {
    return {
      mode: 'off',
      manualUrl: cfg.manualUrl,
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [],
      source: 'off',
    };
  }

  if (cfg.mode === 'manual') {
    try {
      const normalized = normalizeManualProxyUrl(cfg.manualUrl);
      return {
        mode: 'manual',
        manualUrl: normalized,
        effectiveUrl: normalized,
        httpUrl: normalized,
        httpsUrl: normalized,
        exceptions: [],
        source: 'manual',
      };
    } catch {
      return {
        mode: 'manual',
        manualUrl: cfg.manualUrl,
        effectiveUrl: null,
        httpUrl: null,
        httpsUrl: null,
        exceptions: [],
        source: 'invalid_manual',
      };
    }
  }

  const snapshot =
    options?.systemSnapshot ??
    (await readSystemProxySnapshot({
      forceRefresh: options?.forceRefreshSystem,
      execScutil: options?.execScutil,
    }));

  if (snapshot.httpsUrl || snapshot.httpUrl) {
    const httpUrl = snapshot.httpUrl ?? snapshot.httpsUrl;
    const httpsUrl = snapshot.httpsUrl ?? snapshot.httpUrl;
    return {
      mode: 'system',
      manualUrl: cfg.manualUrl,
      effectiveUrl: httpsUrl ?? httpUrl,
      httpUrl,
      httpsUrl,
      exceptions: [...snapshot.exceptions],
      source: 'system',
    };
  }

  if (snapshot.pacEnabled && snapshot.pacUrl) {
    return {
      mode: 'system',
      manualUrl: cfg.manualUrl,
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [...snapshot.exceptions],
      source: 'system_pac_unsupported',
    };
  }

  if (snapshot.socksEnabled && snapshot.socksUrl) {
    return {
      mode: 'system',
      manualUrl: cfg.manualUrl,
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [...snapshot.exceptions],
      source: 'system_socks_unsupported',
    };
  }

  return {
    mode: 'system',
    manualUrl: cfg.manualUrl,
    effectiveUrl: null,
    httpUrl: null,
    httpsUrl: null,
    exceptions: [...snapshot.exceptions],
    source: 'system_unconfigured',
  };
}
