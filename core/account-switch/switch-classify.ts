/**
 * 账号切换 — 账号分类（个人/组织）与下一轮 state.vscdb 行构造。
 *
 * 拆分自原 `core/account-switch.ts`（按职责拆分，详见 core/account-switch.ts 顶部门面说明）。
 */

import type { Account } from '../accounts.js';
import {
  ANTIGRAVITY_TOPIC_SENTINELS,
  ANTIGRAVITY_VSCDB_KEYS,
  encodeEnterpriseProjectTopicPayload,
  encodeOauthTokenTopicPayload,
  encodeUserStatusTopicPayload,
  removeTopicRow,
  replaceTopicRow,
} from '../upstream/state-vscdb-schema.js';
import { INIT, PROJECT, TOKEN, USER, type Rows } from './types.js';

export const PERSONAL_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'yahoo.com',
  'ymail.com',
  'aol.com',
  'qq.com',
  'foxmail.com',
  '163.com',
  '126.com',
  'yeah.net',
  'sina.com',
  'sina.cn',
  'sohu.com',
  'aliyun.com',
  'fastmail.com',
  'zoho.com',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'naver.com',
  'daum.net',
]);

export function isPersonalEmailDomain(email: string): boolean {
  const trimmed = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at >= trimmed.length - 1) return false;
  return PERSONAL_EMAIL_DOMAINS.has(trimmed.slice(at + 1));
}

/**
 * 账号个人/组织分类：优先以元数据 `token.is_gcp_tos` 显式布尔值为准；
 * 仅在缺失该元数据时回退至常见个人邮箱域名白名单判定。
 */
export function classifyAccountKind(
  acc: Pick<Account, 'email'> & { token?: Partial<Account['token']> | null },
): 'personal' | 'organization' {
  if (typeof acc.token?.is_gcp_tos === 'boolean') {
    return acc.token.is_gcp_tos ? 'organization' : 'personal';
  }
  return isPersonalEmailDomain(acc.email) ? 'personal' : 'organization';
}

export function nextRows(before: Rows, acc: Account): Rows {
  const token = acc.token;
  const isGcpTos = classifyAccountKind(acc) === 'organization';
  const accessToken = token.access_token && token.access_token !== 'pending_refresh' ? token.access_token : '';
  const expirySec = Number.isFinite(token.expiry_timestamp) && token.expiry_timestamp > 0 ? Math.floor(token.expiry_timestamp) : 0;
  const payload = encodeOauthTokenTopicPayload({
    accessToken,
    refreshToken: token.refresh_token,
    expirySec,
    idToken: token.id_token,
    isGcpTos,
  });
  const after: Rows = { ...before,
    [TOKEN]: replaceTopicRow(before[TOKEN], ANTIGRAVITY_TOPIC_SENTINELS.OAUTH_TOKEN_INFO, payload),
    [USER]: replaceTopicRow(
      undefined,
      ANTIGRAVITY_TOPIC_SENTINELS.USER_STATUS,
      encodeUserStatusTopicPayload({ displayName: acc.name || acc.email, email: acc.email }),
    ),
    [ANTIGRAVITY_VSCDB_KEYS.ONBOARDING]: 'true',
  };
  if (token.project_id) {
    after[PROJECT] = replaceTopicRow(
      before[PROJECT],
      ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID,
      encodeEnterpriseProjectTopicPayload(token.project_id),
    );
  } else if (before[PROJECT] !== undefined) {
    let nextProject: string | null = null;
    try {
      nextProject = removeTopicRow(before[PROJECT], ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID);
    } catch {
      // Legacy non-protobuf fixture values fall back to deleting the row on personal switch.
      nextProject = null;
    }
    if (nextProject === null) delete after[PROJECT];
    else after[PROJECT] = nextProject;
  }
  delete after[INIT];
  return after;
}
