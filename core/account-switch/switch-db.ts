/**
 * 账号切换 — SQLite 事务后端（macOS/POSIX sqlite3 CLI 事务 / Windows node:sqlite 原地事务）。
 *
 * 拆分自原 `core/account-switch.ts`（按职责拆分，详见 core/account-switch.ts 顶部门面说明）。
 *
 * macOS / POSIX 路径沿用上游 sqlite3 CLI 事务（SQL 经 stdin 传递，令牌与数据库值绝不出现在命令参数
 * 或诊断信息中）；Windows 路径使用进程内 `node:sqlite` BEGIN IMMEDIATE 写事务（懒加载，确保 macOS
 * 永不加载 node:sqlite 或在 stderr 打印 ExperimentalWarning）。
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { bt } from '../i18n.js';
import { isWindows } from '../platform/index.js';
import { ANTIGRAVITY_SWITCH_VSCDB_KEYS } from '../upstream/state-vscdb-schema.js';
import type { DatabaseTransactionBackend, Rows } from './types.js';

const KEYS = [...ANTIGRAVITY_SWITCH_VSCDB_KEYS];
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
export function rowsDigest(rows: Rows): string {
  return sha256(JSON.stringify(Object.entries(rows || {}).sort()));
}

const requireForSqlite = createRequire(import.meta.url);
let cachedDatabaseSyncCtor: (new (location: string) => DatabaseSyncType) | null = null;
function loadDatabaseSync(): new (location: string) => DatabaseSyncType {
  if (!cachedDatabaseSyncCtor) {
    const mod = requireForSqlite('node:sqlite') as { DatabaseSync: new (location: string) => DatabaseSyncType };
    cachedDatabaseSyncCtor = mod.DatabaseSync;
  }
  return cachedDatabaseSyncCtor;
}

// macOS / POSIX path: unchanged upstream sqlite3 CLI transaction.
// sqlite3 stays in BEGIN IMMEDIATE while the other resources are committed. SQL goes through
// stdin, so neither tokens nor database values appear in command arguments or diagnostics.
class PosixSqliteCliTransaction implements DatabaseTransactionBackend {
  private child;
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private output = '';
  private pending?: { marker: string; resolve: (s: string) => void; reject: (e: Error) => void };
  private failed = false;
  private exited: Promise<void>;
  constructor(path: string) {
    this.child = spawn('/usr/bin/sqlite3', ['-batch', '-bail', path], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise(resolve => this.child.once('close', () => resolve()));
    this.child.stdin.on('error', () => this.fail());
    this.child.stderr.on('data', () => this.fail());
    this.child.on('error', () => this.fail());
    this.child.on('exit', () => this.fail());
    this.child.stdout.on('data', chunk => {
      this.output += Buffer.isBuffer(chunk) ? this.stdoutDecoder.write(chunk) : String(chunk);
      if (this.output.length > 4_000_000) return this.fail();
      const marker = this.pending?.marker;
      if (marker && this.output.includes(marker)) {
        const reply = this.output.slice(0, this.output.indexOf(marker)).trim();
        this.output = this.output.slice(this.output.indexOf(marker) + marker.length).trimStart();
        const pending = this.pending!; this.pending = undefined; pending.resolve(reply);
      }
    });
    this.child.stdout.on('end', () => {
      const tail = this.stdoutDecoder.end();
      if (tail) this.output += tail;
    });
  }
  private fail() { this.failed = true; this.pending?.reject(new Error(bt('switch.err.db_tx_failed'))); this.pending = undefined; }
  async sql(sql: string): Promise<string> {
    if (this.failed) throw new Error(bt('switch.err.db_closed'));
    const marker = `GB_${randomUUID()}`;
    const response = new Promise<string>((resolve, reject) => { this.pending = { marker, resolve, reject }; });
    this.child.stdin.write(`${sql}\n.print ${marker}\n`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([response, new Promise<never>((_, reject) => { timer = setTimeout(() => { this.child.kill(); reject(new Error(bt('switch.err.db_busy'))); }, 6000); })]); }
    finally { clearTimeout(timer); }
  }
  async begin() { await this.sql('.timeout 3000\n.mode json\nBEGIN IMMEDIATE;'); }
  async readRows(): Promise<Rows> {
    const raw = await this.sql(`.timeout 3000\n.mode json\nSELECT key,value FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});`);
    return Object.fromEntries((JSON.parse(raw || '[]') as { key: string; value: string }[]).map(r => [r.key, r.value]));
  }
  async rows(): Promise<Rows> {
    const raw = await this.sql(`SELECT key,value FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});`);
    return Object.fromEntries((JSON.parse(raw || '[]') as { key: string; value: string }[]).map(r => [r.key, r.value]));
  }
  async replace(rows: Rows) {
    await this.sql(`DELETE FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});\n${Object.entries(rows).map(([k, v]) => `INSERT INTO ItemTable(key,value) VALUES(${quote(k)},${quote(v)});`).join('\n')}`);
  }
  async finish(commit: boolean) { try { await this.sql(commit ? 'COMMIT;' : 'ROLLBACK;'); } finally { this.child.stdin.end(); } }
  async close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    try { await this.exited; } finally { clearTimeout(timer); }
  }
}

// Windows path: in-process node:sqlite BEGIN IMMEDIATE write transaction (loaded lazily so macOS
// never loads node:sqlite or emits ExperimentalWarning on stderr).
class WindowsNodeSqliteTransaction implements DatabaseTransactionBackend {
  private db: DatabaseSyncType | null = null;
  private inTransaction = false;
  private closed = false;
  private initError: Error | null = null;

  constructor(private readonly dbPath: string) {
    try {
      const DatabaseSync = loadDatabaseSync();
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec('PRAGMA busy_timeout = 3000;');
    } catch (error) {
      try { this.db?.close(); } catch {}
      this.db = null;
      this.initError = this.wrapError(error);
      this.closed = true;
    }
  }

  private wrapError(error: unknown): Error {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (/SQLITE_BUSY|database is locked|locked/i.test(msg)) {
      return new Error(bt('switch.err.db_busy'));
    }
    return new Error(bt('switch.err.db_tx_failed'));
  }

  private requireDb(): DatabaseSyncType {
    if (this.initError) throw this.initError;
    if (this.closed || !this.db) throw new Error(bt('switch.err.db_closed'));
    return this.db;
  }

  private closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    const conn = this.db;
    this.db = null;
    if (!conn) return;
    if (this.inTransaction) {
      try { conn.exec('ROLLBACK;'); } catch {}
      this.inTransaction = false;
    }
    try { conn.close(); } catch {}
  }

  async begin(): Promise<void> {
    const db = this.requireDb();
    try {
      db.exec('BEGIN IMMEDIATE;');
      this.inTransaction = true;
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  async readRows(): Promise<Rows> {
    return await this.rows();
  }

  async rows(): Promise<Rows> {
    const db = this.requireDb();
    try {
      const placeholders = KEYS.map(() => '?').join(',');
      const rawRows = db
        .prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders})`)
        .all(...KEYS) as Array<{ key?: unknown; value?: unknown }>;
      const result: Rows = {};
      for (const row of rawRows) {
        if (typeof row.key === 'string' && typeof row.value === 'string') {
          result[row.key] = row.value;
        }
      }
      return result;
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  async replace(rows: Rows): Promise<void> {
    const db = this.requireDb();
    try {
      const placeholders = KEYS.map(() => '?').join(',');
      db.prepare(`DELETE FROM ItemTable WHERE key IN (${placeholders})`).run(...KEYS);
      const insertStmt = db.prepare('INSERT INTO ItemTable(key, value) VALUES(?, ?)');
      for (const [k, v] of Object.entries(rows)) {
        insertStmt.run(k, v);
      }
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  async finish(commit: boolean): Promise<void> {
    const db = this.requireDb();
    try {
      if (this.inTransaction) {
        db.exec(commit ? 'COMMIT;' : 'ROLLBACK;');
        this.inTransaction = false;
      }
    } catch (error) {
      throw this.wrapError(error);
    } finally {
      this.closeSync();
    }
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}

export class DatabaseTransaction {
  private readonly backend: DatabaseTransactionBackend;

  constructor(path: string) {
    this.backend = isWindows()
      ? new WindowsNodeSqliteTransaction(path)
      : new PosixSqliteCliTransaction(path);
  }

  async sql(sql: string): Promise<string> {
    if (!this.backend.sql) throw new Error(bt('switch.err.db_tx_failed'));
    return await this.backend.sql(sql);
  }

  async begin(): Promise<void> {
    await this.backend.begin();
  }

  async readRows(): Promise<Rows> {
    if (this.backend.readRows) {
      return await this.backend.readRows();
    }
    await this.backend.begin();
    try {
      return await this.backend.rows();
    } finally {
      await this.backend.finish(false).catch(() => {});
    }
  }

  async rows(): Promise<Rows> {
    return await this.backend.rows();
  }

  async replace(rows: Rows): Promise<void> {
    await this.backend.replace(rows);
  }

  async finish(commit: boolean): Promise<void> {
    await this.backend.finish(commit);
  }

  async close(): Promise<void> {
    await this.backend.close();
  }
}
