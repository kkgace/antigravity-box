// AntigravityBox 打包前校验：构建产物自洽 + HUD / 皮肤运行时注入包契约完整。
// 任何一项失败都应中止 NSIS 打包，避免发出版本缺运行时或主题资产。
import { readFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

const required = [
  'electron/main.js',
  'electron/preload.cjs',
  'electron/splash.js',
  'electron/ipc-domain-registry.js',
  'electron/ipc-handoff-guards.js',
  'electron/ipc-statusline-domain.js',
  'electron/ipc-safety-guards.js',
  'electron/ipc-governance-guards.js',
  'electron/ipc-work-summary-domain.js',
  'core/splash-controller.js',
  'core/hud-runtime.js',
  'core/skin.js',
  'core/controller.js',
  'core/context-xray.js',
  'core/smart-handoff.js',
  'core/cli-statusline.js',
  'core/statusline-snapshot.js',
  'core/agy-statusline-installer.js',
  'core/safety-net-hook.js',
  'core/secret-shield.js',
  'core/hooks-installer.js',
  'core/plugin-governance.js',
  'core/scene-presets.js',
  'core/rules-cross-sync.js',
  'core/work-summary.js',
  'core/session-rescue.js',
  'core/mcp-context-saver-tools.js',
  'assets/theme-plugin/plugin.json',
  'assets/theme-plugin/themes/google-light.json',
  'assets/theme-plugin/themes/google-dark.json',
  'assets/theme-plugin/assets/home-aura.svg',
  'assets/theme-plugin/assets/logo.svg',
  'renderer/index.html',
  'renderer/splash.html',
  'renderer/app.js',
  'renderer/subtabs.js',
  'renderer/pages/handoff-drawer.js',
  'renderer/pages/safety.js',
  'renderer/pages/plugins-governance.js',
  'renderer/pages/work-summary.js',
  'renderer/icon.png',
  'runtime/hud-manager.js',
  'runtime/hud-bootstrap.js',
];

let failed = 0;
for (const rel of required) {
  try {
    await access(join(dist, rel));
    console.log(`ok      ${rel}`);
  } catch {
    console.error(`missing ${rel}`);
    failed++;
  }
}

const [hudRuntime, skinRuntime, splashHtml] = await Promise.all([
  readFile(join(dist, 'core', 'hud-runtime.js'), 'utf8'),
  readFile(join(dist, 'core', 'skin.js'), 'utf8'),
  readFile(join(dist, 'renderer', 'splash.html'), 'utf8'),
]);
const checks = [
  ['hud-runtime.js bootstrapGravityBoxHud', hudRuntime.includes('bootstrapGravityBoxHud')],
  ['hud-runtime.js __GRAVITYBOX_HUD_V1__', hudRuntime.includes('__GRAVITYBOX_HUD_V1__')],
  ['skin.js __AGBOX_SKIN_V1__', skinRuntime.includes('__AGBOX_SKIN_V1__')],
  ['splash.html Google blue #4285F4', splashHtml.includes('#4285F4')],
  ['splash.html prefers-reduced-motion', splashHtml.includes('prefers-reduced-motion')],
];
for (const [name, ok] of checks) {
  if (ok) console.log(`ok      ${name}`);
  else { console.error(`bad     缺少 ${name}`); failed++; }
}

if (failed > 0) {
  console.error(`\nverify 失败：${failed} 项缺失 — 请先运行 npm run build`);
  process.exit(1);
}
console.log('\nverify 通过：打包产物与 HUD / 皮肤运行时完整');
