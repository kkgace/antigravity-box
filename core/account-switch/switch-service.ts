/**
 * 账号切换 — 核心切换服务：5 阶段优雅切号（prepare → swap → verify → commit，含回滚）。
 *
 * 拆分自原 `core/account-switch.ts`（按职责拆分，详见 core/account-switch.ts 顶部门面说明）。
 *
 * journal/rollback 双日志协议：崩溃可恢复，7 天恢复窗口，支持撤销上次切换。
 */

import { randomUUID } from 'node:crypto';
import { readFile, mkdir, lstat, unlink, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  type ApplicationChannel,
  type ApplicationTarget,
  applicationTarget,
} from '../application-target.js';
import { sampleAntigravityProcesses, type AntigravityProcessClassification } from '../antigravity-processes.js';
import { atomicJson, atomicText, sanitizeError } from '../files.js';
import { bt } from '../i18n.js';
import {
  AccountsManager,
  SystemKeychainAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  syncAccountToKeychain,
  type Account,
  type KeychainAdapter,
} from '../accounts.js';
import {
  appProcesses,
  classifyWindowsProcesses,
  defaultAntigravityInstallDirs,
  defaultGravityBoxStateDir,
  isOwnedByCurrentUser,
  isPathUnder,
  isWindows,
  pathsEqual,
  unlinkWithRetry,
} from '../platform/index.js';
import { withProcessLease } from '../process-lock.js';
import {
  defaultWindowsCredentialProtector,
  ensurePrivateDirAcl,
  type CredentialProtector,
} from '../../windows/dpapi.js';
import { DatabaseTransaction, rowsDigest, sha256 } from './switch-db.js';
import type { DatabaseTransactionBackend } from './types.js';
import {
  isNonSensitiveIndexFile,
  journalReferencesAccount,
  resolveManagedFileTarget,
  sanitizeJournalCliSnapshots,
  sanitizeJournalFiles,
  sanitizeJournalRows,
  tryParseJsonRecord,
} from './switch-journal.js';
import { nextRows } from './switch-classify.js';
import type {
  CliSnapshot,
  Journal,
  JournalRecoveryReason,
  RollbackRecord,
  Rows,
  SavedFile,
} from './types.js';

export class AccountSwitchService {
  private keychain: KeychainAdapter;
  private journalPath: string;
  private target: ApplicationTarget;
  private protector: CredentialProtector | null;
  private operationInFlight = false;
  constructor(private manager: AccountsManager, private options: {
    stateDir: string; profile: string; keychain?: KeychainAdapter; channel?: ApplicationChannel; target?: ApplicationTarget;
    homeDir?: string; geminiDir?: string;
    credentialProtector?: CredentialProtector | null;
    isRunning?: () => Promise<boolean>; // Isolated tests only; never accepted over IPC.
    inspectProcesses?: () => Promise<AntigravityProcessClassification>; // Isolated tests only; never accepted over IPC.
    databaseFactory?: (path: string) => DatabaseTransaction; // Fault injection, never accepted over IPC.
  }) {
    this.keychain = options.keychain ?? new SystemKeychainAdapter();
    this.target = options.target ?? applicationTarget(options.channel ?? 'stable', undefined, { profile: options.profile });
    this.journalPath = join(options.stateDir, 'account-switch-journal-stable.json');
    this.protector = options.credentialProtector !== undefined
      ? options.credentialProtector
      : (isWindows() ? defaultWindowsCredentialProtector : null);
  }

  private async writeJournalFile(journal: Journal & { clearedAt?: string }): Promise<void> {
    if (isWindows()) {
      await ensurePrivateDirAcl(this.options.stateDir);
    }
    const isClearedOrRolledBack = journal.status === 'cleared' || journal.status === 'rolled-back';
    if (this.protector && !isClearedOrRolledBack) {
      const sensitivePayload = JSON.stringify({
        before: journal.before,
        after: journal.after,
        files: journal.files,
        ...(journal.cliSnapshots !== undefined ? { cliSnapshots: journal.cliSnapshots } : {}),
        keychainBefore: journal.keychainBefore,
        keychainAfter: journal.keychainAfter,
      });
      const protectedPayload = await this.protector.protect(sensitivePayload);
      const hasCliCreds = Boolean(journal.cliSnapshots?.some(s => s.existedBefore && s.before !== null && s.before !== '[REDACTED_CLI]'));
      const containsCredentials = !!Object.keys(journal.before ?? {}).length || !!journal.keychainBefore || hasCliCreds;
      await atomicJson(this.journalPath, {
        version: journal.version,
        status: journal.status,
        at: journal.at,
        ...(journal.clearedAt ? { clearedAt: journal.clearedAt } : {}),
        ...(journal.afterDigest !== undefined ? { afterDigest: journal.afterDigest } : {}),
        ...(journal.keychainAfterDigest !== undefined ? { keychainAfterDigest: journal.keychainAfterDigest } : {}),
        ...(journal.cliSyncedPaths ? { cliSyncedPaths: journal.cliSyncedPaths } : {}),
        ...(journal.cliWarnings ? { cliWarnings: journal.cliWarnings } : {}),
        ...(journal.recoveryReason ? { recoveryReason: journal.recoveryReason } : {}),
        ...(journal.recoveryGuidance ? { recoveryGuidance: journal.recoveryGuidance } : {}),
        containsCredentials,
        protectedPayload,
      });
      await this.protector.hardenPath?.(this.journalPath).catch(() => {});
      return;
    }
    await atomicJson(this.journalPath, journal);
    await this.protector?.hardenPath?.(this.journalPath).catch(() => {});
  }

  private async readJournalWithRaw(): Promise<{ raw: string; journal: Journal }> {
    const raw = await readFile(this.journalPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, any>;
    if (typeof parsed?.protectedPayload === 'string') {
      if (!this.protector) {
        throw new Error(bt('switch.err.journal_unreadable'));
      }
      const decrypted = JSON.parse(await this.protector.unprotect(parsed.protectedPayload)) as Partial<Journal>;
      const journal: Journal = {
        version: 1,
        status: String(parsed.status ?? ''),
        before: (decrypted.before ?? {}) as Rows,
        after: (decrypted.after ?? {}) as Rows,
        ...(parsed.afterDigest !== undefined ? { afterDigest: parsed.afterDigest } : {}),
        files: Array.isArray(decrypted.files) ? decrypted.files : [],
        ...(decrypted.cliSnapshots !== undefined ? { cliSnapshots: decrypted.cliSnapshots } : {}),
        ...(parsed.cliSyncedPaths !== undefined ? { cliSyncedPaths: parsed.cliSyncedPaths } : {}),
        ...(parsed.cliWarnings !== undefined ? { cliWarnings: parsed.cliWarnings } : {}),
        keychainBefore: decrypted.keychainBefore ?? null,
        keychainAfter: decrypted.keychainAfter ?? '',
        ...(parsed.keychainAfterDigest !== undefined ? { keychainAfterDigest: parsed.keychainAfterDigest } : {}),
        ...(typeof parsed.recoveryReason === 'string' ? { recoveryReason: parsed.recoveryReason as JournalRecoveryReason } : {}),
        ...(typeof parsed.recoveryGuidance === 'string' ? { recoveryGuidance: parsed.recoveryGuidance } : {}),
        at: String(parsed.at ?? ''),
      };
      return { raw, journal };
    }
    return { raw, journal: parsed as Journal };
  }

  private async writeRollbackFile(record: RollbackRecord): Promise<void> {
    if (isWindows()) {
      await ensurePrivateDirAcl(this.options.stateDir);
    }
    if (this.protector) {
      const protectedPayload = await this.protector.protect(JSON.stringify(record));
      await atomicJson(this.rollbackPath, {
        version: 1,
        protectedPayload,
      });
      await this.protector.hardenPath?.(this.rollbackPath).catch(() => {});
      return;
    }
    await atomicJson(this.rollbackPath, record);
  }

  private async readRollbackFile(): Promise<RollbackRecord> {
    const raw = await readFile(this.rollbackPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, any>;
    if (typeof parsed?.protectedPayload === 'string') {
      if (!this.protector) {
        throw new Error(bt('switch.err.rollback_identity'));
      }
      return JSON.parse(await this.protector.unprotect(parsed.protectedPayload)) as RollbackRecord;
    }
    return parsed as RollbackRecord;
  }

  private getCliCredentialPaths(): string[] {
    const baseGeminiDir = this.options.geminiDir
      ?? (this.options.homeDir ? join(this.options.homeDir, '.gemini') : undefined)
      ?? (pathsEqual(this.options.stateDir, defaultGravityBoxStateDir()) ? join(homedir(), '.gemini') : undefined);
    if (!baseGeminiDir) return [];
    return [
      join(baseGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      join(baseGeminiDir, 'jetski-standalone-oauth-token'),
    ];
  }

  /**
   * 附属同步本机已存在的同源 agy CLI 凭据文件（非侵入：文件不存在绝不创建；不进入 journal.files 严格摘要锁）。
   */
  private async syncExistingCliCredentials(payloadJson: string | null): Promise<{ syncedPaths: string[]; warnings: string[] }> {
    const syncedPaths: string[] = [];
    const warnings: string[] = [];
    if (!payloadJson) return { syncedPaths, warnings };
    for (const cliPath of this.getCliCredentialPaths()) {
      try {
        const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null;
          throw err;
        });
        if (!info) continue;
        if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
          warnings.push(`${cliPath}: skipped non-regular or non-user file`);
          continue;
        }
        await atomicText(cliPath, payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`);
        syncedPaths.push(cliPath);
      } catch (error) {
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
    return { syncedPaths, warnings };
  }

  private async resolveRollbackCliPayload(journal: Journal): Promise<string | null> {
    const decodedBefore = decodeKeychainOauthPayload(journal.keychainBefore);
    if (decodedBefore) {
      try {
        const parsed = JSON.parse(decodedBefore);
        if (parsed && typeof parsed === 'object' && parsed.token && typeof parsed.token.refresh_token === 'string' && parsed.token.refresh_token) {
          return JSON.stringify(parsed);
        }
      } catch {}
    }
    const indexSnapshot = (journal.files || []).find(f => isNonSensitiveIndexFile(f.path));
    if (indexSnapshot?.before) {
      try {
        const prevIndex = JSON.parse(indexSnapshot.before) as { current_account_id?: string | null };
        const prevId = prevIndex?.current_account_id;
        if (typeof prevId === 'string' && prevId) {
          const prevAcc = await this.manager.getAccount(prevId).catch(() => null);
          if (prevAcc?.token?.refresh_token) {
            return buildGoOauthPayload(prevAcc);
          }
        }
      } catch {}
    }
    return null;
  }

  setTarget(target: ApplicationTarget) {
    this.target = target;
    this.options.channel = target.channel;
    this.options.profile = target.profile;
    this.journalPath = join(this.options.stateDir, 'account-switch-journal-stable.json');
  }

  private get rollbackPath() { return this.journalPath + '.rollback.json'; }
  private database(path: string) { return this.options.databaseFactory?.(path) ?? new DatabaseTransaction(path); }

  private async snapshotDbRows(dbPath: string): Promise<Rows> {
    const reader = this.database(dbPath);
    try {
      if (typeof reader.readRows === 'function') {
        return await reader.readRows();
      }
      await reader.begin();
      try {
        return await reader.rows();
      } finally {
        await reader.finish(false).catch(() => {});
      }
    } finally {
      await reader.close().catch(() => {});
    }
  }

  private async snapshotExistingCliCredentials(payloadJson: string | null, acc: Account): Promise<CliSnapshot[]> {
    const snapshots: CliSnapshot[] = [];
    const afterText = payloadJson ? (payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`) : null;
    const afterDigest = afterText ? sha256(afterText) : undefined;
    const afterRefreshDigest = acc.token?.refresh_token ? sha256(acc.token.refresh_token) : undefined;
    for (const cliPath of this.getCliCredentialPaths()) {
      const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (!info) continue;
      if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
      const before = await readFile(cliPath, 'utf8');
      snapshots.push({
        path: cliPath,
        existedBefore: true,
        before,
        ...(afterDigest ? { afterDigest } : {}),
        ...(acc.email ? { afterEmail: acc.email } : {}),
        ...(afterRefreshDigest ? { afterRefreshDigest } : {}),
      });
    }
    return snapshots;
  }

  private async restoreCliSnapshots(
    snapshots: CliSnapshot[] | undefined,
    fallbackJournal?: Journal
  ): Promise<{ syncedPaths: string[]; warnings: string[] }> {
    if (Array.isArray(snapshots)) {
      if (snapshots.length === 0) {
        return { syncedPaths: [], warnings: [] };
      }
    } else if (fallbackJournal) {
      const fallbackPayload = await this.resolveRollbackCliPayload(fallbackJournal);
      if (!fallbackPayload) return { syncedPaths: [], warnings: [] };
      const indexSnap = (fallbackJournal.files || []).find(f => isNonSensitiveIndexFile(f.path));
      const afterIndex = indexSnap?.after ? tryParseJsonRecord(indexSnap.after) : null;
      const afterAcc = Array.isArray(afterIndex?.accounts)
        ? afterIndex.accounts.find((a: any) => a?.id === afterIndex.current_account_id)
        : null;
      const switchedToEmail = typeof afterAcc?.email === 'string' ? afterAcc.email.trim().toLowerCase() : '';
      if (!switchedToEmail) return { syncedPaths: [], warnings: [] };
      const syncedPaths: string[] = [];
      const warnings: string[] = [];
      for (const cliPath of this.getCliCredentialPaths()) {
        try {
          const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
          if (!info || !info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
          const cur = tryParseJsonRecord(await readFile(cliPath, 'utf8'));
          const curEmail = String(cur?.token?.email ?? cur?.id_token_email ?? '').trim().toLowerCase();
          if (curEmail !== switchedToEmail) {
            warnings.push(`${cliPath}: skipped restore due to external CLI credential change`);
            continue;
          }
          await atomicText(cliPath, fallbackPayload.endsWith('\n') ? fallbackPayload : `${fallbackPayload}\n`);
          syncedPaths.push(cliPath);
        } catch (error) {
          warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
        }
      }
      return { syncedPaths, warnings };
    } else {
      return { syncedPaths: [], warnings: [] };
    }
    const syncedPaths: string[] = [];
    const warnings: string[] = [];
    for (const snap of snapshots) {
      if (!snap.existedBefore || snap.before === null || snap.before === '[REDACTED_CLI]') continue;
      try {
        const info = await lstat(snap.path).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null;
          throw err;
        });
        if (!info) {
          warnings.push(`${snap.path}: skipped restore (file missing)`);
          continue;
        }
        if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
          warnings.push(`${snap.path}: skipped non-regular or non-user file`);
          continue;
        }
        const current = await readFile(snap.path, 'utf8');
        if (current === snap.before) {
          syncedPaths.push(snap.path);
          continue;
        }
        const matchesAfterDigest = Boolean(snap.afterDigest && sha256(current) === snap.afterDigest);
        let matchesSameAccountRefresh = false;
        if (!matchesAfterDigest && snap.afterEmail) {
          const parsed = tryParseJsonRecord(current);
          const curEmail = parsed?.token?.email ?? parsed?.id_token_email;
          const curRefresh = parsed?.token?.refresh_token;
          if (
            typeof curEmail === 'string' &&
            curEmail.toLowerCase() === snap.afterEmail.toLowerCase() &&
            (!snap.afterRefreshDigest || (typeof curRefresh === 'string' && sha256(curRefresh) === snap.afterRefreshDigest))
          ) {
            matchesSameAccountRefresh = true;
          }
        }
        if (!matchesAfterDigest && !matchesSameAccountRefresh) {
          warnings.push(`${snap.path}: skipped restore due to external CLI credential change`);
          continue;
        }
        await atomicText(snap.path, snap.before);
        syncedPaths.push(snap.path);
      } catch (error) {
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
    return { syncedPaths, warnings };
  }

  private completedRollback(journal: Journal): Journal {
    return { ...journal, before: sanitizeJournalRows(journal.before), after: sanitizeJournalRows(journal.after),
      afterDigest: undefined, files: sanitizeJournalFiles(journal.files),
      ...(journal.cliSnapshots ? { cliSnapshots: sanitizeJournalCliSnapshots(journal.cliSnapshots) } : {}),
      keychainBefore: null,
      keychainAfter: '', keychainAfterDigest: undefined,
      recoveryReason: undefined, recoveryGuidance: undefined,
      status: 'rolled-back' };
  }

  /** Reconcile an interrupted undo using the committed database as the decision point.
   * All resources are compared against both recorded states before any overwrite.
   * The durable record survives a compensation failure and can be retried after restart.
   */
  private async reconcileRollback(): Promise<'none' | 'restored' | 'rolled-back'> {
    let record: RollbackRecord;
    try { await this.regular(this.rollbackPath); record = await this.readRollbackFile(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none'; throw error; }
    const dbPath = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
    const accountsIndexPath = join(this.options.stateDir, 'accounts.json');
    const accountsDirPath = join(this.options.stateDir, 'accounts');
    const isAllowedRollbackFile = (filePath: string): boolean => {
      if (pathsEqual(filePath, accountsIndexPath)) return true;
      if (!isPathUnder(filePath, accountsDirPath)) return false;
      const name = basename(filePath.replaceAll('\\', '/'));
      return /^[a-zA-Z0-9_-]+\.json$/.test(name) && pathsEqual(filePath, join(accountsDirPath, name));
    };
    if (record.version !== 1 || !['prepared', 'committed'].includes(record.phase) || !pathsEqual(record.databasePath, dbPath) ||
        !Array.isArray(record.files) || record.files.some(f => !isAllowedRollbackFile(f.path))) {
      throw new Error(bt('switch.err.rollback_identity'));
    }
    const { journal: currentJournal } = await this.readJournalWithRaw();
    const isOptionalStringArray = (value: unknown): boolean =>
      value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string'));
    if (!isOptionalStringArray(currentJournal.cliSyncedPaths) || !isOptionalStringArray(currentJournal.cliWarnings)) {
      throw new Error(bt('switch.err.journal_modified'));
    }
    // R2-P1-01: Strip controlled CLI outcome metadata when comparing journal identity so rollback's
    // own completed journal (with cliSyncedPaths/cliWarnings) is always accepted on retry/recovery.
    const stripControlledCliMeta = (j: Journal): Journal => {
      const copy: Journal = { ...j };
      delete copy.cliSyncedPaths;
      delete copy.cliWarnings;
      return copy;
    };
    const original = record.originalJournal;
    const knownJournals = [
      stripControlledCliMeta(original),
      stripControlledCliMeta({ ...original, status: 'rolling-back' }),
      stripControlledCliMeta(this.completedRollback(original)),
    ];
    const canonicalCurrent = JSON.stringify(stripControlledCliMeta(currentJournal));
    if (!knownJournals.some(value => JSON.stringify(value) === canonicalCurrent)) {
      throw new Error(bt('switch.err.journal_modified'));
    }
    if (await this.optionalRegular(dbPath) !== record.hadDatabase) throw new Error(bt('switch.err.db_changed_rollback_kept'));
    const tx = record.hadDatabase ? this.database(dbPath) : undefined;
    try {
      await tx?.begin();
      const rows = tx ? await tx.rows() : {};
      const isBefore = rowsDigest(rows) === rowsDigest(record.rowsBefore), isAfter = rowsDigest(rows) === rowsDigest(record.rowsAfter);
      if (!isBefore && !isAfter) throw new Error(bt('switch.err.db_external_modified'));
      const committed = isAfter && (!isBefore || record.phase === 'committed' || currentJournal.status === 'rolled-back');
      for (const file of record.files) {
        await this.regular(file.path);
        const value = await readFile(file.path, 'utf8');
        if (value !== file.before && value !== file.after && !resolveManagedFileTarget(file, value, committed ? 'after' : 'before')) {
          throw new Error(bt('switch.err.account_file_external'));
        }
      }
      const password = await this.keychain.readPassword('gemini', 'antigravity');
      if (password !== record.keychainBefore && password !== record.keychainAfter) throw new Error(bt('switch.err.keychain_external'));
      for (const file of record.files) {
        const current = await readFile(file.path, 'utf8');
        const desired = committed
          ? (current === file.after ? file.after : (resolveManagedFileTarget(file, current, 'after') ?? file.after))
          : (current === file.before ? file.before : (resolveManagedFileTarget(file, current, 'before') ?? file.before));
        if (current !== desired) await atomicText(file.path, desired);
      }
      const desiredPassword = committed ? record.keychainAfter : record.keychainBefore;
      if (password !== desiredPassword) {
        if (desiredPassword === null) await this.keychain.deletePassword('gemini', 'antigravity');
        else await this.keychain.writePassword('gemini', 'antigravity', desiredPassword);
      }
      // No database rewrite: its observed committed state selected which file/keychain state to keep.
      await tx?.finish(false);
      // R2-P1-01 & P1-03: Converge agy CLI snapshots BEFORE marking rolled-back and unlinking rollbackPath.
      if (committed) {
        const cliSnapshots = record.cliSnapshots ?? original.cliSnapshots;
        const cliSync = await this.restoreCliSnapshots(cliSnapshots, original);
        await this.writeJournalFile({
          ...this.completedRollback(original),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
      } else {
        await this.writeJournalFile(original);
      }
      await unlinkWithRetry(this.rollbackPath);
      this.manager.invalidateRuntimeCaches?.();
      return committed ? 'rolled-back' : 'restored';
    } finally { await tx?.close(); }
  }
  private async guardStopped() {
    if (this.options.isRunning) {
      if (await this.options.isRunning()) throw new Error(bt('switch.err.stop_app_first'));
      return;
    }
    if (!this.options.inspectProcesses && isWindows()) {
      const candidateRoots = new Set<string>([this.target.appPath]);
      for (const dir of defaultAntigravityInstallDirs()) {
        candidateRoots.add(join(dir, 'Antigravity'));
        candidateRoots.add(join(dir, 'Antigravity - Insiders'));
        candidateRoots.add(join(dir, 'Antigravity Insiders'));
        candidateRoots.add(join(dir, 'Antigravity-Insiders'));
      }
      const procs = await appProcesses(Array.from(candidateRoots));
      const classified = classifyWindowsProcesses(procs, this.target.appPath);
      if (classified.insidersRunning || classified.uiRunning) {
        throw new Error(bt('switch.err.stop_app_first'));
      }
      if (classified.detachedDaemons.length > 0) {
        const kinds = classified.detachedDaemonKinds
          .map(kind => bt(`switch.daemon_kind.${kind}`))
          .join(', ');
        const pids = classified.detachedDaemons.map(d => d.pid).join(', ');
        throw new Error(bt('switch.err.detached_daemon_running', { kinds, pids }));
      }
      return;
    }
    const classified = this.options.inspectProcesses
      ? await this.options.inspectProcesses()
      : await sampleAntigravityProcesses({ appPath: this.target.appPath, checkInsiders: true });
    if (classified.insidersRunning || classified.uiRunning) {
      throw new Error(bt('switch.err.stop_app_first'));
    }
    if (classified.detachedDaemons.length > 0) {
      const kinds = classified.detachedDaemonKinds
        .map(kind => bt(`switch.daemon_kind.${kind}`))
        .join(', ');
      const pids = classified.detachedDaemons.map(d => d.pid).join(', ');
      throw new Error(bt('switch.err.detached_daemon_running', { kinds, pids }));
    }
  }
  private async archivePreviousJournal(previous: Journal) {
    const backupsDir = join(this.options.stateDir, 'account-switch-backups');
    const sanitized: Journal = {
      ...previous,
      before: sanitizeJournalRows(previous.before),
      after: sanitizeJournalRows(previous.after),
      keychainBefore: previous.keychainBefore ? '[REDACTED]' : null,
      keychainAfter: previous.keychainAfter ? '[REDACTED]' : '',
      files: sanitizeJournalFiles(previous.files),
      ...(previous.cliSnapshots ? { cliSnapshots: sanitizeJournalCliSnapshots(previous.cliSnapshots) } : {}),
    };
    const now = Date.now();
    await atomicJson(join(backupsDir, `${now}_${randomUUID().slice(0, 8)}.json`), sanitized);
    // 最多保留最近 3 份历史切号归档，按确凿时间戳排序清理早期记录
    const list = (await readdir(backupsDir).catch(() => [] as string[])).filter(n => n.endsWith('.json'));
    if (list.length > 3) {
      const filesWithTime = await Promise.all(list.map(async name => {
        const p = join(backupsDir, name);
        const match = name.match(/^(\d+)_/);
        if (match) return { path: p, time: Number(match[1]) };
        const st = await lstat(p).catch(() => null);
        return { path: p, time: st?.mtimeMs ?? 0 };
      }));
      filesWithTime.sort((a, b) => a.time - b.time);
      for (const item of filesWithTime.slice(0, filesWithTime.length - 3)) {
        await unlink(item.path).catch(() => {});
      }
    }
  }

  private async regular(path: string) {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) throw new Error(bt('switch.err.invalid_login_file'));
  }
  private async optionalRegular(path: string): Promise<boolean> {
    try {
      await this.regular(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    if (this.operationInFlight) {
      throw new Error(bt('switch.err.busy'));
    }
    this.operationInFlight = true;
    try {
      await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
      const path = join(this.options.stateDir, 'account-switch.lock');
      return await withProcessLease(
        path,
        () => this.manager.runExclusive(operation),
        { timeoutMs: 0, busyMessage: bt('switch.err.busy') }
      );
    } finally {
      this.operationInFlight = false;
    }
  }
  private async restoreFiles(files: SavedFile[], keychainBefore: string | null, keychainAfter: string, keychainAfterDigest?: string) {
    const resolvedTargets: Array<{ path: string; current: string; target: string }> = [];
    for (const file of files) {
      const value = await readFile(file.path, 'utf8');
      const target = resolveManagedFileTarget(file, value, 'before');
      if (target === null) throw new Error(bt('switch.err.files_changed_after'));
      resolvedTargets.push({ path: file.path, current: value, target });
    }
    const current = await this.keychain.readPassword('gemini', 'antigravity');
    const matchesKeychainBefore = current === keychainBefore;
    const matchesKeychainAfter = (keychainAfter && keychainAfter !== '[REDACTED]' && current === keychainAfter) || (keychainAfterDigest && current !== null && sha256(current) === keychainAfterDigest);
    if (!matchesKeychainBefore && !matchesKeychainAfter) throw new Error(bt('switch.err.keychain_updated'));
    let firstError: unknown = null;
    for (const item of resolvedTargets) {
      if (item.current === item.target) continue;
      try {
        await atomicText(item.path, item.target);
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    if (!matchesKeychainBefore) {
      try {
        if (keychainBefore === null) await this.keychain.deletePassword('gemini', 'antigravity');
        else await this.keychain.writePassword('gemini', 'antigravity', keychainBefore);
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    if (firstError !== null) throw firstError;
  }
  async switchAccount(id: string, target = 'all', options?: { syncCli?: boolean }) {
    if (!['all', 'app'].includes(target)) throw new Error(bt('switch.err.desktop_only'));
    const shouldSyncCli = options?.syncCli !== false;
    return this.locked(async () => {
      await this.guardStopped();
      await this.reconcileRollback();
      let previous: Journal | undefined;
      try { previous = (await this.readJournalWithRaw()).journal; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(bt('switch.err.journal_unreadable')); }
      if (previous && !['complete', 'rolled-back', 'cleared'].includes(previous.status)) throw new Error(bt('switch.err.previous_incomplete'));
      const acc = await this.manager.getAccount(id);
      if (!acc || acc.disabled || acc.validation_blocked) throw new Error(bt('switch.err.account_unavailable'));
      if (!acc.token?.refresh_token) throw new Error(bt('switch.err.refresh_credentials_first'));
      // Best-effort harvest of outgoing account's fresher local session token before overwriting host credentials.
      const preHarvestIndex = await this.manager.loadIndex().catch(() => null);
      const outgoingId = preHarvestIndex?.current_account_id;
      if (outgoingId && outgoingId !== id && typeof this.manager.harvestTokenForAccountId === 'function') {
        await this.manager.harvestTokenForAccountId(outgoingId, {
          keychain: this.keychain,
          homeDir: this.options.homeDir,
          profileDir: this.options.profile,
        }).catch(() => {});
      }
      const db = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
      const hasDb = await this.optionalRegular(db);
      let transaction: DatabaseTransaction | undefined;
      let journal: Journal | undefined, committed = false, commitAttempted = false, transactionClosed = false;
      const finalizeCommittedSwitch = async (activeJournal: Journal, activeAfter: Rows, activeFilesWithDigest: SavedFile[], activeCliPayload: ReturnType<typeof buildGoOauthPayload>) => {
        this.manager.invalidateRuntimeCaches?.();
        await this.manager.recordAutoSwitchChoice(acc.id).catch(() => {});
        // P1-03: 先执行同源 agy CLI 凭据同步，再将事务日志置为 complete，防止中途中断导致终态失真。
        const cliSync = shouldSyncCli
          ? await this.syncExistingCliCredentials(activeCliPayload)
          : { syncedPaths: [] as string[], warnings: [] as string[] };
        await this.writeJournalFile({
          ...activeJournal,
          status: 'complete',
          recoveryReason: undefined,
          recoveryGuidance: undefined,
          after: sanitizeJournalRows(activeAfter),
          keychainAfter: '[REDACTED]',
          files: activeFilesWithDigest.map(f => ({
            path: f.path,
            before: f.before,
            after: !isNonSensitiveIndexFile(f.path) ? '[REDACTED_ACCOUNT]' : f.after,
            afterDigest: f.afterDigest,
          })),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        return {
          switchedTo: acc.email,
          message: bt('switch.msg.switched'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      };
      const markJournalRecoveryRequired = async (
        activeJournal: Journal,
        reason: JournalRecoveryReason,
        guidance: string,
      ) => {
        await this.writeJournalFile({
          ...activeJournal,
          status: 'recovery-required',
          recoveryReason: reason,
          recoveryGuidance: guidance,
        }).catch(() => {});
      };
      let switchAfter: Rows = {};
      let switchFilesWithDigest: SavedFile[] = [];
      let switchCliPayload: ReturnType<typeof buildGoOauthPayload> | undefined;
      try {
        // M-03: 准备阶段不持有 SQLite BEGIN IMMEDIATE 写锁，避免在读钥匙串/写加密日志/探测进程期间长时间占锁
        let before: Rows = {}, after: Rows = {};
        if (hasDb) {
          before = await this.snapshotDbRows(db);
          after = nextRows(before, acc);
        }
        const beforeDigest = rowsDigest(before);
        switchAfter = after;
        const index = await this.manager.loadIndex();
        const stamp = Math.floor(Date.now() / 1000);
        const accountNext = { ...acc, last_used: stamp };
        const indexNext = { ...index, current_account_id: id, current_target_ide: 'app', accounts: index.accounts.map(a => a.id === id ? { ...a, last_used: stamp } : a) };
        const files: SavedFile[] = [];
        const snapshot = async (path: string, value: unknown) => { await this.regular(path); files.push({ path, before: await readFile(path, 'utf8'), after: JSON.stringify(value, null, 2) + '\n' }); };
        await snapshot(join(this.options.stateDir, 'accounts', `${id}.json`), accountNext);
        await snapshot(join(this.options.stateDir, 'accounts.json'), indexNext);
        const keychainBefore = await this.keychain.readPassword('gemini', 'antigravity');
        // Build the exact intended value with an in-memory adapter; no system write yet.
        let keychainAfter = '';
        await syncAccountToKeychain(acc, { payloadEncoding: this.keychain.payloadEncoding, readPassword: async () => null, deletePassword: async () => {}, writePassword: async (_s, _a, value) => { keychainAfter = value; } });
        const afterDigest = rowsDigest(after);
        const keychainAfterDigest = sha256(keychainAfter);
        const filesWithDigest: SavedFile[] = files.map(f => ({ ...f, afterDigest: sha256(f.after) }));
        switchFilesWithDigest = filesWithDigest;
        const cliPayload = buildGoOauthPayload(acc);
        switchCliPayload = cliPayload;
        const cliSnapshots = shouldSyncCli ? await this.snapshotExistingCliCredentials(cliPayload, acc) : [];
        const preparedJournal: Journal = { version: 1, status: 'pending', before, after, afterDigest, files: filesWithDigest, cliSnapshots, keychainBefore, keychainAfter, keychainAfterDigest, at: new Date().toISOString() };
        if (previous) await this.archivePreviousJournal(previous);
        await this.writeJournalFile(preparedJournal);
        journal = preparedJournal;
        await this.guardStopped();
        await this.keychain.writePassword('gemini', 'antigravity', keychainAfter);
        for (const file of files) {
          if (await readFile(file.path, 'utf8') !== file.before) throw new Error(bt('switch.err.record_changed_retry'));
          await atomicText(file.path, file.after);
        }
        await this.guardStopped();
        // M-03: 仅在最后的纯 SQLite 校验+替换+提交窗口持有 BEGIN IMMEDIATE 写锁（毫秒级），锁内零外部进程调用
        if (hasDb) {
          transaction = this.database(db);
          await transaction.begin();
          const currentRows = await transaction.rows();
          if (rowsDigest(currentRows) !== beforeDigest) {
            throw new Error(bt('switch.err.db_external_modified'));
          }
          await transaction.replace(after);
          commitAttempted = true;
          await transaction.finish(true);
        }
        committed = true;
        return await finalizeCommittedSwitch(journal, after, filesWithDigest, cliPayload);
      } catch (error) {
        if (!committed) {
          if (commitAttempted && transaction && journal) {
            await transaction.close().catch(() => {});
            transactionClosed = true;
            let outcome: 'committed' | 'uncommitted' | 'ambiguous' = 'ambiguous';
            let verifyTx: DatabaseTransactionBackend | undefined;
            try {
              verifyTx = this.database(db);
              await verifyTx.begin();
              const observedRows = await verifyTx.rows();
              await verifyTx.finish(false).catch(() => {});
              const observedDigest = rowsDigest(observedRows);
              const beforeDigest = rowsDigest(journal.before);
              const targetAfterDigest = journal.afterDigest ?? rowsDigest(journal.after);
              if (observedDigest === targetAfterDigest && observedDigest !== beforeDigest) {
                outcome = 'committed';
              } else if (observedDigest === beforeDigest && observedDigest !== targetAfterDigest) {
                outcome = 'uncommitted';
              } else if (observedDigest === targetAfterDigest && observedDigest === beforeDigest) {
                // Database rows were identical before/after switch; files and keychain are already on after.
                outcome = 'committed';
              }
            } catch {
              outcome = 'ambiguous';
            } finally {
              await verifyTx?.close().catch(() => {});
            }
            if (outcome === 'committed') {
              committed = true;
              try {
                return await finalizeCommittedSwitch(journal, switchAfter, switchFilesWithDigest, switchCliPayload!);
              } catch {
                throw new Error(bt('switch.err.committed_journal_unsaved'));
              }
            }
            if (outcome === 'ambiguous') {
              const guidance = '检测到数据库提交结果不明确，已转为 recovery-required 状态。请完全退出 Antigravity 后核对当前登录账号，再清除恢复记录或重新切换。';
              await markJournalRecoveryRequired(journal, 'commit_ambiguous', guidance);
              throw new Error(`${bt('switch.err.restore_blocked')}（${guidance}）`);
            }
          } else {
            await transaction?.finish(false).catch(() => {});
          }
          if (journal) {
            try {
              await this.restoreFiles(journal.files, journal.keychainBefore, journal.keychainAfter, journal.keychainAfterDigest);
              await this.writeJournalFile(this.completedRollback(journal));
            } catch (restoreErr) {
              const restoreMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr ?? '');
              const hostRunning = await this.guardStopped().then(() => false, () => true);
              const keychainRefreshed =
                restoreMsg === bt('switch.err.keychain_updated') ||
                /凭证|钥匙串|keychain|credential/i.test(restoreMsg);
              const reason: JournalRecoveryReason =
                keychainRefreshed || hostRunning ? 'host_credential_refresh' : 'external_change';
              const guidance =
                reason === 'host_credential_refresh'
                  ? '检测到 Antigravity 在切号回滚期间重启并刷新了本地凭据，已中止自动回滚以防覆盖新凭据。请完全退出 Antigravity，在账号列表确认当前生效账号后执行清除恢复记录并重新切换。'
                  : '切号回滚阶段检测到本地状态被外部修改，已中止自动回滚并标记为 recovery-required。请完全退出 Antigravity 并核对当前账号后清除恢复记录再重试。';
              await markJournalRecoveryRequired(journal, reason, guidance);
              throw new Error(`${bt('switch.err.restore_blocked')}（${guidance}）`);
            }
          }
          throw new Error(error instanceof Error ? error.message : bt('switch.err.switch_failed_restored'));
        }
        throw new Error(bt('switch.err.committed_journal_unsaved'));
      } finally { if (!transactionClosed) await transaction?.close(); }
    });
  }
  async recoveryInfo() {
    try {
      const { raw, journal } = await this.readJournalWithRaw();
      const at=Date.parse(journal.at), expiresAt=Number.isFinite(at)?new Date(at+7*86400000).toISOString():null;
      const interruptedUndo = await this.optionalRegular(this.rollbackPath);
      const pending=interruptedUndo||!['complete','rolled-back','cleared'].includes(journal.status);
      const recoveryRequired = !interruptedUndo && journal.status === 'recovery-required';
      const hasCliCreds = Boolean(journal.cliSnapshots?.some(s => s.existedBefore && s.before !== null && s.before !== '[REDACTED_CLI]'));
      return {
        available:journal.status!=='cleared'||interruptedUndo,
        status:interruptedUndo?'rollback-pending':journal.status,
        createdAt:journal.at,
        expiresAt,
        pending,
        recoveryRequired,
        ...(journal.recoveryReason ? { recoveryReason: journal.recoveryReason } : {}),
        ...(journal.recoveryGuidance ? { recoveryGuidance: journal.recoveryGuidance } : {}),
        expired:!pending&&(!expiresAt||Date.parse(expiresAt)<Date.now()),
        digest:sha256(raw),
        containsCredentials:interruptedUndo||!!Object.keys(journal.before??{}).length||!!journal.keychainBefore||hasCliCreds,
      };
    } catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT')return{available:false}; throw new Error(bt('switch.err.recovery_unreadable'));}
  }
  async clearRecovery(expectedDigest: string) {
    return this.locked(async()=>{
      if (await this.optionalRegular(this.rollbackPath)) throw new Error(bt('switch.err.rollback_unfinished_clear'));
      const { raw, journal } = await this.readJournalWithRaw();
      if(sha256(raw)!==expectedDigest)throw new Error(bt('switch.err.recovery_changed_repreview'));
      if(!['complete','rolled-back','recovery-required'].includes(journal.status))throw new Error(bt('switch.err.incomplete_clear_forbidden'));
      await this.writeJournalFile({version:1,status:'cleared',at:journal.at,clearedAt:new Date().toISOString(),before:{},after:{},files:[],cliSnapshots:[],keychainBefore:null,keychainAfter:''});
      return {message:bt('switch.msg.recovery_cleared')};
    });
  }
  async purgeRecoveryForDeletedAccount(
    target: { id: string; email?: string | null }
  ): Promise<{ cleared: boolean; reason: 'cleared' | 'missing' | 'unreadable' | 'already_cleared' | 'rollback_pending' | 'pending' | 'unmatched' }> {
    return this.locked(async () => {
      if (await this.optionalRegular(this.rollbackPath)) {
        return { cleared: false, reason: 'rollback_pending' };
      }
      let journal: Journal;
      try {
        journal = (await this.readJournalWithRaw()).journal;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { cleared: false, reason: 'missing' };
        }
        return { cleared: false, reason: 'unreadable' };
      }
      if (!journal || typeof journal.status !== 'string') {
        return { cleared: false, reason: 'unreadable' };
      }
      if (journal.status === 'cleared') {
        return { cleared: false, reason: 'already_cleared' };
      }
      if (!['complete', 'rolled-back'].includes(journal.status)) {
        return { cleared: false, reason: 'pending' };
      }
      if (!journalReferencesAccount(journal, target)) {
        return { cleared: false, reason: 'unmatched' };
      }
      await this.writeJournalFile({
        version: 1,
        status: 'cleared',
        at: journal.at,
        clearedAt: new Date().toISOString(),
        before: {},
        after: {},
        files: [],
        cliSnapshots: [],
        keychainBefore: null,
        keychainAfter: '',
      });
      return { cleared: true, reason: 'cleared' };
    });
  }
  async rollback() {
    return this.locked(async () => {
      await this.guardStopped();
      if (await this.reconcileRollback() === 'rolled-back') return { message: bt('switch.msg.interrupted_restored') };
      const { journal } = await this.readJournalWithRaw();
      if (journal.status === 'rolled-back') throw new Error(bt('switch.err.already_rolled_back'));
      if (journal.status === 'cleared') throw new Error(bt('switch.err.already_cleared'));
      if (journal.status === 'complete' && (!Number.isFinite(Date.parse(journal.at)) || Date.now()-Date.parse(journal.at)>7*86400000)) {
        // Scrub expired rollback credentials immediately so stale snapshots do not linger on disk.
        await this.writeJournalFile({
          version: 1,
          status: 'cleared',
          at: journal.at,
          clearedAt: new Date().toISOString(),
          before: {},
          after: {},
          files: [],
          cliSnapshots: [],
          keychainBefore: null,
          keychainAfter: '',
        }).catch(() => {});
        throw new Error(bt('switch.err.expired_7d'));
      }
      const db = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
      const hasDb = await this.optionalRegular(db);
      let transaction: DatabaseTransaction | undefined;
      let record: RollbackRecord | undefined;
      try {
        // M-03: 回滚预检与钥匙串/文件恢复阶段不持有 SQLite BEGIN IMMEDIATE 写锁
        let rows: Rows = {};
        if (hasDb) {
          rows = await this.snapshotDbRows(db);
          const currentCanonical = JSON.stringify(Object.entries(rows).sort());
          const beforeCanonical = JSON.stringify(Object.entries(journal.before).sort());
          const matchesBefore = currentCanonical === beforeCanonical;
          const currentDigest = rowsDigest(rows);
          const matchesAfterDigest = journal.afterDigest ? currentDigest === journal.afterDigest : false;
          const matchesAfterRows = journal.after ? currentCanonical === JSON.stringify(Object.entries(journal.after).sort()) : false;
          if (!matchesBefore && !matchesAfterDigest && !matchesAfterRows) throw new Error(bt('switch.err.db_changed_abort_rollback'));
        } else {
          if (Object.keys(journal.before || {}).length > 0) throw new Error(bt('switch.err.db_changed_abort_rollback'));
        }
        const expectedRollbackRowsDigest = rowsDigest(rows);
        const snapshots: SavedFile[] = [];
        for (const file of journal.files) {
          await this.regular(file.path);
          const current = await readFile(file.path, 'utf8');
          const resolved = resolveManagedFileTarget(file, current, 'before');
          if (resolved === null) throw new Error(bt('switch.err.files_changed_after'));
          snapshots.push({ path: file.path, before: current, after: resolved });
        }
        record = { version: 1, phase: 'prepared', databasePath: db, hadDatabase: hasDb, rowsBefore: rows, rowsAfter: journal.before,
          files: snapshots, ...(journal.cliSnapshots ? { cliSnapshots: journal.cliSnapshots } : {}), keychainBefore: await this.keychain.readPassword('gemini', 'antigravity'), keychainAfter: journal.keychainBefore, originalJournal: journal };
        await this.writeRollbackFile(record);
        await this.writeJournalFile({ ...journal, status: 'rolling-back' });
        await this.restoreFiles(journal.files, journal.keychainBefore, journal.keychainAfter, journal.keychainAfterDigest);
        await this.guardStopped();
        if (hasDb) {
          transaction = this.database(db);
          await transaction.begin();
          const currentDbRows = await transaction.rows();
          if (rowsDigest(currentDbRows) !== expectedRollbackRowsDigest) {
            throw new Error(bt('switch.err.db_changed_abort_rollback'));
          }
          await transaction.replace(journal.before);
          await transaction.finish(true);
        }
        this.manager.invalidateRuntimeCaches?.();
        record.phase = 'committed'; await this.writeRollbackFile(record);
        // P1-03: 先恢复同源 agy CLI 凭据快照，再落盘 rolled-back 并清理回滚日志。
        const cliSync = await this.restoreCliSnapshots(journal.cliSnapshots, journal);
        await this.writeJournalFile({
          ...this.completedRollback(journal),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        await unlinkWithRetry(this.rollbackPath);
        return {
          message: bt('switch.msg.restored_previous'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      } catch (error) {
        await transaction?.finish(false).catch(() => {});
        await transaction?.close();
        if (record) {
          try {
            if (await this.reconcileRollback() === 'rolled-back') {
              return { message: bt('switch.msg.restored_previous') };
            }
          } catch {
            throw new Error(bt('switch.err.rollback_blocked'));
          }
        }
        throw error;
      } finally { await transaction?.close(); }
    });
  }
}
