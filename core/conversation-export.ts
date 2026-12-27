/**
 * AntigravityBox — 只读会话提取、宽容 Protobuf 解析与可读导出（Markdown / JSON 含嵌套子代理）。
 * 严禁对官方 conversations/*.db 执行任何写操作；全部读取均经只读 SqliteReadSnapshot 完成。
 */
import { lstat, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { SqliteReadSnapshot, runSummariesLookupInWorker } from './sqlite-read.js';
import { decodeVarint64, skipProtobufField } from './protobuf.js';
import {
  EXACT_UUID_RE,
  TRANSPARENT_HANDOFF_STEP_TYPES,
  parentReferences,
  parseLatestGenMetadataBlob,
  parseStepMetadataBlob,
} from './hud/step-parser.js';
import { resolveDatabaseModelFullName } from './usage-types.js';
import { isPathUnder } from './platform/paths.js';

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
const MAX_STEP_PAYLOAD_BYTES = 512 * 1024;
const MAX_GEN_BLOB_BYTES = 256 * 1024;
const MAX_PROTO_FIELDS = 4096;
const MAX_STEPS_PER_CONVERSATION = 5000;
const DEFAULT_MAX_SUBAGENT_DEPTH = 3;
const DEFAULT_COLLAPSED_TOOL_CHARS = 1200;
const DEFAULT_EXPANDED_TOOL_CHARS = 12000;

export interface LenientProtoField {
  fieldNum: number;
  wireType: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

export interface ConversationToolCall {
  id?: string;
  name: string;
  arguments?: string;
  output?: string;
  stepIdx?: number;
  status?: number;
  timestampSeconds?: number | null;
  childConversationIds?: string[];
  subagents?: ExtractedConversation[];
}

export interface ConversationStepRecord {
  idx: number;
  stepType: number;
  status: number;
  role: 'user' | 'assistant' | 'tool' | 'checkpoint' | 'subagent' | 'system';
  timestampSeconds: number | null;
  model?: string;
  text?: string;
  thinking?: string;
  toolCall?: ConversationToolCall;
  toolCalls?: ConversationToolCall[];
  tokens?: {
    input: number;
    output: number;
    cachedRead: number;
    cacheWrite: number;
    reasoning: number;
  };
  childConversationIds?: string[];
  subagents?: ExtractedConversation[];
}

export interface ExtractedConversation {
  convId: string;
  dbFile: string;
  title: string;
  models: string[];
  primaryModel: string;
  firstTs: number;
  lastTs: number;
  mtimeMs: number;
  sizeBytes: number;
  turnCount: number;
  stepCount: number;
  totalTokens: number;
  hasSubagents: boolean;
  subagentIds: string[];
  parentIds: string[];
  steps: ConversationStepRecord[];
  subagents: ExtractedConversation[];
  degraded: boolean;
  warnings: string[];
}

export interface ConversationExportOptions {
  format: 'markdown' | 'json';
  includeThinking?: boolean;
  collapseToolOutput?: boolean;
  includeSubagents?: boolean;
  redactPrivacy?: boolean;
  toolOutputMaxChars?: number;
  maxSubagentDepth?: number;
}

export interface ConversationExportResult {
  format: 'markdown' | 'json';
  content: string;
  suggestedFileName: string;
  conversationCount: number;
  subagentCount: number;
  turnCount: number;
  degraded: boolean;
  warnings: string[];
}

export interface ExtractConversationOptions {
  conversationsDir?: string;
  includeSubagents?: boolean;
  maxSubagentDepth?: number;
  signal?: AbortSignal;
  visited?: Set<string>;
}

/** 严格校验会话文件名或会话 ID，阻止路径穿越、控制字符与非法后缀。 */
export function normalizeConversationFileName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('invalid conversation file');
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes(':')
  ) {
    throw new Error('invalid conversation file');
  }
  const withExt = trimmed.toLowerCase().endsWith('.db') ? trimmed : `${trimmed}.db`;
  if (!/^[a-zA-Z0-9._-]+\.db$/.test(withExt) || withExt.startsWith('.')) {
    throw new Error('invalid conversation file');
  }
  return withExt;
}

/** 在受信任 conversations 目录内解析只读会话数据库路径，拦截符号链接与越界逃逸。 */
export async function resolveSafeConversationDbPath(
  conversationsDir: string,
  fileOrId: string,
): Promise<{ dbPath: string; dbFile: string; convId: string }> {
  const dbFile = normalizeConversationFileName(fileOrId);
  const convId = dbFile.replace(/\.db$/i, '');
  const rootResolved = resolve(conversationsDir);
  const candidate = resolve(rootResolved, dbFile);
  if (!isPathUnder(candidate, rootResolved)) {
    throw new Error('invalid conversation file');
  }
  const st = await lstat(candidate).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    throw new Error('conversation database not found');
  }
  const [rootReal, candidateReal] = await Promise.all([
    realpath(rootResolved).catch(() => rootResolved),
    realpath(candidate).catch(() => candidate),
  ]);
  if (!isPathUnder(candidateReal, rootReal)) {
    throw new Error('invalid conversation file');
  }
  return { dbPath: candidateReal, dbFile, convId };
}

/**
 * 宽容 Protobuf wire-level 解析器：
 * 逐字段解析 wireType 0 / 1 / 2 / 5；遇到未知 wireType、损坏 varint 或越界长度时安全停止而不抛错，
 * 保留此前已成功解码的全部字段。
 */
export function parseLenientProtobufFields(
  buf: Uint8Array | Buffer | null | undefined,
  maxFields = MAX_PROTO_FIELDS,
): LenientProtoField[] {
  if (!buf || buf.byteLength === 0) return [];
  const data = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const fields: LenientProtoField[] = [];
  const cursor = { pos: 0 };

  while (cursor.pos < data.length && fields.length < maxFields) {
    const startPos = cursor.pos;
    const rawTag = decodeVarint64(data, cursor);
    if (cursor.pos === startPos || rawTag === 0n || rawTag > 0xffffffffn) {
      break;
    }
    const tag = Number(rawTag);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNum < 1 || fieldNum > 536_870_911) {
      break;
    }

    if (wireType === 0) {
      const valStart = cursor.pos;
      const val = decodeVarint64(data, cursor);
      if (cursor.pos === valStart) break;
      fields.push({ fieldNum, wireType, varint: val });
    } else if (wireType === 2) {
      const lenStart = cursor.pos;
      const rawLen = decodeVarint64(data, cursor);
      if (cursor.pos === lenStart || rawLen > BigInt(data.length - cursor.pos)) {
        break;
      }
      const len = Number(rawLen);
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > data.length) {
        break;
      }
      const bytes = data.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      fields.push({ fieldNum, wireType, bytes });
    } else if (wireType === 1 || wireType === 5) {
      if (!skipProtobufField(data, cursor, wireType)) {
        break;
      }
      fields.push({ fieldNum, wireType });
    } else {
      // 未知/废弃 wireType（3/4/6/7）：宽容停止当前消息解析而不崩溃
      break;
    }
  }

  return fields;
}

/** 校验一段字节是否为可读 UTF-8 文本（排除二进制载荷、纯控制字符与签名乱码）。 */
export function decodeReadableUtf8(bytes: Uint8Array | null | undefined, maxLen = 65_536): string | null {
  if (!bytes || bytes.byteLength === 0) return null;
  const slice = bytes.byteLength > maxLen ? bytes.subarray(0, maxLen) : bytes;
  let badBytes = 0;
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!;
    if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) {
      badBytes++;
    }
  }
  if (badBytes > 0 && badBytes / slice.length > 0.02) return null;
  const text = UTF8_DECODER.decode(slice);
  if (text.includes('\ufffd')) {
    const replacementCount = (text.match(/\ufffd/g) ?? []).length;
    if (replacementCount > 2 && replacementCount / Math.max(1, text.length) > 0.05) {
      return null;
    }
  }
  const cleaned = text.replace(/\u0000/g, '').trim();
  if (!cleaned) return null;
  return cleaned;
}

function isNoiseIdentifier(text: string): boolean {
  if (EXACT_UUID_RE.test(text)) return true;
  if (/^[0-9a-f]{32,}$/i.test(text)) return true;
  if (/^(?:CORTEX_STEP_|CASCADE_|MODEL_PLACEHOLDER_)[A-Z0-9_]+$/.test(text)) return true;
  return false;
}

function looksLikeNestedProtobuf(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2) return false;
  const parsed = parseLenientProtobufFields(bytes, 32);
  if (parsed.length === 0) return false;
  // 需完整或近完整覆盖载荷且至少包含一个有效字段，避免把纯 ASCII 文本误判为嵌套消息
  let consumed = 0;
  const cursor = { pos: 0 };
  let count = 0;
  while (cursor.pos < bytes.length && count < 64) {
    const before = cursor.pos;
    const tag = decodeVarint64(bytes, cursor);
    if (cursor.pos === before || tag === 0n || tag > 0xffffffffn) return false;
    const fn = Number(tag) >>> 3;
    const wt = Number(tag) & 0x07;
    if (fn < 1 || fn > 1024) return false;
    if (!skipProtobufField(bytes, cursor, wt)) return false;
    consumed = cursor.pos;
    count++;
  }
  return consumed === bytes.length && count > 0;
}

function collectFallbackReadableStrings(
  bytes: Uint8Array,
  out: string[],
  depth = 0,
  maxItems = 12,
): void {
  if (depth > 3 || out.length >= maxItems || bytes.byteLength === 0) return;
  const fields = parseLenientProtobufFields(bytes, 256);
  for (const field of fields) {
    if (out.length >= maxItems) break;
    if (field.wireType !== 2 || !field.bytes || field.bytes.byteLength === 0) continue;
    const asText = decodeReadableUtf8(field.bytes);
    if (asText && !isNoiseIdentifier(asText) && asText.length >= 2) {
      // 如果看起来像嵌套 protobuf 且以不可打印 tag 开头，优先递归拆解
      const firstByte = field.bytes[0]!;
      if (firstByte < 0x20 && looksLikeNestedProtobuf(field.bytes)) {
        collectFallbackReadableStrings(field.bytes, out, depth + 1, maxItems);
      } else {
        out.push(asText);
      }
    } else if (looksLikeNestedProtobuf(field.bytes)) {
      collectFallbackReadableStrings(field.bytes, out, depth + 1, maxItems);
    }
  }
}

/** 从 ChatToolCall（field 1=id, field 2=name, field 3=arguments_json）解析工具调用元数据。 */
export function parseChatToolCallMessage(buf: Uint8Array): ConversationToolCall | null {
  const fields = parseLenientProtobufFields(buf, 64);
  let id: string | undefined;
  let name = '';
  let args: string | undefined;
  for (const f of fields) {
    if (f.wireType !== 2 || !f.bytes) continue;
    if (f.fieldNum === 1 && !id) {
      id = decodeReadableUtf8(f.bytes, 256) ?? undefined;
    } else if (f.fieldNum === 2 && !name) {
      name = decodeReadableUtf8(f.bytes, 256) ?? '';
    } else if (f.fieldNum === 3 && !args) {
      args = decodeReadableUtf8(f.bytes, 32_768) ?? undefined;
    }
  }
  if (!name) return null;
  return {
    ...(id ? { id } : {}),
    name,
    ...(args ? { arguments: args } : {}),
  };
}

function extractToolCallFromMetadata(metaBuf: Uint8Array | null | undefined): ConversationToolCall | null {
  if (!metaBuf || metaBuf.byteLength === 0) return null;
  const fields = parseLenientProtobufFields(metaBuf, 256);
  for (const f of fields) {
    if (f.fieldNum === 4 && f.wireType === 2 && f.bytes) {
      const call = parseChatToolCallMessage(f.bytes);
      if (call) return call;
    }
  }
  return null;
}

/** 解析 USER_INPUT (step_type=14) 轮次文本，兼容 field 1 / field 2[].1 / 外层 oneof 包装与宽容降级。 */
export function extractUserInputText(blobs: ReadonlyArray<Uint8Array | null | undefined>): string {
  const parts: string[] = [];
  const tryParseUserMessage = (msgBuf: Uint8Array, depth = 0): boolean => {
    if (depth > 2 || msgBuf.byteLength === 0) return false;
    const fields = parseLenientProtobufFields(msgBuf, 256);
    let found = false;
    for (const f of fields) {
      if (f.wireType !== 2 || !f.bytes || f.bytes.byteLength === 0) continue;
      if (f.fieldNum === 1) {
        const text = decodeReadableUtf8(f.bytes);
        if (text && !isNoiseIdentifier(text)) {
          parts.push(text);
          found = true;
        }
      } else if (f.fieldNum === 2) {
        // TextOrScopeItem: subfield 1 = text
        const subFields = parseLenientProtobufFields(f.bytes, 32);
        let subFound = false;
        for (const sf of subFields) {
          if (sf.fieldNum === 1 && sf.wireType === 2 && sf.bytes) {
            const text = decodeReadableUtf8(sf.bytes);
            if (text && !isNoiseIdentifier(text)) {
              parts.push(text);
              subFound = true;
              found = true;
            }
          }
        }
        if (!subFound) {
          const direct = decodeReadableUtf8(f.bytes);
          if (direct && !isNoiseIdentifier(direct) && !looksLikeNestedProtobuf(f.bytes)) {
            parts.push(direct);
            found = true;
          }
        }
      } else if (f.fieldNum === 14 && depth < 2) {
        if (tryParseUserMessage(f.bytes, depth + 1)) {
          found = true;
        }
      }
    }
    return found;
  };

  for (const blob of blobs) {
    if (!blob || blob.byteLength === 0) continue;
    if (tryParseUserMessage(blob)) break;
  }

  if (parts.length === 0) {
    for (const blob of blobs) {
      if (!blob || blob.byteLength === 0) continue;
      collectFallbackReadableStrings(blob, parts, 0, 8);
      if (parts.length > 0) break;
    }
  }

  return [...new Set(parts)].join('\n').trim();
}

/** 解析 PLANNER_RESPONSE (step_type=15) 助手回复、思考摘要与工具调用列表。 */
export function extractPlannerResponse(blobs: ReadonlyArray<Uint8Array | null | undefined>): {
  text: string;
  thinking: string;
  toolCalls: ConversationToolCall[];
} {
  let primaryResponse = '';
  let modifiedResponse = '';
  const thinkingParts: string[] = [];
  const toolCalls: ConversationToolCall[] = [];

  const tryParsePlannerMessage = (msgBuf: Uint8Array, depth = 0): boolean => {
    if (depth > 2 || msgBuf.byteLength === 0) return false;
    const fields = parseLenientProtobufFields(msgBuf, 512);
    let found = false;
    for (const f of fields) {
      if (f.wireType !== 2 || !f.bytes || f.bytes.byteLength === 0) continue;
      if (f.fieldNum === 1) {
        const text = decodeReadableUtf8(f.bytes);
        if (text && !isNoiseIdentifier(text)) {
          primaryResponse = primaryResponse ? `${primaryResponse}\n${text}` : text;
          found = true;
        }
      } else if (f.fieldNum === 2) {
        const text = decodeReadableUtf8(f.bytes);
        if (text && !isNoiseIdentifier(text)) {
          modifiedResponse = modifiedResponse ? `${modifiedResponse}\n${text}` : text;
          found = true;
        }
      } else if (f.fieldNum === 3) {
        const call = parseChatToolCallMessage(f.bytes);
        if (call) {
          toolCalls.push(call);
          found = true;
        }
      } else if (f.fieldNum === 6 || f.fieldNum === 8) {
        // field 6: thinking summary; field 7: opaque thinking_signature (intentionally skipped)
        const thought = decodeReadableUtf8(f.bytes);
        if (thought && !isNoiseIdentifier(thought)) {
          thinkingParts.push(thought);
          found = true;
        }
      } else if (f.fieldNum === 15 && depth < 2) {
        if (tryParsePlannerMessage(f.bytes, depth + 1)) {
          found = true;
        }
      }
    }
    return found;
  };

  for (const blob of blobs) {
    if (!blob || blob.byteLength === 0) continue;
    if (tryParsePlannerMessage(blob)) break;
  }

  let text = (primaryResponse || modifiedResponse).trim();
  const thinking = [...new Set(thinkingParts)].join('\n').trim();

  if (!text && !thinking && toolCalls.length === 0) {
    const fallback: string[] = [];
    for (const blob of blobs) {
      if (!blob || blob.byteLength === 0) continue;
      collectFallbackReadableStrings(blob, fallback, 0, 8);
      if (fallback.length > 0) break;
    }
    text = [...new Set(fallback)].join('\n').trim();
  }

  return { text, thinking, toolCalls };
}

/** 从工具步骤载荷与 render_info 中宽容提取工具输出摘要文本。 */
export function extractToolOutputText(blobs: ReadonlyArray<Uint8Array | null | undefined>): string {
  const collected: string[] = [];
  for (const blob of blobs) {
    if (!blob || blob.byteLength === 0) continue;
    collectFallbackReadableStrings(blob, collected, 0, 10);
    if (collected.length >= 6) break;
  }
  const unique = [...new Set(collected.map(s => s.trim()).filter(s => s.length > 0 && !isNoiseIdentifier(s)))];
  return unique.join('\n').trim();
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const WINDOWS_ABS_PATH_RE = /[A-Za-z]:\\(?:[^\\\r\n'"`<>|*?\s]+\\)*[^\\\r\n'"`<>|*?\s]*/g;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+(?:\\[^\\\r\n'"`<>|*?\s]*)*/g;
const FILE_URI_PATH_RE = /file:\/\/\/[A-Za-z]:\/[^\s'"`<>)]+/gi;
const UNIX_HOME_PATH_RE = /(?:\/Users|\/home)\/[A-Za-z0-9._-]+(?:\/[^\s'"`<>)]*)?/g;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KNOWN_TOKEN_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|ya29\.[A-Za-z0-9._-]{20,}|AKIA[0-9A-Z]{16})\b/g;
const GOOGLE_REFRESH_TOKEN_RE = /\b1\/\/[A-Za-z0-9._-]{20,}\b/g;
const KV_SECRET_RE = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|auth[_-]?token)\b(\s*[:=]\s*['"]?)([A-Za-z0-9._~+/=-]{10,})(['"]?)/gi;

/**
 * 隐私脱敏管道：抹除邮箱、Windows/UNC/Unix 用户绝对路径、Authorization 凭据、JWT 与常见 API 令牌。
 */
export function redactSensitiveText(input: string): string {
  if (!input) return '';
  return String(input)
    .replace(AUTH_HEADER_RE, '$1 [redacted-token]')
    .replace(JWT_RE, '[redacted-token]')
    .replace(KNOWN_TOKEN_RE, '[redacted-token]')
    .replace(GOOGLE_REFRESH_TOKEN_RE, '[redacted-token]')
    .replace(KV_SECRET_RE, '$1$2[redacted-token]$4')
    .replace(EMAIL_RE, '[email]')
    .replace(FILE_URI_PATH_RE, '[path]')
    .replace(UNC_PATH_RE, '[path]')
    .replace(WINDOWS_ABS_PATH_RE, '[path]')
    .replace(UNIX_HOME_PATH_RE, '[path]');
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean; omittedChars: number } {
  if (!text || maxChars <= 0 || text.length <= maxChars) {
    return { text, truncated: false, omittedChars: 0 };
  }
  const omittedChars = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n… [truncated ${omittedChars} chars]`,
    truncated: true,
    omittedChars,
  };
}

function toUint8Array(val: unknown): Uint8Array | null {
  if (val instanceof Uint8Array && val.byteLength > 0) return val;
  if (Buffer.isBuffer(val) && val.byteLength > 0) return val;
  return null;
}

function formatIsoTime(tsSec: number | null | undefined): string {
  if (!tsSec || !Number.isFinite(tsSec) || tsSec <= 0) return '—';
  const ms = tsSec < 1e11 ? tsSec * 1000 : tsSec;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : '—';
}

function inferTitle(metaTitle: string | undefined, steps: readonly ConversationStepRecord[], convId: string): string {
  if (metaTitle && metaTitle.trim()) {
    return metaTitle.trim().slice(0, 120);
  }
  const firstUser = steps.find(s => s.role === 'user' && s.text && s.text.trim());
  if (firstUser?.text) {
    const firstLine = firstUser.text.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
    if (firstLine) {
      return firstLine.length > 90 ? `${firstLine.slice(0, 90)}…` : firstLine;
    }
  }
  return convId;
}

/**
 * 通过只读 SqliteReadSnapshot 从单个官方会话 `.db` 文件提取完整结构化对话轮次、思考摘要、工具元数据与子代理树。
 * 遇到异常/损坏 `.db` 绝不抛出未捕获异常，返回 degraded=true 的安全降级结构。
 */
export async function extractConversationFromDb(
  dbPath: string,
  options: ExtractConversationOptions = {},
): Promise<ExtractedConversation> {
  const dbFile = basename(dbPath);
  const convId = dbFile.replace(/\.db$/i, '');
  const includeSubagents = options.includeSubagents !== false;
  const maxDepth = Math.max(0, Math.min(6, options.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH));
  const visited = options.visited ?? new Set<string>();
  visited.add(convId.toLowerCase());

  const warnings: string[] = [];
  let degraded = false;
  let mtimeMs = 0;
  let sizeBytes = 0;

  try {
    const st = await lstat(dbPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return {
        convId,
        dbFile,
        title: convId,
        models: [],
        primaryModel: '',
        firstTs: 0,
        lastTs: 0,
        mtimeMs: 0,
        sizeBytes: 0,
        turnCount: 0,
        stepCount: 0,
        totalTokens: 0,
        hasSubagents: false,
        subagentIds: [],
        parentIds: [],
        steps: [],
        subagents: [],
        degraded: true,
        warnings: ['Not a regular conversation database file'],
      };
    }
    mtimeMs = st.mtimeMs;
    sizeBytes = st.size;
  } catch (err) {
    return {
      convId,
      dbFile,
      title: convId,
      models: [],
      primaryModel: '',
      firstTs: 0,
      lastTs: 0,
      mtimeMs: 0,
      sizeBytes: 0,
      turnCount: 0,
      stepCount: 0,
      totalTokens: 0,
      hasSubagents: false,
      subagentIds: [],
      parentIds: [],
      steps: [],
      subagents: [],
      degraded: true,
      warnings: [err instanceof Error ? err.message : String(err)],
    };
  }

  const snap = new SqliteReadSnapshot(dbPath, options.signal);
  const steps: ConversationStepRecord[] = [];
  const modelCounts = new Map<string, number>();
  const subagentIdSet = new Set<string>();
  const parentIdSet = new Set<string>();
  let metaTitle: string | undefined;
  let totalTokens = 0;
  let firstTs = 0;
  let lastTs = 0;

  try {
    const tablesRes = await snap.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('steps', 'gen_metadata', 'trajectory_meta', 'trajectory_metadata_blob', 'parent_references')",
    );
    if (!tablesRes.ok) {
      degraded = true;
      warnings.push(tablesRes.error || 'Failed to inspect SQLite schema');
    } else {
      const tableSet = new Set(tablesRes.rows.map(r => String(r.name ?? '')));

      // 1) trajectory_meta
      if (tableSet.has('trajectory_meta')) {
        const tmInfo = await snap.query('PRAGMA table_info(trajectory_meta)');
        if (tmInfo.ok) {
          const cols = new Set(tmInfo.rows.map(r => String(r.name ?? '')));
          const titleCol = cols.has('title') ? 'title' : cols.has('summary') ? 'summary' : '';
          if (titleCol) {
            const tmRow = await snap.query(`SELECT ${titleCol} AS title FROM trajectory_meta LIMIT 1`);
            if (tmRow.ok && tmRow.rows[0]?.title && typeof tmRow.rows[0].title === 'string') {
              metaTitle = tmRow.rows[0].title.trim() || undefined;
            }
          }
        }
      }

      // 2) trajectory_metadata_blob -> parent references
      if (tableSet.has('trajectory_metadata_blob')) {
        const tmbRes = await snap.query(
          `SELECT CASE WHEN length(data) <= ${MAX_GEN_BLOB_BYTES} THEN data ELSE substr(data, 1, ${MAX_GEN_BLOB_BYTES}) END AS data FROM trajectory_metadata_blob WHERE data IS NOT NULL LIMIT 4`,
        );
        if (tmbRes.ok) {
          for (const row of tmbRes.rows) {
            const buf = toUint8Array(row.data);
            if (!buf) continue;
            for (const pid of parentReferences(buf)) {
              if (pid !== convId.toLowerCase()) parentIdSet.add(pid);
            }
          }
        }
      }

      // 3) gen_metadata -> model attribution & token stats
      const stepModelByIdx = new Map<number, string>();
      const stepModelByExecId = new Map<string, string>();
      const stepUsageByIdx = new Map<number, { input: number; output: number; cachedRead: number; cacheWrite: number; reasoning: number }>();
      if (tableSet.has('gen_metadata')) {
        const genRes = await snap.query(
          `SELECT idx, CASE WHEN length(data) <= ${MAX_GEN_BLOB_BYTES} THEN data ELSE substr(data, 1, ${MAX_GEN_BLOB_BYTES}) END AS data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC LIMIT 2000`,
        );
        if (genRes.ok) {
          for (const row of genRes.rows) {
            const blob = toUint8Array(row.data);
            if (!blob) continue;
            const parsed = parseLatestGenMetadataBlob(blob);
            const canonicalModel = resolveDatabaseModelFullName(
              parsed.responseModel ?? parsed.plannerModelName ?? null,
              parsed.modelDisplayName ?? null,
              parsed.modelEnum ?? parsed.planModelEnum ?? parsed.executionModelEnum ?? null,
              { canonicalUnknown: false },
            );
            const cleanModel = canonicalModel && canonicalModel !== '未知模型' ? canonicalModel : '';
            if (cleanModel) {
              modelCounts.set(cleanModel, (modelCounts.get(cleanModel) ?? 0) + 1);
            }
            if (parsed.startedAtSeconds && parsed.startedAtSeconds > 0) {
              const ts = Math.floor(parsed.startedAtSeconds);
              if (!firstTs || ts < firstTs) firstTs = ts;
              if (ts > lastTs) lastTs = ts;
            }
            if (parsed.executionId && cleanModel) {
              stepModelByExecId.set(parsed.executionId, cleanModel);
            }
            if (parsed.usage) {
              const stepTok =
                parsed.usage.rawInputTokens +
                parsed.usage.outputTokens +
                parsed.usage.cachedReadTokens +
                parsed.usage.cacheWriteTokens;
              totalTokens += stepTok;
            }
            for (const sIdx of parsed.stepIndices ?? []) {
              if (cleanModel && !stepModelByIdx.has(sIdx)) {
                stepModelByIdx.set(sIdx, cleanModel);
              }
              if (parsed.usage && !stepUsageByIdx.has(sIdx)) {
                stepUsageByIdx.set(sIdx, {
                  input: parsed.usage.rawInputTokens,
                  output: parsed.usage.outputTokens,
                  cachedRead: parsed.usage.cachedReadTokens,
                  cacheWrite: parsed.usage.cacheWriteTokens,
                  reasoning: parsed.usage.reasoningTokens,
                });
              }
            }
          }
        } else {
          degraded = true;
          warnings.push(genRes.error || 'Failed to read gen_metadata');
        }
      }

      // 4) steps table
      if (tableSet.has('steps')) {
        const colInfo = await snap.query('PRAGMA table_info(steps)');
        if (!colInfo.ok) {
          degraded = true;
          warnings.push(colInfo.error || 'Failed to inspect steps table');
        } else {
          const colSet = new Set(colInfo.rows.map(r => String(r.name ?? '')));
          const selectCols: string[] = [];
          if (colSet.has('idx')) selectCols.push('idx');
          if (colSet.has('step_type')) selectCols.push('step_type');
          if (colSet.has('status')) selectCols.push('status');
          if (colSet.has('metadata')) {
            selectCols.push(
              `CASE WHEN length(metadata) <= ${MAX_STEP_PAYLOAD_BYTES} THEN metadata ELSE substr(metadata, 1, ${MAX_STEP_PAYLOAD_BYTES}) END AS metadata`,
            );
          }
          if (colSet.has('step_payload')) {
            selectCols.push(
              `CASE WHEN length(step_payload) <= ${MAX_STEP_PAYLOAD_BYTES} THEN step_payload ELSE substr(step_payload, 1, ${MAX_STEP_PAYLOAD_BYTES}) END AS step_payload`,
            );
          }
          if (colSet.has('data')) {
            selectCols.push(
              `CASE WHEN length(data) <= ${MAX_STEP_PAYLOAD_BYTES} THEN data ELSE substr(data, 1, ${MAX_STEP_PAYLOAD_BYTES}) END AS data`,
            );
          }
          if (colSet.has('render_info')) {
            selectCols.push(
              `CASE WHEN length(render_info) <= ${MAX_STEP_PAYLOAD_BYTES} THEN render_info ELSE substr(render_info, 1, ${MAX_STEP_PAYLOAD_BYTES}) END AS render_info`,
            );
          }

          if (selectCols.length === 0 || !colSet.has('idx') || !colSet.has('step_type')) {
            degraded = true;
            warnings.push('steps table missing required columns');
          } else {
            const stepRes = await snap.query(
              `SELECT ${selectCols.join(', ')} FROM steps ORDER BY idx ASC LIMIT ${MAX_STEPS_PER_CONVERSATION}`,
            );
            if (!stepRes.ok) {
              degraded = true;
              warnings.push(stepRes.error || 'Failed to read steps');
            } else {
              let stepTokensFallback = 0;
              for (const row of stepRes.rows) {
                const idx = Number(row.idx ?? 0);
                const stepType = Number(row.step_type ?? 0);
                const status = Number(row.status ?? 3);
                if (TRANSPARENT_HANDOFF_STEP_TYPES.has(stepType)) continue;

                const metaBuf = toUint8Array(row.metadata);
                const payloadBuf = toUint8Array(row.step_payload);
                const dataBuf = toUint8Array(row.data);
                const renderInfoBuf = toUint8Array(row.render_info);
                const extraBlobs = [renderInfoBuf, payloadBuf].filter((b): b is Uint8Array => Boolean(b));

                const parsedMeta = parseStepMetadataBlob(idx, stepType, status, metaBuf, dataBuf, extraBlobs);
                const tsRaw =
                  parsedMeta.createdAtSeconds ??
                  parsedMeta.startTimeSeconds ??
                  parsedMeta.completedAtSeconds ??
                  parsedMeta.endTimeSeconds ??
                  null;
                const tsSec = tsRaw && tsRaw > 0 ? Math.floor(tsRaw) : null;
                if (tsSec) {
                  if (!firstTs || tsSec < firstTs) firstTs = tsSec;
                  if (tsSec > lastTs) lastTs = tsSec;
                }

                const stepModel =
                  stepModelByIdx.get(idx) ??
                  (parsedMeta.executionId ? stepModelByExecId.get(parsedMeta.executionId) : undefined) ??
                  (parsedMeta.modelName
                    ? resolveDatabaseModelFullName(parsedMeta.modelName, null, null, { canonicalUnknown: false })
                    : undefined);
                const cleanStepModel = stepModel && stepModel !== '未知模型' ? stepModel : undefined;
                if (cleanStepModel && !stepModelByIdx.has(idx)) {
                  modelCounts.set(cleanStepModel, (modelCounts.get(cleanStepModel) ?? 0) + 1);
                }

                const childIds = (parsedMeta.childConversationIds ?? []).filter(
                  id => id.toLowerCase() !== convId.toLowerCase(),
                );
                for (const cid of childIds) {
                  subagentIdSet.add(cid.toLowerCase());
                }

                const payloadBlobs = [payloadBuf, dataBuf, renderInfoBuf];

                if (stepType === 14) {
                  const text = extractUserInputText(payloadBlobs);
                  steps.push({
                    idx,
                    stepType,
                    status,
                    role: 'user',
                    timestampSeconds: tsSec,
                    text,
                  });
                } else if (stepType === 15) {
                  const planner = extractPlannerResponse(payloadBlobs);
                  const metaToolCall = extractToolCallFromMetadata(metaBuf);
                  const mergedToolCalls = [...planner.toolCalls];
                  if (metaToolCall && !mergedToolCalls.some(tc => tc.name === metaToolCall.name && tc.id === metaToolCall.id)) {
                    mergedToolCalls.push(metaToolCall);
                  }
                  const usage = parsedMeta.hasUsage
                    ? {
                        input: parsedMeta.rawInputTokens,
                        output: parsedMeta.outputTokens,
                        cachedRead: parsedMeta.cachedReadTokens,
                        cacheWrite: parsedMeta.cacheWriteTokens,
                        reasoning: parsedMeta.reasoningTokens,
                      }
                    : stepUsageByIdx.get(idx);
                  if (usage) {
                    stepTokensFallback += usage.input + usage.output + usage.cachedRead + usage.cacheWrite;
                  }
                  steps.push({
                    idx,
                    stepType,
                    status,
                    role: 'assistant',
                    timestampSeconds: tsSec,
                    ...(cleanStepModel ? { model: cleanStepModel } : {}),
                    ...(planner.text ? { text: planner.text } : {}),
                    ...(planner.thinking ? { thinking: planner.thinking } : {}),
                    ...(mergedToolCalls.length > 0 ? { toolCalls: mergedToolCalls } : {}),
                    ...(usage ? { tokens: usage } : {}),
                    ...(childIds.length > 0 ? { childConversationIds: childIds } : {}),
                  });
                } else if (stepType === 23) {
                  steps.push({
                    idx,
                    stepType,
                    status,
                    role: 'checkpoint',
                    timestampSeconds: tsSec,
                    ...(cleanStepModel ? { model: cleanStepModel } : {}),
                    text: 'Context checkpoint / compaction',
                  });
                } else {
                  const metaToolCall = extractToolCallFromMetadata(metaBuf);
                  const toolName =
                    metaToolCall?.name ||
                    parsedMeta.toolCallName ||
                    (parsedMeta.isSubagentStep || childIds.length > 0
                      ? 'invoke_subagent'
                      : `tool_step_${stepType}`);
                  const output = extractToolOutputText(payloadBlobs);
                  const isSub = Boolean(parsedMeta.isSubagentStep || childIds.length > 0);
                  const toolCall: ConversationToolCall = {
                    ...(metaToolCall?.id ? { id: metaToolCall.id } : {}),
                    name: toolName,
                    ...(metaToolCall?.arguments ? { arguments: metaToolCall.arguments } : {}),
                    ...(output ? { output } : {}),
                    stepIdx: idx,
                    status,
                    timestampSeconds: tsSec,
                    ...(childIds.length > 0 ? { childConversationIds: childIds } : {}),
                  };
                  steps.push({
                    idx,
                    stepType,
                    status,
                    role: isSub ? 'subagent' : 'tool',
                    timestampSeconds: tsSec,
                    ...(cleanStepModel ? { model: cleanStepModel } : {}),
                    toolCall,
                    ...(childIds.length > 0 ? { childConversationIds: childIds } : {}),
                  });
                }
              }
              if (totalTokens === 0 && stepTokensFallback > 0) {
                totalTokens = stepTokensFallback;
              }
            }
          }
        }
      } else {
        degraded = true;
        warnings.push('steps table not found');
      }
    }
  } catch (err) {
    degraded = true;
    warnings.push(err instanceof Error ? err.message : String(err));
  } finally {
    await snap.close().catch(() => {});
  }

  // 5) Optional conversation_summaries.db lookup for additional child subagent discovery
  const convDir = options.conversationsDir ?? resolve(dbPath, '..');
  if (includeSubagents && maxDepth > 0) {
    const summariesCandidates = [
      join(convDir, 'conversation_summaries.db'),
      join(resolve(convDir, '..'), 'conversation_summaries.db'),
    ];
    for (const summaryPath of summariesCandidates) {
      const st = await lstat(summaryPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      const lookup = await runSummariesLookupInWorker({
        dbPath: summaryPath,
        parentIds: [convId],
      }).catch(() => null);
      if (lookup?.childIds?.length) {
        for (const cid of lookup.childIds) {
          if (cid.toLowerCase() !== convId.toLowerCase()) {
            subagentIdSet.add(cid.toLowerCase());
          }
        }
      }
      break;
    }
  }

  // 6) Recursively load child subagents (read-only, bounded depth & cycle-safe)
  const subagents: ExtractedConversation[] = [];
  const subagentMap = new Map<string, ExtractedConversation>();
  if (includeSubagents && maxDepth > 0 && subagentIdSet.size > 0) {
    for (const childId of subagentIdSet) {
      if (visited.has(childId)) continue;
      try {
        const resolvedChild = await resolveSafeConversationDbPath(convDir, childId);
        const childConv = await extractConversationFromDb(resolvedChild.dbPath, {
          conversationsDir: convDir,
          includeSubagents: maxDepth > 1,
          maxSubagentDepth: maxDepth - 1,
          signal: options.signal,
          visited,
        });
        subagents.push(childConv);
        subagentMap.set(childId, childConv);
      } catch {
        // 子代理库可能已被清理或尚未落盘，宽容跳过
      }
    }
    for (const step of steps) {
      if (!step.childConversationIds?.length) continue;
      const matched = step.childConversationIds
        .map(id => subagentMap.get(id.toLowerCase()))
        .filter((c): c is ExtractedConversation => Boolean(c));
      if (matched.length > 0) {
        step.subagents = matched;
        if (step.toolCall) {
          step.toolCall.subagents = matched;
        }
      }
    }
  }

  const models = [...modelCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
  const primaryModel = models[0] ?? '';
  const turnCount = steps.filter(s => s.role === 'user').length || (steps.some(s => s.role === 'assistant') ? 1 : 0);
  const title = inferTitle(metaTitle, steps, convId);
  const fallbackTs = mtimeMs > 0 ? Math.floor(mtimeMs / 1000) : 0;

  return {
    convId,
    dbFile,
    title,
    models,
    primaryModel,
    firstTs: firstTs || fallbackTs,
    lastTs: lastTs || fallbackTs,
    mtimeMs,
    sizeBytes,
    turnCount,
    stepCount: steps.length,
    totalTokens,
    hasSubagents: subagentIdSet.size > 0,
    subagentIds: [...subagentIdSet],
    parentIds: [...parentIdSet],
    steps,
    subagents,
    degraded,
    warnings,
  };
}

function applyPrivacyToConversation(
  conv: ExtractedConversation,
  options: Required<Pick<ConversationExportOptions, 'includeThinking' | 'collapseToolOutput' | 'includeSubagents' | 'redactPrivacy' | 'toolOutputMaxChars'>>,
): ExtractedConversation {
  const maybeRedact = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    return options.redactPrivacy ? redactSensitiveText(value) : value;
  };
  const limitOutput = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const processed = maybeRedact(value) ?? '';
    return truncateText(processed, options.toolOutputMaxChars).text;
  };

  return {
    ...conv,
    title: maybeRedact(conv.title) ?? conv.convId,
    warnings: conv.warnings.map(w => maybeRedact(w) ?? w),
    steps: conv.steps.map(step => {
      const nextToolCall = step.toolCall
        ? {
            ...step.toolCall,
            ...(step.toolCall.arguments !== undefined ? { arguments: limitOutput(step.toolCall.arguments) } : {}),
            ...(step.toolCall.output !== undefined ? { output: limitOutput(step.toolCall.output) } : {}),
            ...(options.includeSubagents && step.toolCall.subagents
              ? { subagents: step.toolCall.subagents.map(sub => applyPrivacyToConversation(sub, options)) }
              : { subagents: undefined }),
          }
        : undefined;
      const nextToolCalls = step.toolCalls?.map(tc => ({
        ...tc,
        ...(tc.arguments !== undefined ? { arguments: limitOutput(tc.arguments) } : {}),
        ...(tc.output !== undefined ? { output: limitOutput(tc.output) } : {}),
      }));
      return {
        ...step,
        ...(step.text !== undefined ? { text: maybeRedact(step.text) } : {}),
        ...(options.includeThinking && step.thinking !== undefined
          ? { thinking: maybeRedact(step.thinking) }
          : { thinking: undefined }),
        ...(nextToolCall ? { toolCall: nextToolCall } : {}),
        ...(nextToolCalls ? { toolCalls: nextToolCalls } : {}),
        ...(options.includeSubagents && step.subagents
          ? { subagents: step.subagents.map(sub => applyPrivacyToConversation(sub, options)) }
          : { subagents: undefined }),
      };
    }),
    subagents: options.includeSubagents
      ? conv.subagents.map(sub => applyPrivacyToConversation(sub, options))
      : [],
  };
}

function renderConversationMarkdownBody(
  conv: ExtractedConversation,
  opts: {
    includeThinking: boolean;
    collapseToolOutput: boolean;
    includeSubagents: boolean;
    toolOutputMaxChars: number;
    headingLevel: number;
  },
): string {
  const h = (offset: number) => '#'.repeat(Math.min(6, opts.headingLevel + offset));
  const lines: string[] = [];
  const renderedSubagentIds = new Set<string>();

  lines.push(`${h(0)} ${conv.title || conv.convId}`);
  lines.push('');
  lines.push(`- **Conversation ID**: \`${conv.convId}\``);
  if (conv.models.length > 0) {
    lines.push(`- **Models**: ${conv.models.join(', ')}`);
  }
  lines.push(`- **Time Range**: ${formatIsoTime(conv.firstTs)} → ${formatIsoTime(conv.lastTs)}`);
  lines.push(`- **Turns / Steps**: ${conv.turnCount} turns · ${conv.stepCount} steps${conv.totalTokens > 0 ? ` · ${conv.totalTokens.toLocaleString('en-US')} tokens` : ''}`);
  if (conv.subagentIds.length > 0) {
    lines.push(`- **Subagents**: ${conv.subagentIds.length}`);
  }
  if (conv.degraded && conv.warnings.length > 0) {
    lines.push(`- **Warnings**: ${conv.warnings.join('; ')}`);
  }
  lines.push('');

  let turnNumber = 0;
  for (const step of conv.steps) {
    if (step.role === 'user') {
      turnNumber++;
      const tsSuffix = step.timestampSeconds ? ` (${formatIsoTime(step.timestampSeconds)})` : '';
      lines.push(`${h(1)} Turn ${turnNumber} — User${tsSuffix}`);
      lines.push('');
      lines.push(step.text?.trim() || '_[Empty user message]_');
      lines.push('');
    } else if (step.role === 'assistant') {
      const modelLabel = step.model ? ` (${step.model})` : '';
      const tsSuffix = step.timestampSeconds ? ` · ${formatIsoTime(step.timestampSeconds)}` : '';
      lines.push(`${h(2)} Assistant${modelLabel}${tsSuffix}`);
      lines.push('');
      if (opts.includeThinking && step.thinking) {
        if (opts.collapseToolOutput) {
          lines.push('<details>');
          lines.push('<summary>Thinking Summary</summary>');
          lines.push('');
          lines.push(step.thinking);
          lines.push('');
          lines.push('</details>');
          lines.push('');
        } else {
          lines.push('> **Thinking**');
          for (const tl of step.thinking.split(/\r?\n/)) {
            lines.push(`> ${tl}`);
          }
          lines.push('');
        }
      }
      if (step.text) {
        lines.push(step.text);
        lines.push('');
      }
      if (step.toolCalls && step.toolCalls.length > 0) {
        for (const tc of step.toolCalls) {
          lines.push(`- **Tool Call**: \`${tc.name}\``);
          if (tc.arguments) {
            if (opts.collapseToolOutput) {
              lines.push('');
              lines.push('<details>');
              lines.push(`<summary>Arguments (${tc.name})</summary>`);
              lines.push('');
              lines.push('```json');
              lines.push(tc.arguments);
              lines.push('```');
              lines.push('</details>');
              lines.push('');
            } else {
              lines.push('');
              lines.push('```json');
              lines.push(tc.arguments);
              lines.push('```');
              lines.push('');
            }
          }
        }
      }
    } else if (step.role === 'checkpoint') {
      lines.push(`> _Context checkpoint at step #${step.idx}_`);
      lines.push('');
    } else if (step.toolCall) {
      const tc = step.toolCall;
      const label = step.role === 'subagent' ? 'Subagent Call' : 'Tool';
      lines.push(`${h(2)} ${label}: \`${tc.name}\` (Step #${step.idx})`);
      lines.push('');
      if (tc.arguments) {
        if (opts.collapseToolOutput) {
          lines.push('<details>');
          lines.push(`<summary>Arguments (${tc.name})</summary>`);
          lines.push('');
          lines.push('```');
          lines.push(tc.arguments);
          lines.push('```');
          lines.push('</details>');
          lines.push('');
        } else {
          lines.push('```');
          lines.push(tc.arguments);
          lines.push('```');
          lines.push('');
        }
      }
      if (tc.output) {
        const truncated = truncateText(tc.output, opts.toolOutputMaxChars);
        if (opts.collapseToolOutput) {
          lines.push('<details>');
          lines.push(`<summary>Output (${tc.name}, ${tc.output.length} chars)</summary>`);
          lines.push('');
          lines.push('```');
          lines.push(truncated.text);
          lines.push('```');
          lines.push('</details>');
          lines.push('');
        } else {
          lines.push('```');
          lines.push(truncated.text);
          lines.push('```');
          lines.push('');
        }
      }
      if (opts.includeSubagents && step.subagents && step.subagents.length > 0) {
        for (const sub of step.subagents) {
          renderedSubagentIds.add(sub.convId.toLowerCase());
          lines.push('<details open>');
          lines.push(`<summary>Subagent: ${sub.title || sub.convId} (${sub.turnCount} turns, ${sub.stepCount} steps)</summary>`);
          lines.push('');
          lines.push(
            renderConversationMarkdownBody(sub, {
              ...opts,
              headingLevel: Math.min(5, opts.headingLevel + 2),
            }),
          );
          lines.push('</details>');
          lines.push('');
        }
      }
    }
  }

  if (opts.includeSubagents && conv.subagents.length > 0) {
    const remaining = conv.subagents.filter(s => !renderedSubagentIds.has(s.convId.toLowerCase()));
    if (remaining.length > 0) {
      lines.push(`${h(1)} Linked Subagents`);
      lines.push('');
      for (const sub of remaining) {
        lines.push('<details open>');
        lines.push(`<summary>Subagent: ${sub.title || sub.convId} (${sub.turnCount} turns, ${sub.stepCount} steps)</summary>`);
        lines.push('');
        lines.push(
          renderConversationMarkdownBody(sub, {
            ...opts,
            headingLevel: Math.min(5, opts.headingLevel + 2),
          }),
        );
        lines.push('</details>');
        lines.push('');
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function countAllSubagents(conv: ExtractedConversation): number {
  let count = conv.subagents.length;
  for (const sub of conv.subagents) {
    count += countAllSubagents(sub);
  }
  return count;
}

/** 将单个或多个已提取会话格式化为可读 Markdown 或结构化 JSON 字符串。 */
export function formatConversationsExport(
  conversations: readonly ExtractedConversation[],
  rawOptions: Partial<ConversationExportOptions> = {},
): ConversationExportResult {
  const format: 'markdown' | 'json' = rawOptions.format === 'json' ? 'json' : 'markdown';
  const includeThinking = rawOptions.includeThinking !== false;
  const collapseToolOutput = rawOptions.collapseToolOutput !== false;
  const includeSubagents = rawOptions.includeSubagents !== false;
  const redactPrivacy = rawOptions.redactPrivacy === true;
  const toolOutputMaxChars =
    typeof rawOptions.toolOutputMaxChars === 'number' && Number.isFinite(rawOptions.toolOutputMaxChars) && rawOptions.toolOutputMaxChars > 0
      ? Math.floor(rawOptions.toolOutputMaxChars)
      : (collapseToolOutput ? DEFAULT_COLLAPSED_TOOL_CHARS : DEFAULT_EXPANDED_TOOL_CHARS);

  const sanitizedList = conversations.map(conv =>
    applyPrivacyToConversation(conv, {
      includeThinking,
      collapseToolOutput,
      includeSubagents,
      redactPrivacy,
      toolOutputMaxChars,
    }),
  );

  const totalSubagents = sanitizedList.reduce((acc, c) => acc + countAllSubagents(c), 0);
  const totalTurns = sanitizedList.reduce((acc, c) => acc + c.turnCount, 0);
  const degraded = sanitizedList.some(c => c.degraded);
  const warnings = sanitizedList.flatMap(c => c.warnings.map(w => `${c.convId}: ${w}`));

  const ext = format === 'json' ? 'json' : 'md';
  const suggestedFileName =
    sanitizedList.length === 1
      ? `antigravitybox-conversation-${sanitizedList[0]!.convId.slice(0, 36)}.${ext}`
      : `antigravitybox-conversations-batch-${sanitizedList.length}.${ext}`;

  if (format === 'json') {
    const payload =
      sanitizedList.length === 1
        ? {
            schemaVersion: 1,
            exportedAt: new Date().toISOString(),
            options: { includeThinking, collapseToolOutput, includeSubagents, redactPrivacy },
            conversation: sanitizedList[0],
          }
        : {
            schemaVersion: 1,
            exportedAt: new Date().toISOString(),
            count: sanitizedList.length,
            options: { includeThinking, collapseToolOutput, includeSubagents, redactPrivacy },
            conversations: sanitizedList,
          };
    return {
      format,
      content: JSON.stringify(payload, null, 2) + '\n',
      suggestedFileName,
      conversationCount: sanitizedList.length,
      subagentCount: totalSubagents,
      turnCount: totalTurns,
      degraded,
      warnings,
    };
  }

  let content: string;
  if (sanitizedList.length === 1) {
    content = renderConversationMarkdownBody(sanitizedList[0]!, {
      includeThinking,
      collapseToolOutput,
      includeSubagents,
      toolOutputMaxChars,
      headingLevel: 1,
    });
  } else {
    const header = [
      `# AntigravityBox Conversations Export (${sanitizedList.length})`,
      '',
      `- **Exported At**: ${new Date().toISOString()}`,
      `- **Conversations**: ${sanitizedList.length}`,
      `- **Total Turns**: ${totalTurns}`,
      ...(totalSubagents > 0 ? [`- **Nested Subagents**: ${totalSubagents}`] : []),
      '',
      '---',
      '',
    ].join('\n');
    const bodies = sanitizedList.map(conv =>
      renderConversationMarkdownBody(conv, {
        includeThinking,
        collapseToolOutput,
        includeSubagents,
        toolOutputMaxChars,
        headingLevel: 2,
      }),
    );
    content = `${header}${bodies.join('\n---\n\n')}`;
  }

  return {
    format,
    content,
    suggestedFileName,
    conversationCount: sanitizedList.length,
    subagentCount: totalSubagents,
    turnCount: totalTurns,
    degraded,
    warnings,
  };
}

/** 从指定 conversations 目录批量只读提取并导出会话。 */
export async function exportConversationsFromDir(
  conversationsDir: string,
  filesOrIds: readonly string[],
  options: Partial<ConversationExportOptions> = {},
  signal?: AbortSignal,
): Promise<ConversationExportResult> {
  const uniqueFiles = [...new Set(filesOrIds.map(f => normalizeConversationFileName(f)))];
  if (uniqueFiles.length === 0) {
    throw new Error('no conversations selected');
  }
  if (uniqueFiles.length > 100) {
    throw new Error('too many conversations selected (max 100)');
  }
  const extracted: ExtractedConversation[] = [];
  for (const file of uniqueFiles) {
    const { dbPath } = await resolveSafeConversationDbPath(conversationsDir, file);
    const conv = await extractConversationFromDb(dbPath, {
      conversationsDir,
      includeSubagents: options.includeSubagents !== false,
      maxSubagentDepth: options.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH,
      signal,
    });
    extracted.push(conv);
  }
  return formatConversationsExport(extracted, options);
}
