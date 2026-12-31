/**
 * 账号切换兼容出口（薄门面 / barrel）。
 *
 * 实际实现按职责拆分至 `core/account-switch/{types,switch-db,switch-classify,switch-journal,
 * switch-service}.ts`（对齐上游 gravitybox 当前的 `src/accounts/switch-*.ts` 拆分结构）。
 * 拆分前原文件为单体 1576 行；本文件只做 re-export，保持所有外部导入路径
 * （`./account-switch.js` / `../core/account-switch.js`）与导出符号 100% 不变。
 *
 * 子模块职责：
 * - types.ts           — 共享类型（Rows、Journal、RollbackRecord、DatabaseTransactionBackend 等）
 *                         与 state.vscdb 键常量
 * - switch-db.ts        — SQLite 事务后端：macOS/POSIX sqlite3 CLI 事务 / Windows node:sqlite
 *                         原地事务（DatabaseTransaction）
 * - switch-classify.ts  — 账号个人/组织分类、下一轮 state.vscdb 行构造（nextRows）
 * - switch-journal.ts   — 事务日志脱敏、账号归属匹配（journalReferencesAccount）、受管文件目标解析
 * - switch-service.ts   — 核心切换服务：5 阶段优雅切号（AccountSwitchService），
 *                         journal/rollback 双日志协议，7 天恢复窗口
 *
 * 四阶段切换协议（prepare → swap → verify → commit）与异常回滚机制详见各子模块文件头注释。
 */

export { removeTopicRow, replaceTopicRow } from './upstream/state-vscdb-schema.js';
export * from './account-switch/switch-db.js';
export * from './account-switch/switch-classify.js';
export * from './account-switch/switch-journal.js';
export * from './account-switch/switch-service.js';
