/**
 * 账号切换 — 共享类型定义（事务后端接口、日志/回滚记录结构、VSCDB 键常量）。
 *
 * 拆分自原 `core/account-switch.ts`（按职责拆分，详见 core/account-switch.ts 顶部门面说明）。
 */

import { ANTIGRAVITY_VSCDB_KEYS } from '../upstream/state-vscdb-schema.js';

export const TOKEN = ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN;
export const USER = ANTIGRAVITY_VSCDB_KEYS.USER_STATUS;
export const INIT = ANTIGRAVITY_VSCDB_KEYS.AGENT_MANAGER_INIT_STATE;
export const PROJECT = ANTIGRAVITY_VSCDB_KEYS.ENTERPRISE_PREFERENCES;

export type Rows = Record<string, string>;
export type SavedFile = { path: string; before: string; after: string; afterDigest?: string };
export type CliSnapshot = {
  path: string;
  existedBefore: boolean;
  before: string | null;
  afterDigest?: string;
  afterEmail?: string;
  afterRefreshDigest?: string;
};
export type JournalRecoveryReason = 'host_credential_refresh' | 'external_change' | 'commit_ambiguous';
export type Journal = {
  version: 1;
  status: string;
  before: Rows;
  after: Rows;
  afterDigest?: string;
  files: SavedFile[];
  cliSnapshots?: CliSnapshot[];
  cliSyncedPaths?: string[];
  cliWarnings?: string[];
  keychainBefore: string | null;
  keychainAfter: string;
  keychainAfterDigest?: string;
  recoveryReason?: JournalRecoveryReason;
  recoveryGuidance?: string;
  at: string;
};
export type RollbackRecord = {
  version: 1;
  phase: 'prepared' | 'committed';
  databasePath: string;
  hadDatabase: boolean;
  rowsBefore: Rows;
  rowsAfter: Rows;
  files: SavedFile[];
  cliSnapshots?: CliSnapshot[];
  cliSyncedPaths?: string[];
  cliWarnings?: string[];
  keychainBefore: string | null;
  keychainAfter: string | null;
  originalJournal: Journal;
};

export interface DatabaseTransactionBackend {
  sql?(sql: string): Promise<string>;
  readRows?(): Promise<Rows>;
  begin(): Promise<void>;
  rows(): Promise<Rows>;
  replace(rows: Rows): Promise<void>;
  finish(commit: boolean): Promise<void>;
  close(): Promise<void>;
}
