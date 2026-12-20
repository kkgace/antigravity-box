// AntigravityBox — 生成 dist/core/engine.js（翻译引擎）与 dist/core/hud-runtime.js（独立 HUD 运行时）。
// Ported from Enzoo404/gravitybox tools/copy-runtime.mjs (MIT License).
// 并校验 runtime/hud-i18n.js 与 assets/i18n/*.json#hud 双源一致。
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Script, runInNewContext } from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const ENGINE_MODULE_FILES = [
  'engine-protection-rules.js',
  'engine-template-rules-core.js',
  'engine-template-rules-legacy.js',
  'engine-template-rules-recent.js',
  'engine-template-rules.js',
  'engine-translation-core.js',
  'engine-inline-groups.js',
  'engine-ui-helpers.js',
  'engine-audit-collect.js',
  'engine-scheduler.js',
];

const HUD_RUNTIME_FILES = [
  'hud-i18n.js',
  'hud-dom-selectors.js',
  'hud-color-theme.js',
  'hud-format.js',
  'hud-clock.js',
  'hud-templates.js',
  'hud-bootstrap.js',
  'hud-styles-bar.js',
  'hud-styles-popover.js',
  'hud-styles.js',
  'hud-popover.js',
  'hud-instance-state.js',
  'hud-instance-render.js',
  'hud-instance-events.js',
  'hud-instance.js',
  'hud-dom-probe.js',
  'hud-dom-activity-probe.js',
  'hud-manager-observers.js',
  'hud-manager.js',
];

/** 将支持 Node.js ESM import 的 runtime/*.js 转换为经典脚本可执行片段。 */
function stripEsmForClassicRuntime(code) {
  return code
    .replace(/^\s*import\s+[^;]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+function|const|let|var|function|class)\s+)/gm, '')
    .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s+['"][^'"]+['"])?;?\s*$/gm, '');
}

async function loadAndSyncHudI18n(rawHudI18nSource) {
  const normalizedSource = rawHudI18nSource.replace(/\r\n/g, '\n');
  const [zhJsonRaw, enJsonRaw] = await Promise.all([
    readFile(join(root, 'assets', 'i18n', 'zh-Hans.json'), 'utf8'),
    readFile(join(root, 'assets', 'i18n', 'en.json'), 'utf8'),
  ]);
  const jsonHud = {
    'zh-Hans': JSON.parse(zhJsonRaw)?.hud ?? {},
    en: JSON.parse(enJsonRaw)?.hud ?? {},
  };
  const sandbox = {};
  const evalCode = stripEsmForClassicRuntime(normalizedSource).replace(
    /\bconst\s+(HUD_FALLBACK_LOCALE|HUD_I18N)\b/g,
    'var $1',
  );
  runInNewContext(evalCode, sandbox, { filename: 'hud-i18n-sync-check.js' });
  const runtimeHud = sandbox.HUD_I18N ?? {};
  for (const locale of ['zh-Hans', 'en']) {
    const expected = jsonHud[locale];
    const actual = runtimeHud[locale] ?? {};
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();
    if (
      expectedKeys.length === 0 ||
      expectedKeys.length !== actualKeys.length ||
      expectedKeys.some((key, index) => key !== actualKeys[index] || expected[key] !== actual[key])
    ) {
      throw new Error(
        `runtime/hud-i18n.js (${locale}) 与 assets/i18n/${locale}.json#hud 不一致，请先同步双源 HUD 词条`,
      );
    }
  }
  const hudLiteral = JSON.stringify(jsonHud, null, 2);
  const replaced = normalizedSource.replace(
    /export\s+const\s+HUD_I18N\s*=\s*\{[\s\S]*?\n\};/,
    `export const HUD_I18N = ${hudLiteral};`,
  );
  if (!replaced.includes(hudLiteral)) {
    throw new Error('未能在 runtime/hud-i18n.js 中定位 HUD_I18N 注入点');
  }
  return replaced;
}

export async function copyRuntime(distCoreDir = join(root, 'dist', 'core')) {
  const [engineModuleSources, engineMainSource, deepScanSource] = await Promise.all([
    Promise.all(
      ENGINE_MODULE_FILES.map(async (name) =>
        stripEsmForClassicRuntime(await readFile(join(root, 'runtime', name), 'utf8')),
      ),
    ),
    readFile(join(root, 'runtime', 'engine.js'), 'utf8'),
    readFile(join(root, 'runtime', 'deep-scan.js'), 'utf8'),
  ]);
  const hudSources = await Promise.all(
    HUD_RUNTIME_FILES.map(async (name) => {
      const raw = await readFile(join(root, 'runtime', name), 'utf8');
      const synced = name === 'hud-i18n.js' ? await loadAndSyncHudI18n(raw) : raw;
      return stripEsmForClassicRuntime(synced);
    }),
  );
  const [regexSafetySource, formatSource] = await Promise.all([
    readFile(join(distCoreDir, 'regex-safety.js'), 'utf8').then(stripEsmForClassicRuntime),
    readFile(join(distCoreDir, 'metric-format.js'), 'utf8').then(stripEsmForClassicRuntime),
  ]);
  const engineBundle = `(function bootstrapGravityBoxEngineBundle() {\n'use strict';\n${regexSafetySource}\n${engineModuleSources.join('\n')}\n${engineMainSource}\n})();\n${deepScanSource}`;
  const hudBundle = `(function bootstrapGravityBoxHud() {\n'use strict';\n${formatSource}\n${hudSources.join('\n')}\n})();`;

  // 语法闸门：两份合并产物必须均能作为经典脚本解析。
  new Script(engineBundle, { filename: 'AntigravityBox-engine.js' });
  new Script(hudBundle, { filename: 'AntigravityBox-hud-runtime.js' });

  await Promise.all([
    writeFile(join(distCoreDir, 'engine.js'), engineBundle, 'utf8'),
    writeFile(join(distCoreDir, 'hud-runtime.js'), hudBundle, 'utf8'),
  ]);
}
