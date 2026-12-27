// AntigravityBox build: clean dist + tsc compile + static assets staging.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url)) + '/..';
const dist = join(root, 'dist');

// 清理旧构建产物，避免已移除模块或静态资源残留进安装包。
rmSync(dist, { recursive: true, force: true });

const tsc = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], {
  cwd: root, stdio: 'inherit',
});
if (tsc.status !== 0) process.exit(tsc.status ?? 1);

// Runtime injection scripts (CDP) and renderer stay as static files next to dist.
mkdirSync(dist, { recursive: true });
cpSync(join(root, 'package.json'), join(dist, 'package.json'));
for (const dir of ['runtime', 'assets', 'renderer']) {
  const src = join(root, dir);
  const dest = join(dist, dir);
  if (existsSync(src)) {
    cpSync(src, dest, { recursive: true });
    console.log(`staged ${dir}/ -> dist/${dir}/`);
  }
}
// preload 是 CommonJS 静态文件，tsc 不会搬运；主进程从 dist/electron/preload.cjs 加载。
{
  const src = join(root, 'electron', 'preload.cjs');
  const dest = join(dist, 'electron', 'preload.cjs');
  mkdirSync(join(dist, 'electron'), { recursive: true });
  cpSync(src, dest);
  console.log('staged electron/preload.cjs -> dist/electron/preload.cjs');
}
// 生成 CDP 注入包 dist/core/hud-runtime.js（独立 HUD）与 dist/core/skin.js（L2 皮肤增强层）。
const { copyRuntime } = await import('./copy-runtime.mjs');
await copyRuntime(join(dist, 'core'));
console.log('generated dist/core/hud-runtime.js & dist/core/skin.js');
console.log('build complete');
