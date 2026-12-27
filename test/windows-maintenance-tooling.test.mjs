import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildElectronBuilderArgs, resolveElectronDist, writeSha256Sidecar } from '../tools/package-win.mjs';
import { pathsEqualCanonical, resolveCanonicalPath } from '../dist/windows/paths.js';

test('package-win 能复用本地 electron/dist、禁用隐式发布并生成标准 SHA-256 校验文件', async () => {
  const dist = resolveElectronDist();
  assert.equal(dist, 'node_modules/electron/dist');

  const builderArgs = buildElectronBuilderArgs();
  const publishIdx = builderArgs.indexOf('--publish');
  assert.ok(publishIdx >= 0, 'electron-builder 参数必须显式包含 --publish');
  assert.equal(builderArgs[publishIdx + 1], 'never');
  assert.ok(builderArgs.includes('--config.electronDist=node_modules/electron/dist'));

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

test('pathsEqualCanonical 兼容 Windows 8.3 短路径与 realpath 长路径（含缺失叶节点）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-shortpath-regression-'));
  try {
    const longParent = join(dir, 'runneradmin_long_segment');
    await mkdir(longParent, { recursive: true });
    const realParent = await realpath(longParent);
    const existingLong = join(realParent, 'settings.json');
    await writeFile(existingLong, '{}', 'utf8');

    const missingLong = join(realParent, 'not-created-yet', 'hooks.json');
    const otherLong = join(realParent, 'other.json');

    let shortParent = longParent;
    if (process.platform === 'win32') {
      const probe = spawnSync(
        'cmd.exe',
        ['/d', '/c', `for %I in ("${longParent}") do @echo %~sI`],
        { encoding: 'utf8', windowsVerbatimArguments: true },
      );
      const candidate = (probe.stdout || '').trim().replace(/^"+|"+$/g, '');
      if (probe.status === 0 && candidate) shortParent = candidate;
    }

    assert.equal(await resolveCanonicalPath(join(shortParent, 'settings.json')), existingLong);
    assert.equal(await pathsEqualCanonical(join(shortParent, 'settings.json'), existingLong), true);
    assert.equal(await pathsEqualCanonical(join(shortParent, 'not-created-yet', 'hooks.json'), missingLong), true);
    assert.equal(await pathsEqualCanonical(join(shortParent, 'settings.json'), otherLong), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
