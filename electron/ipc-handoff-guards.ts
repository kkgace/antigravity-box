/**
 * AntigravityBox — P0-1 Context X-Ray 与 0-LLM Smart Handoff IPC 安全守卫与即插即用处理器（纯 Node，便于单测）。
 *
 * 硬安全边界：
 * 1. 严禁渲染层直接传入任意磁盘路径（`path` / `dbPath` / `conversationsDir` / `workspacePath` 等）；
 * 2. 仅接受受信任 `conversationsDir` 内的合法单会话 ID/文件名，强制拦截路径穿越、符号链接与非会话库（如 `conversation_summaries.db`）；
 * 3. 全程严格只读访问官方会话 `.db`，绝不触发任何写盘或原库修改；
 * 4. 交接包填入聊天框严格遵循“仅填充纯文本、失败自动回退剪贴板、绝不自动发送”。
 */
import { join } from 'node:path';
import {
  normalizeConversationFileName,
  resolveSafeConversationDbPath,
} from '../core/conversation-export.js';
import {
  DEFAULT_COMPACTION_RATIO,
  DEFAULT_MAX_CONTEXT_HOGS,
  DEFAULT_TIER_200K_TOKENS,
  MAX_CONTEXT_HOGS_LIMIT,
  inspectConversationContextXRay,
  type ContextXRayReport,
} from '../core/context-xray.js';
import type { CustomizationsScanReport } from '../core/customizations.js';
import {
  DEFAULT_HANDOFF_MAX_CHARS,
  HARD_MAX_HANDOFF_CHARS,
  MIN_HANDOFF_MAX_CHARS,
  generateSmartHandoffFromDir,
  type HandoffLanguage,
  type SmartHandoffResult,
} from '../core/smart-handoff.js';
import { assertNoReparsePointChain, type ReparsePointChecker } from '../windows/paths.js';

export const HANDOFF_IPC_CHANNELS = Object.freeze({
  getContextXRay: 'context_xray_get',
  buildSmartHandoff: 'smart_handoff_build',
} as const);

const RESERVED_NON_CONVERSATION_DB_FILES = new Set([
  'conversation_summaries.db',
  'usage-ledger-v2.sqlite',
  'conversation-search-fts.sqlite',
  'state.vscdb',
]);

const FORBIDDEN_NON_DB_EXT_RE =
  /\.(?:vscdb|sqlite|sqlite3|db-wal|db-shm|wal|shm|json|jsonc|txt|md|log|js|mjs|cjs|ts|exe|bat|cmd|ps1|lnk|zip)$/i;

const FORBIDDEN_HANDOFF_PATH_KEYS = new Set([
  'path',
  'paths',
  'filePath',
  'filePaths',
  'dbPath',
  'targetPath',
  'outputPath',
  'savePath',
  'dest',
  'destPath',
  'destination',
  'dir',
  'directory',
  'rootDir',
  'conversationsDir',
  'geminiDir',
  'workspacePath',
  'workspacePaths',
  'workspaceDirs',
]);

const OPAQUE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export interface ValidatedContextXRayRequest {
  convId: string;
  dbFile: string;
  includeSubagents: boolean;
  includeStaticContext: boolean;
  redactPrivacy: boolean;
  maxHogs: number;
  workspaceId: string | null;
  tier200kTokens?: number;
  compactionRatio?: number;
}

export type SmartHandoffDeliveryMode = 'return' | 'clipboard' | 'insert';

export interface ValidatedSmartHandoffRequest {
  convId: string;
  dbFile: string;
  fromTurn?: number;
  toTurn?: number;
  maxChars: number;
  language: HandoffLanguage;
  includeSubagents: boolean;
  mode: SmartHandoffDeliveryMode;
  targetId?: string;
  paneSlotId?: string;
}

export interface HandoffInsertChatResult {
  ok: boolean;
  inserted?: boolean;
  method?: string;
  reason?: string;
}

export interface HandoffIpcContext {
  getConversationsDir: () => string;
  getGeminiDir?: () => string;
  getWorkspacePaths?: (workspaceId?: string | null) => Promise<string[]> | string[];
  getCustomizationsReport?: (workspaceId?: string | null) => Promise<CustomizationsScanReport | null>;
  writeClipboard?: (text: string) => void;
  insertIntoChat?: (
    text: string,
    opts?: { targetId?: string; paneSlotId?: string },
  ) => Promise<HandoffInsertChatResult>;
  checkFileOwner?: ReparsePointChecker;
}

export interface HandoffDeliveryOutcome {
  mode: SmartHandoffDeliveryMode;
  inserted: boolean;
  copiedToClipboard: boolean;
  method?: string;
  fallbackReason?: string;
}

/** 拒绝渲染层传入任意磁盘路径字段，防止绕过只读会话目录白名单。 */
export function assertNoHandoffPathPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_HANDOFF_PATH_KEYS.has(key) && rec[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件系统路径');
    }
  }
}

/** 严格校验会话 ID 或 `.db` 文件名，拒绝路径穿越、控制字符与非单会话索引库。 */
export function validateConversationRef(raw: unknown): { convId: string; dbFile: string } {
  if (typeof raw !== 'string') {
    throw new Error('invalid conversation file');
  }
  const rawTrimmed = raw.trim();
  const rawLower = rawTrimmed.toLowerCase();
  if (
    !rawTrimmed ||
    RESERVED_NON_CONVERSATION_DB_FILES.has(rawLower) ||
    FORBIDDEN_NON_DB_EXT_RE.test(rawLower)
  ) {
    throw new Error('invalid conversation file');
  }
  const dbFile = normalizeConversationFileName(rawTrimmed);
  if (RESERVED_NON_CONVERSATION_DB_FILES.has(dbFile.toLowerCase())) {
    throw new Error('invalid conversation file');
  }
  const convId = dbFile.replace(/\.db$/i, '');
  if (!convId || convId.startsWith('.')) {
    throw new Error('invalid conversation file');
  }
  return { convId, dbFile };
}

/** 在受信任只读会话目录下解析并强校验目标 `.db` 路径（防越界、防符号链接、防 NTFS 重解析点）。 */
export async function resolveReadOnlyConversationTarget(
  conversationsDir: string,
  rawRef: unknown,
  options?: { checkFileOwner?: ReparsePointChecker },
): Promise<{ dbPath: string; dbFile: string; convId: string }> {
  if (typeof conversationsDir !== 'string' || !conversationsDir.trim()) {
    throw new Error('conversations directory unavailable');
  }
  const { dbFile } = validateConversationRef(rawRef);
  const resolved = await resolveSafeConversationDbPath(conversationsDir, dbFile);
  await assertNoReparsePointChain(conversationsDir, join(conversationsDir, resolved.dbFile), {
    requireRegularFile: true,
    checkFileOwner: options?.checkFileOwner,
  });
  return resolved;
}

function parseOptionalOpaqueId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new Error('invalid identifier');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!OPAQUE_ID_RE.test(trimmed)) {
    throw new Error('invalid identifier');
  }
  return trimmed;
}

function parseOptionalPositiveInt(raw: unknown, fieldName: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100_000) {
    throw new Error(`invalid ${fieldName}`);
  }
  return n;
}

/** 校验 `context_xray_get` IPC 请求参数。 */
export function validateContextXRayPayload(payload: unknown): ValidatedContextXRayRequest {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('invalid context x-ray payload');
  }
  assertNoHandoffPathPayload(payload);
  const rec = payload as Record<string, unknown>;
  const rawRef = rec.convId ?? rec.file;
  const { convId, dbFile } = validateConversationRef(rawRef);

  const includeSubagents = rec.includeSubagents !== false;
  const includeStaticContext = rec.includeStaticContext !== false;
  const redactPrivacy = rec.redactPrivacy !== false;

  let maxHogs = DEFAULT_MAX_CONTEXT_HOGS;
  if (rec.maxHogs !== undefined && rec.maxHogs !== null) {
    const n = Number(rec.maxHogs);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error('invalid maxHogs');
    }
    maxHogs = Math.max(1, Math.min(MAX_CONTEXT_HOGS_LIMIT, Math.floor(n)));
  }

  let tier200kTokens: number | undefined;
  if (rec.tier200kTokens !== undefined && rec.tier200kTokens !== null) {
    const n = Number(rec.tier200kTokens);
    if (!Number.isFinite(n) || n < 10_000 || n > 10_000_000) {
      throw new Error('invalid tier200kTokens');
    }
    tier200kTokens = Math.floor(n);
  }

  let compactionRatio: number | undefined;
  if (rec.compactionRatio !== undefined && rec.compactionRatio !== null) {
    const n = Number(rec.compactionRatio);
    if (!Number.isFinite(n) || n < 0.4 || n > 0.98) {
      throw new Error('invalid compactionRatio');
    }
    compactionRatio = n;
  }

  const workspaceId = parseOptionalOpaqueId(rec.workspaceId);

  return {
    convId,
    dbFile,
    includeSubagents,
    includeStaticContext,
    redactPrivacy,
    maxHogs,
    workspaceId,
    ...(tier200kTokens !== undefined ? { tier200kTokens } : {}),
    ...(compactionRatio !== undefined ? { compactionRatio } : {}),
  };
}

/** 校验 `smart_handoff_build` IPC 请求参数。 */
export function validateSmartHandoffPayload(payload: unknown): ValidatedSmartHandoffRequest {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('invalid smart handoff payload');
  }
  assertNoHandoffPathPayload(payload);
  const rec = payload as Record<string, unknown>;
  const rawRef = rec.convId ?? rec.file;
  const { convId, dbFile } = validateConversationRef(rawRef);

  const fromTurn = parseOptionalPositiveInt(rec.fromTurn, 'fromTurn');
  const toTurn = parseOptionalPositiveInt(rec.toTurn, 'toTurn');
  if (fromTurn !== undefined && toTurn !== undefined && fromTurn > toTurn) {
    throw new Error('fromTurn cannot exceed toTurn');
  }

  let maxChars = DEFAULT_HANDOFF_MAX_CHARS;
  if (rec.maxChars !== undefined && rec.maxChars !== null) {
    const n = Number(rec.maxChars);
    if (!Number.isFinite(n) || n < MIN_HANDOFF_MAX_CHARS) {
      throw new Error(`maxChars must be at least ${MIN_HANDOFF_MAX_CHARS}`);
    }
    maxChars = Math.min(HARD_MAX_HANDOFF_CHARS, Math.floor(n));
  }

  const language: HandoffLanguage = rec.language === 'en' ? 'en' : 'zh-Hans';
  const includeSubagents = rec.includeSubagents !== false;
  const mode: SmartHandoffDeliveryMode =
    rec.mode === 'clipboard' || rec.mode === 'insert' ? rec.mode : 'return';

  const targetId = parseOptionalOpaqueId(rec.targetId) ?? undefined;
  const paneSlotId = parseOptionalOpaqueId(rec.paneSlotId) ?? undefined;

  return {
    convId,
    dbFile,
    ...(fromTurn !== undefined ? { fromTurn } : {}),
    ...(toTurn !== undefined ? { toTurn } : {}),
    maxChars,
    language,
    includeSubagents,
    mode,
    ...(targetId ? { targetId } : {}),
    ...(paneSlotId ? { paneSlotId } : {}),
  };
}

/** IPC 处理器：纯只读生成 10 维 Context X-Ray 报告。 */
export async function getContextXRay(
  payload: unknown,
  ctx: HandoffIpcContext,
): Promise<{ xray: ContextXRayReport }> {
  const req = validateContextXRayPayload(payload);
  const conversationsDir = ctx.getConversationsDir();
  await resolveReadOnlyConversationTarget(conversationsDir, req.dbFile, {
    checkFileOwner: ctx.checkFileOwner,
  });

  let customizationsReport: CustomizationsScanReport | null = null;
  let workspaceDirs: string[] | undefined;

  if (req.includeStaticContext) {
    if (ctx.getCustomizationsReport) {
      customizationsReport = await ctx.getCustomizationsReport(req.workspaceId).catch(() => null);
    }
    if (!customizationsReport && ctx.getWorkspacePaths) {
      const ws = await Promise.resolve(ctx.getWorkspacePaths(req.workspaceId)).catch(() => []);
      if (Array.isArray(ws) && ws.length > 0) {
        workspaceDirs = ws.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      }
    }
  }

  const xray = await inspectConversationContextXRay(conversationsDir, req.dbFile, {
    includeSubagents: req.includeSubagents,
    includeStaticContext: req.includeStaticContext,
    redactPrivacy: req.redactPrivacy,
    maxHogs: req.maxHogs,
    tier200kTokens: req.tier200kTokens ?? DEFAULT_TIER_200K_TOKENS,
    compactionRatio: req.compactionRatio ?? DEFAULT_COMPACTION_RATIO,
    ...(customizationsReport ? { customizationsReport } : {}),
    ...(ctx.getGeminiDir ? { geminiDir: ctx.getGeminiDir() } : {}),
    ...(workspaceDirs ? { workspaceDirs } : {}),
  });

  return { xray };
}

/** IPC 处理器：生成 0-LLM 脱敏智能交接包，并支持安全复制或安全填入（绝不自动发送）。 */
export async function buildSmartHandoff(
  payload: unknown,
  ctx: HandoffIpcContext,
): Promise<{ handoff: SmartHandoffResult; delivered?: HandoffDeliveryOutcome }> {
  const req = validateSmartHandoffPayload(payload);
  const conversationsDir = ctx.getConversationsDir();
  await resolveReadOnlyConversationTarget(conversationsDir, req.dbFile, {
    checkFileOwner: ctx.checkFileOwner,
  });

  const handoff = await generateSmartHandoffFromDir(conversationsDir, req.dbFile, {
    fromTurn: req.fromTurn,
    toTurn: req.toTurn,
    maxChars: req.maxChars,
    language: req.language,
    includeSubagents: req.includeSubagents,
  });

  if (req.mode === 'return') {
    return { handoff };
  }

  if (req.mode === 'clipboard') {
    if (!ctx.writeClipboard) {
      throw new Error('clipboard host unavailable');
    }
    ctx.writeClipboard(handoff.markdown);
    return {
      handoff,
      delivered: {
        mode: 'clipboard',
        inserted: false,
        copiedToClipboard: true,
      },
    };
  }

  // mode === 'insert': 优先安全填入聊天输入框（绝不自动发送），失败自动回退剪贴板
  let fallbackReason = 'no_connected_window';
  if (ctx.insertIntoChat) {
    try {
      const res = await ctx.insertIntoChat(handoff.markdown, {
        ...(req.targetId ? { targetId: req.targetId } : {}),
        ...(req.paneSlotId ? { paneSlotId: req.paneSlotId } : {}),
      });
      if (res?.ok && res.inserted) {
        return {
          handoff,
          delivered: {
            mode: 'insert',
            inserted: true,
            copiedToClipboard: false,
            ...(res.method ? { method: res.method } : {}),
          },
        };
      }
      if (res?.reason) fallbackReason = res.reason;
    } catch (err) {
      fallbackReason = err instanceof Error && err.message ? err.message : 'insert_failed';
    }
  }

  if (ctx.writeClipboard) {
    ctx.writeClipboard(handoff.markdown);
    return {
      handoff,
      delivered: {
        mode: 'clipboard',
        inserted: false,
        copiedToClipboard: true,
        fallbackReason,
      },
    };
  }

  return {
    handoff,
    delivered: {
      mode: 'return',
      inserted: false,
      copiedToClipboard: false,
      fallbackReason,
    },
  };
}

export const handleGetContextXRay = getContextXRay;
export const handleBuildSmartHandoff = buildSmartHandoff;

export type HandoffIpcHandler = (payload: unknown) => Promise<Record<string, unknown>>;

/**
 * 即插即用 IPC 处理函数映射：供 Wave 1 收口集成直接注册到 `ipc-domain-registry` 或 `ipc-router`。
 */
export function createHandoffIpcHandlers(
  ctx: HandoffIpcContext,
): Record<(typeof HANDOFF_IPC_CHANNELS)[keyof typeof HANDOFF_IPC_CHANNELS], HandoffIpcHandler> {
  return {
    [HANDOFF_IPC_CHANNELS.getContextXRay]: async (payload: unknown) =>
      (await getContextXRay(payload, ctx)) as unknown as Record<string, unknown>,
    [HANDOFF_IPC_CHANNELS.buildSmartHandoff]: async (payload: unknown) =>
      (await buildSmartHandoff(payload, ctx)) as unknown as Record<string, unknown>,
  };
}

export const HANDOFF_IPC_DOMAIN = Object.freeze({
  domain: 'handoff',
  channels: HANDOFF_IPC_CHANNELS,
  createHandlers: createHandoffIpcHandlers,
});
