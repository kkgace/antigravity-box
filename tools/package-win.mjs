#!/usr/bin/env node
/**
 * AntigravityBox — Windows NSIS 一键打包脚本。
 *
 * 相比直接调用 electron-builder：
 *   1. 默认先跑全量验收（CI 环境可传 --skip-accept 仅跑打包，由 CI 前置步骤跑 build/verify/test）
 *   2. 自动探测并使用本地 node_modules/electron/dist，避免 electron-builder 重复下载 Electron 卡死
 *   3. 自动生成与安装包同名的 .sha256 校验文件（格式：<sha256>  <filename>）
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

/** 若本地已安装完整 Electron 二进制目录，则返回其相对路径供 electron-builder 直接复用。 */
export function resolveElectronDist(projectRoot = root) {
  const candidate = join(projectRoot, 'node_modules', 'electron', 'dist');
  const exe = process.platform === 'win32' ? join(candidate, 'electron.exe') : candidate;
  return existsSync(exe) ? 'node_modules/electron/dist' : undefined;
}

/** 构造传给 electron-builder 的参数（显式禁用隐式发布，避免 CI=true 下因无 GH_TOKEN 失败）。 */
export function buildElectronBuilderArgs(projectRoot = root) {
  const args = ['--win', 'nsis', '--publish', 'never'];
  const electronDist = resolveElectronDist(projectRoot);
  if (electronDist) {
    args.push(`--config.electronDist=${electronDist}`);
  }
  return args;
}

/** 计算文件 SHA-256 并写入 `<file>.sha256` 校验文件。 */
export async function writeSha256Sidecar(filePath) {
  const content = await readFile(filePath);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const sidecarPath = `${filePath}.sha256`;
  const line = `${sha256}  ${basename(filePath)}\n`;
  await writeFile(sidecarPath, line, 'ascii');
  return { sha256, sidecarPath, bytes: content.length };
}

function runCommand(cmd, args, cwd) {
  const result = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
  });
  if (result.status !== 0) {
    throw new Error(`命令执行失败：${cmd} ${args.join(' ')}（退出码 ${result.status ?? '?'}）`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const skipAccept = argv.includes('--skip-accept');
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;

  if (!skipAccept) {
    runCommand(process.execPath, [join(root, 'tools', 'acceptance.mjs')], root);
  }

  const builderBin = join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder',
  );
  const builderArgs = buildElectronBuilderArgs(root);
  const electronDist = resolveElectronDist(root);
  if (electronDist) {
    console.log(`复用本地 Electron 分发目录：${electronDist}`);
  }

  runCommand(builderBin, builderArgs, root);

  const installerPath = join(root, 'release', `AntigravityBox-Setup-${version}-x64.exe`);
  if (!existsSync(installerPath)) {
    throw new Error(`未找到预期安装包产物：${installerPath}`);
  }
  const checksum = await writeSha256Sidecar(installerPath);
  console.log(`\n打包完成：${installerPath} (${(checksum.bytes / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`SHA-256：${checksum.sha256}`);
  console.log(`校验文件：${checksum.sidecarPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
