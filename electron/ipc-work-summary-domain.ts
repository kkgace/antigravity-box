/**
 * AntigravityBox — P1-3 本地零 LLM 工作日报/周报与异常会话只读抢救 IPC 功能域（纯 Node，便于单测）。
 *
 * 硬安全边界：
 * 1. 严禁渲染层传入任意磁盘路径字段（`path` / `dbPath` / `stateDir` / `conversationsDir` / `filePath` 等）；
 * 2. 异常会话抢救严格执行受信任 `conversationsDir` 白名单、文件名校验、符号链接拦截与 NTFS 重解析点链校验；
 * 3. 拒绝非单会话数据库（如 `conversation_summaries.db`、`usage-ledger-v2.sqlite`、`state.vscdb`）；
 * 4. 所有只读抢救与账本查询均不写原库，本地人工备注仅原子写入受信任 `stateDir/work-summary-notes.json`；
 * 5. 返回给渲染层的文本与提示均经路径/密钥脱敏，绝不泄露本机绝对路径或凭据。
 */
import { join } from 'node:path';
import type { ApiPricingEntry } from '../core/pricing.js';
import {
  DEFAULT_HANDOFF_MAX_CHARS,
  HARD_MAX_HANDOFF_CHARS,
  MIN_HANDOFF_MAX_CHARS,
  type HandoffLanguage,
} from '../core/smart-handoff.js';
import {
  normalizeConversationFileName,
  resolveSafeConversationDbPath,
} from '../core/conversation-export.js';
import {
  DEFAULT_LOGICAL_DAY_CUTOFF_HOUR,
  MAX_LOGICAL_DAY_CUTOFF_HOUR,
  MIN_LOGICAL_DAY_CUTOFF_HOUR,
  WORK_SUMMARY_NOTES_FILE,
  formatWorkSummaryMarkdown,
  generateWorkSummaryFromStorage,
  getWorkSummaryNote,
  normalizeLogicalDayCutoffHour,
  normalizeWorkSummaryNoteKey,
  normalizeWorkSummaryPeriod,
  readWorkSummaryNotes,
  saveWorkSummaryNote,
  suggestWorkSummaryFileName,
  type WorkSummaryLanguage,
  type WorkSummaryPeriod,
} from '../core/work-summary.js';
import {
  rescueConversationReadOnly,
  scanConversationsHealth,
  type ConversationsHealthScanReport,
  type SessionRescueResult,
} from '../core/session-rescue.js';
import { assertNoReparsePointChain, type ReparsePointChecker } from '../windows/paths.js';
import type { IpcDomainHandler, IpcDomainModule } from './ipc-domain-registry.js';
import { redactWindowsPaths } from './security.js';

export const WORK_SUMMARY_IPC_CHANNELS = Object.freeze({
  generateReport: 'work_summary_report',
  getNote: 'work_summary_note_get',
  saveNote: 'work_summary_note_save',
  exportMarkdown: 'work_summary_export_markdown',
  scanHealth: 'session_rescue_scan_health',
  rescueSession: 'session_rescue_extract',
} as const);

const FORBIDDEN_PATH_PAYLOAD_KEYS = new Set([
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
  'stateDir',
  'conversationsDir',
  'geminiDir',
  'workspacePath',
  'workspacePaths',
  'notesPath',
]);

const RESERVED_NON_CONVERSATION_DB_FILES = new Set([
  'conversation_summaries.db',
  'usage-ledger-v2.sqlite',
  'conversation-search-fts.sqlite',
  'state.vscdb',
  WORK_SUMMARY_NOTES_FILE,
]);

const FORBIDDEN_NON_DB_EXT_RE =
  /\.(?:vscdb|sqlite|sqlite3|db-wal|db-shm|wal|shm|json|jsonc|txt|md|log|js|mjs|cjs|ts|exe|bat|cmd|ps1|lnk|zip)$/i;

const DATE_INPUT_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface WorkSummaryIpcContext {
  getStateDir: () => string;
  getConversationsDir: () => string;
  getPrices?: () => Record<string, ApiPricingEntry>;
  getPrivacyMasked?: () => boolean;
  writeClipboard?: (text: string) => void;
  saveMarkdownFile?: (
    content: string,
    suggestedFileName: string,
  ) => Promise<{ saved: boolean; cancelled?: boolean }>;
  checkFileOwner?: ReparsePointChecker;
}

/** 拒绝渲染层传入任何文件系统路径参数。 */
export function assertNoWorkSummaryPathPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PATH_PAYLOAD_KEYS.has(key) && rec[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件系统路径');
    }
  }
}

/** 严格校验异常会话抢救的目标会话 ID / 文件名（拦截路径穿越、保留库与非法后缀）。 */
export function validateRescueConversationRef(raw: unknown): { convId: string; dbFile: string } {
  if (typeof raw !== 'string') {
    throw new Error('invalid conversation file');
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    RESERVED_NON_CONVERSATION_DB_FILES.has(lower) ||
    FORBIDDEN_NON_DB_EXT_RE.test(lower)
  ) {
    throw new Error('invalid conversation file');
  }
  const dbFile = normalizeConversationFileName(trimmed);
  if (RESERVED_NON_CONVERSATION_DB_FILES.has(dbFile.toLowerCase())) {
    throw new Error('invalid conversation file');
  }
  const convId = dbFile.replace(/\.db$/i, '');
  if (!convId || convId.startsWith('.')) {
    throw new Error('invalid conversation file');
  }
  return { convId, dbFile };
}

/** 受信任目录白名单 + 重解析点链校验：解析只读抢救目标 `.db`。 */
export async function resolveSafeRescueConversationTarget(
  conversationsDir: string,
  rawRef: unknown,
  options?: { checkFileOwner?: ReparsePointChecker },
): Promise<{ dbPath: string; dbFile: string; convId: string }> {
  if (typeof conversationsDir !== 'string' || !conversationsDir.trim()) {
    throw new Error('conversations directory unavailable');
  }
  const { dbFile } = validateRescueConversationRef(rawRef);
  const resolved = await resolveSafeConversationDbPath(conversationsDir, dbFile);
  await assertNoReparsePointChain(conversationsDir, join(conversationsDir, resolved.dbFile), {
    requireRegularFile: true,
    checkFileOwner: options?.checkFileOwner,
  });
  return resolved;
}

function parseOptionalDate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new Error('invalid date');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!DATE_INPUT_RE.test(trimmed)) {
    throw new Error('invalid date format (expected YYYY-MM-DD)');
  }
  return trimmed;
}

function parseCutoffHour(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_LOGICAL_DAY_CUTOFF_HOUR;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_LOGICAL_DAY_CUTOFF_HOUR || n > MAX_LOGICAL_DAY_CUTOFF_HOUR) {
    throw new Error(`cutoffHour must be between ${MIN_LOGICAL_DAY_CUTOFF_HOUR} and ${MAX_LOGICAL_DAY_CUTOFF_HOUR}`);
  }
  return normalizeLogicalDayCutoffHour(n);
}

function parseLanguage(raw: unknown): WorkSummaryLanguage {
  return raw === 'en' ? 'en' : 'zh-Hans';
}

function parseMaxHandoffChars(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_HANDOFF_MAX_CHARS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_HANDOFF_MAX_CHARS) {
    throw new Error(`maxHandoffChars must be at least ${MIN_HANDOFF_MAX_CHARS}`);
  }
  return Math.min(HARD_MAX_HANDOFF_CHARS, Math.floor(n));
}

function sanitizeHealthReportForRenderer(report: ConversationsHealthScanReport): ConversationsHealthScanReport {
  return {
    ...report,
    items: report.items.map((item) => ({
      ...item,
      quickCheckDetail: redactWindowsPaths(item.quickCheckDetail, '[path]'),
      issues: item.issues.map((issue) => ({
        ...issue,
        messageZh: redactWindowsPaths(issue.messageZh, '[路径]'),
        messageEn: redactWindowsPaths(issue.messageEn, '[path]'),
      })),
    })),
  };
}

function sanitizeRescueResultForRenderer(result: SessionRescueResult): SessionRescueResult {
  return {
    ...result,
    health: {
      ...result.health,
      quickCheckDetail: redactWindowsPaths(result.health.quickCheckDetail, '[path]'),
      issues: result.health.issues.map((issue) => ({
        ...issue,
        messageZh: redactWindowsPaths(issue.messageZh, '[路径]'),
        messageEn: redactWindowsPaths(issue.messageEn, '[path]'),
      })),
    },
    warnings: result.warnings.map((w) => redactWindowsPaths(w, '[path]')),
  };
}

export function createWorkSummaryIpcHandlers(
  ctx: WorkSummaryIpcContext,
): Record<(typeof WORK_SUMMARY_IPC_CHANNELS)[keyof typeof WORK_SUMMARY_IPC_CHANNELS], IpcDomainHandler> {
  return {
    [WORK_SUMMARY_IPC_CHANNELS.generateReport]: async (payload: unknown) => {
      assertNoWorkSummaryPathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const period: WorkSummaryPeriod = normalizeWorkSummaryPeriod(rec.period);
      const date = parseOptionalDate(rec.date);
      const cutoffHour = parseCutoffHour(rec.cutoffHour);
      const language = parseLanguage(rec.language ?? rec.locale);
      const privacyMasked =
        typeof rec.privacyMasked === 'boolean'
          ? rec.privacyMasked
          : Boolean(ctx.getPrivacyMasked?.());
      const mergeWorktrees = rec.mergeWorktrees !== false;

      const report = await generateWorkSummaryFromStorage({
        stateDir: ctx.getStateDir(),
        conversationsDir: ctx.getConversationsDir(),
        period,
        date,
        cutoffHour,
        privacyMasked,
        mergeWorktrees,
        enrichFromConversationsDir: rec.enrichFromConversationsDir !== false,
        prices: ctx.getPrices?.(),
        locale: language,
      });

      const markdown = formatWorkSummaryMarkdown(report, {
        locale: language,
        privacyMasked,
      });

      return {
        report,
        markdown,
        suggestedFileName: suggestWorkSummaryFileName(report),
      };
    },

    [WORK_SUMMARY_IPC_CHANNELS.getNote]: async (payload: unknown) => {
      assertNoWorkSummaryPathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const stateDir = ctx.getStateDir();
      if (rec.key === undefined || rec.key === null || rec.key === '') {
        const store = await readWorkSummaryNotes(stateDir);
        return { notes: store.notes, updatedAt: store.updatedAt };
      }
      const period = rec.period === 'week' ? 'week' : rec.period === 'day' ? 'day' : undefined;
      const key = normalizeWorkSummaryNoteKey(rec.key, period);
      const note = await getWorkSummaryNote(stateDir, key, period);
      return { key, note };
    },

    [WORK_SUMMARY_IPC_CHANNELS.saveNote]: async (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('invalid work summary note payload');
      }
      assertNoWorkSummaryPathPayload(payload);
      const rec = payload as Record<string, unknown>;
      const period = rec.period === 'week' ? 'week' : rec.period === 'day' ? 'day' : undefined;
      const key = normalizeWorkSummaryNoteKey(rec.key, period);
      const text = typeof rec.text === 'string' ? rec.text : '';
      const res = await saveWorkSummaryNote(
        ctx.getStateDir(),
        { key, period, text },
        { checkFileOwner: ctx.checkFileOwner },
      );
      return {
        saved: res.saved,
        removed: res.removed,
        key,
        note: res.note,
      };
    },

    [WORK_SUMMARY_IPC_CHANNELS.exportMarkdown]: async (payload: unknown) => {
      assertNoWorkSummaryPathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const period: WorkSummaryPeriod = normalizeWorkSummaryPeriod(rec.period);
      const date = parseOptionalDate(rec.date);
      const cutoffHour = parseCutoffHour(rec.cutoffHour);
      const language = parseLanguage(rec.language ?? rec.locale);
      const privacyMasked =
        typeof rec.privacyMasked === 'boolean'
          ? rec.privacyMasked
          : Boolean(ctx.getPrivacyMasked?.());
      const mergeWorktrees = rec.mergeWorktrees !== false;
      const mode: 'return' | 'clipboard' | 'save' =
        rec.mode === 'clipboard' || rec.mode === 'save' ? rec.mode : 'return';

      const report = await generateWorkSummaryFromStorage({
        stateDir: ctx.getStateDir(),
        conversationsDir: ctx.getConversationsDir(),
        period,
        date,
        cutoffHour,
        privacyMasked,
        mergeWorktrees,
        prices: ctx.getPrices?.(),
        locale: language,
      });

      const markdown = formatWorkSummaryMarkdown(report, {
        locale: language,
        privacyMasked,
      });
      const suggestedFileName = suggestWorkSummaryFileName(report);

      if (mode === 'clipboard') {
        if (!ctx.writeClipboard) {
          throw new Error('clipboard host unavailable');
        }
        ctx.writeClipboard(markdown);
        return {
          markdown,
          suggestedFileName,
          copiedToClipboard: true,
        };
      }

      if (mode === 'save') {
        if (!ctx.saveMarkdownFile) {
          throw new Error('save dialog host unavailable');
        }
        const savedRes = await ctx.saveMarkdownFile(markdown, suggestedFileName);
        return {
          markdown,
          suggestedFileName,
          saved: savedRes.saved === true,
          cancelled: savedRes.cancelled === true,
        };
      }

      return {
        markdown,
        suggestedFileName,
        report,
      };
    },

    [WORK_SUMMARY_IPC_CHANNELS.scanHealth]: async (payload: unknown) => {
      assertNoWorkSummaryPathPayload(payload);
      const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      let maxFiles: number | undefined;
      if (rec.maxFiles !== undefined && rec.maxFiles !== null) {
        const n = Number(rec.maxFiles);
        if (!Number.isFinite(n) || n < 1) throw new Error('invalid maxFiles');
        maxFiles = Math.min(2000, Math.floor(n));
      }
      const conversationsDir = ctx.getConversationsDir();
      const rawReport = await scanConversationsHealth(conversationsDir, {
        ...(maxFiles !== undefined ? { maxFiles } : {}),
      });
      return {
        health: sanitizeHealthReportForRenderer(rawReport),
      };
    },

    [WORK_SUMMARY_IPC_CHANNELS.rescueSession]: async (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('invalid session rescue payload');
      }
      assertNoWorkSummaryPathPayload(payload);
      const rec = payload as Record<string, unknown>;
      const rawRef = rec.convId ?? rec.file;
      const conversationsDir = ctx.getConversationsDir();
      const resolved = await resolveSafeRescueConversationTarget(conversationsDir, rawRef, {
        checkFileOwner: ctx.checkFileOwner,
      });

      const language: HandoffLanguage = rec.language === 'en' ? 'en' : 'zh-Hans';
      const maxHandoffChars = parseMaxHandoffChars(rec.maxHandoffChars);
      const includeThinking = rec.includeThinking !== false;
      const deliveryMode: 'return' | 'clipboard_markdown' | 'clipboard_handoff' | 'save_markdown' =
        rec.deliveryMode === 'clipboard_markdown' ||
        rec.deliveryMode === 'clipboard_handoff' ||
        rec.deliveryMode === 'save_markdown'
          ? rec.deliveryMode
          : 'return';

      const rawRescue = await rescueConversationReadOnly(resolved.dbPath, {
        language,
        maxHandoffChars,
        includeThinking,
      });
      const rescue = sanitizeRescueResultForRenderer(rawRescue);

      if (deliveryMode === 'clipboard_markdown') {
        if (!ctx.writeClipboard) throw new Error('clipboard host unavailable');
        ctx.writeClipboard(rescue.markdown);
        return { rescue, copiedToClipboard: true, copiedKind: 'markdown' };
      }

      if (deliveryMode === 'clipboard_handoff') {
        if (!ctx.writeClipboard) throw new Error('clipboard host unavailable');
        ctx.writeClipboard(rescue.handoff.markdown);
        return { rescue, copiedToClipboard: true, copiedKind: 'handoff' };
      }

      if (deliveryMode === 'save_markdown') {
        if (!ctx.saveMarkdownFile) throw new Error('save dialog host unavailable');
        const savedRes = await ctx.saveMarkdownFile(rescue.markdown, rescue.suggestedFileName);
        return {
          rescue,
          saved: savedRes.saved === true,
          cancelled: savedRes.cancelled === true,
        };
      }

      return { rescue };
    },
  };
}

/** 遵循 Wave 0 `ipc-domain-registry.ts` 协议的功能域工厂函数。 */
export function createWorkSummaryIpcDomain(ctx: WorkSummaryIpcContext): IpcDomainModule {
  return {
    domain: 'work-summary',
    handlers: createWorkSummaryIpcHandlers(ctx),
  };
}

export const WORK_SUMMARY_IPC_DOMAIN = Object.freeze({
  domain: 'work-summary',
  channels: WORK_SUMMARY_IPC_CHANNELS,
  createHandlers: createWorkSummaryIpcHandlers,
  createDomain: createWorkSummaryIpcDomain,
});
