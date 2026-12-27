/**
 * AntigravityBox — P2-2 内置纯本地只读 MCP Server（开放历史对话记忆与配额洞察）。
 *
 * 硬安全边界与架构约束：
 * 1. 零第三方运行时 npm 依赖：仅用 Node 22+ `node:http`、`node:crypto` 与既有只读核心模块实现最小 JSON-RPC 2.0 MCP 子集；
 * 2. 默认严格关闭（`localMcpEnabled: false`），仅允许绑定 `127.0.0.1`（绝不监听 `0.0.0.0` 或非回环地址）；
 * 3. 强制随机高熵 Bearer Token + `crypto.timingSafeEqual` 常量时间比对，Token 落盘经 DPAPI 保护且绝不打印到日志；
 * 4. 严格只读：仅暴露 3 个只读工具（`search_conversations`、`get_conversation_excerpt`、`get_quota_and_usage_summary`），
 *    拒绝任何未知 JSON-RPC 方法、非 POST 请求、超大请求体、非 JSON Content-Type 及非预期 Origin / Host；
 * 5. 统一隐私脱敏 + 硬字符上限（默认 8000 字符，天花板 16000 字符），避免调用方 Agent 一次拉爆上下文。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import {
  extractConversationFromDb,
  redactSensitiveText,
  resolveSafeConversationDbPath,
  type ConversationStepRecord,
  type ExtractedConversation,
} from './conversation-export.js';
import { ConversationSearchIndex } from './conversation-search.js';
import {
  normalizeInsightsPeriod,
  sanitizeZeroPiiModelText,
  type InsightsPeriod,
  type InsightsReport,
} from './insights.js';
import { projectInsightsReport } from './ipc-projections.js';
import type { QuotaBurnRateEstimate } from './quota-history.js';
import { parseJsonWithLocation } from './customizations.js';
import {
  CONTEXT_SAVER_TOOL_NAMES,
  callContextSaverTool,
  getContextSaverToolDefinitions,
  isContextSaverToolName,
  type ContextSaverMcpConfig,
  type ContextSaverToolName,
} from './mcp-context-saver-tools.js';
import { isSensitiveFilePath } from './secret-shield.js';
import { isWindows } from './platform/index.js';
import {
  ensurePrivateDirAcl,
  isDpapiEnvelope,
  protectStringDpapi,
  unprotectStringDpapi,
  type CredentialProtector,
} from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  defaultGeminiDir,
  isRegularUserFile,
  type ReparsePointChecker,
} from '../windows/paths.js';

export const LOCAL_MCP_SERVER_NAME = 'antigravity-box-readonly';
export const LOCAL_MCP_SERVER_VERSION = '0.4.0';
export const LOCAL_MCP_PROTOCOL_VERSION = '2025-03-26';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export const LOCAL_MCP_BIND_HOST = '127.0.0.1';
export const DEFAULT_LOCAL_MCP_PORT = 17891;
export const MIN_LOCAL_MCP_PORT = 1024;
export const MAX_LOCAL_MCP_PORT = 65535;

export const DEFAULT_MCP_MAX_CHARS = 8000;
export const HARD_MCP_MAX_CHARS = 16000;
export const MIN_MCP_MAX_CHARS = 256;
export const MAX_MCP_REQUEST_BODY_BYTES = 128 * 1024;
export const LOCAL_MCP_TOKEN_PREFIX = 'agbox_mcp_';
export const MAX_LOCAL_MCP_BACKUP_SNAPSHOTS = 20;

export const LOCAL_MCP_READONLY_TOOL_NAMES = [
  'search_conversations',
  'get_conversation_excerpt',
  'get_quota_and_usage_summary',
] as const;

export type LocalMcpToolName = (typeof LOCAL_MCP_READONLY_TOOL_NAMES)[number];

export interface McpToolDefinition {
  name: LocalMcpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

export const LOCAL_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'search_conversations',
    description:
      'Read-only full-text search across local Antigravity conversation history (FTS5). Returns redacted conversation IDs, titles, models, timestamps, and bounded match snippets.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords or phrase (max 200 chars).',
          maxLength: 200,
        },
        project: {
          type: 'string',
          description: 'Optional project/workspace keyword filter.',
          maxLength: 120,
        },
        since: {
          oneOf: [{ type: 'string' }, { type: 'number' }],
          description:
            'Optional lower time bound: ISO-8601 date/time string, relative range like "24h" / "7d" / "30d", or Unix epoch seconds.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          default: 10,
          description: 'Maximum number of conversation hits to return (1-25, default 10).',
        },
      },
      required: ['query'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'get_conversation_excerpt',
    description:
      'Read-only paginated turn excerpt from a specific local conversation database. Always redacts emails, credentials, and local paths and enforces a strict character cap (default 8000, hard ceiling 16000).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'string',
          description: 'Conversation ID (or .db filename) returned by search_conversations.',
          minLength: 1,
          maxLength: 200,
        },
        turnStart: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: '0-based starting turn index for pagination.',
        },
        turnLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 6,
          description: 'Maximum number of turns to read per page (1-50, default 6).',
        },
        maxChars: {
          type: 'integer',
          minimum: MIN_MCP_MAX_CHARS,
          maximum: HARD_MCP_MAX_CHARS,
          default: DEFAULT_MCP_MAX_CHARS,
          description: 'Hard character budget ceiling for the returned JSON text (default 8000, max 16000).',
        },
      },
      required: ['id'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'get_quota_and_usage_summary',
    description:
      'Read-only Zero-PII summary of current quota windows, burn rates, and recent token/cost usage insights. Never returns account emails, names, or local file paths.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        range: {
          type: 'string',
          enum: ['today', '7d', 'week', '30d', 'month', '90d', 'year'],
          default: 'week',
          description: 'Usage insight period (today / 7d / week / 30d / month / 90d / year).',
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface QuotaGroupSummaryInput {
  displayName: string;
  family?: string;
  windows: Array<{
    period: string;
    remainingPct: number | null;
    resetCountdown?: string;
  }>;
}

export interface QuotaAndUsageSnapshotInput {
  activeConfigured: boolean;
  savedAccountsCount: number;
  subscriptionTier: string;
  quotaLastUpdated: number | null;
  fiveHourRemainingPct: number | null;
  weeklyRemainingPct: number | null;
  resetCountdown?: string;
  groups?: QuotaGroupSummaryInput[];
  burnRate?: {
    fiveHour: QuotaBurnRateEstimate | null;
    weekly: QuotaBurnRateEstimate | null;
  };
  todayUsage?: {
    totalTokens: number;
    requestCount: number;
    estimatedUsd: number;
    cacheHitRatePct: number;
  } | null;
  insights: InsightsReport;
}

export interface LocalMcpAllowedWorkspaceSummary {
  id: string;
  label: string;
  exists: boolean;
}

export interface LocalMcpToolDeps {
  conversationsDir: string | (() => string);
  searchIndex: ConversationSearchIndex;
  getQuotaAndUsageSnapshot: (options: {
    range: string;
    insightsPeriod: InsightsPeriod;
  }) => Promise<QuotaAndUsageSnapshotInput>;
  serverVersion?: string;
  /** P2-1 省额只读 MCP 工具集静态配置（默认严格关闭）。 */
  contextSaver?: Partial<ContextSaverMcpConfig> | null;
  /** P2-1 省额只读 MCP 工具集动态配置读取器（优先于 contextSaver，便于设置变更即时生效）。 */
  getContextSaverConfig?: () => Partial<ContextSaverMcpConfig> | null | undefined;
}

export interface LocalMcpServerStatus {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  endpoint: string;
  tokenConfigured: boolean;
  tokenMasked: string;
  globalInstalled: boolean;
  globalConfigDisplayPath: string;
  tools: readonly (LocalMcpToolName | ContextSaverToolName)[];
  contextSaverEnabled?: boolean;
  contextSaverAllowedWorkspaces?: LocalMcpAllowedWorkspaceSummary[];
  contextSaverTools?: readonly ContextSaverToolName[];
  lastError: string | null;
}

/**
 * 构造 P2-1 省额只读 MCP 工具集的生效配置：
 * - 默认严格关闭（enabled: false）且白名单为空；
 * - 强制将 `core/secret-shield.ts#isSensitiveFilePath` 与可选自定义守卫取并集且 fail-closed。
 */
export function buildEffectiveContextSaverConfig(
  raw?: Partial<ContextSaverMcpConfig> | null,
): ContextSaverMcpConfig {
  const customCheck = typeof raw?.isSensitivePath === 'function' ? raw.isSensitivePath : null;
  return {
    enabled: raw?.enabled === true,
    allowedWorkspaces: Array.isArray(raw?.allowedWorkspaces) ? [...raw.allowedWorkspaces] : [],
    ...(raw?.maxResponseChars !== undefined ? { maxResponseChars: raw.maxResponseChars } : {}),
    isSensitivePath: (relPath: string): boolean => {
      try {
        if (isSensitiveFilePath(relPath)) return true;
      } catch {
        return true;
      }
      if (customCheck) {
        try {
          if (customCheck(relPath)) return true;
        } catch {
          return true;
        }
      }
      return false;
    },
  };
}
void CONTEXT_SAVER_TOOL_NAMES;

const AGBOX_MCP_TOKEN_RE = /\bagbox_mcp_[A-Za-z0-9_-]{8,}\b/g;
const SHORT_SK_TOKEN_RE = /\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}\b/g;
const WINDOWS_SLASH_ABS_PATH_RE = /(?<![A-Za-z0-9_:/])[A-Za-z]:\/(?:[^/\r\n'"`<>|*?\s]+\/)*[^/\r\n'"`<>|*?\s]*/g;
const POSIX_SYSTEM_PATH_RE = /(?<![A-Za-z0-9_])\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes)\/[^\s'"`<>)\r\n]+/g;

/** 校验本地 MCP 端口必须在 1024-65535 合法范围内。 */
export function isValidLocalMcpPort(raw: unknown): raw is number {
  return (
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= MIN_LOCAL_MCP_PORT &&
    raw <= MAX_LOCAL_MCP_PORT
  );
}

export function validateLocalMcpPort(raw: unknown): number {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : raw;
  if (!isValidLocalMcpPort(num)) {
    throw new Error(`本地 MCP 端口必须为 ${MIN_LOCAL_MCP_PORT}-${MAX_LOCAL_MCP_PORT} 之间的整数`);
  }
  return num;
}

/** 生成 256-bit 随机高熵 Bearer Token。 */
export function generateLocalMcpToken(): string {
  return `${LOCAL_MCP_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** 生成供 UI 安全展示的脱敏掩码 Token（绝不暴露明文）。 */
export function maskLocalMcpToken(token: string | null | undefined): string {
  const raw = typeof token === 'string' ? token.trim() : '';
  if (!raw) return '';
  if (raw.length <= 12) return '••••••••';
  const head = raw.startsWith(LOCAL_MCP_TOKEN_PREFIX) ? LOCAL_MCP_TOKEN_PREFIX : raw.slice(0, 6);
  const tail = raw.slice(-4);
  return `${head}••••••••${tail}`;
}

function sha256Bytes(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * 常量时间校验 `Authorization: Bearer <token>`：
 * 使用 SHA-256 固定长度摘要 + `crypto.timingSafeEqual`，避免长度差异泄漏或抛错。
 */
export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string,
): boolean {
  if (typeof expectedToken !== 'string' || expectedToken.length < 16) return false;
  if (typeof authHeader !== 'string') return false;
  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
  if (!match?.[1]) return false;
  const provided = match[1];
  const hashProvided = sha256Bytes(provided);
  const hashExpected = sha256Bytes(expectedToken);
  return timingSafeEqual(hashProvided, hashExpected) && provided.length === expectedToken.length;
}

/** 落盘前通过 DPAPI 保护本地 MCP Bearer Token（遵循与 Webhook/代理凭据一致的保护模式）。 */
export async function protectLocalMcpTokenForStorage(
  plainToken: string,
  options?: {
    protector?: Pick<CredentialProtector, 'protect'>;
    platform?: NodeJS.Platform;
  },
): Promise<string> {
  const trimmed = String(plainToken ?? '').trim();
  if (!trimmed) return '';
  if (isDpapiEnvelope(trimmed)) return trimmed;
  if (options?.protector) {
    return await options.protector.protect(trimmed);
  }
  if ((options?.platform ?? process.platform) === 'win32') {
    return await protectStringDpapi(trimmed);
  }
  return trimmed;
}

/** 读取已落盘的本地 MCP Bearer Token（自动解封 DPAPI 信封）。 */
export async function unprotectLocalMcpTokenFromStorage(
  stored: string,
  options?: {
    protector?: Pick<CredentialProtector, 'unprotect'>;
  },
): Promise<string> {
  const trimmed = String(stored ?? '').trim();
  if (!trimmed) return '';
  if (!isDpapiEnvelope(trimmed)) return trimmed;
  if (options?.protector) {
    return (await options.protector.unprotect(trimmed)).trim();
  }
  return (await unprotectStringDpapi(trimmed)).trim();
}

/** 统一 MCP 返回文本隐私脱敏：剥离邮箱、疑似 API Key/Token/Bearer、本机 Windows/UNC/POSIX 绝对路径。 */
export function redactMcpText(input: string): string {
  if (!input) return '';
  return redactSensitiveText(String(input))
    .replace(AGBOX_MCP_TOKEN_RE, '[redacted-token]')
    .replace(SHORT_SK_TOKEN_RE, '[redacted-token]')
    .replace(WINDOWS_SLASH_ABS_PATH_RE, '[path]')
    .replace(POSIX_SYSTEM_PATH_RE, '[path]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
}

/** 递归对任意 JSON 结构的字符串字段执行统一隐私脱敏。 */
export function redactMcpPayloadDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return redactMcpText(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMcpPayloadDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactMcpPayloadDeep(v);
    }
    return out as T;
  }
  return value;
}

export function clampMcpMaxChars(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MCP_MAX_CHARS;
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_MCP_MAX_CHARS;
  return Math.max(MIN_MCP_MAX_CHARS, Math.min(HARD_MCP_MAX_CHARS, Math.floor(num)));
}

function clipStr(text: string, maxLen: number): { value: string; clipped: boolean } {
  if (maxLen <= 0) return { value: '', clipped: text.length > 0 };
  if (text.length <= maxLen) return { value: text, clipped: false };
  if (maxLen <= 4) return { value: text.slice(0, maxLen), clipped: true };
  return { value: `${text.slice(0, maxLen - 1)}…`, clipped: true };
}

function formatIsoSeconds(tsSec: number | null | undefined): string | null {
  if (!tsSec || !Number.isFinite(tsSec) || tsSec <= 0) return null;
  const ms = tsSec < 1e11 ? tsSec * 1000 : tsSec;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function parseSinceParameter(raw: unknown, nowSec = Math.floor(Date.now() / 1000)): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n > 0) {
      return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
    }
  }
  const relMatch = trimmed.match(/^(\d+)\s*([hdwm])$/i);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2]!.toLowerCase();
    const secPerUnit = unit === 'h' ? 3600 : unit === 'd' ? 86400 : unit === 'w' ? 7 * 86400 : 30 * 86400;
    if (qty > 0 && qty <= 3650) {
      return Math.max(1, nowSec - qty * secPerUnit);
    }
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs) && parsedMs > 0) {
    return Math.floor(parsedMs / 1000);
  }
  throw new Error('Invalid "since" parameter: expected ISO-8601 date, relative duration (e.g. 7d), or Unix timestamp');
}

function resolveConversationsDir(src: string | (() => string)): string {
  return typeof src === 'function' ? src() : src;
}

interface ExcerptToolSummary {
  name: string;
  arguments?: string;
  output?: string;
}

interface ExcerptTurn {
  turnIndex: number;
  timestampIso: string | null;
  user?: string;
  assistant?: string;
  models?: string[];
  tools?: ExcerptToolSummary[];
}

function groupStepsIntoTurns(conv: ExtractedConversation): ExcerptTurn[] {
  const turns: ExcerptTurn[] = [];
  let current: {
    timestampSec: number | null;
    userParts: string[];
    assistantParts: string[];
    models: Set<string>;
    tools: ExcerptToolSummary[];
  } | null = null;

  const flush = () => {
    if (!current) return;
    const turn: ExcerptTurn = {
      turnIndex: turns.length,
      timestampIso: formatIsoSeconds(current.timestampSec),
    };
    const userText = current.userParts.join('\n').trim();
    const assistantText = current.assistantParts.join('\n\n').trim();
    if (userText) turn.user = redactMcpText(userText);
    if (assistantText) turn.assistant = redactMcpText(assistantText);
    if (current.models.size > 0) {
      turn.models = [...current.models].map((m) => sanitizeZeroPiiModelText(m, 'unknown-model'));
    }
    if (current.tools.length > 0) {
      turn.tools = current.tools;
    }
    turns.push(turn);
    current = null;
  };

  const ensureCurrent = (step: ConversationStepRecord) => {
    if (!current) {
      current = {
        timestampSec: step.timestampSeconds ?? null,
        userParts: [],
        assistantParts: [],
        models: new Set(),
        tools: [],
      };
    } else if (!current.timestampSec && step.timestampSeconds) {
      current.timestampSec = step.timestampSeconds;
    }
    return current;
  };

  for (const step of conv.steps) {
    if (step.role === 'user') {
      flush();
      const bucket = ensureCurrent(step);
      if (step.text?.trim()) {
        bucket.userParts.push(step.text.trim());
      }
      continue;
    }

    const bucket = ensureCurrent(step);
    if (step.model) {
      bucket.models.add(step.model);
    }
    if (step.role === 'assistant') {
      if (step.text?.trim()) {
        bucket.assistantParts.push(step.text.trim());
      }
      if (step.toolCalls?.length) {
        for (const tc of step.toolCalls) {
          bucket.tools.push({
            name: redactMcpText(tc.name).slice(0, 80),
            ...(tc.arguments ? { arguments: clipStr(redactMcpText(tc.arguments), 400).value } : {}),
            ...(tc.output ? { output: clipStr(redactMcpText(tc.output), 600).value } : {}),
          });
        }
      }
    } else if (step.toolCall) {
      const tc = step.toolCall;
      bucket.tools.push({
        name: redactMcpText(tc.name).slice(0, 80),
        ...(tc.arguments ? { arguments: clipStr(redactMcpText(tc.arguments), 400).value } : {}),
        ...(tc.output ? { output: clipStr(redactMcpText(tc.output), 600).value } : {}),
      });
    } else if (step.role === 'checkpoint') {
      bucket.assistantParts.push('[Context checkpoint]');
    }
  }

  flush();
  return turns;
}

function trimTurnToBudget(
  turn: ExcerptTurn,
  availableChars: number,
): { turn: ExcerptTurn; clipped: boolean } {
  const safeBudget = Math.max(80, availableChars);
  let clipped = false;
  const next: ExcerptTurn = {
    turnIndex: turn.turnIndex,
    timestampIso: turn.timestampIso,
    ...(turn.models ? { models: turn.models.slice(0, 4) } : {}),
  };

  const userBudget = Math.max(32, Math.floor(safeBudget * 0.35));
  const assistantBudget = Math.max(32, Math.floor(safeBudget * 0.45));
  const toolBudget = Math.max(0, safeBudget - userBudget - assistantBudget);

  if (turn.user) {
    const c = clipStr(turn.user, userBudget);
    next.user = c.value;
    if (c.clipped) clipped = true;
  }
  if (turn.assistant) {
    const c = clipStr(turn.assistant, assistantBudget);
    next.assistant = c.value;
    if (c.clipped) clipped = true;
  }
  if (turn.tools && turn.tools.length > 0 && toolBudget >= 64) {
    const compactTools: ExcerptToolSummary[] = [];
    let used = 0;
    for (const tc of turn.tools) {
      const rem = toolBudget - used;
      if (rem < 40) {
        clipped = true;
        break;
      }
      const entry: ExcerptToolSummary = { name: tc.name };
      if (tc.output && rem > 80) {
        const oc = clipStr(tc.output, Math.min(200, rem - 40));
        entry.output = oc.value;
        if (oc.clipped) clipped = true;
      } else if (tc.output || tc.arguments) {
        clipped = true;
      }
      compactTools.push(entry);
      used += JSON.stringify(entry).length + 2;
    }
    if (compactTools.length > 0) {
      next.tools = compactTools;
    }
  } else if (turn.tools && turn.tools.length > 0) {
    clipped = true;
  }

  return { turn: next, clipped };
}

function finalizeBoundedJsonText(
  payload: Record<string, unknown>,
  maxChars: number,
  shrinkers: Array<() => boolean> = [],
): string {
  let text = JSON.stringify(redactMcpPayloadDeep(payload));
  let guard = 0;
  while (text.length > maxChars && guard < 200) {
    guard += 1;
    let changed = false;
    for (const shrink of shrinkers) {
      if (shrink()) {
        changed = true;
        break;
      }
    }
    if (!changed) break;
    payload.truncated = true;
    text = JSON.stringify(redactMcpPayloadDeep(payload));
  }
  if (text.length <= maxChars) return text;
  const fallback = JSON.stringify({
    truncated: true,
    maxChars,
    note: 'Response truncated to enforce hard character budget.',
  });
  return fallback.length <= maxChars ? fallback : fallback.slice(0, maxChars);
}

async function executeSearchConversationsTool(
  args: Record<string, unknown>,
  deps: LocalMcpToolDeps,
): Promise<string> {
  if (typeof args.query !== 'string') {
    throw new Error('Invalid parameter "query": expected string');
  }
  const rawQuery = args.query.trim().slice(0, 200);
  const rawProject = typeof args.project === 'string' ? args.project.trim().slice(0, 120) : '';
  const sinceTs = parseSinceParameter(args.since);
  const limitRaw = args.limit === undefined ? 10 : Number(args.limit);
  if (!Number.isFinite(limitRaw) || limitRaw < 1) {
    throw new Error('Invalid parameter "limit": expected positive integer');
  }
  const limit = Math.max(1, Math.min(25, Math.floor(limitRaw)));
  const maxChars = DEFAULT_MCP_MAX_CHARS;

  const combinedQuery = [rawQuery, rawProject].filter(Boolean).join(' ').trim();
  const conversationsDir = resolveConversationsDir(deps.conversationsDir);
  const res = await deps.searchIndex.search(
    {
      query: combinedQuery,
      ...(sinceTs ? { sinceTs } : {}),
      limit,
      offset: 0,
      sync: true,
    },
    conversationsDir,
  );

  const hits: Array<Record<string, unknown>> = [];
  let truncated = false;

  const payload: Record<string, unknown> = {
    query: redactMcpText(rawQuery),
    ...(rawProject ? { project: redactMcpText(rawProject) } : {}),
    ...(sinceTs ? { sinceTs, sinceIso: formatIsoSeconds(sinceTs) } : {}),
    total: res.total,
    returned: 0,
    truncated: false,
    maxChars,
    hits,
  };

  for (const h of res.hits) {
    const safeTitle = clipStr(redactMcpText(h.title || h.convId), 140).value;
    const safeSnippet = clipStr(redactMcpText(h.snippetText || ''), 280).value;
    const safeModels = (Array.isArray(h.models) ? h.models : [])
      .slice(0, 5)
      .map((m) => sanitizeZeroPiiModelText(m, 'unknown-model'));
    const candidate = {
      id: redactMcpText(h.convId),
      title: safeTitle,
      primaryModel: sanitizeZeroPiiModelText(h.primaryModel, 'unknown-model'),
      models: safeModels,
      firstTs: h.firstTs,
      lastTs: h.lastTs,
      lastUpdatedIso: formatIsoSeconds(h.lastTs),
      turnCount: h.turnCount,
      stepCount: h.stepCount,
      totalTokens: h.totalTokens,
      matchCount: h.matchCount,
      matchRole: h.matchRole,
      snippet: safeSnippet,
    };

    hits.push(candidate);
    payload.returned = hits.length;
    const serialized = JSON.stringify(payload);
    if (serialized.length > maxChars) {
      hits.pop();
      payload.returned = hits.length;
      truncated = true;
      break;
    }
  }

  payload.truncated = truncated || res.total > hits.length;
  return finalizeBoundedJsonText(payload, maxChars, [
    () => {
      if (hits.length === 0) return false;
      hits.pop();
      payload.returned = hits.length;
      return true;
    },
  ]);
}

async function executeGetConversationExcerptTool(
  args: Record<string, unknown>,
  deps: LocalMcpToolDeps,
): Promise<string> {
  if (typeof args.id !== 'string' || !args.id.trim()) {
    throw new Error('Invalid parameter "id": expected non-empty conversation ID');
  }
  const turnStartRaw = args.turnStart === undefined ? 0 : Number(args.turnStart);
  if (!Number.isFinite(turnStartRaw) || turnStartRaw < 0) {
    throw new Error('Invalid parameter "turnStart": expected non-negative integer');
  }
  const turnStart = Math.floor(turnStartRaw);

  const turnLimitRaw = args.turnLimit === undefined ? 6 : Number(args.turnLimit);
  if (!Number.isFinite(turnLimitRaw) || turnLimitRaw < 1) {
    throw new Error('Invalid parameter "turnLimit": expected positive integer');
  }
  const turnLimit = Math.max(1, Math.min(50, Math.floor(turnLimitRaw)));
  const maxChars = clampMcpMaxChars(args.maxChars);

  const conversationsDir = resolveConversationsDir(deps.conversationsDir);
  const { dbPath, convId } = await resolveSafeConversationDbPath(conversationsDir, args.id.trim());
  const conv = await extractConversationFromDb(dbPath, {
    conversationsDir,
    includeSubagents: false,
  });

  const allTurns = groupStepsIntoTurns(conv);
  const totalTurns = allTurns.length;
  const pageCandidates = allTurns.slice(turnStart, turnStart + turnLimit);
  const includedTurns: ExcerptTurn[] = [];
  let truncated = false;

  const payload: Record<string, unknown> = {
    id: redactMcpText(convId),
    title: clipStr(redactMcpText(conv.title || convId), 140).value,
    primaryModel: sanitizeZeroPiiModelText(conv.primaryModel, 'unknown-model'),
    models: conv.models.slice(0, 6).map((m) => sanitizeZeroPiiModelText(m, 'unknown-model')),
    firstTs: conv.firstTs,
    lastTs: conv.lastTs,
    totalTurns,
    turnStart,
    returnedTurns: 0,
    hasMore: false,
    nextTurnStart: null as number | null,
    truncated: false,
    maxChars,
    degraded: conv.degraded,
    turns: includedTurns,
  };

  for (let i = 0; i < pageCandidates.length; i += 1) {
    const candidate = pageCandidates[i]!;
    includedTurns.push(candidate);
    payload.returnedTurns = includedTurns.length;
    const tentativeNext = turnStart + includedTurns.length;
    payload.hasMore = tentativeNext < totalTurns;
    payload.nextTurnStart = payload.hasMore ? tentativeNext : null;
    payload.truncated = truncated;

    const currentLen = JSON.stringify(payload).length;
    if (currentLen <= maxChars) continue;

    // 超出字符上限：若尚未收录任何轮次，则对当前首轮按剩余预算裁剪；否则停止分页并置 truncated=true
    includedTurns.pop();
    if (includedTurns.length === 0) {
      const overhead = JSON.stringify({
        ...payload,
        returnedTurns: 1,
        truncated: true,
        turns: [],
      }).length;
      const remaining = Math.max(80, maxChars - overhead - 48);
      const trimmed = trimTurnToBudget(candidate, remaining);
      includedTurns.push(trimmed.turn);
      truncated = true;
      // 继续兜底微调单轮长度，确保严格 <= maxChars
      let singleText = JSON.stringify({ ...payload, returnedTurns: 1, truncated: true });
      let shrinkStep = 0;
      while (singleText.length > maxChars && shrinkStep < 12) {
        shrinkStep += 1;
        const t = includedTurns[0]!;
        if (t.tools && t.tools.length > 0) {
          t.tools.pop();
          if (t.tools.length === 0) delete t.tools;
        } else if (t.assistant && t.assistant.length > 24) {
          t.assistant = clipStr(t.assistant, Math.floor(t.assistant.length * 0.6)).value;
        } else if (t.user && t.user.length > 24) {
          t.user = clipStr(t.user, Math.floor(t.user.length * 0.6)).value;
        } else {
          break;
        }
        singleText = JSON.stringify({ ...payload, returnedTurns: 1, truncated: true });
      }
      break;
    }

    truncated = true;
    break;
  }

  payload.returnedTurns = includedTurns.length;
  const nextIdx = turnStart + includedTurns.length;
  payload.hasMore = nextIdx < totalTurns;
  payload.nextTurnStart = payload.hasMore ? nextIdx : null;
  payload.truncated = truncated;

  return finalizeBoundedJsonText(payload, maxChars, [
    () => {
      if (includedTurns.length > 1) {
        includedTurns.pop();
        payload.returnedTurns = includedTurns.length;
        const next = turnStart + includedTurns.length;
        payload.hasMore = next < totalTurns;
        payload.nextTurnStart = payload.hasMore ? next : null;
        return true;
      }
      const first = includedTurns[0];
      if (!first) return false;
      if (first.tools && first.tools.length > 0) {
        first.tools.pop();
        if (first.tools.length === 0) delete first.tools;
        return true;
      }
      if (first.assistant && first.assistant.length > 16) {
        first.assistant = clipStr(first.assistant, Math.floor(first.assistant.length * 0.5)).value;
        return true;
      }
      if (first.user && first.user.length > 16) {
        first.user = clipStr(first.user, Math.floor(first.user.length * 0.5)).value;
        return true;
      }
      return false;
    },
  ]);
}

function mapRangeToInsightsPeriod(rawRange: unknown): { range: string; period: InsightsPeriod } {
  const s = typeof rawRange === 'string' ? rawRange.trim().toLowerCase() : 'week';
  switch (s) {
    case 'today':
      return { range: 'today', period: 'week' };
    case '7d':
    case 'week':
      return { range: s, period: 'week' };
    case '30d':
    case 'month':
      return { range: s, period: 'month' };
    case '90d':
      return { range: '90d', period: '90d' };
    case 'year':
      return { range: 'year', period: 'year' };
    default:
      return { range: 'week', period: normalizeInsightsPeriod(s) };
  }
}

function sanitizeBurnRate(est: QuotaBurnRateEstimate | null | undefined) {
  if (!est) return null;
  return {
    window: est.window,
    currentRemainingPct: est.currentRemaining,
    pctPerHour: est.pctPerHour,
    hoursToExhaust: est.hoursToExhaust,
    sampleCount: est.sampleCount,
    status: est.status,
  };
}

async function executeGetQuotaAndUsageSummaryTool(
  args: Record<string, unknown>,
  deps: LocalMcpToolDeps,
): Promise<string> {
  const { range, period } = mapRangeToInsightsPeriod(args.range);
  const snapshot = await deps.getQuotaAndUsageSnapshot({ range, insightsPeriod: period });
  const safeInsights = projectInsightsReport(snapshot.insights);

  const safeGroups = (snapshot.groups ?? []).slice(0, 8).map((g) => ({
    displayName: sanitizeZeroPiiModelText(g.displayName, 'Quota Pool'),
    ...(g.family ? { family: sanitizeZeroPiiModelText(g.family, 'default') } : {}),
    windows: (g.windows ?? []).slice(0, 4).map((w) => ({
      period: sanitizeZeroPiiModelText(w.period, 'window'),
      remainingPct: typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)
        ? Math.max(0, Math.min(100, Math.round(w.remainingPct * 10) / 10))
        : null,
      ...(w.resetCountdown ? { resetCountdown: redactMcpText(w.resetCountdown).slice(0, 48) } : {}),
    })),
  }));

  const safeModels = safeInsights.efficiency.models.slice(0, 10).map((m) => ({
    model: m.model,
    displayName: m.displayName,
    requestCount: m.requestCount,
    totalTokens: m.totalTokens,
    tokenSharePct: m.tokenSharePct,
    estimatedUsd: m.estimatedUsd,
    costSharePct: m.costSharePct,
    cacheHitRatePct: m.cacheHitRatePct,
    avgOutputTps: m.avgOutputTps,
  }));

  const payload: Record<string, unknown> = {
    zeroPii: true,
    range,
    generatedAtIso: new Date().toISOString(),
    quota: {
      activeConfigured: snapshot.activeConfigured === true,
      savedAccountsCount: Math.max(0, Math.floor(Number(snapshot.savedAccountsCount ?? 0) || 0)),
      subscriptionTier: sanitizeZeroPiiModelText(snapshot.subscriptionTier, 'UNKNOWN'),
      quotaLastUpdatedIso: formatIsoSeconds(snapshot.quotaLastUpdated),
      fiveHourRemainingPct:
        typeof snapshot.fiveHourRemainingPct === 'number' && Number.isFinite(snapshot.fiveHourRemainingPct)
          ? Math.round(snapshot.fiveHourRemainingPct * 10) / 10
          : null,
      weeklyRemainingPct:
        typeof snapshot.weeklyRemainingPct === 'number' && Number.isFinite(snapshot.weeklyRemainingPct)
          ? Math.round(snapshot.weeklyRemainingPct * 10) / 10
          : null,
      resetCountdown: snapshot.resetCountdown ? redactMcpText(snapshot.resetCountdown).slice(0, 48) : '',
      groups: safeGroups,
      burnRate: {
        fiveHour: sanitizeBurnRate(snapshot.burnRate?.fiveHour),
        weekly: sanitizeBurnRate(snapshot.burnRate?.weekly),
      },
    },
    ...(snapshot.todayUsage
      ? {
          todayUsage: {
            totalTokens: Math.max(0, Math.round(snapshot.todayUsage.totalTokens)),
            requestCount: Math.max(0, Math.round(snapshot.todayUsage.requestCount)),
            estimatedUsd: Math.max(0, Math.round(snapshot.todayUsage.estimatedUsd * 10000) / 10000),
            cacheHitRatePct: Math.max(0, Math.min(100, Math.round(snapshot.todayUsage.cacheHitRatePct * 10) / 10)),
          },
        }
      : {}),
    usageInsights: {
      period: safeInsights.period,
      rangeStartDate: safeInsights.rangeStartDate,
      rangeEndDate: safeInsights.rangeEndDate,
      value: safeInsights.value,
      efficiency: {
        overallAvgOutputTps: safeInsights.efficiency.overallAvgOutputTps,
        avgTokensPerTurn: safeInsights.efficiency.avgTokensPerTurn,
        avgUsdPerTurn: safeInsights.efficiency.avgUsdPerTurn,
        topModels: safeModels,
        efforts: safeInsights.efficiency.efforts.slice(0, 8),
      },
      rhythm: {
        activeDaysInPeriod: safeInsights.rhythm.activeDaysInPeriod,
        activeDays90d: safeInsights.rhythm.activeDays90d,
        currentStreakDays: safeInsights.rhythm.currentStreakDays,
        longestStreakDays: safeInsights.rhythm.longestStreakDays,
        busiestDay: safeInsights.rhythm.busiestDay,
        peakHour: safeInsights.rhythm.peakHour,
      },
      sessionQuota: safeInsights.sessionQuota,
    },
    truncated: false,
    maxChars: DEFAULT_MCP_MAX_CHARS,
  };

  return finalizeBoundedJsonText(payload, DEFAULT_MCP_MAX_CHARS, [
    () => {
      if (safeModels.length > 0) {
        safeModels.pop();
        return true;
      }
      if (safeGroups.length > 0) {
        safeGroups.pop();
        return true;
      }
      return false;
    },
  ]);
}

function makeRpcError(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message: redactMcpText(message).slice(0, 300) },
  };
}

/**
 * 可复用的 MCP JSON-RPC 2.0 协议分发器（HTTP Streamable 与纯 stdio 共用）。
 * 返回 `null` 表示单向通知（如 `notifications/initialized`），无需响应体。
 */
export async function handleMcpJsonRpcRequest(
  rawReq: unknown,
  deps: LocalMcpToolDeps,
): Promise<JsonRpcResponse | null> {
  if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) {
    return makeRpcError(null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object');
  }
  const req = rawReq as Record<string, unknown>;
  const hasId = 'id' in req && req.id !== undefined;
  const id: string | number | null =
    typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method.trim()) {
    return makeRpcError(id, -32600, 'Invalid Request: missing jsonrpc "2.0" or method');
  }
  if (req.params !== undefined && (typeof req.params !== 'object' || req.params === null || Array.isArray(req.params))) {
    return makeRpcError(id, -32602, 'Invalid params: expected object');
  }

  const method = req.method.trim();
  const params = (req.params ?? {}) as Record<string, unknown>;

  if (method === 'notifications/initialized') {
    if (!hasId) return null;
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'initialize') {
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
    const negotiatedVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : LOCAL_MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: LOCAL_MCP_SERVER_NAME,
          version: deps.serverVersion || LOCAL_MCP_SERVER_VERSION,
        },
      },
    };
  }

  if (method === 'tools/list') {
    const csConfig = buildEffectiveContextSaverConfig(
      deps.getContextSaverConfig ? deps.getContextSaverConfig() : deps.contextSaver,
    );
    const extraTools = getContextSaverToolDefinitions(csConfig);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: extraTools.length > 0 ? [...LOCAL_MCP_TOOL_DEFINITIONS, ...extraTools] : LOCAL_MCP_TOOL_DEFINITIONS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    const toolArgs = params.arguments === undefined ? {} : params.arguments;
    const isBuiltInTool = LOCAL_MCP_READONLY_TOOL_NAMES.includes(toolName as LocalMcpToolName);
    const isContextSaver = isContextSaverToolName(toolName);

    if (!toolName || (!isBuiltInTool && !isContextSaver)) {
      return makeRpcError(id, -32602, `Unknown or disallowed tool: "${toolName || '(empty)'}"`);
    }
    if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      return makeRpcError(id, -32602, 'Invalid params: tool "arguments" must be an object');
    }

    if (isContextSaver) {
      const csConfig = buildEffectiveContextSaverConfig(
        deps.getContextSaverConfig ? deps.getContextSaverConfig() : deps.contextSaver,
      );
      if (csConfig.enabled !== true) {
        return makeRpcError(
          id,
          -32602,
          `Context-saver read-only MCP tool "${toolName}" is disabled (default off).`,
        );
      }
      const csResult = await callContextSaverTool(toolName, toolArgs, csConfig);
      return {
        jsonrpc: '2.0',
        id,
        result: csResult,
      };
    }

    try {
      let text: string;
      const argObj = toolArgs as Record<string, unknown>;
      if (toolName === 'search_conversations') {
        text = await executeSearchConversationsTool(argObj, deps);
      } else if (toolName === 'get_conversation_excerpt') {
        text = await executeGetConversationExcerptTool(argObj, deps);
      } else {
        text = await executeGetQuotaAndUsageSummaryTool(argObj, deps);
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          isError: false,
        },
      };
    } catch (error) {
      const msg = redactMcpText(error instanceof Error ? error.message : String(error)).slice(0, 240);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
          isError: true,
        },
      };
    }
  }

  // 严格拒绝未知方法（包括任何潜在写入、资源修改或执行类方法）
  return makeRpcError(id, -32601, `Method not found: "${method}"`);
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  const allowed = new Set([
    '127.0.0.1',
    `127.0.0.1:${boundPort}`,
    'localhost',
    `localhost:${boundPort}`,
    '[::1]',
    `[::1]:${boundPort}`,
  ]);
  return allowed.has(trimmed);
}

/**
 * 校验 HTTP `Origin` 头以抵御 DNS Rebinding 与浏览器跨站请求：
 * - 非浏览器本地 MCP 客户端通常不携带 `Origin`（允许）；
 * - 若携带 `Origin`，仅放行与当前 `127.0.0.1:<port>` 完全同源的回环 Origin，拒绝 `null` 及任何外部站点。
 */
export function isAllowedMcpOriginHeader(originHeader: string | string[] | undefined, boundPort: number): boolean {
  if (originHeader === undefined) return true;
  if (Array.isArray(originHeader)) return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1') return false;
    return Number(parsed.port) === boundPort;
  } catch {
    return false;
  }
}

function writeHttpJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function readBoundedRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error(`Request body exceeds ${maxBytes} bytes limit`) as Error & { statusCode?: number };
        err.statusCode = 413;
        rejectBody(err);
        req.pause();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

export interface LocalMcpHttpStartOptions {
  port: number;
  token: string;
  /** 仅限单元测试使用随机可用端口（port=0）；正常业务配置必须落在 1024-65535。 */
  allowEphemeralPort?: boolean;
}

/**
 * 纯本地只读 Streamable HTTP MCP Server（强制仅监听 `127.0.0.1` + Bearer Token 鉴权）。
 */
export class LocalMcpHttpServer {
  private readonly deps: LocalMcpToolDeps;
  private server: Server | null = null;
  private activeSockets = new Set<Socket>();
  private boundPort = 0;
  private token = '';
  private lastError: string | null = null;

  constructor(deps: LocalMcpToolDeps) {
    this.deps = deps;
  }

  get isRunning(): boolean {
    return this.server !== null && this.server.listening;
  }

  get port(): number {
    return this.boundPort;
  }

  get host(): string {
    return LOCAL_MCP_BIND_HOST;
  }

  get endpoint(): string {
    return `http://${LOCAL_MCP_BIND_HOST}:${this.boundPort}/mcp`;
  }

  get error(): string | null {
    return this.lastError;
  }

  /** 运行期即时轮换 Bearer Token（无需重启监听端口）。 */
  setToken(nextToken: string): void {
    const clean = String(nextToken ?? '').trim();
    if (clean.length < 16) {
      throw new Error('MCP Bearer Token 长度不足');
    }
    this.token = clean;
  }

  async start(options: LocalMcpHttpStartOptions): Promise<{ host: string; port: number; endpoint: string }> {
    const cleanToken = String(options.token ?? '').trim();
    if (cleanToken.length < 16) {
      throw new Error('本地 MCP 服务启动失败：缺少高熵 Bearer Token');
    }
    const targetPort =
      options.allowEphemeralPort === true && options.port === 0
        ? 0
        : validateLocalMcpPort(options.port);

    if (this.isRunning) {
      if (targetPort !== 0 && this.boundPort === targetPort) {
        this.token = cleanToken;
        this.lastError = null;
        return { host: LOCAL_MCP_BIND_HOST, port: this.boundPort, endpoint: this.endpoint };
      }
      await this.stop();
    }

    this.token = cleanToken;
    this.lastError = null;

    const srv = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    srv.requestTimeout = 30_000;
    srv.headersTimeout = 10_000;
    srv.keepAliveTimeout = 5_000;

    srv.on('connection', (socket: Socket) => {
      this.activeSockets.add(socket);
      socket.on('close', () => {
        this.activeSockets.delete(socket);
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        this.lastError = redactMcpText(err.message);
        rejectListen(err);
      };
      srv.once('error', onError);
      // 硬安全底线：永远仅绑定 127.0.0.1
      srv.listen(targetPort, LOCAL_MCP_BIND_HOST, () => {
        srv.off('error', onError);
        const addr = srv.address();
        if (!addr || typeof addr === 'string' || addr.address !== LOCAL_MCP_BIND_HOST) {
          srv.close();
          rejectListen(new Error('Refused non-loopback MCP server bind address'));
          return;
        }
        this.server = srv;
        this.boundPort = addr.port;
        this.lastError = null;
        resolveListen();
      });
    });

    return { host: LOCAL_MCP_BIND_HOST, port: this.boundPort, endpoint: this.endpoint };
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    if (!srv) return;

    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    this.activeSockets.clear();

    await new Promise<void>((resolveClose) => {
      try {
        srv.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? '').toUpperCase();
    const rawUrl = req.url ?? '/';
    let pathname = '/';
    try {
      pathname = new URL(rawUrl, `http://${LOCAL_MCP_BIND_HOST}:${this.boundPort || DEFAULT_LOCAL_MCP_PORT}`).pathname;
    } catch {
      writeHttpJson(res, 400, makeRpcError(null, -32600, 'Malformed request URL'));
      return;
    }

    if (pathname !== '/mcp' && pathname !== '/mcp/') {
      writeHttpJson(res, 404, { error: 'Not Found' });
      return;
    }

    if (method !== 'POST') {
      writeHttpJson(res, 405, { error: 'Method Not Allowed: only POST /mcp is supported' }, { Allow: 'POST' });
      return;
    }

    if (!isAllowedLoopbackHostHeader(req.headers.host, this.boundPort)) {
      writeHttpJson(res, 403, { error: 'Forbidden Host header' });
      return;
    }

    if (!isAllowedMcpOriginHeader(req.headers.origin, this.boundPort)) {
      writeHttpJson(res, 403, { error: 'Forbidden Origin header' });
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, this.token)) {
      writeHttpJson(
        res,
        401,
        { error: 'Unauthorized: missing or invalid Bearer token' },
        { 'WWW-Authenticate': 'Bearer realm="antigravity-box-local-mcp"' },
      );
      return;
    }

    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    const mediaType = contentType.split(';')[0]?.trim() ?? '';
    if (mediaType !== 'application/json') {
      writeHttpJson(res, 415, { error: 'Unsupported Media Type: expected application/json' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBoundedRequestBody(req, MAX_MCP_REQUEST_BODY_BYTES);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      writeHttpJson(res, code, makeRpcError(null, -32600, err instanceof Error ? err.message : 'Invalid request body'));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeHttpJson(res, 400, makeRpcError(null, -32700, 'Parse error: invalid JSON'));
      return;
    }

    try {
      const rpcResponse = await handleMcpJsonRpcRequest(parsed, this.deps);
      if (rpcResponse === null) {
        res.writeHead(202, {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return;
      }
      writeHttpJson(res, 200, rpcResponse);
    } catch (err) {
      writeHttpJson(
        res,
        500,
        makeRpcError(null, -32603, err instanceof Error ? err.message : 'Internal MCP server error'),
      );
    }
  }
}

/* ---------------- 客户端配置片段与全局 mcp_config.json 安全稀疏写回 ---------------- */

export interface McpClientSnippetOptions {
  port: number;
  token: string;
  serverName?: string;
}

export function buildMcpClientConfigSnippet(options: McpClientSnippetOptions): string {
  const port = validateLocalMcpPort(options.port);
  const serverName = (options.serverName || LOCAL_MCP_SERVER_NAME).trim() || LOCAL_MCP_SERVER_NAME;
  const snippetObj = {
    mcpServers: {
      [serverName]: {
        url: `http://${LOCAL_MCP_BIND_HOST}:${port}/mcp`,
        headers: {
          Authorization: `Bearer ${options.token}`,
        },
      },
    },
  };
  return JSON.stringify(snippetObj, null, 2);
}

export function buildMaskedMcpClientConfigSnippet(options: McpClientSnippetOptions): string {
  return buildMcpClientConfigSnippet({
    port: options.port,
    token: maskLocalMcpToken(options.token) || '<bearer-token>',
    serverName: options.serverName,
  });
}

function detectJsonIndent(rawText: string): string | number {
  const match = rawText.match(/\r?\n([ \t]+)"/);
  if (!match?.[1]) return 2;
  if (match[1].startsWith('\t')) return '\t';
  const spaces = match[1].length;
  return spaces >= 1 && spaces <= 8 ? spaces : 2;
}

export async function resolveGlobalMcpConfigLocation(options: {
  geminiDir?: string;
  configPath?: string;
} = {}): Promise<{ rootDir: string; fullPath: string; displayPath: string }> {
  const rootDir = resolve(options.geminiDir ?? defaultGeminiDir());
  if (options.configPath) {
    const fullPath = resolve(options.configPath);
    const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
    return {
      rootDir,
      fullPath,
      displayPath: rel && !rel.startsWith('..') ? `~/.gemini/${rel}` : '~/.gemini/config/mcp_config.json',
    };
  }
  const primary = join(rootDir, 'config', 'mcp_config.json');
  const compat = join(rootDir, 'antigravity', 'mcp_config.json');
  const primaryStat = await lstat(primary).catch(() => null);
  if (primaryStat) {
    return { rootDir, fullPath: primary, displayPath: '~/.gemini/config/mcp_config.json' };
  }
  const compatStat = await lstat(compat).catch(() => null);
  if (compatStat && isRegularUserFile(compatStat)) {
    return { rootDir, fullPath: compat, displayPath: '~/.gemini/antigravity/mcp_config.json' };
  }
  return { rootDir, fullPath: primary, displayPath: '~/.gemini/config/mcp_config.json' };
}

export async function inspectGlobalMcpConfigInstallation(options: {
  geminiDir?: string;
  configPath?: string;
  serverName?: string;
} = {}): Promise<{ installed: boolean; displayPath: string; configuredUrl: string | null }> {
  const serverName = (options.serverName || LOCAL_MCP_SERVER_NAME).trim() || LOCAL_MCP_SERVER_NAME;
  const loc = await resolveGlobalMcpConfigLocation(options);
  const st = await lstat(loc.fullPath).catch(() => null);
  if (!st || !isRegularUserFile(st)) {
    return { installed: false, displayPath: loc.displayPath, configuredUrl: null };
  }
  const raw = await readFile(loc.fullPath, 'utf8').catch(() => '');
  const parsed = parseJsonWithLocation(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return { installed: false, displayPath: loc.displayPath, configuredUrl: null };
  }
  const rootObj = parsed.value as Record<string, unknown>;
  const servers = rootObj.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return { installed: false, displayPath: loc.displayPath, configuredUrl: null };
  }
  const entry = (servers as Record<string, unknown>)[serverName];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { installed: false, displayPath: loc.displayPath, configuredUrl: null };
  }
  const url = typeof (entry as Record<string, unknown>).url === 'string'
    ? String((entry as Record<string, unknown>).url)
    : null;
  return { installed: true, displayPath: loc.displayPath, configuredUrl: url };
}

interface LocalMcpBackupRecord {
  snapshotId: string;
  action: 'install' | 'remove';
  targetPath: string;
  displayPath: string;
  serverName: string;
  existedBefore: boolean;
  originalSha256: string | null;
  snapshotFileName: string | null;
  createdAt: string;
}

interface LocalMcpBackupHistory {
  schema: 1;
  snapshots: LocalMcpBackupRecord[];
}

async function writeReversibleGlobalMcpBackup(params: {
  stateDir: string;
  action: 'install' | 'remove';
  targetPath: string;
  displayPath: string;
  serverName: string;
  originalRaw: string | null;
}): Promise<{ snapshotId: string; backupPath: string | null }> {
  const backupDir = join(resolve(params.stateDir), 'local-mcp-backups');
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(backupDir);
  }
  const snapshotId = `local-mcp-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  let snapshotFileName: string | null = null;
  let backupPath: string | null = null;
  if (params.originalRaw !== null) {
    snapshotFileName = `${snapshotId}.json.bak`;
    backupPath = join(backupDir, snapshotFileName);
    await atomicText(backupPath, params.originalRaw);
  }

  const indexPath = join(backupDir, 'history.json');
  const existing = await readOptionalJson<LocalMcpBackupHistory>(indexPath, 'local-mcp-backup-history.json');
  const history: LocalMcpBackupHistory =
    existing && existing.schema === 1 && Array.isArray(existing.snapshots)
      ? existing
      : { schema: 1, snapshots: [] };

  history.snapshots.push({
    snapshotId,
    action: params.action,
    targetPath: params.targetPath,
    displayPath: params.displayPath,
    serverName: params.serverName,
    existedBefore: params.originalRaw !== null,
    originalSha256: params.originalRaw !== null ? sha256Hex(params.originalRaw) : null,
    snapshotFileName,
    createdAt: new Date().toISOString(),
  });
  if (history.snapshots.length > MAX_LOCAL_MCP_BACKUP_SNAPSHOTS) {
    history.snapshots = history.snapshots.slice(history.snapshots.length - MAX_LOCAL_MCP_BACKUP_SNAPSHOTS);
  }
  await atomicJson(indexPath, history);
  return { snapshotId, backupPath };
}

export interface InstallGlobalMcpConfigOptions {
  geminiDir?: string;
  configPath?: string;
  stateDir: string;
  port: number;
  token: string;
  serverName?: string;
  checkFileOwner?: ReparsePointChecker;
}

export interface InstallGlobalMcpConfigResult {
  installed: true;
  serverName: string;
  displayPath: string;
  snapshotId: string;
  backupPath: string | null;
  existedBefore: boolean;
}

/**
 * 安全稀疏写入全局 `mcp_config.json`：
 * - 仅写入 `mcpServers["antigravity-box-readonly"]`，完整保留其他 MCP Server 与未知根字段；
 * - 写入前强制经过 `windows/paths.ts#assertNoReparsePointChain` 重解析点与符号链接链校验；
 * - 先生成可撤回备份快照，再以临时文件 fsync -> rename 原子替换。
 */
export async function installToGlobalMcpConfig(
  options: InstallGlobalMcpConfigOptions,
): Promise<InstallGlobalMcpConfigResult> {
  const port = validateLocalMcpPort(options.port);
  const token = String(options.token ?? '').trim();
  if (token.length < 16) {
    throw new Error('缺少有效的本地 MCP Bearer Token，已取消写入');
  }
  const serverName = (options.serverName || LOCAL_MCP_SERVER_NAME).trim() || LOCAL_MCP_SERVER_NAME;
  const loc = await resolveGlobalMcpConfigLocation({
    geminiDir: options.geminiDir,
    configPath: options.configPath,
  });

  // 确保根目录及父目录存在（先校验已存在的根/父节点无符号链接或 NTFS 重解析点）
  const rootStat = await lstat(loc.rootDir).catch(() => null);
  if (!rootStat) {
    await mkdir(loc.rootDir, { recursive: true, mode: 0o700 });
  }
  await assertNoReparsePointChain(loc.rootDir, loc.rootDir, {
    allowRootItself: true,
    checkFileOwner: options.checkFileOwner,
  });
  const parentDir = dirname(loc.fullPath);
  const parentStat = await lstat(parentDir).catch(() => null);
  if (!parentStat) {
    await mkdir(parentDir, { recursive: true, mode: 0o700 });
  }

  const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  const existingStat = await lstat(verified.realTarget).catch(() => null);
  let originalRaw: string | null = null;
  let rootObj: Record<string, unknown> = {};
  let indent: string | number = 2;
  let eol = '\n';

  if (existingStat) {
    if (!isRegularUserFile(existingStat)) {
      throw new Error('目标 mcp_config.json 不是常规文件，已拒绝写入');
    }
    originalRaw = await readFile(verified.realTarget, 'utf8');
    const parsed = parseJsonWithLocation(originalRaw);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      throw new Error('现有 mcp_config.json 存在 JSON 语法或结构错误，请先修复后再一键写入');
    }
    rootObj = parsed.value as Record<string, unknown>;
    indent = detectJsonIndent(originalRaw);
    eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
  }

  let existingServers: Record<string, unknown> = {};
  if ('mcpServers' in rootObj) {
    const rawServers = rootObj.mcpServers;
    if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
      throw new Error('现有 mcp_config.json 中的 mcpServers 字段不是对象，已拒绝覆盖');
    }
    existingServers = rawServers as Record<string, unknown>;
  }

  const nextRoot: Record<string, unknown> = {
    ...rootObj,
    mcpServers: {
      ...existingServers,
      [serverName]: {
        url: `http://${LOCAL_MCP_BIND_HOST}:${port}/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  };

  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;

  const backup = await writeReversibleGlobalMcpBackup({
    stateDir: options.stateDir,
    action: 'install',
    targetPath: verified.realTarget,
    displayPath: loc.displayPath,
    serverName,
    originalRaw,
  });

  // 写入前再次校验重解析点链，收窄 TOCTOU 窗口
  await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verified.realTarget, serialized);

  return {
    installed: true,
    serverName,
    displayPath: loc.displayPath,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
    existedBefore: originalRaw !== null,
  };
}

export interface RemoveGlobalMcpConfigOptions {
  geminiDir?: string;
  configPath?: string;
  stateDir: string;
  serverName?: string;
  checkFileOwner?: ReparsePointChecker;
}

export interface RemoveGlobalMcpConfigResult {
  removed: boolean;
  existed: boolean;
  serverName: string;
  displayPath: string;
  snapshotId: string | null;
  backupPath: string | null;
}

/**
 * 安全稀疏移除全局 `mcp_config.json` 中的 `antigravity-box-readonly` 条目：
 * - 完整保留其他 MCP Server 与未知字段；
 * - 写入前校验重解析点、落盘可撤回备份，再原子替换。
 */
export async function removeFromGlobalMcpConfig(
  options: RemoveGlobalMcpConfigOptions,
): Promise<RemoveGlobalMcpConfigResult> {
  const serverName = (options.serverName || LOCAL_MCP_SERVER_NAME).trim() || LOCAL_MCP_SERVER_NAME;
  const loc = await resolveGlobalMcpConfigLocation({
    geminiDir: options.geminiDir,
    configPath: options.configPath,
  });

  const existingStat = await lstat(loc.fullPath).catch(() => null);
  if (!existingStat) {
    return {
      removed: false,
      existed: false,
      serverName,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
    };
  }

  const verified = await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });

  const originalRaw = await readFile(verified.realTarget, 'utf8');
  const parsed = parseJsonWithLocation(originalRaw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    throw new Error('现有 mcp_config.json 存在 JSON 语法错误，无法自动移除');
  }
  const rootObj = parsed.value as Record<string, unknown>;
  const rawServers = rootObj.mcpServers;
  if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
    return {
      removed: false,
      existed: true,
      serverName,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
    };
  }
  const serversObj = rawServers as Record<string, unknown>;
  if (!(serverName in serversObj)) {
    return {
      removed: false,
      existed: true,
      serverName,
      displayPath: loc.displayPath,
      snapshotId: null,
      backupPath: null,
    };
  }

  const nextServers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(serversObj)) {
    if (k === serverName) continue;
    nextServers[k] = v;
  }
  const nextRoot: Record<string, unknown> = {
    ...rootObj,
    mcpServers: nextServers,
  };

  const indent = detectJsonIndent(originalRaw);
  const eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol) + eol;

  const backup = await writeReversibleGlobalMcpBackup({
    stateDir: options.stateDir,
    action: 'remove',
    targetPath: verified.realTarget,
    displayPath: loc.displayPath,
    serverName,
    originalRaw,
  });

  await assertNoReparsePointChain(loc.rootDir, loc.fullPath, {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  await atomicText(verified.realTarget, serialized);

  return {
    removed: true,
    existed: true,
    serverName,
    displayPath: loc.displayPath,
    snapshotId: backup.snapshotId,
    backupPath: backup.backupPath,
  };
}
