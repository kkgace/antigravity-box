/**
 * IPC 投影层兼容出口（薄门面 / barrel）。
 *
 * 实际实现按职责拆分至 `core/ipc-projections/{account-quota,usage-period,quota-fusion,
 * environment-registry,session-reports}.ts`。拆分前原文件为单体 1613 行；本文件只做
 * re-export，保持所有外部导入路径（`./ipc-projections.js` / `../core/ipc-projections.js`）
 * 与导出符号 100% 不变。
 *
 * 子模块职责：
 * - account-quota.ts        — 订阅档位规范化、配额契约、账号 IPC 投影
 *                              （normalizeSubscriptionTier、projectQuotaContract、projectAccountForIpcNormalized）
 * - usage-period.ts         — today/7d/30d/all/custom 用量周期前端契约映射
 *                              （projectSingleUsagePeriod、projectUsagePeriodSummary 等）
 * - quota-fusion.ts         — 配额跨端点/跨机融合（mergeLiveQuotaWithSaved、
 *                              fuseAccountQuotaAcrossEnvironments、computeQuotaFreshness）
 * - environment-registry.ts — 主机环境注册表 SSOT（EnvironmentRegistry 类，聚合本机/SSH/历史节点）
 * - session-reports.ts      — 会话诊断、使用洞察、项目归因报告的 Zero-PII 脱敏投影
 */

export * from './ipc-projections/account-quota.js';
export * from './ipc-projections/usage-period.js';
export * from './ipc-projections/quota-fusion.js';
export * from './ipc-projections/environment-registry.js';
export * from './ipc-projections/session-reports.js';
