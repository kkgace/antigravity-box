/**
 * 代理感知网络层兼容出口（薄门面 / barrel）。
 *
 * 实际实现按职责拆分至 `core/proxy/{types,system-detect,url-rules,config-storage,fetch}.ts`。
 * 拆分前原文件为单体 1852 行；本文件只做 re-export，保持所有外部导入路径
 * （`./proxy.js` / `../core/proxy.js`）与导出符号 100% 不变。
 *
 * 子模块职责：
 * - types.ts           — 全部类型定义（ProxyMode、SystemProxySnapshot 等）
 * - system-detect.ts    — 系统代理探测：macOS `scutil --proxy` / Windows 注册表 / 环境变量回退，
 *                          含 5 秒 TTL 缓存与并发合并读取
 * - url-rules.ts         — 手动代理 URL 校验（normalizeManualProxyUrl）、脱敏（redactProxyUrl）、
 *                          绕行规则（shouldBypassProxy，含强制回环豁免 + ExceptionsList/NO_PROXY）
 * - config-storage.ts   — 运行时配置读写、DPAPI 凭据保护落盘/解密、从 config.json 加载、
 *                          resolveEffectiveProxy 有效代理解析
 * - fetch.ts            — 零依赖代理感知 fetch 实现：HTTP CONNECT 隧道（HTTPS）、标准 HTTP 转发、
 *                          重定向跟随（含跨源头部清理与强制回环重定向拦截）
 */

export * from './proxy/types.js';
export * from './proxy/system-detect.js';
export * from './proxy/url-rules.js';
export * from './proxy/config-storage.js';
export * from './proxy/fetch.js';
