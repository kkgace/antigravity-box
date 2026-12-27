import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertTrustedSender,
  isTrustedRendererUrl,
  redactWindowsPaths,
  sanitizeExportPayload,
  validateExternalHttpsUrl,
} from '../dist/electron/security.js';
import {
  ConfigStore,
  getConfigStore,
  sanitizeConfigJsonPatch,
  sanitizeRuntimePreferencesPatch,
} from '../dist/electron/config-store.js';
import { Backend, sanitizeErrorMessage } from '../dist/electron/backend.js';
import {
  buildUpdateCheckCacheKey,
  checkForUpdateCore,
  isSafeInstallerAssetName,
  resetUpdateStateForTest,
  SAFE_INSTALLER_ASSET_RE,
} from '../dist/electron/update-core.js';
import {
  checkLatestGitHubRelease,
  expectedWindowsInstallerAssetName,
  isSafeWindowsInstallerAssetName,
  WINDOWS_INSTALLER_ASSET_RE,
} from '../dist/core/release-update-checker.js';
import {
  checkDailyBudgetNotification,
  checkQuotaResetNotification,
  getNotificationTrackerSizesForTests,
  resetQuotaResetTrackerForTests,
} from '../dist/electron/notifications.js';
import {
  getRuntimeProxyConfig,
  loadProxyConfigFromStateDir,
  loadProxyConfigFromStateDirAsync,
  protectProxyManualUrlForStorage,
  proxyUrlHasCredentials,
  setRuntimeProxyConfig,
  unprotectProxyManualUrlFromStorage,
} from '../dist/core/proxy.js';
import { DPAPI_ENVELOPE_PREFIX, isDpapiEnvelope } from '../dist/windows/dpapi.js';
import { describeUpdateStatus, renderAboutPage } from '../renderer/pages/about.js';

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const bytes = Buffer.isBuffer(body)
    ? body
    : typeof body === 'string'
      ? Buffer.from(body, 'utf8')
      : Buffer.from(JSON.stringify(body), 'utf8');
  return new Response(bytes, { status, headers });
}

// ============================================================================
// M-01: Windows 路径脱敏正则修复（C:\Users\alice\... 不再因字母 s 截断）
// ============================================================================
test('M-01: redactWindowsPaths 与 sanitizeErrorMessage 完整脱敏含字母 s 的 Windows 路径', async () => {
  const raw = `Failed to read C:\\Users\\alice\\AppData\\Roaming\\AntigravityBox\\secret.json for 'D:\\users\\bob\\state.vscdb'`;
  const redacted = redactWindowsPaths(raw, '[路径]');
  assert.equal(redacted.includes('alice'), false);
  assert.equal(redacted.includes('bob'), false);
  assert.equal(redacted.includes('Users'), false);
  assert.equal(redacted, `Failed to read [路径] for '[路径]'`);

  const errMsg = sanitizeErrorMessage(new Error('ENOENT: C:\\Users\\alice\\AppData\\Local\\AntigravityBox\\accounts.json'));
  assert.equal(errMsg.includes('alice'), false);
  assert.equal(errMsg.includes('Users'), false);
  assert.equal(errMsg.includes('AppData'), false);

  const [routerSrc, backendSrc] = await Promise.all([
    readFile(new URL('../electron/ipc-router.ts', import.meta.url), 'utf8'),
    readFile(new URL('../electron/backend.ts', import.meta.url), 'utf8'),
  ]);
  assert.equal(routerSrc.includes(`[^\\\\s'"]`), false);
  assert.equal(backendSrc.includes(`[^\\\\s'"]`), false);
});

// ============================================================================
// M-02: Electron 导航拦截、IPC 来源帧校验、openExternal/exportJson 加固与优雅退出
// ============================================================================
test('M-02: assertTrustedSender / validateExternalHttpsUrl / sanitizeExportPayload 严格校验', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-m02-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const rendererRoot = join(sandbox, 'renderer');
  await mkdir(rendererRoot, { recursive: true });
  const splashFile = join(rendererRoot, 'splash.html');
  await writeFile(splashFile, '<html></html>', 'utf8');

  // 带 query 与 hash 的本地 splash 页面受信任
  const splashUrl = `${pathToFileURL(splashFile).href}?replay=3#dark-zh`;
  assert.equal(isTrustedRendererUrl(splashUrl, rendererRoot), true);
  assert.doesNotThrow(() => assertTrustedSender({ senderFrame: { url: splashUrl } }, rendererRoot));

  // 非受信任来源帧全部拒绝
  assert.throws(() => assertTrustedSender({ senderFrame: { url: 'https://evil.example/index.html' } }, rendererRoot));
  assert.throws(() => assertTrustedSender({ senderFrame: { url: 'file:///C:/Windows/win.ini' } }, rendererRoot));
  assert.throws(() => assertTrustedSender({ senderFrame: null }, rendererRoot));
  assert.throws(() => assertTrustedSender(undefined, rendererRoot));

  // agbox:openExternal 严格 new URL() 校验 https: 且无凭据
  assert.equal(validateExternalHttpsUrl('https://github.com/kkgace/antigravity-box'), 'https://github.com/kkgace/antigravity-box');
  assert.equal(validateExternalHttpsUrl('http://github.com/kkgace/antigravity-box'), null);
  assert.equal(validateExternalHttpsUrl('https://user:pass@github.com/kkgace/antigravity-box'), null);
  assert.equal(validateExternalHttpsUrl('https://user@github.com/kkgace/antigravity-box'), null);
  assert.equal(validateExternalHttpsUrl('javascript:alert(1)'), null);
  assert.equal(validateExternalHttpsUrl('file:///C:/Windows/System32/cmd.exe'), null);
  assert.equal(validateExternalHttpsUrl('https://'), null);
  assert.equal(validateExternalHttpsUrl('https://example.com/\r\ninjected'), null);

  // agbox:exportJson 对 defaultName 做 basename() 并限制体积上限
  const trav1 = sanitizeExportPayload('..\\..\\Windows\\Temp\\report.json', '{"ok":true}');
  assert.equal(trav1.ok, true);
  if (trav1.ok) assert.equal(trav1.fileName, 'report.json');

  const trav2 = sanitizeExportPayload('/etc/passwd', '{}');
  assert.equal(trav2.ok, true);
  if (trav2.ok) assert.equal(trav2.fileName, 'passwd');

  const trav3 = sanitizeExportPayload('..', '{}');
  assert.equal(trav3.ok, true);
  if (trav3.ok) assert.equal(trav3.fileName, 'export.json');

  const oversized = sanitizeExportPayload('big.json', 'x'.repeat(2048), 1024);
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.match(oversized.error, /上限/);

  // 源码静态确认：main.ts 与 splash.ts 拦截 will-navigate/will-redirect、IPC 校验与防重入 before-quit
  const [mainSrc, splashSrc] = await Promise.all([
    readFile(new URL('../electron/main.ts', import.meta.url), 'utf8'),
    readFile(new URL('../electron/splash.ts', import.meta.url), 'utf8'),
  ]);
  assert.match(mainSrc, /will-navigate/);
  assert.match(mainSrc, /will-redirect/);
  assert.match(splashSrc, /will-navigate/);
  assert.match(splashSrc, /will-redirect/);
  assert.match(mainSrc, /app\.on\('before-quit',\s*\(event\)\s*=>\s*\{[\s\S]*?event\.preventDefault\(\)[\s\S]*?Promise\.allSettled\(/);

  // 所有 ipcMain.handle 均调用 assertTrustedSender
  const handleMatches = [...mainSrc.matchAll(/ipcMain\.handle\('([^']+)',[\s\S]*?\n\s*\}\);/g)];
  assert.ok(handleMatches.length >= 9, `expected at least 9 ipcMain.handle blocks, got ${handleMatches.length}`);
  for (const m of handleMatches) {
    assert.match(m[0], /assertTrustedSender\(/, `ipcMain.handle('${m[1]}') must call assertTrustedSender`);
  }
});

// ============================================================================
// M-09: 统一配置持久化队列锁、严格白名单、冷启动缓存安全与 setProxy 不吞错
// ============================================================================
test('M-09: ConfigStore 串行队列并发写不丢字段、严格白名单、冷启动同步缓存与 setProxy 写盘失败上抛', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-m09-'));
  t.after(() => {
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    return rm(sandbox, { recursive: true, force: true });
  });

  const stateDir = join(sandbox, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'config.json'), JSON.stringify({ schema: 2 }), 'utf8');

  // 同一 stateDir 下两个调用方获取同一个 ConfigStore 单例
  const storeA = getConfigStore(stateDir);
  const storeB = getConfigStore(stateDir);
  assert.equal(storeA, storeB);

  // 并发写入不同字段，串行队列保证互不覆盖
  await Promise.all([
    storeA.updateRuntimePreferences({ themeMode: 'dark', dailyBudgetUsd: 12.345 }),
    storeB.updateRuntimePreferences({ hudEnabled: false, skinEnhance: true, language: 'en' }, { syncConfigJsonIfSchema2: true }),
    storeA.updateRuntimePreferences({ quotaRefreshIntervalMinutes: 15, privacyMaskEnabled: true }),
    storeB.updateConfigJson({ antigravityProxyMode: 'system' }),
  ]);

  const prefs = JSON.parse(await readFile(join(stateDir, 'runtime-preferences.json'), 'utf8'));
  assert.equal(prefs.themeMode, 'dark');
  assert.equal(prefs.dailyBudgetUsd, 12.35);
  assert.equal(prefs.hudEnabled, false);
  assert.equal(prefs.skinEnhance, true);
  assert.equal(prefs.language, 'en');
  assert.equal(prefs.quotaRefreshIntervalMinutes, 15);
  assert.equal(prefs.privacyMaskEnabled, true);

  const cfgJson = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8'));
  assert.equal(cfgJson.hudEnabled, false);
  assert.equal(cfgJson.skinEnhance, true);
  assert.equal(cfgJson.appLanguage, 'en');
  assert.equal(cfgJson.antigravityProxyMode, 'system');

  // 严格字段白名单：未知字段与非法类型被剔除
  const sanitized = sanitizeRuntimePreferencesPatch({
    themeMode: 'invalid-theme',
    hudEnabled: 'not-a-bool',
    evilInjectedKey: 'pwned',
    translationEnabled: true,
    dailyBudgetUsd: 8.888,
    language: 'zh-Hans',
  });
  assert.deepEqual(sanitized, { dailyBudgetUsd: 8.89, language: 'zh-Hans' });
  assert.equal('evilInjectedKey' in sanitized, false);

  const sanitizedCfg = sanitizeConfigJsonPatch({
    antigravityProxyMode: 'manual',
    unknownField: 'drop-me',
    schema: 999,
  });
  assert.deepEqual(sanitizedCfg, { antigravityProxyMode: 'manual' });

  // 冷启动安全：新建 Backend 同步初始化 cachedRefreshIntervalMinutes，不等异步队列也能立刻读取正确值
  const backend = new Backend({ stateDir });
  assert.equal(backend.configStore, storeA);
  // 通过内部缓存验证非 0（已从磁盘 runtime-preferences.json 同步加载 15 分钟）
  assert.equal((await backend.config()).quotaRefreshIntervalMinutes, 15);

  // setProxy 不再吞错：让 config.json 写入失败（用同名目录占位导致写入报错）时必须 reject 并回滚内存态
  const brokenDir = join(sandbox, 'broken-state');
  await mkdir(join(brokenDir, 'config.json'), { recursive: true });
  setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
  const brokenBackend = new Backend({ stateDir: brokenDir });
  await assert.rejects(() => brokenBackend.setProxy('manual', 'http://127.0.0.1:7890'));
  assert.equal(getRuntimeProxyConfig().mode, 'off');
});

// ============================================================================
// M-10: renderer/pages/about.js 对远端版本与资产名完整 HTML 转义
// ============================================================================
test('M-10: about 页对远端 latestVersion / currentVersion / assetName / notes 统一 escapeHtml 防注入', async () => {
  const xssVersion = '0.9.9"><img src=x onerror=alert(1)>';
  const xssCurrent = '0.2.4<script>evil()</script>';
  const xssAsset = 'AntigravityBox-Setup-<svg onload=alert(2)>-x64.exe';

  const statusHtmlAvail = describeUpdateStatus({ status: 'available', latestVersion: xssVersion }, () => false);
  assert.equal(statusHtmlAvail.includes('<img'), false);
  assert.equal(statusHtmlAvail.includes('&lt;img'), true);

  const statusHtmlUpToDate = describeUpdateStatus({ status: 'up-to-date', currentVersion: xssCurrent }, () => false);
  assert.equal(statusHtmlUpToDate.includes('<script>'), false);
  assert.equal(statusHtmlUpToDate.includes('&lt;script&gt;'), true);

  // 端到端模拟 renderAboutPage：触发一次 update_check 后重渲染并核验 innerHTML 无未转义标签
  const origWindow = globalThis.window;
  const elements = new Map();
  const makeEl = (id) => {
    const node = {
      id,
      innerHTML: '',
      checked: false,
      onclick: null,
      onchange: null,
      querySelectorAll: () => [],
    };
    elements.set(id, node);
    return node;
  };
  const root = makeEl('page-about');
  makeEl('up-check');
  makeEl('up-download');
  makeEl('up-install');
  makeEl('cfg-upd-auto');

  globalThis.window = {
    agbox: {
      invoke: async (cmd) => {
        if (cmd === 'box_version') return { ok: true, version: xssCurrent };
        if (cmd === 'update_check') {
          return {
            ok: true,
            status: 'available',
            currentVersion: xssCurrent,
            latestVersion: xssVersion,
            assetName: xssAsset,
            notes: '<b>notes</b>',
            noteLines: [{ bullet: true, text: '<iframe src=evil>' }],
          };
        }
        return { ok: true };
      },
      openExternal: () => {},
    },
  };

  try {
    const ctx = {
      state: { config: { updateRepo: 'kkgace/antigravity-box' }, status: {} },
      el: (id) => elements.get(id) ?? null,
      langIsEn: () => false,
      runWithSpinner: async (_id, fn) => fn(),
    };
    await renderAboutPage(ctx);
    await elements.get('up-check').onclick();

    assert.equal(root.innerHTML.includes('<img'), false);
    assert.equal(root.innerHTML.includes('<script>'), false);
    assert.equal(root.innerHTML.includes('<svg'), false);
    assert.equal(root.innerHTML.includes('<b>notes</b>'), false);
    assert.equal(root.innerHTML.includes('<iframe'), false);
    assert.equal(root.innerHTML.includes('&lt;img'), true);
    assert.equal(root.innerHTML.includes('&lt;svg'), true);
    assert.equal(root.innerHTML.includes('&lt;iframe'), true);
  } finally {
    globalThis.window = origWindow;
  }
});

// ============================================================================
// M-12 & M-13: tray.js、storage.js 与 app.js 交互与防重入修复验证
// ============================================================================
test('M-12/M-13: tray 语言同步与可见刷新、storage 历史恢复绑定、app 防重入/动态语言/折叠持久化', async () => {
  const [trayJs, storageJs, appJs] = await Promise.all([
    readFile(new URL('../renderer/tray.js', import.meta.url), 'utf8'),
    readFile(new URL('../renderer/pages/storage.js', import.meta.url), 'utf8'),
    readFile(new URL('../renderer/app.js', import.meta.url), 'utf8'),
  ]);

  // M-12: tray.js 语言切换调用 language_set，账号切换带 confirm + finally 恢复，定时器仅可见时刷新并 render()
  assert.match(trayJs, /invoke\('language_set',\s*\{\s*language:\s*btn\.dataset\.lang\s*\}\)/);
  assert.match(trayJs, /\[data-switch\][\s\S]*?window\.confirm\([\s\S]*?finally\s*\{\s*btn\.disabled\s*=\s*false;\s*\}/);
  assert.match(trayJs, /async function refreshIfVisible\(\)[\s\S]*?document\.hidden[\s\S]*?await refresh\(\);\s*render\(\);/);
  assert.equal(trayJs.includes('setInterval(refresh, 60_000)'), false);

  // M-13: storage.js 的 renderStorageHistory 与 renderStorageScan 均绑定 .st-restore 事件
  assert.match(storageJs, /function bindRestoreButtons\(/);
  assert.match(storageJs, /async function renderStorageHistory\(\)[\s\S]*?bindRestoreButtons\(renderStorageHistory\)/);
  assert.match(storageJs, /async function renderStorageScan\(\)[\s\S]*?bindRestoreButtons\(renderStorageScan\)/);

  // M-13: app.js runWithSpinner 实际按 btnId/元素禁用并防并发重入；MONITORED_OPTIONS 改为渲染期函数；quotaCollapsed 初始化为 null
  assert.match(appJs, /activeSpinnerLocks/);
  assert.match(appJs, /async function runWithSpinner\(btnId,\s*fn\)[\s\S]*?btn\.disabled = true;[\s\S]*?finally\s*\{[\s\S]*?btn\.disabled = wasDisabled;/);
  assert.equal(appJs.includes('const MONITORED_OPTIONS ='), false);
  assert.match(appJs, /function getMonitoredOptions\(\)/);
  assert.match(appJs, /quotaCollapsed:\s*null/);
  assert.match(appJs, /if\s*\(state\.quotaCollapsed === null\)\s*\{[\s\S]*?localStorage\.getItem\('agbox\.quotaCollapsed'\)/);
});

// ============================================================================
// L-02: 更新检查 10 分钟缓存键纳入 repo + currentVersion，双模块安装包命名规则统一
// ============================================================================
test('L-02: checkForUpdateCore 缓存按 repo + currentVersion 分键且与 release-update-checker 资产规则一致', async (t) => {
  t.after(() => resetUpdateStateForTest());
  resetUpdateStateForTest();

  // 双模块共享同一套 Windows 安装包命名规范
  assert.equal(SAFE_INSTALLER_ASSET_RE, WINDOWS_INSTALLER_ASSET_RE);
  assert.equal(expectedWindowsInstallerAssetName('v0.3.0'), 'AntigravityBox-Setup-0.3.0-x64.exe');
  assert.equal(isSafeWindowsInstallerAssetName('AntigravityBox-Setup-0.3.0-x64.exe'), true);
  assert.equal(isSafeInstallerAssetName('AntigravityBox-Setup-0.3.0-x64.exe'), true);
  assert.equal(isSafeWindowsInstallerAssetName('GravityBox-0.3.0-win-x64-setup.exe'), false);

  // release-update-checker 正确识别 AntigravityBox-Setup-<ver>-x64.exe + .sha256
  const releasePayload = {
    tag_name: 'v0.3.0',
    html_url: 'https://github.com/kkgace/antigravity-box/releases/tag/v0.3.0',
    published_at: '2026-12-27T00:00:00Z',
    assets: [
      {
        name: 'AntigravityBox-Setup-0.3.0-x64.exe',
        browser_download_url: 'https://github.com/kkgace/antigravity-box/releases/download/v0.3.0/AntigravityBox-Setup-0.3.0-x64.exe',
      },
      {
        name: 'AntigravityBox-Setup-0.3.0-x64.exe.sha256',
        browser_download_url: 'https://github.com/kkgace/antigravity-box/releases/download/v0.3.0/AntigravityBox-Setup-0.3.0-x64.exe.sha256',
      },
    ],
  };
  const checkerRes = await checkLatestGitHubRelease({
    currentVersion: '0.2.4',
    fetchImpl: async () => makeResponse(releasePayload),
  });
  assert.equal(checkerRes.ok, true);
  assert.equal(checkerRes.hasUpdate, true);
  assert.equal(checkerRes.windowsAssetAvailable, true);

  // update-core 缓存键区分 repo 与 currentVersion，且 10 分钟 TTL 内命中缓存
  assert.notEqual(
    buildUpdateCheckCacheKey('kkgace/antigravity-box', '0.2.4'),
    buildUpdateCheckCacheKey('kkgace/antigravity-box', '0.3.0'),
  );
  assert.notEqual(
    buildUpdateCheckCacheKey('kkgace/antigravity-box', '0.2.4'),
    buildUpdateCheckCacheKey('other/repo', '0.2.4'),
  );

  let fetchCount = 0;
  let clock = 1_700_000_000_000;
  const fetchImpl = async () => {
    fetchCount++;
    return makeResponse(releasePayload);
  };

  const r1 = await checkForUpdateCore('kkgace/antigravity-box', '0.2.4', false, { fetchImpl, now: () => clock });
  assert.equal(r1.status, 'available');
  assert.equal(fetchCount, 1);

  // 同 repo + 同 currentVersion 在 10 分钟内命中缓存
  clock += 60_000;
  const r2 = await checkForUpdateCore('kkgace/antigravity-box', '0.2.4', false, { fetchImpl, now: () => clock });
  assert.equal(r2.status, 'available');
  assert.equal(fetchCount, 1);

  // currentVersion 改变 -> 绝不误命中 0.2.4 缓存，必须重新判定为 up-to-date
  const r3 = await checkForUpdateCore('kkgace/antigravity-box', '0.3.0', false, { fetchImpl, now: () => clock });
  assert.equal(r3.status, 'up-to-date');
  assert.equal(fetchCount, 2);

  // 超过 10 分钟 TTL 后重新请求
  clock += 11 * 60_000;
  await checkForUpdateCore('kkgace/antigravity-box', '0.2.4', false, { fetchImpl, now: () => clock });
  assert.equal(fetchCount, 3);
});

// ============================================================================
// L-05: 预算告警瞬时查 0/报错不清除门控、Map 容量上限与日期清理、splash 动画重播参数
// ============================================================================
test('L-05: 通知门控防瞬时 0 重置、Map 有界与日期裁剪，以及 splash 递增 replay 参数', async (t) => {
  t.after(() => resetQuotaResetTrackerForTests());
  resetQuotaResetTrackerForTests();

  const alerts = [];
  const deps = {
    enabled: () => true,
    send: (title, body) => alerts.push({ title, body }),
  };

  let mode = 'over';
  const flakyBackend = {
    async usageSummary() {
      if (mode === 'throw') throw new Error('sqlite busy');
      if (mode === 'zero') return { periods: { today: { summary: { totals: { estimated_usd: 0 } } } } };
      if (mode === 'hasError') return { hasError: true, periods: { today: { summary: { totals: { estimated_usd: 0 } } } } };
      return { periods: { today: { summary: { totals: { estimated_usd: 15 } } } } };
    },
  };

  const day1 = new Date('2026-12-27T08:00:00Z');
  const day2 = new Date('2026-12-28T08:00:00Z');

  // 首次超阈值触发
  assert.equal(await checkDailyBudgetNotification(flakyBackend, deps, 10, day1), true);
  assert.equal(alerts.length, 1);

  // 瞬时返回 0 / 标记 hasError / 抛异常均不得清除当日门控
  mode = 'zero';
  assert.equal(await checkDailyBudgetNotification(flakyBackend, deps, 10, day1), false);
  mode = 'hasError';
  assert.equal(await checkDailyBudgetNotification(flakyBackend, deps, 10, day1), false);
  mode = 'throw';
  assert.equal(await checkDailyBudgetNotification(flakyBackend, deps, 10, day1), false);

  // 恢复正常读数后，同一天绝不重复告警
  mode = 'over';
  assert.equal(await checkDailyBudgetNotification(flakyBackend, deps, 10, day1), false);
  assert.equal(alerts.length, 1);

  // 次日切换：清理旧日期门控并重新告警一次，且 budgetGate 仅保留当天 1 条
  assert.equal(await checkDailyBudgetNotification(flakyBackend, deps, 10, day2), true);
  assert.equal(alerts.length, 2);
  assert.equal(getNotificationTrackerSizesForTests().budgetGate, 1);

  // quotaResetTracker 与 resetGate 具备容量上限（灌入 600 个不同账号）
  const manyAccounts = Array.from({ length: 600 }, (_, i) => ({
    email: `user${i}@example.com`,
    quotaGroups: [{ key: 'shared', displayName: 'Shared', windows: [{ period: '5h', remaining: 0.2, resetTime: '2026-12-27T12:00:00Z' }] }],
  }));
  await checkQuotaResetNotification({ accountList: async () => ({ accounts: manyAccounts }) }, deps, true, Date.parse('2026-12-27T10:00:00Z'));
  const sizes = getNotificationTrackerSizesForTests();
  assert.ok(sizes.quotaResetTracker <= 512, `quotaResetTracker should be capped at 512, got ${sizes.quotaResetTracker}`);

  // splash.ts 源码与重播递增 query 参数验证
  const splashSrc = await readFile(new URL('../electron/splash.ts', import.meta.url), 'utf8');
  assert.match(splashSrc, /buildSplashLoadOptions/);
  assert.match(splashSrc, /query:\s*\{\s*replay:\s*String\(seq\)\s*\}/);
  assert.match(splashSrc, /\+\+replaySeq/);
});

// ============================================================================
// L-06: 手动代理凭据 DPAPI 加密落盘、向后兼容明文读取与自动迁移
// ============================================================================
test('L-06: 含凭据手动代理 URL 加密存储于 config.json，兼容旧明文并在下次保存时自动加密迁移', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-l06-'));
  t.after(() => {
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    return rm(sandbox, { recursive: true, force: true });
  });

  // 1. 工具函数校验
  assert.equal(proxyUrlHasCredentials('http://127.0.0.1:7890'), false);
  assert.equal(proxyUrlHasCredentials('http://alice:s3cr3t@127.0.0.1:7890'), true);

  const mockProtector = {
    protect: async (plain) => `${DPAPI_ENVELOPE_PREFIX}${Buffer.from(plain, 'utf8').reverse().toString('base64')}`,
    unprotect: async (env) => {
      assert.equal(isDpapiEnvelope(env), true);
      return Buffer.from(env.slice(DPAPI_ENVELOPE_PREFIX.length), 'base64').reverse().toString('utf8');
    },
  };

  // 无凭据 URL 保持明文；含凭据 URL 加密为 DPAPI 信封
  assert.equal(
    await protectProxyManualUrlForStorage('http://127.0.0.1:7890', { protector: mockProtector }),
    'http://127.0.0.1:7890',
  );
  const enc = await protectProxyManualUrlForStorage('http://alice:TopSecret99@127.0.0.1:7890', { protector: mockProtector });
  assert.equal(isDpapiEnvelope(enc), true);
  assert.equal(enc.includes('TopSecret99'), false);
  assert.equal(
    await unprotectProxyManualUrlFromStorage(enc, { protector: mockProtector }),
    'http://alice:TopSecret99@127.0.0.1:7890',
  );

  // 真实 Windows DPAPI 往返验证
  if (process.platform === 'win32') {
    const winEnc = await protectProxyManualUrlForStorage('http://winuser:WinPass!123@127.0.0.1:8888');
    assert.equal(isDpapiEnvelope(winEnc), true);
    assert.equal(winEnc.includes('WinPass!123'), false);
    assert.equal(await unprotectProxyManualUrlFromStorage(winEnc), 'http://winuser:WinPass!123@127.0.0.1:8888');
  }

  // 2. Backend.setProxy 加密落盘，绝不留明文口令，并支持重启后异步解密加载
  const stateDir = join(sandbox, 'state');
  await mkdir(stateDir, { recursive: true });
  const backend1 = new Backend({ stateDir, credentialProtector: mockProtector });
  const savedView = await backend1.setProxy('manual', 'http://alice:MyProxySecret@127.0.0.1:7890');
  assert.equal(savedView.manualUrl, 'http://alice:[REDACTED]@127.0.0.1:7890');

  const onDisk = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8'));
  assert.equal(onDisk.antigravityProxyMode, 'manual');
  assert.equal(isDpapiEnvelope(onDisk.antigravityProxyManualUrl), true);
  assert.equal(onDisk.antigravityProxyManualUrl.includes('MyProxySecret'), false);

  // 同步启动读取不会把密文当作明文 URL；异步加载完整解密恢复
  const syncRes = loadProxyConfigFromStateDir(stateDir);
  assert.equal(syncRes.manualUrl, '');
  const asyncRes = await loadProxyConfigFromStateDirAsync(stateDir, { protector: mockProtector });
  assert.equal(asyncRes.mode, 'manual');
  assert.equal(asyncRes.manualUrl, 'http://alice:MyProxySecret@127.0.0.1:7890');

  // 新建 Backend 实例可正确还原加密代理用于启动参数
  const backend2 = new Backend({ stateDir, credentialProtector: mockProtector });
  const launchOpts = await backend2.buildLaunchProxyOptions();
  assert.equal(launchOpts.extraEnv?.HTTPS_PROXY, 'http://alice:MyProxySecret@127.0.0.1:7890');

  // 3. 向后兼容读取历史明文 config.json，且下次保存自动加密迁移
  const legacyDir = join(sandbox, 'legacy');
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, 'config.json'), JSON.stringify({
    schema: 2,
    antigravityProxyMode: 'manual',
    antigravityProxyManualUrl: 'http://bob:LegacyPlainPass@127.0.0.1:9090',
  }), 'utf8');

  const legacyBackend = new Backend({ stateDir: legacyDir, credentialProtector: mockProtector });
  const legacyLaunch = await legacyBackend.buildLaunchProxyOptions();
  assert.equal(legacyLaunch.extraEnv?.HTTPS_PROXY, 'http://bob:LegacyPlainPass@127.0.0.1:9090');

  // 模拟用户在 UI 未改 URL（仅提交脱敏占位符）点击保存 -> 保留真实凭据并自动加密迁移落盘
  const legacyView = await legacyBackend.getProxy();
  assert.equal(legacyView.manualUrl, 'http://bob:[REDACTED]@127.0.0.1:9090');
  await legacyBackend.setProxy('manual', legacyView.manualUrl);

  const migratedDisk = JSON.parse(await readFile(join(legacyDir, 'config.json'), 'utf8'));
  assert.equal(isDpapiEnvelope(migratedDisk.antigravityProxyManualUrl), true);
  assert.equal(migratedDisk.antigravityProxyManualUrl.includes('LegacyPlainPass'), false);
  const migratedPlain = await unprotectProxyManualUrlFromStorage(migratedDisk.antigravityProxyManualUrl, { protector: mockProtector });
  assert.equal(migratedPlain, 'http://bob:LegacyPlainPass@127.0.0.1:9090');
});
