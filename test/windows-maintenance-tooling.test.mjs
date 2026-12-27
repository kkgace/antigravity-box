import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveElectronDist, writeSha256Sidecar } from '../tools/package-win.mjs';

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
