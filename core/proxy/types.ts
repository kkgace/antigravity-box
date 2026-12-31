/**
 * 代理感知网络层 — 类型定义。
 *
 * 拆分自原 `core/proxy.ts`（按职责拆分，详见 core/proxy.ts 顶部门面说明）。
 * 纯类型声明，无运行时逻辑。
 */

export type ProxyMode = 'off' | 'system' | 'manual';

export interface ProxyRuntimeConfig {
  mode: ProxyMode;
  manualUrl: string;
}

export interface SystemProxySnapshot {
  httpEnabled: boolean;
  httpUrl: string | null;
  httpsEnabled: boolean;
  httpsUrl: string | null;
  socksEnabled: boolean;
  socksUrl: string | null;
  pacEnabled: boolean;
  pacUrl: string | null;
  exceptions: string[];
}

export type EffectiveProxySource =
  | 'off'
  | 'manual'
  | 'system'
  | 'system_unconfigured'
  | 'system_pac_unsupported'
  | 'system_socks_unsupported'
  | 'invalid_manual';

export interface EffectiveProxyResolution {
  mode: ProxyMode;
  manualUrl: string;
  effectiveUrl: string | null;
  httpUrl: string | null;
  httpsUrl: string | null;
  exceptions: string[];
  source: EffectiveProxySource;
}

export interface ProxyFetchFactoryOptions {
  tlsCa?: string | Buffer | Array<string | Buffer>;
  resolveProxy?: () => Promise<EffectiveProxyResolution>;
  directFetch?: typeof globalThis.fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
}
