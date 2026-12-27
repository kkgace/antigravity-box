/**
 * AntigravityBox — agy CLI 本地凭据探测与安全联动同步适配器（P0-2）。
 *
 * 设计原则：
 * 1. 非侵入探测：仅同步本机已存在的 agy CLI 凭据文件/凭据项，找不到时优雅跳过并返回结构化非致命提示；
 * 2. 路径与重解析点安全：逐层 lstat 校验祖先目录与目标文件（拒绝符号链接/NTFS Junction），并用 realpath 锁死可信根边界；
 * 3. 原子写盘与可撤回备份：写前将原内容备份至 stateDir（Windows 下经 DPAPI 加密保护），通过 atomicText 落盘，支持安全撤回；
 * 4. 严格遵守 Windows 凭据管理器 2560 字节硬上限。
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { atomicJson, atomicText, sanitizeError } from './files.js';
import {
  WINDOWS_CRED_MAX_BYTES,
  buildGoOauthPayload,
  encodeKeychainOauthPayload,
  type KeychainAdapter,
  type KeychainSyncAccount,
} from './account-keychain.js';
import {
  defaultAppSupportDir,
  isOwnedByCurrentUser,
  isPathUnder,
  isWindows,
  normalizePathForCompare,
  pathsEqual,
} from './platform/index.js';
import { defaultGeminiDir } from '../windows/paths.js';
import {
  defaultWindowsCredentialProtector,
  ensurePrivateDirAcl,
  type CredentialProtector,
} from '../windows/dpapi.js';

export type AgyCliSyncStatus =
  | 'synced'
  | 'partial'
  | 'not_found'
  | 'disabled'
  | 'failed';

export type AgyCliWarningCode =
  | 'reparse_point_blocked'
  | 'outside_trusted_root'
  | 'non_regular_file'
  | 'ownership_mismatch'
  | 'write_failed'
  | 'backup_failed'
  | 'keychain_too_large'
  | 'keychain_failed'
  | 'external_change';

export interface AgyCliSyncWarning {
  path: string;
  code: AgyCliWarningCode;
  message: string;
}

export interface AgyCliDiscoveredTarget {
  path: string;
  trustedRoot: string;
  source: 'gemini' | 'appdata' | 'custom';
  exists: boolean;
  safe: boolean;
  reason?: AgyCliWarningCode;
  currentEmail?: string | null;
}

export interface AgyCliBackupEntry {
  path: string;
  trustedRoot: string;
  existedBefore: boolean;
  before: string | null;
  beforeDigest: string | null;
  afterDigest: string;
  afterEmail: string;
  afterRefreshDigest?: string;
}

export interface AgyCliKeychainBackupEntry {
  service: string;
  account: string;
  before: string | null;
  afterDigest: string;
}

export interface AgyCliBackupRecord {
  version: 1;
  status: 'active' | 'restored';
  createdAt: string;
  restoredAt?: string;
  targetEmail: string;
  entries: AgyCliBackupEntry[];
  keychainEntries?: AgyCliKeychainBackupEntry[];
}

export interface AgyCliSyncResult {
  status: AgyCliSyncStatus;
  enabled: boolean;
  syncedPaths: string[];
  skippedPaths: string[];
  warnings: AgyCliSyncWarning[];
  backupPath: string | null;
  keychainSynced: boolean;
  message: string;
}

export interface AgyCliProbeSummary {
  detected: boolean;
  safeTargetCount: number;
  targets: AgyCliDiscoveredTarget[];
}

export interface AgyCliCandidateOptions {
  homeDir?: string;
  geminiDir?: string;
  appDataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** 仅用于隔离单元测试注入候选路径，严禁透传 IPC 参数。 */
  extraTargets?: Array<{ path: string; trustedRoot: string }>;
}

export interface AgyCliSyncOptions extends AgyCliCandidateOptions {
  enabled?: boolean;
  stateDir: string;
  credentialProtector?: CredentialProtector | null;
  /** 可选 Windows 凭据管理器联动目标（仅当本机已存在同名 CLI 凭据时才更新，严格执行 2560B 上限）。 */
  keychain?: KeychainAdapter;
  keychainTargets?: Array<{ service: string; account: string }>;
}

const BACKUP_FILENAME = 'agy-cli-sync-backup.json';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function tryExtractEmailFromCliJson(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, any>;
    const candidate = parsed?.token?.email ?? parsed?.id_token_email ?? parsed?.email;
    if (typeof candidate === 'string' && /^[^\s@]+@[^\s@]+$/.test(candidate.trim())) {
      return candidate.trim();
    }
  } catch {
    // 非 JSON 或结构不匹配时忽略
  }
  return null;
}

/**
 * 枚举 `%USERPROFILE%\.gemini` 与 `%APPDATA%` 下常见的 agy CLI 凭据文件路径（去重）。
 */
export function resolveAgyCliCandidateTargets(
  options: AgyCliCandidateOptions = {},
): Array<{ path: string; trustedRoot: string; source: 'gemini' | 'appdata' | 'custom' }> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const geminiRoot = resolve(
    options.geminiDir
      ?? (options.homeDir ? join(home, '.gemini') : defaultGeminiDir()),
  );
  const appDataRoot = resolve(
    options.appDataDir ?? defaultAppSupportDir(home, env, platform),
  );

  const raw: Array<{ path: string; trustedRoot: string; source: 'gemini' | 'appdata' | 'custom' }> = [
    { path: join(geminiRoot, 'antigravity-cli', 'antigravity-oauth-token'), trustedRoot: geminiRoot, source: 'gemini' },
    { path: join(geminiRoot, 'jetski-standalone-oauth-token'), trustedRoot: geminiRoot, source: 'gemini' },
    { path: join(geminiRoot, 'agy', 'oauth-token.json'), trustedRoot: geminiRoot, source: 'gemini' },
    { path: join(geminiRoot, 'agy', 'credentials.json'), trustedRoot: geminiRoot, source: 'gemini' },
    { path: join(appDataRoot, 'agy', 'oauth-token.json'), trustedRoot: appDataRoot, source: 'appdata' },
    { path: join(appDataRoot, 'agy', 'credentials.json'), trustedRoot: appDataRoot, source: 'appdata' },
    { path: join(appDataRoot, 'antigravity-cli', 'antigravity-oauth-token'), trustedRoot: appDataRoot, source: 'appdata' },
  ];

  if (Array.isArray(options.extraTargets)) {
    for (const extra of options.extraTargets) {
      if (extra?.path && extra?.trustedRoot) {
        raw.push({
          path: resolve(extra.path),
          trustedRoot: resolve(extra.trustedRoot),
          source: 'custom',
        });
      }
    }
  }

  const seen = new Set<string>();
  const deduped: Array<{ path: string; trustedRoot: string; source: 'gemini' | 'appdata' | 'custom' }> = [];
  for (const item of raw) {
    const key = normalizePathForCompare(item.path, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

/**
 * 同步前安全校验：
 * 1. 验证 target 位于 trustedRoot 之下；
 * 2. 沿 trustedRoot → 父目录 → 目标文件逐层 lstat，拦截符号链接与 Windows NTFS Junction（重解析点）；
 * 3. 验证目标为当前用户所属常规文件；
 * 4. 通过 realpath 核对父目录与目标文件均未逃逸出 trustedRoot。
 */
export async function verifySafeCliTargetPath(
  targetPath: string,
  trustedRoot: string,
  platform: NodeJS.Platform = process.platform,
): Promise<
  | { exists: false; safe: true }
  | { exists: true; safe: true }
  | { exists: true; safe: false; code: AgyCliWarningCode; message: string }
> {
  const resolvedRoot = resolve(trustedRoot);
  const resolvedTarget = resolve(targetPath);

  if (!isPathUnder(resolvedTarget, resolvedRoot, platform)) {
    return {
      exists: true,
      safe: false,
      code: 'outside_trusted_root',
      message: '目标路径超出受信任配置目录边界，已跳过写入',
    };
  }

  // 检查可信根目录本身是否为重解析点
  const rootStat = await lstat(resolvedRoot).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootStat) {
    return { exists: false, safe: true };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      exists: true,
      safe: false,
      code: 'reparse_point_blocked',
      message: '配置根目录为符号链接/重解析点或非目录，已安全跳过',
    };
  }

  // 逐级检查从 trustedRoot 到目标文件之间的所有祖先目录与叶节点
  const rel = relative(resolvedRoot, resolvedTarget);
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = resolvedRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    const isLeaf = i === segments.length - 1;
    const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) {
      return { exists: false, safe: true };
    }
    if (st.isSymbolicLink()) {
      return {
        exists: true,
        safe: false,
        code: 'reparse_point_blocked',
        message: isLeaf
          ? '检测到 agy CLI 凭据文件为符号链接/重解析点，已拒绝写入'
          : '检测到 agy CLI 凭据父目录包含符号链接/重解析点，已拒绝写入',
      };
    }
    if (!isLeaf) {
      if (!st.isDirectory()) {
        return {
          exists: true,
          safe: false,
          code: 'non_regular_file',
          message: '凭据父路径不是有效目录，已跳过',
        };
      }
    } else {
      if (!st.isFile()) {
        return {
          exists: true,
          safe: false,
          code: 'non_regular_file',
          message: 'agy CLI 凭据目标不是常规文件，已跳过',
        };
      }
      if (!isOwnedByCurrentUser(st, platform)) {
        return {
          exists: true,
          safe: false,
          code: 'ownership_mismatch',
          message: 'agy CLI 凭据文件属主不匹配当前用户，已跳过',
        };
      }
    }
  }

  // realpath 边界二次校验（防 TOCTOU 或隐式重解析点逃逸）
  try {
    const [realRoot, realParent, realTarget] = await Promise.all([
      realpath(resolvedRoot),
      realpath(dirname(resolvedTarget)),
      realpath(resolvedTarget),
    ]);
    const parentInside = pathsEqual(realParent, realRoot, platform) || isPathUnder(realParent, realRoot, platform);
    const targetInside = isPathUnder(realTarget, realRoot, platform);
    if (!parentInside || !targetInside) {
      return {
        exists: true,
        safe: false,
        code: 'reparse_point_blocked',
        message: 'realpath 路径校验发现目录重解析逃逸，已拒绝写入',
      };
    }
  } catch {
    return {
      exists: true,
      safe: false,
      code: 'reparse_point_blocked',
      message: '无法核验 agy CLI 凭据真实路径，已安全跳过',
    };
  }

  return { exists: true, safe: true };
}

/**
 * 探测本机 agy CLI 凭据文件位置（纯只读，不暴露任何令牌明文）。
 */
export async function probeAgyCliTargets(
  options: AgyCliCandidateOptions = {},
): Promise<AgyCliProbeSummary> {
  const platform = options.platform ?? process.platform;
  const candidates = resolveAgyCliCandidateTargets(options);
  const targets: AgyCliDiscoveredTarget[] = [];

  for (const cand of candidates) {
    try {
      const check = await verifySafeCliTargetPath(cand.path, cand.trustedRoot, platform);
      if (!check.exists) continue;
      if (!check.safe) {
        targets.push({
          path: cand.path,
          trustedRoot: cand.trustedRoot,
          source: cand.source,
          exists: true,
          safe: false,
          reason: check.code,
          currentEmail: null,
        });
        continue;
      }
      const raw = await readFile(cand.path, 'utf8').catch(() => '');
      targets.push({
        path: cand.path,
        trustedRoot: cand.trustedRoot,
        source: cand.source,
        exists: true,
        safe: true,
        currentEmail: tryExtractEmailFromCliJson(raw),
      });
    } catch {
      // 单个候选探测异常不阻断其他路径
    }
  }

  const safeTargetCount = targets.filter(t => t.safe).length;
  return {
    detected: safeTargetCount > 0,
    safeTargetCount,
    targets,
  };
}

function resolveProtector(options: { credentialProtector?: CredentialProtector | null }): CredentialProtector | null {
  if (options.credentialProtector !== undefined) {
    return options.credentialProtector;
  }
  return isWindows() ? defaultWindowsCredentialProtector : null;
}

async function writeBackupRecord(
  backupPath: string,
  record: AgyCliBackupRecord,
  protector: CredentialProtector | null,
): Promise<void> {
  if (isWindows()) {
    await ensurePrivateDirAcl(dirname(backupPath)).catch(() => {});
  }
  if (protector) {
    const protectedPayload = await protector.protect(JSON.stringify(record));
    await atomicJson(backupPath, {
      version: 1,
      status: record.status,
      createdAt: record.createdAt,
      ...(record.restoredAt ? { restoredAt: record.restoredAt } : {}),
      targetEmail: record.targetEmail,
      entryCount: record.entries.length,
      protectedPayload,
    });
    await protector.hardenPath?.(backupPath).catch(() => {});
    return;
  }
  await atomicJson(backupPath, record);
}

export async function readAgyCliBackupRecord(
  stateDir: string,
  options?: { credentialProtector?: CredentialProtector | null },
): Promise<AgyCliBackupRecord | null> {
  const backupPath = join(stateDir, BACKUP_FILENAME);
  let raw: string;
  try {
    raw = await readFile(backupPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed?.protectedPayload === 'string') {
    const protector = resolveProtector(options ?? {});
    if (!protector) {
      throw new Error('agy CLI 备份记录已加密，当前环境无法解密');
    }
    return JSON.parse(await protector.unprotect(parsed.protectedPayload)) as AgyCliBackupRecord;
  }
  return parsed as unknown as AgyCliBackupRecord;
}

/**
 * 编码用于 Windows 凭据管理器的 agy CLI 凭据载荷，严格执行 2560 字节硬上限。
 */
export function encodeAgyCliKeychainPayload(
  account: KeychainSyncAccount,
  encoding: 'raw' | 'go-keyring-base64' = isWindows() ? 'raw' : 'go-keyring-base64',
): string {
  const encoded = encodeKeychainOauthPayload(account, encoding);
  if (encoding === 'raw' && Buffer.byteLength(encoded, 'utf8') > WINDOWS_CRED_MAX_BYTES) {
    throw new Error(`agy CLI 凭据载荷超过 Windows 凭据管理器 ${WINDOWS_CRED_MAX_BYTES} 字节上限`);
  }
  return encoded;
}

/**
 * 安全同步 agy CLI 本地凭据：
 * - 若 enabled === false，直接返回 disabled，不触碰任何文件；
 * - 探测本机已存在的 agy CLI 凭据文件（%USERPROFILE%\.gemini 与 %APPDATA%），找不到时优雅跳过返回 not_found；
 * - 同步前做重解析点校验并写入可撤回备份，随后逐项原子写盘；
 * - 若提供 keychainTargets，仅更新已存在的凭据项并严格校验 2560B 上限。
 */
export async function syncAgyCliCredentials(
  account: KeychainSyncAccount,
  options: AgyCliSyncOptions,
): Promise<AgyCliSyncResult> {
  const enabled = options.enabled !== false;
  if (!enabled) {
    return {
      status: 'disabled',
      enabled: false,
      syncedPaths: [],
      skippedPaths: [],
      warnings: [],
      backupPath: null,
      keychainSynced: false,
      message: '已关闭 agy CLI 凭据联动同步',
    };
  }

  const platform = options.platform ?? process.platform;
  const candidates = resolveAgyCliCandidateTargets(options);
  const warnings: AgyCliSyncWarning[] = [];
  const skippedPaths: string[] = [];
  const safeTargets: Array<{ path: string; trustedRoot: string; before: string }> = [];

  for (const cand of candidates) {
    try {
      const check = await verifySafeCliTargetPath(cand.path, cand.trustedRoot, platform);
      if (!check.exists) continue;
      if (!check.safe) {
        skippedPaths.push(cand.path);
        warnings.push({
          path: cand.path,
          code: check.code,
          message: check.message,
        });
        continue;
      }
      const before = await readFile(cand.path, 'utf8');
      safeTargets.push({ path: cand.path, trustedRoot: cand.trustedRoot, before });
    } catch (error) {
      skippedPaths.push(cand.path);
      warnings.push({
        path: cand.path,
        code: 'write_failed',
        message: sanitizeError(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  // 可选：检查已存在的 Windows 凭据管理器 CLI 凭据项
  const existingKeychainTargets: Array<{ service: string; account: string; before: string }> = [];
  if (options.keychain && Array.isArray(options.keychainTargets) && options.keychainTargets.length > 0) {
    for (const kt of options.keychainTargets) {
      try {
        const existing = await options.keychain.readPassword(kt.service, kt.account);
        if (existing !== null) {
          existingKeychainTargets.push({ service: kt.service, account: kt.account, before: existing });
        }
      } catch (error) {
        warnings.push({
          path: `credman:${kt.service}:${kt.account}`,
          code: 'keychain_failed',
          message: sanitizeError(error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }

  if (safeTargets.length === 0 && existingKeychainTargets.length === 0) {
    const hasBlocked = warnings.length > 0;
    return {
      status: hasBlocked ? 'failed' : 'not_found',
      enabled: true,
      syncedPaths: [],
      skippedPaths,
      warnings,
      backupPath: null,
      keychainSynced: false,
      message: hasBlocked
        ? '探测到 agy CLI 凭据位置存在不安全路径/读取异常，已跳过 CLI 同步（不影响桌面切号）'
        : '未检测到本机 agy CLI 凭据文件，已优雅跳过 CLI 同步（不影响桌面切号）',
    };
  }

  const payloadJson = buildGoOauthPayload(account);
  const payloadText = payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`;
  const afterDigest = sha256(payloadText);
  const afterRefreshDigest = account.token?.refresh_token ? sha256(account.token.refresh_token) : undefined;
  const backupPath = join(options.stateDir, BACKUP_FILENAME);
  const protector = resolveProtector(options);

  const backupEntries: AgyCliBackupEntry[] = safeTargets.map(t => ({
    path: t.path,
    trustedRoot: t.trustedRoot,
    existedBefore: true,
    before: t.before,
    beforeDigest: sha256(t.before),
    afterDigest,
    afterEmail: account.email,
    ...(afterRefreshDigest ? { afterRefreshDigest } : {}),
  }));

  const keychainBackupEntries: AgyCliKeychainBackupEntry[] = [];
  let encodedKeychainPayload: string | null = null;
  if (existingKeychainTargets.length > 0 && options.keychain) {
    try {
      const encoding = options.keychain.payloadEncoding ?? (platform === 'win32' ? 'raw' : 'go-keyring-base64');
      encodedKeychainPayload = encodeAgyCliKeychainPayload(account, encoding);
      const kcDigest = sha256(encodedKeychainPayload);
      for (const kt of existingKeychainTargets) {
        keychainBackupEntries.push({
          service: kt.service,
          account: kt.account,
          before: kt.before,
          afterDigest: kcDigest,
        });
      }
    } catch (error) {
      const msg = sanitizeError(error instanceof Error ? error.message : String(error));
      warnings.push({
        path: 'credman:agy-cli',
        code: /2560|上限|limit|exceed/i.test(msg) ? 'keychain_too_large' : 'keychain_failed',
        message: msg,
      });
    }
  }

  // 先持久化可撤回备份，再写入目标凭据
  let savedBackupPath: string | null = null;
  try {
    const backupRecord: AgyCliBackupRecord = {
      version: 1,
      status: 'active',
      createdAt: new Date().toISOString(),
      targetEmail: account.email,
      entries: backupEntries,
      ...(keychainBackupEntries.length > 0 ? { keychainEntries: keychainBackupEntries } : {}),
    };
    await writeBackupRecord(backupPath, backupRecord, protector);
    savedBackupPath = backupPath;
  } catch (error) {
    warnings.push({
      path: backupPath,
      code: 'backup_failed',
      message: `写入 agy CLI 可撤回备份失败：${sanitizeError(error instanceof Error ? error.message : String(error))}`,
    });
    return {
      status: 'failed',
      enabled: true,
      syncedPaths: [],
      skippedPaths: [...skippedPaths, ...safeTargets.map(t => t.path)],
      warnings,
      backupPath: null,
      keychainSynced: false,
      message: 'agy CLI 备份落盘失败，已中止 CLI 同步以保护原凭据（桌面切号不受影响）',
    };
  }

  const syncedPaths: string[] = [];
  for (const target of safeTargets) {
    try {
      // 写入前再复核一次重解析点，收窄 TOCTOU 窗口
      const recheck = await verifySafeCliTargetPath(target.path, target.trustedRoot, platform);
      if (!recheck.exists || !recheck.safe) {
        skippedPaths.push(target.path);
        warnings.push({
          path: target.path,
          code: !recheck.safe ? recheck.code : 'write_failed',
          message: !recheck.safe ? recheck.message : '写入前发现目标文件已消失，已跳过',
        });
        continue;
      }
      await atomicText(target.path, payloadText);
      syncedPaths.push(target.path);
    } catch (error) {
      skippedPaths.push(target.path);
      warnings.push({
        path: target.path,
        code: 'write_failed',
        message: sanitizeError(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  let keychainSynced = false;
  if (encodedKeychainPayload !== null && options.keychain && existingKeychainTargets.length > 0) {
    for (const kt of existingKeychainTargets) {
      try {
        await options.keychain.writePassword(kt.service, kt.account, encodedKeychainPayload);
        keychainSynced = true;
      } catch (error) {
        const msg = sanitizeError(error instanceof Error ? error.message : String(error));
        warnings.push({
          path: `credman:${kt.service}:${kt.account}`,
          code: /2560|上限|limit|exceed/i.test(msg) ? 'keychain_too_large' : 'keychain_failed',
          message: msg,
        });
      }
    }
  }

  const totalSynced = syncedPaths.length + (keychainSynced ? 1 : 0);
  if (totalSynced === 0) {
    return {
      status: 'failed',
      enabled: true,
      syncedPaths,
      skippedPaths,
      warnings,
      backupPath: savedBackupPath,
      keychainSynced,
      message: 'agy CLI 凭据同步未能更新任何目标（桌面切号已提交，请检查警告）',
    };
  }

  const status: AgyCliSyncStatus = warnings.length > 0 ? 'partial' : 'synced';
  return {
    status,
    enabled: true,
    syncedPaths,
    skippedPaths,
    warnings,
    backupPath: savedBackupPath,
    keychainSynced,
    message: status === 'synced'
      ? `已安全同步 ${syncedPaths.length} 处 agy CLI 凭据文件${keychainSynced ? '与凭据管理器' : ''}`
      : `已同步 ${syncedPaths.length} 处 agy CLI 凭据（另有 ${warnings.length} 条非致命提示）`,
  };
}

/**
 * 撤回最近一次 agy CLI 同步备份（若目标被外部切换为其他账号，则安全跳过以防覆盖新凭据）。
 */
export async function rollbackAgyCliSync(options: {
  stateDir: string;
  platform?: NodeJS.Platform;
  credentialProtector?: CredentialProtector | null;
  keychain?: KeychainAdapter;
}): Promise<{ restoredPaths: string[]; warnings: AgyCliSyncWarning[] }> {
  const platform = options.platform ?? process.platform;
  const record = await readAgyCliBackupRecord(options.stateDir, options);
  if (!record || record.status !== 'active') {
    return { restoredPaths: [], warnings: [] };
  }

  const restoredPaths: string[] = [];
  const warnings: AgyCliSyncWarning[] = [];

  for (const entry of record.entries) {
    if (!entry.existedBefore || entry.before === null) continue;
    try {
      const check = await verifySafeCliTargetPath(entry.path, entry.trustedRoot, platform);
      if (!check.exists) {
        warnings.push({
          path: entry.path,
          code: 'external_change',
          message: '目标 agy CLI 凭据文件已不存在，跳过恢复',
        });
        continue;
      }
      if (!check.safe) {
        warnings.push({
          path: entry.path,
          code: check.code,
          message: check.message,
        });
        continue;
      }
      const current = await readFile(entry.path, 'utf8');
      if (current === entry.before) {
        restoredPaths.push(entry.path);
        continue;
      }
      const matchesAfter = sha256(current) === entry.afterDigest;
      const curEmail = tryExtractEmailFromCliJson(current);
      const matchesSameEmail = Boolean(curEmail && curEmail.toLowerCase() === entry.afterEmail.toLowerCase());
      if (!matchesAfter && !matchesSameEmail) {
        warnings.push({
          path: entry.path,
          code: 'external_change',
          message: '检测到 agy CLI 凭据已被外部切换为其他账号，已跳过自动还原',
        });
        continue;
      }
      await atomicText(entry.path, entry.before);
      restoredPaths.push(entry.path);
    } catch (error) {
      warnings.push({
        path: entry.path,
        code: 'write_failed',
        message: sanitizeError(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  if (options.keychain && Array.isArray(record.keychainEntries)) {
    for (const kc of record.keychainEntries) {
      try {
        const cur = await options.keychain.readPassword(kc.service, kc.account);
        if (cur !== null && sha256(cur) !== kc.afterDigest && cur !== kc.before) {
          warnings.push({
            path: `credman:${kc.service}:${kc.account}`,
            code: 'external_change',
            message: '检测到凭据管理器中 agy CLI 凭据已变更，跳过还原',
          });
          continue;
        }
        if (kc.before === null) {
          await options.keychain.deletePassword(kc.service, kc.account);
        } else {
          await options.keychain.writePassword(kc.service, kc.account, kc.before);
        }
      } catch (error) {
        warnings.push({
          path: `credman:${kc.service}:${kc.account}`,
          code: 'keychain_failed',
          message: sanitizeError(error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }

  const protector = resolveProtector(options);
  await writeBackupRecord(
    join(options.stateDir, BACKUP_FILENAME),
    {
      ...record,
      status: 'restored',
      restoredAt: new Date().toISOString(),
      entries: record.entries.map(e => ({ ...e, before: null })),
      ...(record.keychainEntries
        ? { keychainEntries: record.keychainEntries.map(k => ({ ...k, before: null })) }
        : {}),
    },
    protector,
  ).catch(() => {});

  return { restoredPaths, warnings };
}
