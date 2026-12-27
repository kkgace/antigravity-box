// Google 色系皮肤（L1 主题插件 + L2 CSS 增强层 + 控制器解耦生命周期）单元测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat, symlink, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createServer } from 'node:http';

import { parseCssColor, computeContrastRatio } from '../runtime/hud-color-theme.js';
import { pluginDisplay } from '../dist/core/plugin-catalog.js';
import {
  GOOGLE_THEME_PLUGIN_DIR,
  getGoogleThemePluginStatus,
  installGoogleThemePlugin,
  uninstallGoogleThemePlugin,
} from '../dist/core/skin-plugin.js';
import { Controller } from '../dist/core/controller.js';
import { SplashLifecycleController } from '../dist/core/splash-controller.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const templateDir = join(root, 'assets', 'theme-plugin');

const RESERVED_LABELS = new Set([
  'Default',
  'Catppuccin',
  'Everforest',
  'Gruvbox Material',
  'Default Light',
  'Legacy Light',
  'One Light',
  'Solarized Light',
  'Default Dark',
  'Legacy Dark',
  'Dracula',
  'Monokai',
  'Nord',
  'One Dark Pro',
  'Solarized Dark',
  'Tokyo Night',
  'Vesper',
]);

test('L1 主题插件 manifest、双模式 schema、WCAG 对比度与壁纸 SVG 安全合规', async () => {
  const manifest = JSON.parse(await readFile(join(templateDir, 'plugin.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(manifest).sort(),
    ['description', 'displayName', 'logo', 'name', 'version'],
    'plugin.json 只应包含官方允许的顶层字段',
  );
  const display = pluginDisplay(manifest, GOOGLE_THEME_PLUGIN_DIR);
  assert.ok(display, 'plugin.json 必须通过 pluginDisplay 校验');
  assert.equal(display.id, GOOGLE_THEME_PLUGIN_DIR);

  const [lightRaw, darkRaw, auraSvg, logoSvg] = await Promise.all([
    readFile(join(templateDir, 'themes', 'google-light.json'), 'utf8'),
    readFile(join(templateDir, 'themes', 'google-dark.json'), 'utf8'),
    readFile(join(templateDir, 'assets', 'home-aura.svg'), 'utf8'),
    readFile(join(templateDir, 'assets', 'logo.svg'), 'utf8'),
  ]);

  const light = JSON.parse(lightRaw);
  const dark = JSON.parse(darkRaw);

  for (const [expectedMode, theme] of [
    ['light', light],
    ['dark', dark],
  ]) {
    assert.equal(theme.mode, expectedMode);
    assert.equal(theme.label, 'Google');
    assert.equal(RESERVED_LABELS.has(theme.label), false);

    // Core seeds 必须是 6 位不透明 #rrggbb
    for (const key of ['background', 'foreground', 'primary', 'primaryForeground', 'codeForeground']) {
      assert.match(theme.seeds[key], /^#[0-9A-Fa-f]{6}$/, `${expectedMode}.${key} 必须为 6 位 hex`);
    }

    // 主按钮对比度 >= 4.5:1
    const primaryRatio = computeContrastRatio(
      parseCssColor(theme.seeds.primaryForeground),
      parseCssColor(theme.seeds.primary),
    );
    assert.ok(primaryRatio >= 4.5, `${expectedMode} primaryForeground/primary 对比度不足: ${primaryRatio}`);

    // background 与 card 双底核算
    for (const bgKey of ['background', 'card']) {
      const bg = parseCssColor(theme.seeds[bgKey]);
      assert.ok(bg, `${expectedMode}.${bgKey} 颜色解析失败`);

      const fgRatio = computeContrastRatio(parseCssColor(theme.seeds.foreground), bg);
      assert.ok(fgRatio >= 4.5, `${expectedMode} foreground/${bgKey} 对比度不足: ${fgRatio}`);

      for (const accentKey of ['codeForeground', 'link', 'success', 'warning', 'error']) {
        const ratio = computeContrastRatio(parseCssColor(theme.seeds[accentKey]), bg);
        assert.ok(ratio >= 3.0, `${expectedMode} ${accentKey}/${bgKey} 对比度不足: ${ratio}`);
      }
      for (const [synKey, synColor] of Object.entries(theme.syntax)) {
        const ratio = computeContrastRatio(parseCssColor(synColor), bg);
        assert.ok(ratio >= 3.0, `${expectedMode} syntax.${synKey}/${bgKey} 对比度不足: ${ratio}`);
      }
    }

    assert.equal(theme.wallpapers?.home?.src, 'assets/home-aura.svg');
  }

  // 壁纸与徽标 SVG 安全校验
  const auraStat = await stat(join(templateDir, 'assets', 'home-aura.svg'));
  assert.ok(auraStat.size <= 512 * 1024, 'home-aura.svg 不能超过 512 KiB');
  for (const [name, svg] of [
    ['home-aura.svg', auraSvg],
    ['logo.svg', logoSvg],
  ]) {
    assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'), `${name} 缺少 SVG 命名空间`);
    assert.equal(/<!DOCTYPE/i.test(svg), false, `${name} 禁止包含 DOCTYPE`);
    assert.equal(/<script\b/i.test(svg), false, `${name} 禁止包含 script`);
    const withoutXmlns = svg.replaceAll('xmlns="http://www.w3.org/2000/svg"', '');
    assert.equal(/https?:\/\//i.test(withoutXmlns), false, `${name} 禁止引用外部 URL`);
  }
  assert.equal(/<feGaussianBlur\b/i.test(auraSvg), false, 'home-aura.svg 避免高开销 feGaussianBlur');
  assert.ok(auraSvg.includes('prefers-reduced-motion: reduce'), 'home-aura.svg 必须支持减弱动态效果');
});

test('skin-plugin 安装/状态/卸载生命周期与 symlink 安全防护', async () => {
  const tempGemini = await mkdtemp(join(tmpdir(), 'agbox-skin-plugin-'));
  const otherDir = await mkdtemp(join(tmpdir(), 'agbox-skin-outside-'));
  try {
    const initial = await getGoogleThemePluginStatus(tempGemini);
    assert.equal(initial.installed, false);
    assert.equal(initial.pluginDirName, GOOGLE_THEME_PLUGIN_DIR);

    const installed = await installGoogleThemePlugin(tempGemini);
    assert.equal(installed.installed, true);
    assert.equal(installed.version, '1.0.0');

    // 不创建或修改 config.json
    await assert.rejects(() => stat(join(tempGemini, 'config', 'config.json')));

    const uninstalled = await uninstallGoogleThemePlugin(tempGemini);
    assert.equal(uninstalled.installed, false);

    // 符号链接目录拒绝写入和卸载
    const symGemini = await mkdtemp(join(tmpdir(), 'agbox-skin-sym-'));
    try {
      const pluginsRoot = join(symGemini, 'config', 'plugins');
      await mkdir(pluginsRoot, { recursive: true });
      const sentinel = join(otherDir, 'keep.txt');
      await writeFile(sentinel, 'safe', 'utf8');
      await symlink(otherDir, join(pluginsRoot, GOOGLE_THEME_PLUGIN_DIR), 'junction');

      await assert.rejects(() => installGoogleThemePlugin(symGemini), /符号链接/);
      await assert.rejects(() => uninstallGoogleThemePlugin(symGemini), /符号链接/);
      const kept = await readFile(sentinel, 'utf8');
      assert.equal(kept, 'safe');
    } finally {
      await rm(symGemini, { recursive: true, force: true });
    }
  } finally {
    await rm(tempGemini, { recursive: true, force: true });
    await rm(otherDir, { recursive: true, force: true });
  }
});

function createMockDom(pathname = '/c/test') {
  const elements = new Map();
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      children: [],
      appendChild(child) {
        this.children.push(child);
        if (child.id) elements.set(child.id, child);
        child.parent = this;
        return child;
      },
      remove() {
        if (this.id) elements.delete(this.id);
        if (this.parent) {
          this.parent.children = this.parent.children.filter((c) => c !== this);
        }
      },
    };
    return node;
  };
  const head = makeNode('head');
  const document = {
    head,
    documentElement: makeNode('html'),
    getElementById: (id) => elements.get(id) ?? null,
    createElement: (tag) => makeNode(tag),
  };
  const sandbox = {
    document,
    location: { pathname },
  };
  sandbox.globalThis = sandbox;
  return { sandbox, head, elements };
}

test('L2 dist/core/skin.js 挂载幂等、不覆写颜色令牌、受限路由跳过、dispose 零残留', async () => {
  const skinCode = await readFile(join(root, 'dist', 'core', 'skin.js'), 'utf8');

  // 正常对话路由
  const normal = createMockDom('/c/abc123');
  normal.sandbox.__AGBOX_SKIN_BOOT__ = { runtimeId: 'r1' };
  runInNewContext(skinCode, normal.sandbox);
  assert.ok(normal.sandbox.__AGBOX_SKIN_V1__?.active);
  assert.equal(normal.head.children.length, 1);
  const styleEl = normal.elements.get('__agbox_google_skin__');
  assert.ok(styleEl);
  assert.equal(/--background\s*:|--card\s*:|--foreground\s*:/i.test(styleEl.textContent), false, 'L2 禁止覆写颜色令牌');
  assert.equal(/overflow\s*:/i.test(styleEl.textContent), false, 'L2 禁止修改 .surface-composer 的 overflow');

  // 重复执行保持幂等
  normal.sandbox.__AGBOX_SKIN_BOOT__ = { runtimeId: 'r1' };
  runInNewContext(skinCode, normal.sandbox);
  assert.equal(normal.head.children.length, 1);

  // dispose 清理 DOM 与全局对象
  normal.sandbox.__AGBOX_SKIN_V1__.dispose();
  assert.equal(normal.head.children.length, 0);
  assert.equal(normal.elements.get('__agbox_google_skin__'), undefined);
  assert.equal(normal.sandbox.__AGBOX_SKIN_V1__, undefined);
  assert.equal(normal.sandbox.__AGBOX_SKIN_BOOT__, undefined);

  // 受限路由 /login 跳过注入
  const restricted = createMockDom('/login');
  restricted.sandbox.__AGBOX_SKIN_BOOT__ = { runtimeId: 'r1' };
  runInNewContext(skinCode, restricted.sandbox);
  assert.equal(restricted.head.children.length, 0);
  assert.equal(restricted.sandbox.__AGBOX_SKIN_V1__, undefined);
});

test('Controller 皮肤生命周期独立于 HUD，且默认关闭零额外 CDP 调用', async () => {
  let port = 0;
  let targetUrl = '';
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'page-1',
            type: 'page',
            url: targetUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  targetUrl = `https://127.0.0.1:${port}/fixture`;

  try {
    const sent = [];
    const evals = [];
    let seq = 0;

    const mockSession = {
      targetId: 'page-1',
      url: targetUrl,
      contextId: 7,
      navigationGeneration: 1,
      detaching: false,
      updateChain: Promise.resolve(),
      cdp: {
        send: async (method, params) => {
          sent.push({ method, params });
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            return { identifier: `reg-${++seq}` };
          }
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'f-1', url: targetUrl } } };
          }
          if (method === 'Page.createIsolatedWorld') {
            return { executionContextId: 7 };
          }
          return {};
        },
        evaluate: async (expression) => {
          evals.push(expression);
          return undefined;
        },
        evaluateIsolated: async (expression) => {
          evals.push(expression);
          return undefined;
        },
        close() {},
      },
    };

    const controller = new Controller({
      appPath: '/unused',
      profile: '/unused',
      fixture: { port, origin: `https://127.0.0.1:${port}` },
      geminiDir: '/unused',
      hudEnabled: true,
      onStatus: () => {},
    });
    controller.browser = { close() {} };
    controller.endpoint = {
      port,
      browserURL: `ws://127.0.0.1:${port}/devtools/browser/1`,
      pid: 1,
      appVersion: '2.36.0',
      legacyPatch: false,
    };
    controller.pages.set('page-1', mockSession);

    // 1) 默认关闭：skinRegistration 为空
    assert.equal(controller.status.skinEnabled, false);
    assert.equal(mockSession.skinRegistration, undefined);
    assert.equal(sent.length, 0);

    // 2) 开启皮肤：注册独立 skinRegistration 并求值挂载
    await controller.configureSkin(true);
    assert.equal(controller.status.skinEnabled, true);
    assert.ok(mockSession.skinRegistration, '应生成独立的 skinRegistration');
    assert.equal(mockSession.skinMounted, true);
    const skinRegId = mockSession.skinRegistration;

    // 3) 关闭 HUD（进入 observeOnly）：皮肤注册与挂载必须存活
    await controller.configureHud(false);
    assert.equal(mockSession.skinRegistration, skinRegId, '关闭 HUD 后 skinRegistration 不得被移除');
    assert.equal(mockSession.skinMounted, true);

    // 4) 关闭皮肤：移除 skinRegistration 并执行 dispose
    await controller.configureSkin(false);
    assert.equal(controller.status.skinEnabled, false);
    assert.equal(mockSession.skinRegistration, undefined);
    assert.equal(mockSession.skinMounted, false);
    assert.ok(
      sent.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params?.identifier === skinRegId),
      '关闭皮肤应注销 skinRegistration',
    );
    assert.ok(
      evals.some((expr) => expr.includes('__AGBOX_SKIN_V1__?.dispose')),
      '关闭皮肤应执行 dispose',
    );

    // 5) 重新开启后 detach：确保移除 skinRegistration 并在表达式中调用 dispose
    await controller.configureSkin(true);
    const detachRegId = mockSession.skinRegistration;
    assert.ok(detachRegId);
    sent.length = 0;
    evals.length = 0;
    await controller.disconnectPages();
    assert.ok(
      sent.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params?.identifier === detachRegId),
      'detach 应注销 skinRegistration',
    );
    assert.ok(
      evals.some((expr) => expr.includes('__AGBOX_SKIN_V1__?.dispose')),
      'detach 应执行 skin dispose',
    );
  } finally {
    server.close();
  }
});

test('renderer/splash.html 零脚本、严格 CSP、深浅双语锚点与 Google 四色合规', async () => {
  const html = await readFile(join(root, 'renderer', 'splash.html'), 'utf8');
  assert.equal(/<script\b/i.test(html), false, 'splash.html 严禁包含脚本');
  const withoutXmlns = html.replaceAll('xmlns="http://www.w3.org/2000/svg"', '');
  assert.equal(/https?:\/\//i.test(withoutXmlns), false, 'splash.html 严禁引用外部 URL');
  assert.ok(html.includes("default-src 'none'"), 'splash.html 必须配置严格 CSP');
  for (const color of ['#4285F4', '#EA4335', '#FBBC04', '#34A853']) {
    assert.ok(html.includes(color), `splash.html 缺少 Google 品牌色 ${color}`);
  }
  for (const anchor of ['id="light-zh"', 'id="light-en"', 'id="dark-zh"', 'id="dark-en"']) {
    assert.ok(html.includes(anchor), `splash.html 缺少锚点 ${anchor}`);
  }
  assert.ok(html.includes('prefers-reduced-motion: reduce'), 'splash.html 必须支持减弱动态效果');
});

test('SplashLifecycleController 状态机：最短时长、防残影误关、超时兜底、失败撤回与预览', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let clock = 1000;
  const events = [];
  const adapter = {
    open: (opts) => events.push(`open:${opts.theme}-${opts.locale}`),
    beginFadeOut: () => events.push('fade'),
    destroy: () => events.push('destroy'),
  };

  // 1) 最短时长 + 旧窗口残影防误关
  const ctrl = new SplashLifecycleController(adapter, {
    minDisplayMs: 120,
    maxTimeoutMs: 400,
    previewDisplayMs: 90,
    fadeOutMs: 25,
    now: () => clock,
  });

  ctrl.showForBoot({ theme: 'dark', locale: 'zh' });
  assert.deepEqual(events, ['open:dark-zh']);

  // 先收到旧窗口 windows: 1，随后瞬间变为 windows: 0
  ctrl.notifyHudStatus({ windows: 1 });
  clock += 40;
  ctrl.notifyHudStatus({ windows: 0 });
  await sleep(140);
  assert.deepEqual(events, ['open:dark-zh'], 'windows 回落到 0 后不得误关 Splash');

  // 新窗口就绪且已过 minDisplayMs，立即淡出并销毁
  clock += 120;
  ctrl.notifyHudStatus({ windows: 1 });
  assert.deepEqual(events, ['open:dark-zh', 'fade']);
  await sleep(50);
  assert.deepEqual(events, ['open:dark-zh', 'fade', 'destroy']);

  // 2) 未满 minDisplayMs 时等待剩余时长再淡出
  events.length = 0;
  ctrl.showForBoot({ theme: 'light', locale: 'en' });
  clock += 20;
  ctrl.notifyHudStatus({ windows: 1 });
  assert.deepEqual(events, ['open:light-en']);
  await sleep(240);
  assert.deepEqual(events, ['open:light-en', 'fade', 'destroy']);

  // 3) abortBoot(token) 立即撤回，错误 token 忽略
  events.length = 0;
  const token = ctrl.showForBoot({ theme: 'dark', locale: 'en' });
  ctrl.abortBoot(token - 1);
  assert.deepEqual(events, ['open:dark-en']);
  ctrl.abortBoot(token);
  assert.deepEqual(events, ['open:dark-en', 'fade']);
  await sleep(50);
  assert.deepEqual(events, ['open:dark-en', 'fade', 'destroy']);

  // 4) showPreview 自动按 previewDisplayMs 关闭
  events.length = 0;
  ctrl.showPreview({ theme: 'light', locale: 'zh' });
  await sleep(240);
  assert.deepEqual(events, ['open:light-zh', 'fade', 'destroy']);

  // 5) 兜底 maxTimeoutMs 超时关闭
  events.length = 0;
  ctrl.showForBoot({ theme: 'dark', locale: 'zh' });
  await sleep(560);
  assert.deepEqual(events, ['open:dark-zh', 'fade', 'destroy']);

  ctrl.dispose();
});
