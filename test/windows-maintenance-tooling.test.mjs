import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_APP, DEFAULT_PROFILE, appVersion } from '../tools/extract-ui-strings.mjs';
import { inspectAdaptationState } from '../tools/adapt-version.mjs';
import { resolveElectronDist, writeSha256Sidecar } from '../tools/package-win.mjs';

test('extract-ui-strings 默认路径遵循当前平台，appVersion 支持 Windows resources/app/package.json', async () => {
  if (process.platform === 'win32') {
    assert.equal(DEFAULT_APP.startsWith('/Applications/'), false, 'Windows 下不应硬编码 macOS 安装路径');
    assert.equal(DEFAULT_PROFILE.includes('Library/Application Support'), false, 'Windows 下不应硬编码 macOS 配置目录');
  }
  const dir = await mkdtemp(join(tmpdir(), 'gb-win-appver-'));
  try {
    await mkdir(join(dir, 'resources', 'app'), { recursive: true });
    await writeFile(join(dir, 'resources', 'app', 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.43.0' }), 'utf8');
    const detected = await appVersion(dir);
    assert.equal(detected, '2.43.0');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('adapt-version inspectAdaptationState 能准确判断已支持版本与未支持版本', async () => {
  const supported = await inspectAdaptationState({ targetVersion: '2.42.0' });
  assert.equal(supported.targetVersion, '2.42.0');
  assert.equal(supported.inSupportedBundles, true);
  assert.equal(supported.inManifest, true);
  assert.equal(supported.needsAdaptation, false);

  const future = await inspectAdaptationState({ targetVersion: '9.99.0' });
  assert.equal(future.targetVersion, '9.99.0');
  assert.equal(future.inSupportedBundles, false);
  assert.equal(future.inManifest, false);
  assert.equal(future.needsAdaptation, true);
});

test('package-win 能复用本地 electron/dist 并生成标准 SHA-256 校验文件', async () => {
  const dist = resolveElectronDist();
  assert.equal(dist, 'node_modules/electron/dist');

  const dir = await mkdtemp(join(tmpdir(), 'gb-sha256-'));
  try {
    const dummy = join(dir, 'AntigravityBox-Setup-0.2.3-x64.exe');
    await writeFile(dummy, 'antigravitybox-installer-bytes', 'utf8');
    const result = await writeSha256Sidecar(dummy);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    assert.equal(result.bytes, 30);
    const sidecar = await readFile(result.sidecarPath, 'utf8');
    assert.equal(sidecar, `${result.sha256}  AntigravityBox-Setup-0.2.3-x64.exe\n`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
