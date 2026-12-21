# AntigravityBox

<p align="center">
  <img src="renderer/icon.png" width="72" alt="AntigravityBox icon" />
</p>

**A Windows desktop companion for [Google Antigravity](https://antigravity.google/) — quota overview, usage analytics, multi-account switching, UI translation & HUD, all in one local app.**

**Antigravity 的 Windows 桌面工作台**:配额总览、用量统计、多账号管理、界面汉化与对话 HUD,一站式本地伴侣应用。

<p align="center">
  <a href="#-安装-install"><img alt="platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11-blue"></a>
  <img alt="electron" src="https://img.shields.io/badge/Electron-37-47848F?logo=electron&logoColor=white">
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-green"></a>
  <a href="https://github.com/Enzoo404/gravitybox"><img alt="upstream" src="https://img.shields.io/badge/port%20of-gravitybox%20(macOS)-orange"></a>
</p>

---

## 📸 界面预览 · Screenshots

| 总览 · Overview | 用量 · Usage |
| --- | --- |
| ![总览](docs/screenshots/overview.png) | ![用量](docs/screenshots/usage.png) |

| 会话库 · Conversations | 账号 · Accounts | 设置 · Settings |
| --- | --- | --- |
| ![会话库](docs/screenshots/conversations.png) | ![账号](docs/screenshots/accounts.png) | ![设置](docs/screenshots/settings.png) |

## ✨ 功能 · Features

| 功能 | 说明 |
| --- | --- |
| **配额总览与等效估算** | Gemini / Claude / GPT 动态配额池与独立高阶模型条（支持 Antigravity `2.42.0`、`Gemini Helium`、`Gemini 4 Argon/Carbon/Neon/Hydrogen`、`Claude 5.5` 等）、**官方额度估算**（基于剩余配额百分比 ÷ 本轮账本消费反推满额等效 USD / Token）、**配额历史曲线**(24 小时/7 天)、零打扰后台自动刷新策略 |
| **按模型 / 思考档用量** | **今日 / 7 天 / 30 天 / 全部 / 自定义 ▾**（内置当前账号`本轮 5 小时`、`本轮一周`周期与`本周/本月/今年`预设及起止日期）、**按模型 \| 按思考档**切换（`Minimal`~`Max`/`Thinking`）、全账本加权 **`tok/s` 吐字速度**、输入/输出/缓存读写分解条 |
| **账单与导出** | **费用环图**、平均单次 Token、月费用预测、请求明细弹窗（含单次 `tok/s`）、汇总/逐条 **JSON 与 CSV** 导出（遵守全局隐私脱敏且防公式注入） |
| **会话库** | 本地会话数据库**只读浏览**(文件/大小/请求数/Token/最近活动),按 ID 搜索,逐请求明细与 **Markdown 导出**;指标脱敏,不含对话内容 |
| **对话状态栏 (HUD)** | 独立运行时 (`hud-runtime.js`) 与翻译解耦;三胶囊展示轮次/耗时/加权 `tok/s`、累计 Token/缓存命中、上下文水位;悬停展开明细卡片 |
| **界面汉化与远程词典** | 经 CDP 向 Isolated World 注入翻译引擎(`engine.js`),**零修改官方安装**;支持**独立汉化开关**、**零词典冷启动**、**官方中文 (`native_upstream`) 自动避让**、**词典远程纯数据订阅**(默认关)与**个人词典编辑器** |
| **常驻托盘面板** | 配额/用量/账号三页签 + 趋势柱状图 + **隐私模式切换** + 独立页面汉化/HUD 开关;**`Ctrl+Shift+B`** 全局呼出 |
| **多账号与备份流** | Windows 凭据管理器隔离存储;统一「管理账号…」支持保存当前账号、JSON 导入、**扫描导入本机第三方客户端账号**（预览去重）、**选择性导出指定账号**;待机「预计已重置」标记与 3 档智能切换推荐;兼容 `agy accounts sync` 提示 |
| **代理与进程探测** | HTTP/HTTPS 网络代理配置（关闭/系统/手动 URL）+ **Windows PEB 后代进程与代理实况检测**（不重连即可对比运行进程与配置差异）,用于软件更新、定价拉取及安全重启传递代理 |
| **存储维护** | 运行缓存(`Cache`/`GPUCache`/`GPUPersistentCache`/`AgentBrowserCache` 等)与历史日志双桶聚合清理,主对话/归档树/运行树 100% 保护,回收站快照一键恢复 |
| **隐私、系统与更新** | **全局隐私脱敏开关 (`Ctrl+Shift+M`)**、显示语言/主题、系统通知、**随本软件自动启动 Antigravity**、跟随退出、GitHub Releases **双语更新摘要解析**与 SHA-256 校验安装 |

## 📥 安装 · Install

从 [**Releases**](https://github.com/kkgace/antigravity-box/releases) 下载 `AntigravityBox-Setup-x.y.z-x64.exe`(无需安装 Node/Electron,内置运行时):

1. 下载安装包与同名 `.sha256` 校验文件
2. (推荐)校验完整性:

   ```powershell
   Get-FileHash .\AntigravityBox-Setup-0.2.0-x64.exe -Algorithm SHA256   # 与 .sha256 文件内容比对
   ```

3. 运行安装(支持自定义安装目录,写入用户目录,无需管理员权限)
4. 首次启动后应用驻留系统托盘;打开主界面即可开始使用

**系统要求**:Windows 10 / 11(x64)、已安装 Google Antigravity(配额/汉化功能需要;纯用量浏览只依赖本地会话数据库)。

### 从源码构建 · Build from source

要求 Node.js ≥ 22.15:

```powershell
npm install          # 网络受限可加 --registry=https://registry.npmmirror.com
npm run build        # tsc + 资源 staging + 双运行时 (engine.js / hud-runtime.js) + ICO
npm run verify       # 校验打包产物与双运行时签名完整性
npm test             # 全量单元测试
npm start            # 启动开发版
npm run package:win  # 打包 NSIS 安装包到 release/
```

> 打包前如网络受限,设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 与
> `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`。

## 🚀 快速上手

1. **配额/用量**:打开主界面即可;多账号请先在「账号」页点「保存当前账号」
2. **HUD / 汉化**:
   - 「设置」→「Antigravity 界面汉化」保持开启
   - Antigravity 默认不带调试端口,点击**「以 HUD 模式重启 Antigravity」**(先保存未保存的工作;仅命令行参数,安装本身零修改)
   - 重启后状态条变为「已注入」;检测到第三方汉化补丁时会自动停用注入并明确提示
3. **个人词典**:「设置」→「个人词典」录入英文原文与译文,保存即生效(必要时点「重新注入」)

## 🔒 隐私与安全 · Privacy & Security

- **零修改**:不 patch `app.asar`、不重签名、不向 Antigravity 注入代码;注入内容限定 Isolated World
- **最小权限**:回环 WebSocket + CDP;退出/重启 Antigravity 一律温和请求(CloseMainWindow),**绝不强杀**;切换失败自动回滚
- **凭据不外泄**:token 只在主进程使用,渲染层仅接收脱敏投影(邮箱/百分比);日志与错误信息统一脱敏
- **数据不出本机**:所有统计在本地计算;不嵌入任何遥测;唯一的外部请求是**你主动触发**的配额刷新(发给 Google)与检查更新(发给 GitHub API)
- 本项目与 Google / Antigravity 官方无任何从属关系,仅为本地伴侣工具

## 🧱 架构

```
Electron 壳(主进程 + 沙箱渲染层,contextIsolation 开启)
  ├── electron/   Backend 服务 + IPC 路由 + HUD 服务 + 通知/双语更新
  ├── core/       独立维护的 TypeScript 核心（含 2.41+ chrome.i18n 官中叠层、Gemini Helium 及未来模型通用匹配）
  ├── windows/    原生 Win32 适配层(C# P/Invoke PEB/后代进程探测、凭据管理器、生命周期与回收站)
  ├── runtime/    CDP 注入脚本(构建为隔离双运行时 engine.js + hud-runtime.js，含 2.42 汉化防闪烁)
  └── dict/       界面翻译词典(适配至 Antigravity 2.42.0，分层: 内置 → 自有仓库远端热更新 → 增量 → 个人覆盖)
```

上游对应关系:Swift/AppKit 壳 → Electron;UDS → Electron IPC;Rust/Swift Win32 helper → C# P/Invoke + PowerShell Bridge;`ps`/`lsof` → Toolhelp32/NtQueryInformationProcess/Get-NetTCPConnection;Keychain → Windows 凭据管理器;sqlite3 CLI → `node:sqlite`。

## 🗂 数据位置

- 应用状态:`%APPDATA%\AntigravityBox\`(账号档案、用量账本、配额历史、运行时偏好、个人词典)
- 缓存:`%LOCALAPPDATA%\AntigravityBox\`
- 会话数据库:`~/.gemini/antigravity/conversations/*.db`(只读扫描,永不写入)

## 🛠️ 本地独立维护（无需依赖上游同步）

所有运行期远端源（词典订阅、定价基准、版本更新检查）均统一配置在 `core/repo-config.ts`，指向自有仓库 `kkgace/antigravity-box`。后续 Antigravity 发布新版本时，可直接在本地完成适配：

1. **一键巡检与新版适配**：运行 `npm run adapt:version -- --check` 检查本机 Antigravity 版本是否已登记；新版发布后，以 HUD 调试模式启动新版 Antigravity 并执行 `npm run adapt:version`（或离线传 `-- --version <ver> --bundle <main.js>`），自动完成界面串提取、`core/bundle.ts` 指纹登记、`assets/ui-extraction-manifest.json` 更新、覆盖率报告及待译清单 `reports/pending-<ver>.json` 导出。
2. **合并汉化与校验覆盖率**：在 `reports/pending-<ver>.json` 填写译文后，运行 `npm run merge:l10n -- --version <ver> --input reports/pending-<ver>.json --out dict/base.json` 校验并合并，必要时用 `npm run coverage:ui` 复核。
3. **更新模型目录与定价**：编辑 `assets/model-catalog.json` 后运行 `npm run sync:pricing` 自动生成 `assets/pricing-feed.json`（构建前可用 `npm run check:pricing` 校验一致性）。
4. **验证与自动发版**：本地运行 `npm run package:win` 会自动执行全量验收、复用本地 Electron 构建 NSIS 安装包并生成 `.sha256` 校验文件；推送 `v*` 标签至 GitHub 后，`.github/workflows/release.yml` 也会自动在 Windows Runner 上构建并发布 GitHub Release。

## 🤝 参与贡献

Issue 与 PR 均欢迎:报 bug 请附上「关于」页的 Antigravity 版本与复现步骤;功能建议请先检索已有 issue。
开发前建议阅读上方架构说明;提交前请跑 `npm test` 与 `npm run verify`。

## 📄 许可证

[MIT](LICENSE)。本项目是 [Enzoo404/gravitybox](https://github.com/Enzoo404/gravitybox)(macOS,MIT)的 Windows 移植,
核心 TypeScript 代码来自上游,归属与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

*AntigravityBox is not affiliated with Google or the Antigravity team. Antigravity is a trademark of Google LLC.*
