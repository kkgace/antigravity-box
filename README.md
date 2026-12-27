# AntigravityBox

<p align="center">
  <img src="renderer/icon.png" width="76" alt="AntigravityBox icon" />
</p>

<p align="center">
  <strong>Google Antigravity 的 Windows 本地伴侣工作台（v0.4.0）</strong><br />
  配额与跑道监控 · 对话 HUD 与 <code>agy</code> CLI 状态栏 · 多账号平滑切换 · 10 维上下文透视与 0-LLM 智能交接 · 插件治理与安全护栏 · 本地只读 MCP 生态
</p>

<p align="center">
  <a href="https://github.com/kkgace/antigravity-box/releases"><img alt="version" src="https://img.shields.io/badge/version-v0.4.0-1a73e8"></a>
  <a href="#安装与首次启动"><img alt="platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078d4"></a>
  <img alt="electron" src="https://img.shields.io/badge/Electron-37-47848F">
  <img alt="deps" src="https://img.shields.io/badge/runtime%20npm%20deps-0-188038">
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-green"></a>
  <a href="https://github.com/Enzoo404/gravitybox"><img alt="upstream" src="https://img.shields.io/badge/port%20of-gravitybox%20(macOS)-orange"></a>
</p>

---

## 项目定位与设计原则

**AntigravityBox** 是一款面向 [Google Antigravity](https://antigravity.google/) 的 Windows 桌面伴侣工具，旨在以**零侵入、本地优先、安全合规**的方式补齐日常高频工作流中的监控、排障、复盘、治理与双端提效能力。

- **Windows 优先**：深度适配 Windows 10 / 11（x64），原生集成 Windows 凭据管理器（DPAPI）、Win32 前台窗口感知、PEB 进程/代理探测、NTFS Junction 体检、系统回收站快照与常驻单实例 Windows PowerShell 5.1 Worker。
- **零第三方运行期 npm 依赖**：`package.json` 的 `dependencies` 为空，全链路仅基于 Node.js ≥ 22 内置能力（`node:sqlite`、`node:zlib`、`node:crypto`）与 Electron 壳构建，减少供应链攻击面并保持体积精简。
- **本地优先与 Zero-PII 边界**：所有统计、检索、洞察、工作日报与上下文拆解均在本地完成，不嵌入任何遥测；分享海报、诊断报告、交接包、审计日志与 Webhook 均默认执行敏感路径与凭据脱敏。
- **严守非侵入底线**：
  - **不篡改官方安装包**：绝不 patch `app.asar`、不重签名、不修改 Antigravity 安装目录；HUD 与 L2 皮肤仅经 CDP 注入 Isolated World，关闭即还原。
  - **不反代、不劫持流量**：仅通过只读本地 SQLite 账本与官方回环调试端口工作。
  - **不包含 Antigravity UI 汉化**：Google Antigravity 已原生支持中文界面，本项目自 `v0.3.0` 起已彻底移除界面汉化补丁，专注稳定可维护的伴侣能力。

---

## 界面预览

> 以下全部截图均基于 `v0.4.0` 真实渲染界面与 100% 匿名演示数据截取，不含任何真实账号、密钥或本地敏感路径。

### 配额总览与消耗跑道
![配额总览与消耗跑道](docs/screenshots/01-overview-usage.png)

### 会话库全文检索 · 10 维 Context X-Ray 与 0-LLM 智能交接
![会话库与10维上下文透视](docs/screenshots/02-conversations-xray-handoff.png)

### 个人使用洞察 Bento 看板、90 天热力图与工作日报
![个人使用洞察](docs/screenshots/03-insights-work-summary.png)

### 社区插件安全能力 X-Ray、场景预设与跨 IDE 规则同步
![插件治理与场景预设](docs/screenshots/04-plugins-governance.png)

### 安全护栏中心（`PreToolUse` 安全网 + 敏感文件/`.aiexclude` 体检）
![安全护栏中心](docs/screenshots/05-safety-guardrails.png)

### 本地只读 MCP Server、受控省额工具白名单与 `agy` CLI 零依赖状态栏
![本地只读MCP与agy CLI状态栏](docs/screenshots/06-settings-cli-mcp.png)

### 7 维 Windows 环境自检（Doctor）、代理一致性矩阵与调试快捷方式向导
![7维Windows环境诊断](docs/screenshots/07-doctor-diagnostics.png)

---

## 完整功能矩阵（截至 `v0.4.0`）

### 1. 核心监控、皮肤与悬浮 HUD 体验
| 能力 | 说明 |
| --- | --- |
| **实时 5h / 7d 配额与等效估算** | 动态追踪 Gemini 4 / Claude 5.5 / GPT 配额池与独立高阶模型条，支持「官方额度估算」（按当前周期消耗反推满额等效 USD / Token）、24 小时与 7 天配额历史 SVG 曲线、消耗速率徽章与零打扰后台自动刷新 |
| **对话悬浮状态栏（HUD v0.4.0）** | 通过 CDP Isolated World 注入独立运行时（`hud-runtime.js`），不改官方安装。提供 **KV-Cache 5 分钟 TTL 倒计时**（`hot / cooling / expiring / expired`）、**TTFT 慢等待与 429 / 超时 / 鉴权等失败分类胶囊**、精确本地重置时刻、7 天匀速刻度、上下文水位预警，并支持 DOM 选择器自检与平滑降级 |
| **Google 色系皮肤与启动页** | L1 官方主题插件（`agbox-google-theme`，深浅自适应 + 极光壁纸）+ L2 Isolated World CSS 增强层（`skin.js`，关闭即刻还原）+ L3 启动过渡开机页（`splash.html`） |
| **常驻托盘面板** | 配额 / 用量 / 账号三页签快速浏览，内置缓存净节省提示、一键刷新配额、安全重启 HUD 模式与全局隐私模式切换（`Ctrl+Shift+B` 随时呼出） |

### 2. 多账号管理与 `agy` CLI 双端提效
| 能力 | 说明 |
| --- | --- |
| **5 阶段优雅切号与重启** | Windows 凭据管理器（DPAPI）隔离保存多账号，切号过程严格走 **5 阶段优雅 `WM_CLOSE` 流程**（优雅退出 → 等待进程清退 → 事务切号 → 可选同步 `agy` CLI → 重启连接），绝不强杀进程；事务日志零明文凭据，失败自动回滚并保留恢复点 |
| **账号导入导出与智能推荐** | 统一「管理账号…」支持保存当前账号、JSON 导入、扫描导入本机第三方客户端账号（去重预览）与选择性导出；基于 `resetTime` 预估待机账号恢复倒计时，并提供 3 档手动确认的切号推荐 |
| **`agy` CLI 零依赖终端状态栏** | 纯 Node.js 零第三方依赖脚本，**零子进程、零网络请求**，仅读取本地脱敏快照（无邮箱/无凭据），内置 **Minimal / Compact / Powerline / Plain** 4 套主题，支持对 `~/.gemini/antigravity-cli/settings.json` 一键稀疏安装、卸载与撤回备份 |

### 3. 会话检索、10 维上下文透视与异常抢救
| 能力 | 说明 |
| --- | --- |
| **FTS5 只读全文检索与导出** | 基于 `node:sqlite` FTS5 对 `~/.gemini/antigravity/conversations/*.db` 进行纯只读全文索引，支持按模型/时间/子代理筛选、命中片段高亮，支持单条或批量导出 Markdown / JSON（可选思考摘要、折叠工具输出、展开子代理与隐私脱敏） |
| **10 维上下文透视（Context X-Ray）** | 将单会话上下文拆解为 **10 个维度**（系统与规则 / 技能与代理 / MCP 工具定义 / 用户输入 / 助手回复 / 思考推理 / 工具调用参数 / 工具返回输出 / 代码块与附件 / 子代理与其他），标注 **200K 阶梯线 + 85% Compaction 压缩线**双水位标尺，并列出 **Top 8 上下文占用大户（Context Hogs）**与优化建议 |
| **0-LLM 脱敏智能交接（Smart Handoff）** | 无需额外调用模型，按所选轮次范围与字符上限在本地纯算法提炼结构化交接包（任务目标、关键文件、最近结论与待办），自动脱敏后支持一键复制或安全插入对话框（**永不自动提交**） |
| **异常/截断会话只读抢救** | 自动执行 `PRAGMA quick_check` 与 Protobuf 帧头/截断体检；发现损坏或异常会话时以严格只读方式抢救提取完整 Markdown 或交接摘要，**绝不对原始 `.db` 写入任何字节** |

### 4. 用量分析、费用归因与个人复盘
| 能力 | 说明 |
| --- | --- |
| **多维度用量账本与缓存诊断** | 支持「今日 / 7 天 / 30 天 / 全部 / 自定义（含本轮 5h / 本周周期）」，可切换按模型或按思考档（`Minimal`~`Max`/`Thinking`）分析，统计加权 `tok/s`、Prompt Cache 净节省、月度费用预测，并支持防公式注入的 CSV / JSON 导出 |
| **高消耗诊断与 Compaction 追踪** | 自动识别 **Prompt Cache 失效（`cache_bust`）**、高水位对话（`high_watermark`）、高思考档（`extra_high_effort`）与上下文压缩事件，支持下钻逐轮元凶并直达 Context X-Ray / 智能交接 |
| **项目 / 工作区 / SSH 归因与周跑道** | 按本地项目、工作区与 SSH 远端主机归因 Token 与费用，支持 Git worktree 自动合并分组；提供 **每周配额续航预测（Runway Planner）**（`safe / tight / critical`）与分项目预算告警，并可导出 CSV / Markdown 报告 |
| **个人使用洞察看板与 Zero-PII 海报** | 原生 SVG Bento 仪表板（本周 / 本月 / 近 90 天 / 年度），含订阅杠杆倍数、Prompt Cache 节省环图、模型效率矩阵、思考档分布、**90 天编码热力图**、**24 小时活跃柱图**，支持离线 2x Canvas（`1600×1000`）Zero-PII PNG 海报一键复制或保存 |
| **本地零 LLM 工作日报 / 周报** | 纯本地聚合账本与会话活动生成结构化工作日报/周报，支持自定义**逻辑工作日切分点**（`00:00`–`06:00`，默认 `04:00`）、按项目分组与时间线视图、原子化本地备注（`work-summary-notes.json`，纳入备份清单）及可选项目脱敏（`Project #N`）的 Markdown 导出 |

### 5. 规则、插件治理与安全护栏
| 能力 | 说明 |
| --- | --- |
| **Rules / Skills / Agents / Hooks / MCP 静态体检** | 统一扫描全局 `~/.gemini` 与受管工作区配置，计算 **20,000 Token 规则预算占用**，识别路径失效与冲突，提供 MCP 服务与 `disabledTools` 的稀疏启停编辑与一键回滚；严守工作区信任边界，绝不执行任何 Hook 脚本 |
| **社区插件安全能力 X-Ray** | 纯静态审计插件的 `plugin.json` / `hooks.json` / `mcp_config.json` / rules / sidecars / skills，自动分级风险（高 / 中 / 低）并标注能力徽章、20K 规则预算占比、外部 MCP 域名与敏感环境变量名（**仅显变量名，绝不读取变量值**） |
| **插件 + MCP 场景预设一键切换** | 按开发场景（如「日常轻量编码」「全栈排障」「纯审查与文档」）组合保存插件与 MCP 启停状态；切换前展示完整差异预览，稀疏保留未知字段，支持一键撤回上次切换（持久化于 `scene-presets.json`） |
| **NTFS Junction 体检与跨 IDE 规则同步** | 扫描 Windows 下 Skills 目录中的 NTFS Junction / 符号链接风险并提供无损修复指引；支持比对并导入 `CLAUDE.md`、`.cursorrules`、`.cursor/rules/*.mdc`、`AGENTS.md`、`copilot-instructions.md` 至 `.agents/rules/`（自动补齐 Antigravity frontmatter 并可回滚） |
| **安全护栏中心（Safety Guardrails）** | 包含两大能力：① **工作区敏感文件与 `.aiexclude` 盾牌**：按文件名与忽略规则静态扫描 `.env`、私钥与凭据文件（不读文件内容），一键补全 `.aiexclude` 并可回滚；② **本地 `PreToolUse` 安全网 Hook**：默认严格关闭，零依赖脚本 + 异常自动 fail-safe 放行，提供 `Balanced / Strict / Audit Only` 三档策略与本地轮转脱敏拦截审计时间线 |

### 6. 效率工具与本地只读 MCP 生态
| 能力 | 说明 |
| --- | --- |
| **本地 Prompt 片段库** | 支持分类、标签、置顶与 `{{variable}}` / `{{variable:default}}` 实时模板预览；通过全局快捷键 `Ctrl+Shift+P`、托盘或 HUD 唤起浮窗模糊选择器，安全插入 Antigravity 输入框或降级写入剪贴板（**永不自动发送**） |
| **前台感知智能通知与脱敏 Webhook** | 通过 Win32 `GetForegroundWindow` 识别 Antigravity 是否正处于前台专注状态，避免打扰；支持配额重置提醒、每日 USD 预算告警及 Agent 长任务/等待审批/异常提醒；可选开启**默认关闭的脱敏 Webhook**（飞书 / 企业微信 / 钉钉 / Telegram / Bark / 自定义 JSON） |
| **内置本地只读 MCP Server** | 默认严格关闭；开启后仅监听 `127.0.0.1`（默认端口 `17891`），强制 Windows DPAPI 加密保护的随机 Bearer Token 鉴权（同时提供 `dist/core/mcp-stdio.js` 的 `stdio` 入口），默认开放 3 个只读工具：`search_conversations`、`get_conversation_excerpt`、`get_quota_and_usage_summary` |
| **受控省额只读 MCP 工具集（默认关闭）** | 在本地 MCP Server 上可选开启 `batch_search_workspace`、`read_file_slices`、`sieve_log_fts5` 三个省额只读工具：仅在通过系统原生目录选择器添加的白名单工作区内执行（拒绝 UNC、相对路径、磁盘根与符号链接），联动敏感文件盾牌屏蔽 `.env`/密钥，单次响应硬限 `<= 8KB` 自动脱敏截断 |

### 7. 运维、一致性备份与安全基线
| 能力 | 说明 |
| --- | --- |
| **零依赖一致性备份与迁移** | 使用 Node 内置 `node:zlib` ZIP 与 SQLite `VACUUM INTO` 生成事务一致的快照包，附带逐文件 **SHA-256 清单**；默认以 `redacted_template` 脱敏 MCP 密钥，**100% 排除 Google OAuth 凭据与 `state.vscdb`**；恢复前提供差异预览与 `skip / keep_copy / overwrite` 策略，覆盖旧文件时自动生成回收站保护快照 |
| **7 维 Windows 环境自检（Doctor）** | 内置常驻单实例 WinPS 5.1 Worker 降低子进程开销，一键巡检 7 个维度：**安装适配与 Google Authenticode 签名**、**CDP 调试端口**、**HUD DOM 选择器探针**、**4 端代理一致性矩阵**、**进程与端口健康**、**工具链 PATH 静态探测**（`git / node / python / pwsh / wsl`）、**PS Worker 状态**；附带用户态 `Antigravity (Debug).lnk` 快捷方式向导与 Zero-PII 诊断报告复制 |
| **严格双 SHA-256 更新与存储维护** | GitHub Release 更新源锁定自有仓库 `kkgace/antigravity-box`，执行 HTTPS 域名/重定向校验、私有目录落盘、安装包数字签名与双 SHA-256 校验；存储维护页支持对运行缓存与历史日志双桶安全清理，100% 保护对话主库并提供回收站快照一键还原 |

---

## 安装与首次启动

### 系统要求
- **操作系统**：Windows 10 / 11（64 位 `x64`）
- **配套软件**：已安装 [Google Antigravity](https://antigravity.google/)（配额监控、HUD、皮肤增强与多账号切换需要；纯本地会话浏览与用量复盘仅依赖本地会话数据库）
- **从源码构建**：需要 Node.js `>= 22.15.0`

### 方式一：下载安装包（推荐）
1. 前往 [**Releases**](https://github.com/kkgace/antigravity-box/releases) 下载 `AntigravityBox-Setup-0.4.0-x64.exe` 及同名 `.sha256` 文件。
2. （推荐）校验安装包完整性：

```powershell
Get-FileHash .\AntigravityBox-Setup-0.4.0-x64.exe -Algorithm SHA256
# 将输出哈希与 AntigravityBox-Setup-0.4.0-x64.exe.sha256 比对
```

3. 运行安装程序（安装至当前用户目录，支持自定义安装路径，无需管理员权限）。
4. 启动后应用会常驻系统托盘，自动打开主工作台界面。

### 首次启动与调试快捷方式向导（启用 HUD / 皮肤）
Antigravity 默认不开启本地回环调试端口，AntigravityBox **不会修改任何官方安装文件**，而是通过标准命令行参数 `--remote-debugging-port=0` 与 Antigravity 建立本地 CDP 连接：

1. **推荐做法（一次性配置）**：打开左侧 **「环境诊断」**，在 **「用户态调试快捷方式向导」** 中点击生成桌面或开始菜单的 `Antigravity (Debug).lnk`；以后直接通过该快捷方式启动 Antigravity，即可自动启用 HUD 与 L2 皮肤。
2. **快捷做法（当前已在运行 Antigravity）**：在「设置 → Antigravity 增强」或托盘面板中点击 **「以 HUD 模式重启 Antigravity」**（会先温和请求退出，请先保存编辑中的文件）。
3. 连接成功后，左侧边栏底部状态徽章会显示 **「已连接 · HUD」**。

---

## 核心功能使用说明

### 1. 多账号保存与 5 阶段平滑切换
1. 在 Antigravity 中登录你的第一个账号，进入 AntigravityBox **「账号」** 页点击 **「管理账号…」 →「保存当前账号」**（凭据自动写入 Windows 凭据管理器，不落明文）。
2. 如需切换账号，在目标账号卡片点击 **「切换账号」**；如需同步命令行工具，可勾选 **「同时同步 `agy` CLI 凭据」**。
3. 切号会依次执行 5 阶段优雅流程（`WM_CLOSE` 退出 → 等待进程清退 → 事务替换 → 可选同步 CLI → 重启重连）。如遇意外中断，可在页面点击 **「回滚至最近恢复点」** 一键复原。

### 2. 对话 HUD 与 `agy` CLI 零依赖状态栏
- **桌面端 HUD**：在 **「设置 → Antigravity 增强」** 确认开启 **「悬浮状态栏 (HUD)」**；对话期间可实时查看本轮 `tok/s`、累计 Token、KV-Cache 5 分钟 TTL 倒计时、TTFT 慢响应与 429/超时错误提示、重置倒计时与 7 天匀速刻度。如官方界面升级导致 HUD 胶囊显示异常，可前往 **「环境诊断」** 运行 **「HUD DOM 探针」** 定位原因。
- **终端 `agy` CLI 状态栏**：在 **「设置 → agy CLI 零依赖状态栏」** 选择主题（`Minimal` / `Compact` / `Powerline` / `Plain`），预览效果后点击 **「一键安装」**，AntigravityBox 会以稀疏写入方式配置 `~/.gemini/antigravity-cli/settings.json` 并保留备份，随时可一键卸载或撤回。

### 3. 会话全文检索、10 维 Context X-Ray 与 0-LLM 智能交接
1. 打开 **「会话库」**，直接在顶部搜索框输入关键字即可通过本地 FTS5 索引检索历史对话、思考摘要、工具调用与会话 ID。
2. 当某场对话接近上限或费用飙升时，点击该会话行的 **「透视 / 交接」** 按钮展开右侧抽屉：
   - **10 维上下文透视**：对照 **170K 压缩线** 与 **200K 阶梯线** 检查各项占比，并在 **Top 8 上下文占用大户** 中查看是哪一轮工具输出、大文件读取还是静态规则拉高了成本。
   - **0-LLM 智能交接包**：切换至「0-LLM 智能交接包」页签，按需调整轮次范围与字符上限，纯本地生成脱敏交接卡，点击 **「复制交接包」** 或 **「安全插入新对话」**（仅填充输入框，绝不自动提交）。
3. 若列表顶部出现 **「发现异常会话」** 提示，点击即可打开只读健康检查与抢救弹窗，在不修改原 `.db` 的前提下抢救出可读 Markdown 或交接摘要。

### 4. 插件安全治理、场景预设与安全护栏
- **插件治理与场景预设**（**「规则与 MCP → 插件与场景」**）：
  - 在 **「社区插件安全能力 X-Ray」** 中按高/中/低风险筛选已安装插件，核对哪些插件声明了生命周期 Hook、远程 MCP 域名或占用过多 20K 规则预算。
  - 在 **「场景预设一键切换」** 中创建如「日常轻量编码」「全栈排障」预设，按当前任务一键切换启用的插件与 MCP 服务，切换前可预览差异并随时撤回。
  - 在下方面板可执行 **Windows NTFS Junction 技能目录体检** 与 **跨 IDE 规则比对导入**（自动发现 `CLAUDE.md`、`.cursorrules`、`.mdc`、`AGENTS.md` 并预览导入至 `.agents/rules/`）。
- **安全护栏中心**（**「规则与 MCP → 安全护栏」**）：
  - 在 **「工作区敏感文件与 `.aiexclude` 盾牌」** 中选择工作区扫描暴露的 `.env` / 私钥文件，一键补全 `.aiexclude` 规则（支持回滚）。
  - 如需拦截高危终端命令，可按需开启 **「本地 `PreToolUse` 安全网 Hook」**（默认关闭），在 `Balanced / Strict / Audit Only` 间选择档位，并通过下方脱敏审计时间线复查拦截记录。

### 5. 工作日报、个人使用洞察与费用归因
- **工作日报 / 周报**（**「洞察 → 工作日报」**）：选择「日报」或「周报」与逻辑工作日切分点（如熬夜编码可设为 `04:00`），按项目或时间线自动汇总当天会话与产出，可为任意项目补充本地备注，并一键导出 Zero-PII Markdown（支持用 `Project #N` 匿名化项目名）。
- **个人使用洞察**（**「洞察 → 使用洞察」**）：切换「本周 / 本月 / 近 90 天 / 年度」，设置订阅档位估算杠杆倍数，点击 **「复制 / 保存 Zero-PII 海报」** 即可离线生成 `1600×1000` 分享图。
- **项目归因与周配额跑道**（**「用量 → 按项目 / 环境」**）：查看各本地工作区与 SSH 远端主机的费用拆分（可勾选合并 Git worktree）、设置单项目周配额预警阈值，并在每周配额续航卡片评估当前消耗节奏。

### 6. 本地只读 MCP Server 与受控省额工具集
1. 打开 **「设置 → 本地只读 MCP 服务」**，手动开启开关（默认严格关闭）。
2. 服务仅绑定 `http://127.0.0.1:17891/mcp` 并自动生成经 DPAPI 加密保护的随机 Bearer Token，点击 **「一键写入全局 `mcp_config.json`」** 或 **「复制配置片段」** 即可让本地客户端接入 3 个基础只读记忆与配额工具（也支持通过 `dist/core/mcp-stdio.js` 以 `stdio` 方式接入）。
3. 如希望让 Agent 省额检索大型代码库与构建日志，再额外开启 **「省额只读 MCP 工具集」** 并通过 **「添加白名单目录…」**（系统原生目录选择器）授权指定工作区；未添加白名单或触及 `.env`/密钥文件时工具会自动拒绝执行，所有输出硬限 `<= 8KB` 并自动脱敏。

### 7. 一致性备份迁移与 7 维环境自检（Doctor）
- **备份与迁移**（**「存储」**）：勾选需要备份的范围（会话时间段、全局配置、工作台状态含 `scene-presets.json` 与 `work-summary-notes.json`），一键生成带 SHA-256 清单的 `.zip` 快照（默认脱敏 MCP 密钥且不含 Google 登录凭据）。在新机器导入时可预览差异并按需选择 `跳过 / 保留副本 / 覆盖（原文件入回收站快照）`。
- **7 维环境自检**（**「环境诊断」**）：遇到代理异常、HUD 未挂载或环境变更时，点击 **「重新体检」** 查看 7 项诊断结果与 4 端代理一致性矩阵，必要时复制 **Zero-PII 诊断报告** 用于排查或提 Issue。

### 全局快捷键速查
| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+Shift+B` | 呼出 / 收起常驻托盘快捷面板 |
| `Ctrl+Shift+P` | 呼出本地 Prompt 片段模糊选择器 |
| `Ctrl+Shift+M` | 切换全局隐私脱敏模式（隐藏邮箱与敏感标识） |
| `Ctrl+,` | 打开主控制台设置页（窗口聚焦时） |
| `Ctrl+Q` | 退出 AntigravityBox |

---

## 安全与隐私说明

AntigravityBox 在架构层面强制贯彻最小权限与 Zero-PII 原则：

1. **本地只读策略**：对 `~/.gemini/antigravity/conversations/*.db` 始终以只读模式打开（含 FTS5 索引与异常会话抢救），绝不修改或锁死官方会话数据库；对配置文件（`mcp_config.json`、`hooks.json`、`settings.json`）的变更均采用稀疏读写并在写入前自动生成可撤回快照。
2. **DPAPI 凭据保护**：多账号登录档案、含凭据的手动代理 URL 与本地 MCP Server 的 Bearer Token 均通过 Windows DPAPI / 凭据管理器加密保护；渲染进程处于沙箱且开启 `contextIsolation`，永远只接收脱敏投影，禁止渲染进程直传任意磁盘路径。
3. **默认关闭清单**：以下增强能力在全新安装后均**严格默认关闭**，仅在你明确开启并确认后生效：
   - 本地只读 MCP Server（`127.0.0.1`）
   - 省额只读 MCP 工具集（且必须经系统目录选择器显式添加白名单工作区）
   - 本地 `PreToolUse` 安全网 Hook
   - 外部 Webhook 通知推送
   - 远端定价表同步
4. **脱敏与备份边界**：
   - 一致性备份包 100% 排除 Google OAuth 凭据与 `state.vscdb`，MCP 环境变量默认以 `redacted_template` 导出。
   - 洞察分享海报、Zero-PII 诊断报告、工作日报匿名导出、0-LLM 交接包与安全网审计日志均内置密钥、Token、邮箱与本地路径脱敏规则。
   - 除你主动触发的配额刷新（Google）、远端定价同步或版本检查（GitHub `kkgace/antigravity-box`）外，应用无任何后台外联或遥测。

---

## 常见问题（FAQ）

<details>
<summary><strong>1. 为什么启动后左下角没有显示「已连接 · HUD」？</strong></summary>

Antigravity 默认不带 `--remote-debugging-port=0` 参数启动。请前往 **「环境诊断」** 使用向导生成 `Antigravity (Debug).lnk` 快捷方式启动 Antigravity，或在设置页点击 **「以 HUD 模式重启 Antigravity」**。若检测到旧版第三方修改补丁，AntigravityBox 会主动停用注入并在诊断页给出提示。
</details>

<details>
<summary><strong>2. 会不会修改我的 Antigravity 安装目录或导致账号异常？</strong></summary>

不会。AntigravityBox 不修改 `app.asar`、不注入代理证书、不篡改官方二进制；所有退出重启均使用温和的 `WM_CLOSE`，不强杀进程。配额监控与切号均复用本机已登录会话与官方本地状态机制。
</details>

<details>
<summary><strong>3. 为什么不提供 Antigravity 界面汉化？</strong></summary>

Google Antigravity 官方已原生提供中文界面，第三方 UI 汉化补丁会随版本迭代高频失效并增加侵入风险。AntigravityBox 的控制台与 HUD 本身支持完整的简体中文与英文切换，但绝不打补丁修改 Antigravity 自身界面资源。
</details>

<details>
<summary><strong>4. 为什么默认开启不了省额只读 MCP 工具？</strong></summary>

出于最小权限考虑，省额只读 MCP 工具集默认关闭，且即便开启也必须先在 **「设置 → 本地只读 MCP 服务 → 受控工作区白名单」** 中通过系统原生目录选择器添加目标目录，否则工具会拒绝执行；同时内置屏蔽 `.env`、私钥与符号链接越界路径。
</details>

<details>
<summary><strong>5. 备份包能直接迁移到另一台 Windows 电脑吗？需要重新登录吗？</strong></summary>

可以迁移历史会话、全局配置与工作台状态（含 `scene-presets.json` 与 `work-summary-notes.json`）。但为避免凭据泄露风险，备份包刻意不包含任何 Google OAuth 凭据与 Windows 凭据管理器条目，迁移到新电脑后请在新机上正常登录 Antigravity 并重新保存账号。
</details>

<details>
<summary><strong>6. 代理配置后为什么 Antigravity 还是没走代理？</strong></summary>

已在运行中的 Antigravity 进程不会自动读取新环境变量。请前往 **「环境诊断」** 查看 **4 端代理一致性矩阵**（支持实时 PEB 进程环境检查），确认差异后点击「以 HUD 模式重启 Antigravity」让新代理变量生效。
</details>

---

## 本地开发、构建与测试

要求 **Node.js ≥ 22.15.0**（Windows 10 / 11 x64）：

```powershell
# 安装开发依赖（网络受限可附加 --registry=https://registry.npmmirror.com）
npm install

# 编译 TypeScript、打包 HUD/皮肤运行时 (hud-runtime.js / skin.js) 与应用图标
npm run build

# 校验构建产物、运行时完整性与配置清单
npm run verify

# 静态检查渲染层脚本与语法
node tools/check-renderer.mjs

# 运行全量单元测试
npm test

# 启动本地开发版
npm start

# 校验 / 同步定价目录（修改 assets/model-catalog.json 后运行）
npm run check:pricing
npm run sync:pricing

# 构建 Windows NSIS 安装包及 .sha256 文件至 release/
npm run package:win
```

> 若打包时访问 GitHub / Electron 源受限，可预先设置环境变量：
> `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 与
> `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`。

### 架构与本地数据位置

```text
Electron 壳（主进程 + 沙箱渲染层，contextIsolation 开启）
  ├── electron/   主进程服务、IPC 域注册表、HUD 服务、通知/更新与启动过渡页
  ├── core/       零依赖 TypeScript 核心（配额、用量账本、FTS5、Context X-Ray、插件/安全护栏、本地 MCP、备份）
  ├── windows/    原生 Win32 适配层（常驻 PS Worker、PEB/代理探测、DPAPI/凭据管理器、回收站与快捷键向导）
  ├── runtime/    Isolated World CDP 注入脚本（hud-runtime.js / skin.js）
  ├── renderer/   模块化控制台界面与 WAI-ARIA 子标签框架
  └── assets/     模型目录、定价基准、中英语言包与 L1 Google 主题插件模板
```

- **应用状态与账本**：`%APPDATA%\AntigravityBox\`
- **本地缓存**：`%LOCALAPPDATA%\AntigravityBox\`
- **Antigravity 会话库**（仅只读访问）：`~/.gemini/antigravity/conversations/*.db`

---

## 变更记录与许可证

- 完整版本演进与安全审计记录请参阅 [**CHANGELOG.md**](CHANGELOG.md)。
- 欢迎通过 Issue / PR 参与改进：反馈问题时建议附上 **「环境诊断」** 页复制的 Zero-PII 诊断报告与复现步骤；提交 PR 前请确认 `npm run build`、`npm run verify`、`node tools/check-renderer.mjs` 与 `npm test` 全部通过。
- 本项目基于 [**MIT License**](LICENSE) 开源；核心架构移植自 [Enzoo404/gravitybox](https://github.com/Enzoo404/gravitybox)（macOS，MIT），上游归属与第三方声明详见 [**THIRD_PARTY_NOTICES.md**](THIRD_PARTY_NOTICES.md)。

---

*AntigravityBox is an independent local companion tool and is not affiliated with Google or the Antigravity team. Antigravity is a trademark of Google LLC.*
