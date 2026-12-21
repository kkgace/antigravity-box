#!/usr/bin/env node
/**
 * AntigravityBox — Windows 本地新版适配一键流水线。
 *
 * 用法：
 *   npm run adapt:version -- --check                                   # 只读巡检本机版本与适配状态
 *   npm run adapt:version -- --check --json                            # 输出 JSON 供脚本/CI 消费
 *   npm run adapt:version                                              # 自动检测本机版本；若缺失快照则从运行中的 HUD 实例提取并出待译清单
 *   npm run adapt:version -- --version 2.43.0 --bundle path/main.js    # 离线按界面包提取、登记指纹并出待译清单
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUPPORTED_BUNDLES } from '../dist/core/bundle.js';
import { DEFAULT_APP, DEFAULT_PROFILE, appVersion } from './extract-ui-strings.mjs';
import { compareVersions } from './release-scope.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function parseOption(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new Error(`参数 ${name} 缺少有效值`);
  }
  return value;
}

export async function inspectAdaptationState({
  projectRoot = root,
  appPath = DEFAULT_APP,
  profilePath = DEFAULT_PROFILE,
  targetVersion,
} = {}) {
  const installedVersion = await appVersion(appPath);
  const version = targetVersion ?? installedVersion;
  const supportedVersions = [...SUPPORTED_BUNDLES.keys()].sort(compareVersions);
  const latestSupportedVersion = supportedVersions.at(-1);

  let manifestVersions = {};
  try {
    const manifest = JSON.parse(await readFile(join(projectRoot, 'assets', 'ui-extraction-manifest.json'), 'utf8'));
    manifestVersions = manifest?.versions ?? {};
  } catch {}

  const snapshotPath = version ? join(projectRoot, 'ui-strings', `${version}.json`) : undefined;
  const inSupportedBundles = Boolean(version && SUPPORTED_BUNDLES.has(version));
  const inManifest = Boolean(version && Object.hasOwn(manifestVersions, version));
  const hasLocalSnapshot = Boolean(snapshotPath && existsSync(snapshotPath));
  const needsAdaptation = Boolean(version && (!inSupportedBundles || !inManifest));

  return {
    appPath,
    profilePath,
    installedVersion: installedVersion ?? null,
    targetVersion: version ?? null,
    latestSupportedVersion: latestSupportedVersion ?? null,
    inSupportedBundles,
    inManifest,
    hasLocalSnapshot,
    snapshotPath: snapshotPath ?? null,
    needsAdaptation,
  };
}

function runNodeScript(scriptPath, scriptArgs, cwd) {
  const result = spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
    cwd,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`步骤失败：node ${scriptPath} ${scriptArgs.join(' ')}（退出码 ${result.status ?? '?'}）`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const checkOnly = argv.includes('--check');
  const asJson = argv.includes('--json');
  const forceExtract = argv.includes('--extract');
  const appPath = parseOption(argv, '--app') ?? DEFAULT_APP;
  const profilePath = parseOption(argv, '--profile') ?? DEFAULT_PROFILE;
  const explicitVersion = parseOption(argv, '--version');
  const bundlePath = parseOption(argv, '--bundle');
  const i18nPath = parseOption(argv, '--i18n');
  const i18nZhPath = parseOption(argv, '--i18n-zh');

  const state = await inspectAdaptationState({
    projectRoot: root,
    appPath,
    profilePath,
    targetVersion: explicitVersion,
  });

  if (checkOnly) {
    if (asJson) {
      process.stdout.write(JSON.stringify(state, null, 2) + '\n');
    } else {
      console.log('AntigravityBox 本地版本适配巡检');
      console.log(`  安装目录：${state.appPath}`);
      console.log(`  本机版本：${state.installedVersion ?? '未检测到（可用 --app 或 --version 指定）'}`);
      console.log(`  目标版本：${state.targetVersion ?? '未知'}`);
      console.log(`  已支持最高版本：${state.latestSupportedVersion ?? '无'}`);
      console.log(`  SUPPORTED_BUNDLES 登记：${state.inSupportedBundles ? '已登记' : '未登记'}`);
      console.log(`  提取清单 manifest 登记：${state.inManifest ? '已登记' : '未登记'}`);
      console.log(`  本地 ui-strings 快照：${state.hasLocalSnapshot ? '已存在' : '缺失'}`);
      console.log(`  结论：${state.needsAdaptation ? '需要执行新版适配（运行 npm run adapt:version）' : '当前目标版本已完成登记'}`);
    }
    return;
  }

  if (!state.targetVersion) {
    throw new Error('未能自动探测本机 Antigravity 版本；请传入 --version <x.y.z>（以及可选的 --bundle <main.js>）');
  }

  const version = state.targetVersion;
  const shouldExtract = forceExtract || Boolean(bundlePath) || !state.hasLocalSnapshot || !state.inSupportedBundles || !state.inManifest;
  if (shouldExtract) {
    console.log(`\n▶ [1/3] 提取 Antigravity ${version} 界面文案并登记指纹`);
    const extractArgs = ['--version', version, '--register-bundle'];
    if (bundlePath) {
      extractArgs.push('--bundle', resolve(bundlePath));
      if (i18nPath) extractArgs.push('--i18n', resolve(i18nPath));
      if (i18nZhPath) extractArgs.push('--i18n-zh', resolve(i18nZhPath));
    } else {
      extractArgs.push('--app', appPath, '--profile', profilePath);
    }
    runNodeScript(join(root, 'tools', 'extract-ui-strings.mjs'), extractArgs, root);
    console.log('\n▶ 重新构建 dist/core/bundle.js 以加载新登记指纹');
    runNodeScript(join(root, 'tools', 'build.mjs'), [], root);
  } else {
    console.log(`\n▶ [1/3] Antigravity ${version} 已登记且本地快照存在，跳过提取（如需重提请加 --extract）`);
  }

  const reportsDir = join(root, 'reports');
  await mkdir(reportsDir, { recursive: true });
  const pendingOut = parseOption(argv, '--pending-out') ?? join(reportsDir, `pending-${version}.json`);

  console.log(`\n▶ [2/3] 生成覆盖率报告与待译清单：${pendingOut}`);
  const coverageArgs = ['--version', version, '--pending-out', pendingOut];
  if (bundlePath) coverageArgs.push('--bundle', resolve(bundlePath));
  runNodeScript(join(root, 'tools', 'coverage-report.mjs'), coverageArgs, root);

  console.log('\n▶ [3/3] 校验模型目录与公开价格表一致性');
  runNodeScript(join(root, 'tools', 'sync-pricing-feed.mjs'), [], root);

  let pendingCount = 0;
  try {
    const pending = JSON.parse(await readFile(pendingOut, 'utf8'));
    pendingCount = Array.isArray(pending?.entries) ? pending.entries.length : 0;
  } catch {}

  console.log('\n══════════════════════════════════════════════');
  console.log(`  Antigravity ${version} 适配流水线完成`);
  console.log('══════════════════════════════════════════════');
  if (pendingCount > 0) {
    console.log(`待补译词条：${pendingCount} 条（已输出至 ${pendingOut}）`);
    console.log('下一步：填写译文后执行：');
    console.log(`  npm run merge:l10n -- --version ${version} --input "${pendingOut}" --out dict/base.json`);
    console.log('  npm run build && npm run verify && npm test');
  } else {
    console.log('待补译词条：0 条（当前版本词典覆盖完整）');
    console.log('下一步：执行 npm run verify && npm test 完成回归验证');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
