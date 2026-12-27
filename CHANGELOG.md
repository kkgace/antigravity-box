# Changelog

All notable changes to **AntigravityBox** are documented in this file.

## [v0.3.0] - 2026-12-27

### Antigravity 2.43.1 适配与体验增强
- **Antigravity `2.43.1` 适配**：补充最新模型别名映射、定价目录同步与旧配置向后兼容。
- **Google 色系皮肤与启动页**：新增 L1 官方主题插件（`agbox-google-theme`，深浅自适应 + 极光壁纸）、L2 隔离世界 CSS 皮肤层（`skin.js`）以及 L3 启动过渡页（`splash.html`）。
- **Prompt Cache 净节省与配额重置通知**：用量页与托盘面板展示 Prompt Cache 净节省金额估算；支持配额重置恢复系统通知。
- **移除冗余界面汉化模块**：清理已由官方原生中文取代的界面汉化模块及相关补丁逻辑。

### 路线图新功能（全部 11 项：P0-1 ~ P2-3）
- **P0-1 会话全文检索与可读导出**：引入 SQLite FTS5 会话全文检索，支持含子代理（subagents）的 Markdown / JSON 可读导出，以及 HUD 快捷导出。
- **P0-2 一键平滑切号与 `agy` CLI 同步**：实现优雅退出、切号、凭据同步与重启一体化流程，并兼容 `agy accounts sync` 同步提示。
- **P0-3 Prompt Cache 失效诊断**：新增缓存失效（cache bust）检测、上下文压缩（compaction）追踪与单会话根因视图。
- **P0-4 一致性快照备份与迁移**：基于 SQLite `VACUUM INTO` 的零凭据 `.zip` 一致性备份，支持逐文件 SHA-256 校验、差异预览及 `skip` / `keep_copy` / `overwrite`（旧文件入回收站快照）冲突恢复策略。
- **P1-1 自定义资产诊断中心**：集中巡检与诊断 Rules、Skills、Hooks 与 MCP 配置（含冲突、失效路径与风险提示）。
- **P1-2 专注感知智能通知**：新增面向 Agent 任务状态与配额/预算的专注感知智能提醒与免打扰门控。
- **P1-3 个人用量洞察与零 PII 海报导出**：新增个人用量洞察仪表板与无敏感信息（Zero-PII）分享海报导出。
- **P1-4 本地提示词库与变量片段插入**：新增本地 Prompt Library、变量片段选择器及安全的 HUD 对话框插入能力。
- **P2-1 Windows 环境体检向导与常驻 PowerShell Worker**：新增一键环境诊断向导、脱敏诊断报告导出，以及降低子进程开销的常驻 PowerShell Worker。
- **P2-2 内置本地只读 MCP Server**：新增绑定 `127.0.0.1` 的只读 MCP Server，采用 Windows DPAPI 加密 Bearer Token 并配套设置页管理界面。
- **P2-3 项目/工作区/SSH 费用归因与周配额跑道规划**：新增按项目、工作区与 SSH 远端维度的费用归因统计，以及周配额消耗跑道（runway）规划器。

### 安全与缺陷审计修复（33 项：`C-01`..`C-02`、`H-01`..`H-11`、`M-01`..`M-14`、`L-01`..`L-06`）
- **严重（`C-01` ~ `C-02`）**：
  - `C-01`：收紧 `validateRevealPath` 白名单校验，阻断路径越界、脚本执行、UNC 路径与符号链接逃逸。
  - `C-02`：锁定 GitHub 更新源仓库白名单、严格校验安装包文件名防穿越、强校验 HTTPS 域名与重定向、私有目录落盘及签名/SHA-256 强校验。
- **高危（`H-01` ~ `H-11`）**：
  - `H-01` ~ `H-02`：账号 IPC 守卫禁止渲染进程直传任意路径；基于 Windows DPAPI 加密存储，切号事务日志与回滚文件零明文凭据。
  - `H-03` ~ `H-06`：固定 PowerShell 绝对路径、输出超限显式抛出 `OUTPUT_TRUNCATED`、大文件安全读取支持 >3 MB 完整读取、规范化回收站限额并同步阻断重解析点。
  - `H-07` ~ `H-08`：加固主窗口与托盘窗口关闭保护避免二次唤起崩溃；完善 `CacheMaintenance` 系统回收站、fallback 回收站与归档库保护并锁定 `updateRepo`。
  - `H-09` ~ `H-11`：Windows 安装包探针增加 Authenticode 签名与 Google 发布者校验；加固 Windows 凭据管理器 `payloadEncoding`/2560B 超限处理及删除错误上抛；多 `language_server` 场景优选主 UI 实例并杜绝 PID 复用/端口重绑导致的 CSRF 缓存误复用。
- **中危（`M-01` ~ `M-14`）**：
  - `M-01` ~ `M-02`、`M-09` ~ `M-10`、`M-12` ~ `M-13`：完善 Windows 路径脱敏、IPC 发送方/外部 HTTPS URL/导出载荷校验、`ConfigStore` 串行写队列与字段白名单、关于页远端文本统一 `escapeHtml` 防 XSS，以及托盘语言同步/可见刷新、存储恢复绑定与主界面防重入修复。
  - `M-03` ~ `M-05`、`M-11`、`M-14`：收窄 SQLite `BEGIN IMMEDIATE` 写锁窗口并防切号重入；统一 Windows 安全读取 `unsafe_file` 映射与批量导入属主校验优化；进程锁记录 `execPath` 与 `processStartTime` 防 PID 复用误判；皮肤插件校验根目录重解析点且不再静默吞错；存储维护恢复校验父目录属主并优先同卷原子重命名。
  - `M-06` ~ `M-08`：进程过滤严格校验目录边界并改用 `ConvertTo-Json` 解析与命令行脱敏；以原生 `child_process.spawn` 替代 PowerShell `Start-Process` 启动调试端口，终止进程前校验路径与 `StartTime`；SQLite 读取池增加并发上限、资源回收、扫描字节预算截断与只读免全局写锁优化。
- **低危（`L-01` ~ `L-06`）**：
  - `L-01` ~ `L-06`：凭据管理器支持含换行 `targetName` Base64 编码与空凭据安全返回；更新检查缓存按 `repo + currentVersion` 分键并统一资产规则；远程定价同步默认拒绝 loopback HTTP；正确解析带引号的 CSRF Token 并透传探测错误；通知门控防瞬时 0 重置且跟踪器有界裁剪、启动页递增 `replay` 参数；含凭据手动代理 URL 经 DPAPI 加密落盘并自动迁移旧明文，同时扩充个人邮箱域白名单并优先采信 `is_gcp_tos`。

### 兼容性与工程维护
- 修复 `electron/hud.ts` 中 `electron` `clipboard` 的懒加载，保证纯 Node 环境下的 E2E 脚本兼容性。
- 新增 `.gitattributes` 并将仓库文本文件换行符统一规范为 `LF`。

## [v0.2.3] - 2026-12-20
- Antigravity `2.42.0` 与 `Gemini Helium` 适配、本地独立维护解耦、配额消耗速率、每日预算预警、HUD 上下文预警、模块化渲染器页面及 Windows 原生一键打包流水线。

## [v0.2.2] - 2026-12-12
- Antigravity `2.40` 兼容与配额显示修复。

## [v0.1.0] - 2026-11-21
- AntigravityBox 首个公开版本：Windows 桌面伴侣工作台（配额总览、用量统计、多账号切换与会话 HUD）。
