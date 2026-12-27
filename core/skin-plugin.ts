/**
 * AntigravityBox — Google 主题插件（L1 官方插件）安装/卸载与状态检测。
 * 仅管理 <geminiDir>/config/plugins/agbox-google-theme 目录，绝不修改 config.json 或官方安装包。
 */
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** 校验目标路径链上不存在符号链接，防止目录逃逸或误删外部文件。 */
async function assertNoSymlinkChain(paths: string[]): Promise<void> {
  for (const p of paths) {
    try {
      const info = await lstat(p);
      if (info.isSymbolicLink()) {
        throw new Error(`拒绝操作符号链接路径：${p}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
  }
}

function getPluginPaths(geminiDir: string) {
  const configDir = join(geminiDir, 'config');
  const pluginsDir = join(configDir, 'plugins');
  const installPath = join(pluginsDir, GOOGLE_THEME_PLUGIN_DIR);
  return { configDir, pluginsDir, installPath };
}

/** 检测 Google 主题插件是否已完整安装（全部清单文件为常规非符号链接文件）。 */
export async function getGoogleThemePluginStatus(geminiDir: string): Promise<GoogleThemePluginStatus> {
  const { configDir, pluginsDir, installPath } = getPluginPaths(geminiDir);
  const baseStatus: GoogleThemePluginStatus = {
    installed: false,
    pluginDirName: GOOGLE_THEME_PLUGIN_DIR,
    installPath,
    customizationUrl: GOOGLE_THEME_CUSTOMIZATION_URL,
    version: null,
  };

  try {
    await assertNoSymlinkChain([configDir, pluginsDir, installPath]);
    const dirInfo = await lstat(installPath);
    if (!dirInfo.isDirectory()) return baseStatus;

    for (const rel of THEME_PLUGIN_FILES) {
      const filePath = join(installPath, rel);
      const info = await lstat(filePath);
      if (info.isSymbolicLink() || !info.isFile()) return baseStatus;
    }

    const rawManifest = await readFile(join(installPath, 'plugin.json'), 'utf8');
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
  const { configDir, pluginsDir, installPath } = getPluginPaths(geminiDir);
  const assetsDir = join(installPath, 'assets');
  const themesDir = join(installPath, 'themes');

  await assertNoSymlinkChain([configDir, pluginsDir, installPath, assetsDir, themesDir]);
  await mkdir(assetsDir, { recursive: true });
  await mkdir(themesDir, { recursive: true });
  await assertNoSymlinkChain([configDir, pluginsDir, installPath, assetsDir, themesDir]);

  for (const rel of THEME_PLUGIN_FILES) {
    const srcPath = join(templateDir, rel);
    const destPath = join(installPath, rel);
    await assertNoSymlinkChain([destPath]);
    const content = await readFile(srcPath);
    await writeFile(destPath, content);
  }

  return getGoogleThemePluginStatus(geminiDir);
}

/** 仅卸载 agbox-google-theme 目录本身，绝不触碰其他插件或 config.json。 */
export async function uninstallGoogleThemePlugin(geminiDir: string): Promise<GoogleThemePluginStatus> {
  const { configDir, pluginsDir, installPath } = getPluginPaths(geminiDir);
  await assertNoSymlinkChain([configDir, pluginsDir, installPath]);
  await rm(installPath, { recursive: true, force: true });
  return getGoogleThemePluginStatus(geminiDir);
}
