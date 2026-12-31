/**
 * 账号切换 — 事务日志脱敏、账号归属匹配、受管文件目标解析。
 *
 * 拆分自原 `core/account-switch.ts`（按职责拆分，详见 core/account-switch.ts 顶部门面说明）。
 */

import { basename } from 'node:path';
import { decodeKeychainOauthPayload } from '../accounts.js';
import {
  ANTIGRAVITY_ALL_TOPIC_SENTINELS,
  ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS,
  decodeTopicRow,
} from '../upstream/state-vscdb-schema.js';
import { sha256 } from './switch-db.js';
import { TOKEN, type CliSnapshot, type Journal, type Rows, type SavedFile } from './types.js';

const NON_SENSITIVE_STATE_ROW_KEYS = ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS;

export function sanitizeJournalRows(rows: Rows): Rows {
  const result: Rows = {};
  for (const [k, v] of Object.entries(rows || {})) {
    if (NON_SENSITIVE_STATE_ROW_KEYS.has(k)) {
      result[k] = v;
    } else if (k === TOKEN || k.toLowerCase().includes('token') || k.toLowerCase().includes('oauth')) {
      result[k] = '[REDACTED_OAUTH_TOKEN]';
    } else {
      result[k] = '[REDACTED_STATE_ROW]';
    }
  }
  return result;
}

/**
 * 白名单制文件脱敏：除 accounts.json 仅含非敏感索引摘要外，任何其它文件路径（无论是否有 .json 后缀）
 * 一律视为可能包含 OAuth 凭据并彻底脱敏。
 */
export function isNonSensitiveIndexFile(filePath: string): boolean {
  return basename(filePath.replaceAll('\\', '/')) === 'accounts.json';
}

export function sanitizeJournalFiles(files: SavedFile[]): SavedFile[] {
  return (files || []).map(f => {
    if (!isNonSensitiveIndexFile(f.path)) {
      return {
        path: f.path,
        before: '[REDACTED_ACCOUNT]',
        after: '[REDACTED_ACCOUNT]',
      };
    }
    return f;
  });
}

export function sanitizeJournalCliSnapshots(snapshots?: CliSnapshot[]): CliSnapshot[] | undefined {
  if (!snapshots) return undefined;
  return snapshots.map(s => ({
    path: s.path,
    existedBefore: s.existedBefore,
    before: s.before !== null ? '[REDACTED_CLI]' : null,
  }));
}

export function tryParseJsonRecord(raw: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const TOPIC_SENTINELS = ANTIGRAVITY_ALL_TOPIC_SENTINELS;

function valueContainsEmail(raw: unknown, emailLower: string): boolean {
  if (typeof raw !== 'string' || !raw || raw.startsWith('[REDACTED')) return false;
  if (raw.toLowerCase().includes(emailLower)) return true;

  // 1) macOS go-keyring-base64:<b64> 与 Windows 裸 JSON 钥匙串载荷
  const decodedKeychain = decodeKeychainOauthPayload(raw);
  if (decodedKeychain && decodedKeychain.toLowerCase().includes(emailLower)) return true;

  // 2) state.vscdb 双层 Base64 + Protobuf Topic 行（如 userStatusSentinelKey）
  for (const sentinel of TOPIC_SENTINELS) {
    try {
      const payload = decodeTopicRow(raw, sentinel);
      if (payload && payload.toString('utf8').toLowerCase().includes(emailLower)) return true;
    } catch {}
  }

  // 3) 通用 JSON { data } 包装或单层/嵌套 Base64 兜底
  let candidate = raw.trim();
  if (candidate.startsWith('{')) {
    const parsed = tryParseJsonRecord(candidate);
    if (typeof parsed?.data === 'string') {
      candidate = parsed.data.trim();
    }
  }
  if (/^[A-Za-z0-9+/]{8,}={0,2}$/.test(candidate)) {
    try {
      const decoded = Buffer.from(candidate, 'base64').toString('utf8');
      if (decoded.toLowerCase().includes(emailLower)) return true;
      // 防御未来非已知 sentinel 的嵌套 Base64 字段
      const innerMatches = decoded.match(/[A-Za-z0-9+/]{16,}={0,2}/g) ?? [];
      for (const token of innerMatches) {
        if (token.length > 16384) continue;
        try {
          if (Buffer.from(token, 'base64').toString('utf8').toLowerCase().includes(emailLower)) return true;
        } catch {}
      }
    } catch {}
  }
  return false;
}

export function journalReferencesAccount(
  journal: Pick<Journal, 'before' | 'after' | 'files' | 'cliSnapshots' | 'keychainBefore'>,
  target: { id: string; email?: string | null }
): boolean {
  const id = target.id.trim();
  const emailLower = (target.email ?? '').trim().toLowerCase();

  for (const file of journal.files || []) {
    const base = basename((file.path || '').replaceAll('\\', '/'));
    if (id && base === `${id}.json`) return true;
    if (isNonSensitiveIndexFile(file.path || '')) {
      for (const content of [file.before, file.after]) {
        const obj = typeof content === 'string' ? tryParseJsonRecord(content) : null;
        if (!obj) continue;
        if (id && obj.current_account_id === id) return true;
        if (emailLower && typeof obj.current_account_id === 'string' && Array.isArray(obj.accounts)) {
          const activeEntry = obj.accounts.find((item: any) => item?.id === obj.current_account_id);
          if (typeof activeEntry?.email === 'string' && activeEntry.email.trim().toLowerCase() === emailLower) {
            return true;
          }
        }
      }
    }
  }

  if (emailLower) {
    for (const snap of journal.cliSnapshots || []) {
      if (snap.afterEmail?.trim().toLowerCase() === emailLower) return true;
      if (valueContainsEmail(snap.before, emailLower)) return true;
    }
    if (valueContainsEmail(journal.keychainBefore, emailLower)) return true;
    for (const val of Object.values(journal.before || {})) {
      if (valueContainsEmail(val, emailLower)) return true;
    }
    for (const val of Object.values(journal.after || {})) {
      if (valueContainsEmail(val, emailLower)) return true;
    }
  }

  return false;
}

export function resolveManagedFileTarget(
  file: SavedFile,
  currentContent: string,
  targetDirection: 'before' | 'after'
): string | null {
  const matchesBefore = currentContent === file.before;
  const matchesAfter = (file.afterDigest ? sha256(currentContent) === file.afterDigest : false) || currentContent === file.after;
  if (matchesBefore || matchesAfter) {
    return targetDirection === 'before' ? file.before : file.after;
  }

  const curObj = tryParseJsonRecord(currentContent);
  const beforeObj = tryParseJsonRecord(file.before);
  if (!curObj || !beforeObj) return null;

  if (isNonSensitiveIndexFile(file.path)) {
    const afterObj = tryParseJsonRecord(file.after);
    const matchesIndexBefore =
      (curObj.current_account_id ?? null) === (beforeObj.current_account_id ?? null) &&
      (curObj.current_target_ide ?? null) === (beforeObj.current_target_ide ?? null);
    const matchesIndexAfter = Boolean(
      afterObj &&
      (curObj.current_account_id ?? null) === (afterObj.current_account_id ?? null) &&
      (curObj.current_target_ide ?? null) === (afterObj.current_target_ide ?? null)
    );
    if (!matchesIndexBefore && !matchesIndexAfter) return null;
    if (targetDirection === 'after') return afterObj ? file.after : null;

    const merged: Record<string, any> = { ...curObj };
    if ('current_account_id' in beforeObj) merged.current_account_id = beforeObj.current_account_id;
    else delete merged.current_account_id;
    if ('current_target_ide' in beforeObj) merged.current_target_ide = beforeObj.current_target_ide;
    else delete merged.current_target_ide;

    const targetAccountId = typeof afterObj?.current_account_id === 'string' ? afterObj.current_account_id : null;
    if (targetAccountId && Array.isArray(curObj.accounts) && Array.isArray(beforeObj.accounts)) {
      const prevEntry = beforeObj.accounts.find((a: any) => a && typeof a === 'object' && a.id === targetAccountId);
      if (prevEntry) {
        merged.accounts = curObj.accounts.map((a: any) => {
          if (!a || typeof a !== 'object' || a.id !== targetAccountId) return a;
          const nextEntry = { ...a };
          if ('last_used' in prevEntry) nextEntry.last_used = prevEntry.last_used;
          else delete nextEntry.last_used;
          return nextEntry;
        });
      }
    }
    return JSON.stringify(merged, null, 2) + '\n';
  }

  if (
    curObj.id !== beforeObj.id ||
    curObj.email !== beforeObj.email ||
    Boolean(curObj.disabled) !== Boolean(beforeObj.disabled) ||
    Boolean(curObj.validation_blocked) !== Boolean(beforeObj.validation_blocked) ||
    (curObj.token?.refresh_token ?? null) !== (beforeObj.token?.refresh_token ?? null) ||
    (curObj.token?.project_id ?? null) !== (beforeObj.token?.project_id ?? null)
  ) {
    return null;
  }
  if (targetDirection === 'after') return file.after;
  const mergedAccount: Record<string, any> = { ...curObj };
  if ('last_used' in beforeObj) mergedAccount.last_used = beforeObj.last_used;
  else delete mergedAccount.last_used;
  return JSON.stringify(mergedAccount, null, 2) + '\n';
}
