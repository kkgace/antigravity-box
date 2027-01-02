# Changelog

All notable changes to **AntigravityBox** are documented in this file.

## [Unreleased]

### 架构精简与模块化重构(M5)
- **六个巨石文件拆分为门面 + 子模块结构**：参照上游 gravitybox 当前的 mixin 拆分模式（class + 同名 interface 声明合并 + `Object.assign(prototype, ...)`），将 `quota.ts`、`proxy.ts`、`ipc-projections.ts`、`account-switch.ts`、`usage.ts`、`accounts.ts` 按职责逐字节迁移拆分，六个门面文件均降至 900 行以下，新增 `core/{quota,proxy,ipc-projections,account-switch,usage,accounts}/` 共 37 个子模块文件；外部导入路径（`./quota.js` 等）保持不变，不影响任何对外行为。
- **死代码清理**：静态引用扫描 `core/`、`electron/`、`windows/`、`renderer/`、`runtime/` 全部源文件及测试引用后，确认并删除 5 个零引用文件（共 623 行）：`core/account-state.ts`、`core/background-schedulers.ts`、`core/ipc-idempotency.ts`、`core/ipc/pb-activity.ts`、`core/semver.ts`。
- **静态验证**：`npx tsc --noEmit -p tsconfig.json` 全项目 0 错误；`quota.ts`/`proxy.ts`（无 Windows 平台层依赖）另行完成运行时动态导入验证，57 个导出符号全部存在。
- **第三方署名核对**：核对带 `Ported from Enzoo404/gravitybox` 文件头署名的文件清单，确认实际为 6 个文件（`core/platform/{fs,index,ipc,paths,win32-helper}.ts`、`core/quota-equivalence.ts`），均未受本次拆分影响；项目级 MIT 署名义务由根目录 `LICENSE` + `THIRD_PARTY_NOTICES.md` + README 致谢共同覆盖。
- **待办（阻塞发布）**：真实 Windows 环境下的 `npm run build && npm test && npm run verify` 回归验证尚未执行（本沙盒因 Windows 平台层依赖与只读挂载限制无法完成），详见 PLAN.md M5.1。

## [0.4.2] - 2026-12-28

### 发布流水线修复
- **修复 CI 环境下 `electron-builder` 隐式发布报错**：在 `tools/package-win.mjs` 中新增 `buildElectronBuilderArgs()` 并显式传递 `--publish never`，避免在 GitHub Actions（`CI=true`）下因检测到 `package.json` 的 `repository` 字段而触发隐式发布并在缺少 `GH_TOKEN` 时中止打包（由 `release.yml` 的 `softprops/action-gh-release@v3` 统一负责发布）。
- **回归测试加固**：在 `test/windows-maintenance-tooling.test.mjs` 补充单测校验 `buildElectronBuilderArgs()` 明确传递 `--publish never` 与本地 `electronDist` 复用参数。

## [0.4.1] - 2026-12-28

### 修复与兼容性增强
- **Windows 8.3 短路径规范化修复与回归测试**：在 `windows/paths.ts` 新增 `resolveCanonicalPath`（含缺失叶节点祖先回退）与 `pathsEqualCanonical`，修复当 `%TEMP%` / 用户目录含 Windows 8.3 短文件名（如 `C:\Users\RUNNER~1\...`）时与 `fs.realpath` 长路径混用导致的会话重解析点校验误报越界（`ipc-handoff-guards`、`ipc-work-summary-domain`、`session-rescue`）及 5 处配置/安装器回滚拒绝（`agy-statusline-installer`、`customizations`、`scene-presets`、`hooks-installer`、`rules-cross-sync`）；补充 8.3 短路径回归测试，并加固 `test/p2-1-doctor-ps-worker.test.mjs`（`realpathSync.native`）与 `test/hud-takeover.test.mjs`（Windows 临时目录清理重试）。

### CI / 发布流水线升级
- **GitHub Actions 升级至原生 Node 24 主版本**：将 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 全面升级至 `actions/checkout@v7`、`actions/setup-node@v7`、`actions/upload-artifact@v7` 与 `softprops/action-gh-release@v3`，彻底消除 Node 20 运行时弃用告警。

### 文档更新
- **新版 `README.md` 全景指南与 Zero-PII 截图**：重写面向 v0.4.x 的完整功能矩阵与配置说明，并更新 7 张基于真实渲染界面与匿名演示数据的 Zero-PII 截图。

## [0.4.0] - 2026-12-27

### 架构底座（Wave 0）
- **IPC 功能域注册表（`electron/ipc-domain-registry.ts`）**：引入模块化 IPC 域注册、重复通道冲突检测与统一脱敏分发器，将新增生态功能解耦为独立功能域。
- **渲染层通用子标签框架（`renderer/subtabs.js`）**：提供 WAI-ARIA 键盘无障碍子标签组件与延迟渲染能力；保持原有主导航精简，所有 v0.4.0 新能力均收敛至现有页面子标签、抽屉与设置卡片。

### 7 大生态新能力（Wave 1 + Wave 2）
- **P0-1 上下文 10 维透视（Context X-Ray）与零 LLM 脱敏智能交接（Smart Handoff）**：在会话库提供上下文构成 10 维拆解、系统提示/规则/MCP 静态开销估算，以及纯本地零 LLM 脱敏交接卡（支持一键复制或安全插入对话）。
- **P0-2 对话 HUD v0.4.0 遥测升级与 DOM 探针自检**：HUD 新增 KV-Cache TTL 倒计时、TTFT/失败率遥测、配额重置倒计时、7 天消耗节奏提示，并在环境体检中心接入 DOM 选择器探针自检。
- **P0-3 `agy` CLI 零依赖终端状态栏**：新增纯 Node 零依赖 CLI 状态栏脚本、脱敏快照写入器与一键稀疏安装/卸载/撤回能力，支持 Minimal / Compact / Powerline / Plain 主题。
- **P1-1 安全护栏中心（Secret Shield + PreToolUse 安全网 Hook）**：新增工作区 `.aiexclude` 敏感文件扫描与一键补全/回滚、默认关闭的零依赖 PreToolUse 高危命令拦截 Hook（strict / balanced / audit 档位与脱敏审计日志），挂载至「规则与 MCP → 安全护栏」。
- **P1-2 社区插件治理中心、场景预设与跨 IDE 规则同步**：新增插件权限与 NTFS Junction/符号链接 Skill 审计、可撤回场景预设（一键切换启用的插件与 MCP 服务）及跨 IDE 规则预览/确认导入/回滚，挂载至「规则与 MCP → 插件与场景」。
- **P1-3 本地零 LLM 工作日报/周报与异常会话只读抢救**：新增基于本地用量账本与会话库聚合的工作日报/周报时间线与本地备注（挂载至「洞察 → 工作日报」），并在会话库新增异常会话健康检查与只读 SQLite 抢救提取弹窗（不写原库）。
- **P2-1 省额只读 MCP 工具集（Context-Saver Read-Only Tools）**：在内置本地只读 MCP Server 与 stdio 入口薄接入 `batch_search_workspace`、`read_file_slices`、`sieve_log_fts5` 三个纯只读工具；默认严格关闭（`localMcpContextSaverEnabled: false`），开启后仅在系统目录选择器添加的白名单工作区内生效，联动 `secret-shield` 敏感路径屏蔽并强制 `<=8KB` 脱敏截断。

### 备份清单与安全基线
- **备份/恢复清单同步**：将非敏感本地状态文件 `scene-presets.json` 与 `work-summary-notes.json` 纳入一致性快照备份清单，继续 100% 排除任何登录凭据、密钥与 OAuth 令牌。
- **硬安全边界**：全链路禁止渲染进程直传磁盘路径；工作区白名单严格走原生目录选择弹窗（拒绝 UNC、相对路径、磁盘根与符号链接/重解析点）；所有 Hook、插件配置与全局配置写入前均自动生成可撤回快照。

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
