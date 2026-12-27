/**
 * AntigravityBox — Google 主题插件（L1 官方插件）安装/卸载与状态检测。
 * 仅管理 <geminiDir>/config/plugins/agbox-google-theme 目录，绝不修改 config.json 或官方安装包。
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicRenameWithRetry,
  isOwnedByCurrentUser,
  pathsEqual,
  safeOpenFlagsNoFollow,
  unlinkWithRetry,
} from './platform/index.js';

export const GOOGLE_THEME_PLUGIN_DIR = 'agbox-google-theme';
export const GOOGLE_THEME_CUSTOMIZATION_URL = 'customization://agbox-google-theme';

const THEME_PLUGIN_FILES = [
  'plugin.json',
  'assets/logo.svg',
  'assets/home-aura.svg',
  'themes/google-light.json',
  'themes/google-dark.json',
] as const;

export interface GoogleThemePluginStatus {
  installed: boolean;
  pluginDirName: string;
  installPath: string;
  customizationUrl: string;
  version: string | null;
}

const here = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR_CANDIDATES = [
  join(here, '..', 'assets', 'theme-plugin'),
  join(here, '..', '..', 'assets', 'theme-plugin'),
];

/** 定位内置主题插件模板目录（兼容 dist/core、app.asar/dist/core 与源码目录）。 */
async function resolveTemplateDir(): Promise<string> {
  for (const candidate of TEMPLATE_DIR_CANDIDATES) {
    try {
      const stat = await lstat(join(candidate, 'plugin.json'));
      if (stat.isFile()) return candidate;
    } catch {
      // 尝试下一个候选目录
    }
  }
  throw new Error('未找到内置 Google 主题插件模板目录 assets/theme-plugin');
}

/** 校验根路径及目标路径链上不存在符号链接/重解析点或非预期条目类型，防止目录逃逸或误删外部文件。 */
async function assertNoSymlinkChain(dirPaths: string[], filePaths: string[] = []): Promise<void> {
  for (const p of dirPaths) {
    try {
      const info = await lstat(p);
      if (info.isSymbolicLink()) {
        throw new Error(`拒绝操作符号链接路径：${p}`);
      }
      if (!info.isDirectory() || !isOwnedByCurrentUser(info)) {
        throw new Error(`拒绝操作非目录或非当前用户路径：${p}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
  }
  for (const p of filePaths) {
    try {
      const info = await lstat(p);
      if (info.isSymbolicLink()) {
        throw new Error(`拒绝操作符号链接路径：${p}`);
      }
      if (!info.isFile() || !isOwnedByCurrentUser(info)) {
        throw new Error(`拒绝操作非常规文件或非当前用户路径：${p}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
  }
}

async function assertCanonicalPluginBoundary(rootGeminiDir: string, installPath: string): Promise<void> {
  const [realRoot, realInstall] = await Promise.all([
    realpath(rootGeminiDir),
    realpath(installPath),
  ]);
  const expected = join(realRoot, 'config', 'plugins', GOOGLE_THEME_PLUGIN_DIR);
  if (!pathsEqual(realInstall, expected)) {
    throw new Error(`拒绝操作符号链接路径：${installPath}`);
  }
}

async function readRegularFileNoFollow(filePath: string): Promise<Buffer> {
  const info = await lstat(filePath);
  if (info.isSymbolicLink()) {
    throw new Error(`拒绝操作符号链接路径：${filePath}`);
  }
  if (!info.isFile() || !isOwnedByCurrentUser(info)) {
    throw new Error(`拒绝读取非常规文件：${filePath}`);
  }
  const fh = await open(filePath, safeOpenFlagsNoFollow());
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat)) {
      throw new Error(`拒绝读取非常规文件：${filePath}`);
    }
    return await fh.readFile();
  } finally {
    await fh.close().catch(() => {});
  }
}

async function writeRegularFileNoFollow(
  destPath: string,
  content: Buffer,
  dirChain: string[],
): Promise<void> {
  await assertNoSymlinkChain(dirChain, [destPath]);
  const tmpPath = `${destPath}.${randomUUID()}.tmp`;
  const createFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(tmpPath, createFlags, 0o600);
    await fh.writeFile(content);
    await fh.sync();
    await fh.close();
    fh = null;
    await assertNoSymlinkChain(dirChain, [destPath]);
    await atomicRenameWithRetry(tmpPath, destPath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlinkWithRetry(tmpPath).catch(() => {});
    throw err;
  }
}

function getPluginPaths(geminiDir: string) {
  const rootGeminiDir = resolve(geminiDir);
  const configDir = join(rootGeminiDir, 'config');
  const pluginsDir = join(configDir, 'plugins');
  const installPath = join(pluginsDir, GOOGLE_THEME_PLUGIN_DIR);
  return { rootGeminiDir, configDir, pluginsDir, installPath };
}

/** 检测 Google 主题插件是否已完整安装（全部清单文件为常规非符号链接文件）。 */
export async function getGoogleThemePluginStatus(geminiDir: string): Promise<GoogleThemePluginStatus> {
  const { rootGeminiDir, configDir, pluginsDir, installPath } = getPluginPaths(geminiDir);
  const baseStatus: GoogleThemePluginStatus = {
    installed: false,
    pluginDirName: GOOGLE_THEME_PLUGIN_DIR,
    installPath,
    customizationUrl: GOOGLE_THEME_CUSTOMIZATION_URL,
    version: null,
  };

  try {
    const assetsDir = join(installPath, 'assets');
    const themesDir = join(installPath, 'themes');
    await assertNoSymlinkChain([rootGeminiDir, configDir, pluginsDir, installPath, assetsDir, themesDir]);
    const dirInfo = await lstat(installPath);
    if (!dirInfo.isDirectory()) return baseStatus;
    await assertCanonicalPluginBoundary(rootGeminiDir, installPath);

    for (const rel of THEME_PLUGIN_FILES) {
      const filePath = join(installPath, rel);
      const info = await lstat(filePath);
      if (info.isSymbolicLink() || !info.isFile() || !isOwnedByCurrentUser(info)) return baseStatus;
    }

    const rawManifest = (await readRegularFileNoFollow(join(installPath, 'plugin.json'))).toString('utf8');
    const manifest = JSON.parse(rawManifest) as { version?: unknown };
    return {
      ...baseStatus,
      installed: true,
      version: typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : null,
    };
  } catch {
    return baseStatus;
  }
}

/** 安装或覆盖更新内置 Google 主题插件到用户插件目录。 */
export async function installGoogleThemePlugin(geminiDir: string): Promise<GoogleThemePluginStatus> {
  const templateDir = await resolveTemplateDir();
  const { rootGeminiDir, configDir, pluginsDir, installPath } = getPluginPaths(geminiDir);
  const assetsDir = join(installPath, 'assets');
  const themesDir = join(installPath, 'themes');
  const dirChain = [rootGeminiDir, configDir, pluginsDir, installPath, assetsDir, themesDir];

  await assertNoSymlinkChain(dirChain);
  await mkdir(assetsDir, { recursive: true });
  await mkdir(themesDir, { recursive: true });
  await assertNoSymlinkChain(dirChain);
  await assertCanonicalPluginBoundary(rootGeminiDir, installPath);

  for (const rel of THEME_PLUGIN_FILES) {
    const srcPath = join(templateDir, rel);
    const destPath = join(installPath, rel);
    const content = await readRegularFileNoFollow(srcPath);
    await writeRegularFileNoFollow(destPath, content, dirChain);
  }

  return getGoogleThemePluginStatus(geminiDir);
}

/** 仅卸载 agbox-google-theme 目录本身，绝不触碰其他插件或 config.json。 */
export async function uninstallGoogleThemePlugin(geminiDir: string): Promise<GoogleThemePluginStatus> {
  const { rootGeminiDir, configDir, pluginsDir, installPath } = getPluginPaths(geminiDir);
  const assetsDir = join(installPath, 'assets');
  const themesDir = join(installPath, 'themes');
  await assertNoSymlinkChain([rootGeminiDir, configDir, pluginsDir, installPath, assetsDir, themesDir]);
  const exists = await lstat(installPath).then(() => true).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return false;
    throw err;
  });
  if (exists) {
    await assertCanonicalPluginBoundary(rootGeminiDir, installPath);
    await rm(installPath, { recursive: true, force: true });
  }
  return getGoogleThemePluginStatus(geminiDir);
}
