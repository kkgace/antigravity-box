/**
 * 配额规范化 / 窗口融合兼容出口（薄门面 / barrel）。
 *
 * 实际实现按职责拆分至 `core/quota/{types,normalize,merge,family-windows,standalone}.ts`
 * （对齐上游 gravitybox 当前的 `src/accounts/quota-*.ts` 拆分结构）。拆分前原文件为单体
 * 1900+ 行；本文件只做 re-export，保持所有外部导入路径（`./quota.js` / `../quota.js`）与
 * 导出符号 100% 不变。
 *
 * 子模块职责：
 * - types.ts            — 全部类型 / 接口定义（WindowStatus、NormalizedModel 等）
 * - normalize.ts        — family/window 分类、模型与分组的原始规范化（normalizeCloudModels 等）
 * - merge.ts            — 多端点分组/模型合并与 carryover（mergeGroupSets、mergeModelsWithPrevious 等）
 * - family-windows.ts   — family 窗口提取/融合/写回模型 effective 字段（applyFamilyWindows 等）
 * - standalone.ts       — Argon/Carbon 独立池解析、共享池匹配（buildStandaloneModels 等）
 *
 * 设计原则（详见各子模块文件头）：
 * - live（language_server RPC）与 cloud（cloudcode REST）共用同一套规范化。
 * - 模型自身 quotaInfo 与 family 窗口分离保存；legacy 字段仅作兼容投影。
 * - fraction 仅 finite 且 0..1 视为 known；null/缺值/越界一律 unknown，不造 100%。
 * - 端点合并按优先级，高优先级有效值不被低优先级覆盖；carryover 按语义匹配，fresh 覆盖。
 */

export * from './quota/types.js';
export * from './quota/normalize.js';
export * from './quota/merge.js';
export * from './quota/family-windows.js';
export * from './quota/standalone.js';
