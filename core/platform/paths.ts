// Ported from Enzoo404/gravitybox (MIT License) — https://github.com/Enzoo404/gravitybox
// Windows adaptation: AntigravityBox project（保留 AntigravityBox 既有数据目录以兼容老用户配置与账本）。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export interface AntigravityLayout {
  appPath: string;
  executableName: string;
  executablePath: string;
  resourcesDir: string;
  asarPath: string;
  asarUnpackedPath: string;
  languageServerPath: string;
  infoPlistPath: string | null;
  codeResourcesPath: string | null;
}

export function isWindows(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

export function isMacOS(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin';
}

function pathFor(platform: NodeJS.Platform): typeof win32 | typeof posix {
  return platform === 'win32' ? win32 : posix;
}

/**
 * 默认用户漫游配置目录：
 * - Windows: %APPDATA% (回退 <home>\AppData\Roaming)
 * - macOS: ~/Library/Application Support
 */
export function defaultAppSupportDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = pathFor(platform);
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    return appData || p.join(home, 'AppData', 'Roaming');
  }
  return p.join(home, 'Library', 'Application Support');
}

/**
 * 默认 AntigravityBox 持久化状态目录（保留与 v0.1.0 兼容的目录名及环境变量覆盖）：
 * - Windows: %APPDATA%\AntigravityBox
 */
export function defaultGravityBoxStateDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.ANTIGRAVITYBOX_STATE_DIR_OVERRIDE?.trim() || env.AGRAVITYBOX_STATE_DIR_OVERRIDE?.trim();
  if (override) return override;
  return pathFor(platform).join(defaultAppSupportDir(home, env, platform), 'AntigravityBox');
}

/**
 * 默认 AntigravityBox 缓存目录：
 * - Windows: %LOCALAPPDATA%\AntigravityBox
 */
export function defaultGravityBoxCacheDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.ANTIGRAVITYBOX_CACHE_DIR_OVERRIDE?.trim() || env.AGRAVITYBOX_CACHE_DIR_OVERRIDE?.trim();
  if (override) return override;
  const p = pathFor(platform);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || p.join(home, 'AppData', 'Local');
    return p.join(localAppData, 'AntigravityBox');
  }
  return p.join(home, 'Library', 'Caches', 'AntigravityBox');
}

/** 默认 Antigravity 用户数据目录（%APPDATA%\Antigravity）。 */
export function defaultAntigravityProfileDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  name: string = 'Antigravity',
): string {
  return pathFor(platform).join(defaultAppSupportDir(home, env, platform), name);
}

/** 默认回收站/隔离暂存目录。 */
export function defaultTrashDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = pathFor(platform);
  if (platform === 'win32') {
    return p.join(defaultGravityBoxCacheDir(home, env, platform), 'maintenance-trash');
  }
  return p.join(home, '.Trash');
}

/** Antigravity 候选安装父目录列表（覆盖 Per-User Programs、Program Files 与 x86）。 */
export function defaultAntigravityInstallDirs(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') {
    return ['/Applications'];
  }
  const p = win32;
  const localAppData = env.LOCALAPPDATA?.trim() || p.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)';
  const raw = [p.join(localAppData, 'Programs'), programFiles, programFilesX86];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of raw) {
    if (!dir) continue;
    const key = normalizePathForCompare(dir, 'win32');
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(dir);
    }
  }
  return dirs;
}

/** 默认 Antigravity 安装目录探测（Windows 优先探测真实存在的 Antigravity.exe）。 */
export function defaultAntigravityAppPath(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  existsFn: (path: string) => boolean = existsSync,
): string {
  if (platform !== 'win32') {
    return '/Applications/Antigravity.app';
  }
  const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, 'AppData', 'Local');
  const dirs = defaultAntigravityInstallDirs(home, env, 'win32');
  const candidates = [
    win32.join(localAppData, 'Programs', 'antigravity'),
    ...dirs.map((dir) => win32.join(dir, 'Antigravity')),
  ];
  for (const candidate of candidates) {
    if (existsFn(win32.join(candidate, 'Antigravity.exe'))) {
      return candidate;
    }
  }
  for (const candidate of candidates) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? win32.join(localAppData, 'Programs', 'antigravity');
}

/** 解析 macOS (.app) 或 Windows 安装目录内部布局。 */
export function antigravityLayout(
  appPath: string,
  platform: NodeJS.Platform = process.platform,
): AntigravityLayout {
  if (platform === 'win32') {
    const p = win32;
    const resourcesDir = p.join(appPath, 'resources');
    return {
      appPath,
      executableName: 'Antigravity.exe',
      executablePath: p.join(appPath, 'Antigravity.exe'),
      resourcesDir,
      asarPath: p.join(resourcesDir, 'app.asar'),
      asarUnpackedPath: p.join(resourcesDir, 'app.asar.unpacked'),
      languageServerPath: p.join(resourcesDir, 'bin', 'language_server.exe'),
      infoPlistPath: null,
      codeResourcesPath: null,
    };
  }
  const p = posix;
  const resourcesDir = p.join(appPath, 'Contents', 'Resources');
  return {
    appPath,
    executableName: 'Antigravity',
    executablePath: p.join(appPath, 'Contents', 'MacOS', 'Antigravity'),
    resourcesDir,
    asarPath: p.join(resourcesDir, 'app.asar'),
    asarUnpackedPath: p.join(resourcesDir, 'app.asar.unpacked'),
    languageServerPath: p.join(resourcesDir, 'bin', 'language_server'),
    infoPlistPath: p.join(appPath, 'Contents', 'Info.plist'),
    codeResourcesPath: p.join(appPath, 'Contents', '_CodeSignature', 'CodeResources'),
  };
}

/** 跨平台路径规范化比较字符串。 */
export function normalizePathForCompare(
  p: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!p) return '';
  if (platform === 'win32') {
    let cleaned = p;
    if (/^\\\\\?\\UNC\\/i.test(cleaned)) {
      cleaned = '\\\\' + cleaned.slice(8);
    } else if (/^\/\/\?\/UNC\//i.test(cleaned)) {
      cleaned = '//' + cleaned.slice(8);
    } else if (/^\\\\\?\\/.test(cleaned) || /^\/\/\?\//.test(cleaned)) {
      cleaned = cleaned.slice(4);
    }
    let normalized = win32.normalize(cleaned).replaceAll('\\', '/');
    while (normalized.length > 1 && normalized.endsWith('/')) {
      if (/^[a-zA-Z]:\/$/.test(normalized)) break;
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }
  let normalized = posix.normalize(p);
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** 跨平台路径相等判断。 */
export function pathsEqual(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!a || !b) return false;
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

/** 判断 child 是否严格位于 parent 目录之下（安全处理大小写、分隔符与前缀碰撞）。 */
export function isPathUnder(
  child: string,
  parent: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normChild = normalizePathForCompare(child, platform);
  const normParent = normalizePathForCompare(parent, platform);
  if (!normChild || !normParent || normChild === normParent) return false;
  const prefix = normParent.endsWith('/') ? normParent : `${normParent}/`;
  return normChild.startsWith(prefix);
}
