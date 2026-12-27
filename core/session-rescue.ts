/**
 * AntigravityBox — P1-3 异常/截断会话纯只读健康检查与抢救提取器（Session Rescue）。
 *
 * 铁律（硬安全与只读边界）：
 * 1. 绝对禁止对官方 `~/.gemini/antigravity/conversations/*.db`（及其 `-wal`/`-shm`）执行任何写操作；
 * 2. 所有 SQLite 打开强制使用 `new DatabaseSync(dbPath, { readOnly: true })` + `PRAGMA query_only = ON`；
 * 3. 若 SQLite 连只读打开都失败（零字节、截断头、页损坏、`SQLITE_NOTADB` / `SQLITE_CORRUPT`），
 *    自动退回纯只读文件句柄（`open(path, 'r')`）分块字节流扫描，尽可能抢救可读文本与报错片段；
 * 4. 逐行/逐帧宽容提取：遇损坏 Protobuf 帧跳过并计数，绝不中断抢救流程；
 * 5. 强制全量脱敏（复用 `redactSensitiveText` + `redactHandoffText`），同时输出：
 *    (a) 完整可读 Markdown 抢救稿；
 *    (b) 与 `core/smart-handoff.ts` 完全兼容的紧凑交接摘要（可直接粘贴开新会话继续干活）。
 */
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeVarint64, skipProtobufField } from './protobuf.js';
import {
  decodeReadableUtf8,
  extractPlannerResponse,
  extractToolOutputText,
  extractUserInputText,
  parseChatToolCallMessage,
  parseLenientProtobufFields,
  redactSensitiveText,
  resolveSafeConversationDbPath,
  type ConversationStepRecord,
  type ConversationToolCall,
  type ExtractedConversation,
} from './conversation-export.js';
import {
  EXACT_UUID_RE,
  TRANSPARENT_HANDOFF_STEP_TYPES,
  parseLatestGenMetadataBlob,
  parseStepMetadataBlob,
} from './hud/step-parser.js';
import { resolveDatabaseModelFullName } from './usage-types.js';
import {
  DEFAULT_HANDOFF_MAX_CHARS,
  buildSmartHandoffFromConversation,
  redactHandoffText,
  type HandoffLanguage,
  type HandoffRedactionStats,
  type SmartHandoffResult,
} from './smart-handoff.js';
import { assertNoReparsePointChain, type ReparsePointChecker } from '../windows/paths.js';

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const SQLITE_MIN_HEADER_BYTES = 100;
const MAX_STEP_BLOB_BYTES = 512 * 1024;
const MAX_GEN_BLOB_BYTES = 256 * 1024;
const MAX_STEPS_RESCUE = 5000;
const DEFAULT_MAX_RAW_SCAN_BYTES = 32 * 1024 * 1024; // 32 MB bounded read-only scan
const RAW_SCAN_CHUNK_BYTES = 256 * 1024;
const RAW_SCAN_OVERLAP_BYTES = 4096;
const MAX_RAW_FRAGMENTS = 160;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

export type ConversationHealthStatus = 'healthy' | 'warning' | 'corrupted';

export type ConversationHealthIssueCode =
  | 'zero_byte_file'
  | 'truncated_header'
  | 'invalid_sqlite_header'
  | 'sqlite_open_failed'
  | 'sqlite_quick_check_failed'
  | 'missing_steps_table'
  | 'missing_gen_metadata_table'
  | 'steps_query_failed'
  | 'corrupted_protobuf_frames'
  | 'steps_order_anomaly'
  | 'empty_steps_with_wal';

export interface ConversationHealthIssue {
  code: ConversationHealthIssueCode;
  severity: 'warning' | 'error';
  messageZh: string;
  messageEn: string;
}

export interface ConversationHealthItem {
  convId: string;
  dbFile: string;
  status: ConversationHealthStatus;
  sizeBytes: number;
  mtimeMs: number;
  hasWal: boolean;
  walSizeBytes: number;
  quickCheckOk: boolean;
  quickCheckDetail: string;
  hasStepsTable: boolean;
  hasGenMetadataTable: boolean;
  stepCount: number;
  totalFrameCount: number;
  corruptedFrameCount: number;
  issues: ConversationHealthIssue[];
  rescuable: boolean;
}

export interface ConversationsHealthScanReport {
  schemaVersion: 1;
  scannedAt: number;
  durationMs: number;
  totalCount: number;
  healthyCount: number;
  warningCount: number;
  corruptedCount: number;
  items: ConversationHealthItem[];
}

export interface ScanConversationsHealthOptions {
  maxFiles?: number;
  signal?: AbortSignal;
}

export type SessionRescueMode = 'sqlite_readonly' | 'sqlite_partial_plus_raw' | 'raw_byte_scan' | 'empty';

export interface RescuedErrorSnippet {
  stepIdx: number | null;
  source: string;
  text: string;
}

export interface RescuedToolSummary {
  stepIdx: number | null;
  name: string;
  argumentsPreview?: string;
  outputPreview?: string;
  failed: boolean;
}

export interface RescuedTurnEntry {
  stepIdx: number | null;
  role: 'user' | 'assistant' | 'tool' | 'error' | 'fragment';
  timestampSeconds: number | null;
  model?: string;
  text: string;
  thinking?: string;
  toolName?: string;
}

export interface SessionRescueStats {
  totalRowsScanned: number;
  salvagedSteps: number;
  userPrompts: number;
  assistantReplies: number;
  toolSummaries: number;
  errorSnippets: number;
  rawFragments: number;
  corruptedFramesSkipped: number;
  corruptedRowsSkipped: number;
}

export interface SessionRescueResult {
  schemaVersion: 1;
  readOnlyGuaranteed: true;
  rescuedAt: string;
  convId: string;
  dbFile: string;
  title: string;
  primaryModel: string;
  language: HandoffLanguage;
  health: ConversationHealthItem;
  mode: SessionRescueMode;
  stats: SessionRescueStats;
  entries: RescuedTurnEntry[];
  toolSummaries: RescuedToolSummary[];
  errorSnippets: RescuedErrorSnippet[];
  markdown: string;
  suggestedFileName: string;
  handoff: SmartHandoffResult;
  redaction: HandoffRedactionStats;
  warnings: string[];
}

export interface RescueConversationOptions {
  language?: HandoffLanguage;
  maxHandoffChars?: number;
  maxRawScanBytes?: number;
  includeThinking?: boolean;
}

const ERROR_SNIPPET_RE =
  /(?:\b(?:error|typeerror|syntaxerror|referenceerror|rangeerror|assertionerror|exception|failed|failure|fatal|panic|enoent|eacces|eperm|etimedout|econnrefused|sqlite_corrupt|sqlite_notadb|err_[a-z0-9_]+)\b|exit\s+code\s+[1-9]\d*|退出码\s*[1-9]\d*|报错|失败|异常|崩溃)/i;

const SQLITE_BOILERPLATE_RE =
  /^(?:SQLite format 3|CREATE\s+(?:TABLE|INDEX|TRIGGER|VIRTUAL\s+TABLE)\b|sqlite_autoindex_|sqlite_sequence|table(?:steps|gen_metadata|trajectory_meta))/i;

const NOISE_FRAGMENT_RE =
  /^(?:CORTEX_STEP_[A-Z0-9_]+|CASCADE_[A-Z0-9_]+|MODEL_PLACEHOLDER_[A-Z0-9_]+|[\d\s.,:;_\-/\\|+*=()[\]{}]+)$/;

function toUint8Array(val: unknown): Uint8Array | null {
  if (val instanceof Uint8Array && val.byteLength > 0) return val;
  if (Buffer.isBuffer(val) && val.byteLength > 0) return val;
  return null;
}

/**
 * 严格校验单帧 Protobuf 二进制载荷是否完整、无截断或非法 wireType。
 */
export function inspectProtobufFrameHealth(buf: Uint8Array | Buffer | null | undefined): {
  valid: boolean;
  fieldCount: number;
  reason?: string;
} {
  if (!buf || buf.byteLength === 0) {
    return { valid: true, fieldCount: 0 };
  }
  const data = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const cursor = { pos: 0 };
  let fieldCount = 0;

  while (cursor.pos < data.length && fieldCount < 4096) {
    const startPos = cursor.pos;
    const rawTag = decodeVarint64(data, cursor);
    if (cursor.pos === startPos) {
      return { valid: false, fieldCount, reason: 'truncated_tag_varint' };
    }
    if (rawTag === 0n || rawTag > 0xffffffffn) {
      return { valid: false, fieldCount, reason: 'invalid_tag_value' };
    }
    const tag = Number(rawTag);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNum < 1 || fieldNum > 536_870_911) {
      return { valid: false, fieldCount, reason: 'invalid_field_number' };
    }

    if (wireType === 0) {
      const valStart = cursor.pos;
      decodeVarint64(data, cursor);
      if (cursor.pos === valStart) {
        return { valid: false, fieldCount, reason: 'truncated_varint_value' };
      }
      // Verify last byte of varint did not have continuation bit set (truncated at EOF)
      if ((data[cursor.pos - 1]! & 0x80) !== 0) {
        return { valid: false, fieldCount, reason: 'unterminated_varint' };
      }
    } else if (wireType === 2) {
      const lenStart = cursor.pos;
      const rawLen = decodeVarint64(data, cursor);
      if (cursor.pos === lenStart || (data[cursor.pos - 1]! & 0x80) !== 0) {
        return { valid: false, fieldCount, reason: 'truncated_length_varint' };
      }
      if (rawLen > BigInt(data.length - cursor.pos)) {
        return { valid: false, fieldCount, reason: 'truncated_length_delimited_payload' };
      }
      cursor.pos += Number(rawLen);
    } else if (wireType === 1 || wireType === 5) {
      if (!skipProtobufField(data, cursor, wireType)) {
        return { valid: false, fieldCount, reason: 'truncated_fixed_field' };
      }
    } else {
      return { valid: false, fieldCount, reason: `invalid_wire_type_${wireType}` };
    }

    fieldCount += 1;
  }

  return { valid: true, fieldCount };
}

async function readFileHeaderBytes(filePath: string, maxBytes = SQLITE_MIN_HEADER_BYTES): Promise<Buffer> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * 纯只读检查单个会话 `.db` 文件的健康度（绝不写原库）。
 */
export async function checkConversationFileHealth(dbPath: string): Promise<ConversationHealthItem> {
  const dbFile = basename(dbPath);
  const convId = dbFile.replace(/\.db$/i, '');
  const issues: ConversationHealthIssue[] = [];

  const st = await lstat(dbPath).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    return {
      convId,
      dbFile,
      status: 'corrupted',
      sizeBytes: 0,
      mtimeMs: 0,
      hasWal: false,
      walSizeBytes: 0,
      quickCheckOk: false,
      quickCheckDetail: 'not a regular file',
      hasStepsTable: false,
      hasGenMetadataTable: false,
      stepCount: 0,
      totalFrameCount: 0,
      corruptedFrameCount: 0,
      issues: [
        {
          code: 'sqlite_open_failed',
          severity: 'error',
          messageZh: '文件不存在、非普通文件或为符号链接',
          messageEn: 'File is missing, not a regular file, or a symbolic link',
        },
      ],
      rescuable: false,
    };
  }

  const walSt = await lstat(`${dbPath}-wal`).catch(() => null);
  const hasWal = Boolean(walSt && walSt.isFile() && !walSt.isSymbolicLink());
  const walSizeBytes = hasWal && walSt ? walSt.size : 0;

  if (st.size === 0) {
    return {
      convId,
      dbFile,
      status: 'corrupted',
      sizeBytes: 0,
      mtimeMs: st.mtimeMs,
      hasWal,
      walSizeBytes,
      quickCheckOk: false,
      quickCheckDetail: 'zero-byte file',
      hasStepsTable: false,
      hasGenMetadataTable: false,
      stepCount: 0,
      totalFrameCount: 0,
      corruptedFrameCount: 0,
      issues: [
        {
          code: 'zero_byte_file',
          severity: 'error',
          messageZh: '会话数据库为零字节空文件（疑似异常退出或磁盘写满截断）',
          messageEn: 'Conversation database is a zero-byte file (likely truncated during crash)',
        },
      ],
      rescuable: hasWal && walSizeBytes > 0,
    };
  }

  // Pure read-only header check before touching SQLite
  const header = await readFileHeaderBytes(dbPath, SQLITE_MIN_HEADER_BYTES).catch(() => Buffer.alloc(0));
  if (header.length < SQLITE_MIN_HEADER_BYTES) {
    issues.push({
      code: 'truncated_header',
      severity: 'error',
      messageZh: `文件头截断（仅 ${header.length} 字节，低于 SQLite 100 字节文件头要求）`,
      messageEn: `Truncated header (${header.length} bytes, below SQLite 100-byte minimum)`,
    });
    return {
      convId,
      dbFile,
      status: 'corrupted',
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      hasWal,
      walSizeBytes,
      quickCheckOk: false,
      quickCheckDetail: 'truncated header',
      hasStepsTable: false,
      hasGenMetadataTable: false,
      stepCount: 0,
      totalFrameCount: 0,
      corruptedFrameCount: 0,
      issues,
      rescuable: st.size > 0 || walSizeBytes > 0,
    };
  }

  if (!header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
    issues.push({
      code: 'invalid_sqlite_header',
      severity: 'error',
      messageZh: 'SQLite 文件头魔数损坏，已标记为损坏（可尝试原始字节流只读抢救）',
      messageEn: 'Invalid SQLite magic header (raw byte read-only rescue may still salvage text)',
    });
    return {
      convId,
      dbFile,
      status: 'corrupted',
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      hasWal,
      walSizeBytes,
      quickCheckOk: false,
      quickCheckDetail: 'invalid SQLite header magic',
      hasStepsTable: false,
      hasGenMetadataTable: false,
      stepCount: 0,
      totalFrameCount: 0,
      corruptedFrameCount: 0,
      issues,
      rescuable: true,
    };
  }

  let db: DatabaseSync | null = null;
  let quickCheckOk = false;
  let quickCheckDetail = '';
  let hasStepsTable = false;
  let hasGenMetadataTable = false;
  let stepCount = 0;
  let totalFrameCount = 0;
  let corruptedFrameCount = 0;
  let fatalError = false;

  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON;');
      db.exec('PRAGMA busy_timeout = 1000;');
    } catch {
      // ignore pragma error
    }

    // 1) PRAGMA quick_check
    try {
      const qcRows = db.prepare('PRAGMA quick_check(1)').all() as Array<Record<string, unknown>>;
      const firstVal = qcRows[0] ? String(Object.values(qcRows[0])[0] ?? '') : '';
      if (firstVal.toLowerCase() === 'ok') {
        quickCheckOk = true;
        quickCheckDetail = 'ok';
      } else {
        quickCheckOk = false;
        quickCheckDetail = firstVal || 'quick_check failed';
        fatalError = true;
        issues.push({
          code: 'sqlite_quick_check_failed',
          severity: 'error',
          messageZh: `SQLite PRAGMA quick_check 异常：${redactSensitiveText(quickCheckDetail)}`,
          messageEn: `SQLite PRAGMA quick_check failed: ${redactSensitiveText(quickCheckDetail)}`,
        });
      }
    } catch (err) {
      quickCheckOk = false;
      quickCheckDetail = err instanceof Error ? err.message : String(err);
      fatalError = true;
      issues.push({
        code: 'sqlite_quick_check_failed',
        severity: 'error',
        messageZh: `SQLite quick_check 执行失败：${redactSensitiveText(quickCheckDetail)}`,
        messageEn: `SQLite quick_check threw: ${redactSensitiveText(quickCheckDetail)}`,
      });
    }

    // 2) Inspect schema tables
    try {
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name?: string }>;
      const tableSet = new Set(tableRows.map((r) => String(r.name ?? '')));
      hasStepsTable = tableSet.has('steps');
      hasGenMetadataTable = tableSet.has('gen_metadata');

      if (!hasStepsTable) {
        fatalError = true;
        issues.push({
          code: 'missing_steps_table',
          severity: 'error',
          messageZh: '缺少核心 `steps` 表，无法按标准结构解析会话轮次',
          messageEn: 'Missing core `steps` table in conversation database',
        });
      }
    } catch (err) {
      fatalError = true;
      const msg = err instanceof Error ? err.message : String(err);
      issues.push({
        code: 'steps_query_failed',
        severity: 'error',
        messageZh: `读取数据库表结构失败：${redactSensitiveText(msg)}`,
        messageEn: `Failed to inspect database schema: ${redactSensitiveText(msg)}`,
      });
    }

    // 3) Inspect steps rows & Protobuf frame health
    if (hasStepsTable) {
      try {
        const colRows = db.prepare('PRAGMA table_info(steps)').all() as Array<{ name?: string }>;
        const colSet = new Set(colRows.map((c) => String(c.name ?? '')));
        const selectCols: string[] = [];
        if (colSet.has('idx')) selectCols.push('idx');
        if (colSet.has('step_type')) selectCols.push('step_type');
        for (const blobCol of ['metadata', 'step_payload', 'data', 'render_info']) {
          if (colSet.has(blobCol)) {
            selectCols.push(
              `CASE WHEN length(${blobCol}) <= ${MAX_STEP_BLOB_BYTES} THEN ${blobCol} ELSE substr(${blobCol}, 1, ${MAX_STEP_BLOB_BYTES}) END AS ${blobCol}`,
            );
          }
        }
        if (selectCols.length === 0) {
          fatalError = true;
          issues.push({
            code: 'steps_query_failed',
            severity: 'error',
            messageZh: '`steps` 表缺少可读列',
            messageEn: '`steps` table has no readable columns',
          });
        } else {
          const orderSql = colSet.has('idx') ? 'ORDER BY idx ASC' : '';
          let prevIdx: number | null = null;
          let orderAnomaly = false;
          for (const row of db
            .prepare(`SELECT ${selectCols.join(', ')} FROM steps ${orderSql} LIMIT ${MAX_STEPS_RESCUE}`)
            .iterate() as Iterable<Record<string, unknown>>) {
            stepCount += 1;
            if (colSet.has('idx')) {
              const curIdx = Number(row.idx);
              if (!Number.isFinite(curIdx) || curIdx < 0 || (prevIdx !== null && curIdx < prevIdx)) {
                orderAnomaly = true;
              }
              prevIdx = curIdx;
            }
            for (const blobCol of ['metadata', 'step_payload', 'data', 'render_info']) {
              const blob = toUint8Array(row[blobCol]);
              if (!blob) continue;
              totalFrameCount += 1;
              const check = inspectProtobufFrameHealth(blob);
              if (!check.valid) {
                corruptedFrameCount += 1;
              }
            }
          }

          if (corruptedFrameCount > 0) {
            issues.push({
              code: 'corrupted_protobuf_frames',
              severity: 'warning',
              messageZh: `检测到 ${corruptedFrameCount} 个损坏或截断的 Protobuf 帧（可跳过坏帧只读抢救其余轮次）`,
              messageEn: `Detected ${corruptedFrameCount} corrupted/truncated Protobuf frame(s) (other turns can be salvaged read-only)`,
            });
          }
          if (orderAnomaly) {
            issues.push({
              code: 'steps_order_anomaly',
              severity: 'warning',
              messageZh: '检测到步骤序号乱序或异常负值',
              messageEn: 'Detected out-of-order or negative step indices',
            });
          }
          if (stepCount > 0 && !hasGenMetadataTable) {
            issues.push({
              code: 'missing_gen_metadata_table',
              severity: 'warning',
              messageZh: '缺少 `gen_metadata` 表，模型与 Token 统计可能不完整',
              messageEn: 'Missing `gen_metadata` table; model and token stats may be incomplete',
            });
          }
          if (stepCount === 0 && hasWal && walSizeBytes > 0) {
            issues.push({
              code: 'empty_steps_with_wal',
              severity: 'warning',
              messageZh: '主库 `steps` 为空但存在未合并 `-wal` 日志文件，可尝试只读抢救',
              messageEn: 'Main `steps` table is empty while a non-empty `-wal` file exists',
            });
          }
        }
      } catch (err) {
        fatalError = true;
        const msg = err instanceof Error ? err.message : String(err);
        issues.push({
          code: 'steps_query_failed',
          severity: 'error',
          messageZh: `读取 steps 表时发生 SQLite 错误：${redactSensitiveText(msg)}`,
          messageEn: `SQLite error while scanning steps table: ${redactSensitiveText(msg)}`,
        });
      }
    }

    // 4) Also check gen_metadata protobuf frames if table exists
    if (hasGenMetadataTable && !fatalError) {
      try {
        for (const row of db
          .prepare(
            `SELECT CASE WHEN length(data) <= ${MAX_GEN_BLOB_BYTES} THEN data ELSE substr(data, 1, ${MAX_GEN_BLOB_BYTES}) END AS data FROM gen_metadata WHERE data IS NOT NULL LIMIT 1000`,
          )
          .iterate() as Iterable<{ data?: unknown }>) {
          const blob = toUint8Array(row.data);
          if (!blob) continue;
          totalFrameCount += 1;
          if (!inspectProtobufFrameHealth(blob).valid) {
            corruptedFrameCount += 1;
          }
        }
        if (corruptedFrameCount > 0 && !issues.some((i) => i.code === 'corrupted_protobuf_frames')) {
          issues.push({
            code: 'corrupted_protobuf_frames',
            severity: 'warning',
            messageZh: `检测到 ${corruptedFrameCount} 个损坏或截断的 Protobuf 帧`,
            messageEn: `Detected ${corruptedFrameCount} corrupted/truncated Protobuf frame(s)`,
          });
        }
      } catch {
        // non-fatal for gen_metadata scan
      }
    }
  } catch (err) {
    fatalError = true;
    const msg = err instanceof Error ? err.message : String(err);
    quickCheckDetail = msg;
    issues.push({
      code: 'sqlite_open_failed',
      severity: 'error',
      messageZh: `只读打开 SQLite 失败：${redactSensitiveText(msg)}`,
      messageEn: `Read-only SQLite open failed: ${redactSensitiveText(msg)}`,
    });
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }

  const status: ConversationHealthStatus = fatalError
    ? 'corrupted'
    : issues.length > 0
      ? 'warning'
      : 'healthy';

  return {
    convId,
    dbFile,
    status,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    hasWal,
    walSizeBytes,
    quickCheckOk,
    quickCheckDetail,
    hasStepsTable,
    hasGenMetadataTable,
    stepCount,
    totalFrameCount,
    corruptedFrameCount,
    issues,
    rescuable: st.size > 0 || walSizeBytes > 0,
  };
}

/**
 * 批量扫描指定 `conversationsDir` 下所有 `*.db` 会话数据库的健康状态（纯只读、跳过符号链接与索引库）。
 */
export async function scanConversationsHealth(
  conversationsDir: string,
  options: ScanConversationsHealthOptions = {},
): Promise<ConversationsHealthScanReport> {
  const t0 = Date.now();
  const maxFiles =
    typeof options.maxFiles === 'number' && Number.isFinite(options.maxFiles) && options.maxFiles > 0
      ? Math.min(2000, Math.floor(options.maxFiles))
      : 500;

  let entries: string[] = [];
  try {
    entries = await readdir(conversationsDir);
  } catch {
    return {
      schemaVersion: 1,
      scannedAt: Math.floor(Date.now() / 1000),
      durationMs: Date.now() - t0,
      totalCount: 0,
      healthyCount: 0,
      warningCount: 0,
      corruptedCount: 0,
      items: [],
    };
  }

  const dbFiles = entries
    .filter((name) => name.toLowerCase().endsWith('.db') && name.toLowerCase() !== 'conversation_summaries.db')
    .slice(0, maxFiles);

  const items: ConversationHealthItem[] = [];
  for (const file of dbFiles) {
    if (options.signal?.aborted) break;
    const fullPath = join(conversationsDir, file);
    const st = await lstat(fullPath).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;
    const item = await checkConversationFileHealth(fullPath);
    items.push(item);
  }

  const statusRank: Record<ConversationHealthStatus, number> = {
    corrupted: 0,
    warning: 1,
    healthy: 2,
  };
  items.sort(
    (a, b) =>
      statusRank[a.status] - statusRank[b.status] ||
      b.corruptedFrameCount - a.corruptedFrameCount ||
      b.mtimeMs - a.mtimeMs ||
      a.dbFile.localeCompare(b.dbFile),
  );

  let healthyCount = 0;
  let warningCount = 0;
  let corruptedCount = 0;
  for (const it of items) {
    if (it.status === 'corrupted') corruptedCount += 1;
    else if (it.status === 'warning') warningCount += 1;
    else healthyCount += 1;
  }

  return {
    schemaVersion: 1,
    scannedAt: Math.floor(Date.now() / 1000),
    durationMs: Date.now() - t0,
    totalCount: items.length,
    healthyCount,
    warningCount,
    corruptedCount,
    items,
  };
}

function isReadableTextByte(b: number): boolean {
  return (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d || b >= 0x80;
}

function isUsefulSalvagedFragment(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 10) return false;
  if (EXACT_UUID_RE.test(cleaned)) return false;
  if (/^[0-9a-f]{24,}$/i.test(cleaned)) return false;
  if (SQLITE_BOILERPLATE_RE.test(cleaned)) return false;
  if (NOISE_FRAGMENT_RE.test(cleaned)) return false;
  // Require meaningful letter or CJK content
  const meaningfulChars = (cleaned.match(/[A-Za-z\u4e00-\u9fff]/g) ?? []).length;
  if (meaningfulChars < 4) return false;
  if (meaningfulChars / cleaned.length < 0.25) return false;
  return true;
}

/**
 * 纯只读原始文件字节流扫描回退：
 * 当 SQLite 文件头损坏、截断或 B-Tree 损坏导致无法通过 SQLite 正常查询时，
 * 仅以 `open(filePath, 'r')` 分块读取字节，从中抢救嵌入式 Protobuf UTF-8 帧与可读文本片段。
 */
async function scanRawFileBytesForFragments(
  filePath: string,
  maxBytes: number,
  outFragments: string[],
  seenLower: Set<string>,
): Promise<number> {
  const st = await lstat(filePath).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size === 0) return 0;

  const limit = Math.min(st.size, Math.max(4096, maxBytes));
  const fh = await open(filePath, 'r');
  let offset = 0;
  let added = 0;

  const pushCandidate = (raw: string) => {
    if (outFragments.length >= MAX_RAW_FRAGMENTS) return;
    // Strip NUL and stray ASCII control bytes (except \t, \n, \r) so protobuf tag/length noise cannot pollute text
    const cleaned = raw
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
      .replace(/\r\n/g, '\n')
      .trim();
    if (!isUsefulSalvagedFragment(cleaned)) return;
    const clipped = cleaned.length > 1500 ? `${cleaned.slice(0, 1500)}…` : cleaned;
    const key = clipped.replace(/\s+/g, ' ').toLowerCase();
    if (seenLower.has(key)) return;
    // Skip if already covered as a substring of a previously captured longer fragment
    for (const prev of seenLower) {
      if (prev.length >= key.length && prev.includes(key)) return;
    }
    seenLower.add(key);
    outFragments.push(clipped);
    added += 1;
  };

  try {
    const buf = Buffer.allocUnsafe(RAW_SCAN_CHUNK_BYTES);
    while (offset < limit && outFragments.length < MAX_RAW_FRAGMENTS) {
      const toRead = Math.min(RAW_SCAN_CHUNK_BYTES, limit - offset);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const chunk = buf.subarray(0, bytesRead);

      // Pass 1: Maximal contiguous printable UTF-8 runs FIRST so full tokens/URLs/sentences stay intact for redaction
      let runStart = -1;
      for (let i = 0; i <= chunk.length && outFragments.length < MAX_RAW_FRAGMENTS; i += 1) {
        const ok = i < chunk.length && isReadableTextByte(chunk[i]!);
        if (ok && runStart < 0) {
          runStart = i;
        } else if (!ok && runStart >= 0) {
          const runLen = i - runStart;
          if (runLen >= 14) {
            const decoded = UTF8_DECODER.decode(chunk.subarray(runStart, Math.min(i, runStart + 4096)));
            if (!decoded.includes('\ufffd') || (decoded.match(/\ufffd/g)?.length ?? 0) <= 1) {
              pushCandidate(decoded);
            }
          }
          runStart = -1;
        }
      }

      // Pass 2: Probe embedded length-delimited Protobuf UTF-8 fields (tags 0x0a, 0x12, 0x1a, 0x32)
      // Skip tags whose preceding byte is a printable ASCII char so we never slice mid-sentence/mid-token.
      for (let i = 0; i < chunk.length - 4 && outFragments.length < MAX_RAW_FRAGMENTS; i += 1) {
        const b = chunk[i]!;
        if (b !== 0x0a && b !== 0x12 && b !== 0x1a && b !== 0x32) continue;
        if (b === 0x32 && i > 0 && chunk[i - 1]! >= 0x20 && chunk[i - 1]! <= 0x7e) continue;
        const cur = { pos: i + 1 };
        const rawLen = decodeVarint64(chunk, cur);
        if (cur.pos === i + 1 || rawLen < 12n || rawLen > 8192n) continue;
        const len = Number(rawLen);
        if (cur.pos + len > chunk.length) continue;
        const slice = chunk.subarray(cur.pos, cur.pos + len);
        const decoded = decodeReadableUtf8(slice, 4096);
        if (decoded && isUsefulSalvagedFragment(decoded)) {
          pushCandidate(decoded);
          i = cur.pos + len - 1;
        }
      }

      if (bytesRead < toRead || offset + bytesRead >= limit) break;
      const step = Math.max(1, bytesRead - RAW_SCAN_OVERLAP_BYTES);
      offset += step;
    }
  } finally {
    await fh.close();
  }

  return added;
}

function extractToolCallFromMeta(metaBuf: Uint8Array | null): ConversationToolCall | null {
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

function extractErrorLinesFromText(raw: string): string[] {
  if (!raw) return [];
  const hits: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length < 6) continue;
    if (ERROR_SNIPPET_RE.test(trimmed)) {
      hits.push(trimmed.length > 260 ? `${trimmed.slice(0, 259)}…` : trimmed);
      if (hits.length >= 6) break;
    }
  }
  return hits;
}

function formatIsoTime(tsSec: number | null | undefined): string {
  if (!tsSec || !Number.isFinite(tsSec) || tsSec <= 0) return '—';
  const d = new Date(tsSec * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : '—';
}

function renderRescueMarkdown(params: {
  convId: string;
  dbFile: string;
  title: string;
  primaryModel: string;
  language: HandoffLanguage;
  health: ConversationHealthItem;
  mode: SessionRescueMode;
  stats: SessionRescueStats;
  entries: readonly RescuedTurnEntry[];
  toolSummaries: readonly RescuedToolSummary[];
  errorSnippets: readonly RescuedErrorSnippet[];
  warnings: readonly string[];
}): string {
  const isEn = params.language === 'en';
  const lines: string[] = [];

  lines.push(
    isEn
      ? `# Read-Only Session Rescue — ${params.title || params.convId}`
      : `# 异常会话只读抢救报告 — ${params.title || params.convId}`,
  );
  lines.push('');
  lines.push(
    isEn
      ? `- **Conversation**: \`${params.convId}\` (\`${params.dbFile}\`)`
      : `- **目标会话**：\`${params.convId}\`（\`${params.dbFile}\`）`,
  );
  lines.push(
    isEn
      ? `- **Read-Only Guarantee**: Original database was NEVER modified (opened read-only / raw byte stream)`
      : `- **只读安全声明**：全程严格只读访问，原会话数据库零字节修改`,
  );
  lines.push(
    isEn
      ? `- **Health Status**: \`${params.health.status}\` · **Recovery Mode**: \`${params.mode}\`${params.primaryModel ? ` · **Primary Model**: \`${params.primaryModel}\`` : ''}`
      : `- **健康状态**：\`${params.health.status}\` · **抢救模式**：\`${params.mode}\`${params.primaryModel ? ` · **主模型**：\`${params.primaryModel}\`` : ''}`,
  );
  lines.push(
    isEn
      ? `- **Salvage Stats**: ${params.stats.userPrompts} user prompts · ${params.stats.assistantReplies} assistant replies · ${params.stats.toolSummaries} tool summaries · ${params.stats.errorSnippets} error snippets · ${params.stats.corruptedFramesSkipped} corrupted frames skipped`
      : `- **抢救统计**：用户提问 ${params.stats.userPrompts} 条 · 助手回复 ${params.stats.assistantReplies} 条 · 工具摘要 ${params.stats.toolSummaries} 条 · 报错片段 ${params.stats.errorSnippets} 条 · 跳过损坏帧 ${params.stats.corruptedFramesSkipped} 个`,
  );
  lines.push('');

  if (params.health.issues.length > 0) {
    lines.push(isEn ? '## Detected Health Issues' : '## 检测到的健康异常');
    lines.push('');
    for (const issue of params.health.issues) {
      lines.push(`- **[${issue.severity.toUpperCase()}]** \`${issue.code}\`: ${isEn ? issue.messageEn : issue.messageZh}`);
    }
    lines.push('');
  }

  if (params.errorSnippets.length > 0) {
    lines.push(isEn ? '## Salvaged Error Snippets' : '## 抢救到的报错片段');
    lines.push('');
    for (const err of params.errorSnippets) {
      const stepTag = err.stepIdx !== null ? `Step #${err.stepIdx} · ` : '';
      lines.push(`- **[${stepTag}${err.source}]** ${err.text}`);
    }
    lines.push('');
  }

  lines.push(isEn ? '## Salvaged Conversation Content' : '## 抢救到的对话内容');
  lines.push('');
  if (params.entries.length === 0) {
    lines.push(
      isEn
        ? '_No readable text could be salvaged from this file._'
        : '_未能从该文件中抢救到可读对话文本。_',
    );
    lines.push('');
  } else {
    let idx = 0;
    for (const entry of params.entries) {
      idx += 1;
      const roleLabel =
        entry.role === 'user'
          ? isEn ? 'User' : '用户提问'
          : entry.role === 'assistant'
            ? isEn ? 'Assistant' : '助手回复'
            : entry.role === 'tool'
              ? `${isEn ? 'Tool' : '工具'}: \`${entry.toolName || 'tool'}\``
              : entry.role === 'error'
                ? isEn ? 'Error Fragment' : '报错片段'
                : isEn ? 'Raw Salvaged Fragment' : '原始字节流抢救片段';
      const stepPart = entry.stepIdx !== null ? ` (Step #${entry.stepIdx})` : '';
      const tsPart = entry.timestampSeconds ? ` · ${formatIsoTime(entry.timestampSeconds)}` : '';
      const modelPart = entry.model ? ` · \`${entry.model}\`` : '';
      lines.push(`### ${idx}. ${roleLabel}${stepPart}${modelPart}${tsPart}`);
      lines.push('');
      if (entry.thinking) {
        lines.push('<details>');
        lines.push(`<summary>${isEn ? 'Thinking Summary' : '思考摘要'}</summary>`);
        lines.push('');
        lines.push(entry.thinking);
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
      lines.push(entry.text);
      lines.push('');
    }
  }

  if (params.toolSummaries.length > 0) {
    lines.push(isEn ? '## Tool Call Summaries' : '## 工具调用摘要');
    lines.push('');
    for (const tc of params.toolSummaries) {
      const stepTag = tc.stepIdx !== null ? `Step #${tc.stepIdx}` : 'raw';
      const failTag = tc.failed ? (isEn ? ' [FAILED]' : ' [失败]') : '';
      lines.push(`- **\`${tc.name}\`** (${stepTag})${failTag}`);
      if (tc.argumentsPreview) {
        lines.push(`  - ${isEn ? 'Args' : '参数'}: \`${tc.argumentsPreview.replace(/\r?\n/g, ' ')}\``);
      }
      if (tc.outputPreview) {
        lines.push(`  - ${isEn ? 'Output' : '输出'}: ${tc.outputPreview.replace(/\r?\n/g, ' ')}`);
      }
    }
    lines.push('');
  }

  if (params.warnings.length > 0) {
    lines.push(isEn ? '## Rescue Warnings' : '## 抢救过程提示');
    lines.push('');
    for (const w of params.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/**
 * 纯只读宽容抢救单个异常/截断会话 `.db` 文件：
 * - 优先使用 `DatabaseSync(dbPath, { readOnly: true })` 逐行/逐帧提取（跳过损坏帧并计数）；
 * - 若 SQLite 无法打开或无法读取完整步数，自动退回只读原始字节流扫描（含伴随 `-wal`）；
 * - 强制全量脱敏，返回完整 Markdown 抢救稿与 `smart-handoff` 兼容的紧凑交接摘要。
 */
export async function rescueConversationReadOnly(
  dbPath: string,
  options: RescueConversationOptions = {},
): Promise<SessionRescueResult> {
  const language: HandoffLanguage = options.language === 'en' ? 'en' : 'zh-Hans';
  const maxHandoffChars = options.maxHandoffChars ?? DEFAULT_HANDOFF_MAX_CHARS;
  const maxRawScanBytes = options.maxRawScanBytes ?? DEFAULT_MAX_RAW_SCAN_BYTES;
  const includeThinking = options.includeThinking !== false;

  const dbFile = basename(dbPath);
  const convId = dbFile.replace(/\.db$/i, '');

  const redactionStats: HandoffRedactionStats = {
    redacted: false,
    totalRedactions: 0,
    tokensRedacted: 0,
    emailsRedacted: 0,
    pathsRedacted: 0,
  };
  const redact = (raw: string): string => {
    const out = redactHandoffText(raw, redactionStats).text;
    return redactSensitiveText(out);
  };

  const health = await checkConversationFileHealth(dbPath);
  const warnings: string[] = [];

  const stats: SessionRescueStats = {
    totalRowsScanned: 0,
    salvagedSteps: 0,
    userPrompts: 0,
    assistantReplies: 0,
    toolSummaries: 0,
    errorSnippets: 0,
    rawFragments: 0,
    corruptedFramesSkipped: 0,
    corruptedRowsSkipped: 0,
  };

  const extractedSteps: ConversationStepRecord[] = [];
  const entries: RescuedTurnEntry[] = [];
  const toolSummaries: RescuedToolSummary[] = [];
  const errorSnippets: RescuedErrorSnippet[] = [];
  const seenErrors = new Set<string>();
  const modelCounts = new Map<string, number>();

  let metaTitle = '';
  let firstTs = 0;
  let lastTs = 0;
  let totalTokens = 0;
  let sqliteExtractedAny = false;
  let sqliteFailedOrIncomplete = false;

  const addErrorSnippet = (stepIdx: number | null, source: string, rawText: string) => {
    if (errorSnippets.length >= 24) return;
    const red = redact(rawText).trim();
    if (!red) return;
    const key = red.toLowerCase();
    if (seenErrors.has(key)) return;
    seenErrors.add(key);
    errorSnippets.push({ stepIdx, source, text: red });
    stats.errorSnippets = errorSnippets.length;
  };

  // Phase 1: Attempt pure read-only SQLite extraction
  if (health.sizeBytes >= SQLITE_MIN_HEADER_BYTES && !health.issues.some((i) => i.code === 'invalid_sqlite_header')) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA query_only = ON;');
        db.exec('PRAGMA busy_timeout = 1000;');
      } catch {
        // ignore
      }

      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('steps', 'gen_metadata', 'trajectory_meta')")
        .all() as Array<{ name?: string }>;
      const tableSet = new Set(tableRows.map((r) => String(r.name ?? '')));

      if (tableSet.has('trajectory_meta')) {
        try {
          const cols = new Set(
            (db.prepare('PRAGMA table_info(trajectory_meta)').all() as Array<{ name?: string }>).map((c) =>
              String(c.name ?? ''),
            ),
          );
          const titleCol = cols.has('title') ? 'title' : cols.has('summary') ? 'summary' : '';
          if (titleCol) {
            const r = db.prepare(`SELECT ${titleCol} AS title FROM trajectory_meta LIMIT 1`).get() as
              | { title?: unknown }
              | undefined;
            if (typeof r?.title === 'string' && r.title.trim()) {
              metaTitle = r.title.trim().slice(0, 120);
            }
          }
        } catch {
          warnings.push('Failed to read trajectory_meta title');
        }
      }

      const stepModelByIdx = new Map<number, string>();
      if (tableSet.has('gen_metadata')) {
        try {
          for (const row of db
            .prepare(
              `SELECT idx, CASE WHEN length(data) <= ${MAX_GEN_BLOB_BYTES} THEN data ELSE substr(data, 1, ${MAX_GEN_BLOB_BYTES}) END AS data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC LIMIT 2000`,
            )
            .iterate() as Iterable<{ idx?: unknown; data?: unknown }>) {
            const blob = toUint8Array(row.data);
            if (!blob) continue;
            const frameCheck = inspectProtobufFrameHealth(blob);
            if (!frameCheck.valid) {
              stats.corruptedFramesSkipped += 1;
            }
            try {
              const parsed = parseLatestGenMetadataBlob(blob);
              const canonical = resolveDatabaseModelFullName(
                parsed.responseModel ?? parsed.plannerModelName ?? null,
                parsed.modelDisplayName ?? null,
                parsed.modelEnum ?? parsed.planModelEnum ?? parsed.executionModelEnum ?? null,
                { canonicalUnknown: false },
              );
              const cleanModel = canonical && canonical !== '未知模型' ? canonical : '';
              if (cleanModel) {
                modelCounts.set(cleanModel, (modelCounts.get(cleanModel) ?? 0) + 1);
                for (const sIdx of parsed.stepIndices ?? []) {
                  if (!stepModelByIdx.has(sIdx)) stepModelByIdx.set(sIdx, cleanModel);
                }
              }
              if (parsed.startedAtSeconds && parsed.startedAtSeconds > 0) {
                const ts = Math.floor(parsed.startedAtSeconds);
                if (!firstTs || ts < firstTs) firstTs = ts;
                if (ts > lastTs) lastTs = ts;
              }
              if (parsed.usage) {
                totalTokens +=
                  parsed.usage.rawInputTokens +
                  parsed.usage.outputTokens +
                  parsed.usage.cachedReadTokens +
                  parsed.usage.cacheWriteTokens;
              }
            } catch {
              stats.corruptedRowsSkipped += 1;
            }
          }
        } catch (err) {
          sqliteFailedOrIncomplete = true;
          warnings.push(`gen_metadata scan interrupted: ${redact(err instanceof Error ? err.message : String(err))}`);
        }
      }

      if (tableSet.has('steps')) {
        try {
          const cols = new Set(
            (db.prepare('PRAGMA table_info(steps)').all() as Array<{ name?: string }>).map((c) =>
              String(c.name ?? ''),
            ),
          );
          const selectCols: string[] = [];
          if (cols.has('idx')) selectCols.push('idx');
          if (cols.has('step_type')) selectCols.push('step_type');
          if (cols.has('status')) selectCols.push('status');
          for (const blobCol of ['metadata', 'step_payload', 'data', 'render_info']) {
            if (cols.has(blobCol)) {
              selectCols.push(
                `CASE WHEN length(${blobCol}) <= ${MAX_STEP_BLOB_BYTES} THEN ${blobCol} ELSE substr(${blobCol}, 1, ${MAX_STEP_BLOB_BYTES}) END AS ${blobCol}`,
              );
            }
          }

          if (selectCols.length > 0 && cols.has('step_type')) {
            const orderSql = cols.has('idx') ? 'ORDER BY idx ASC' : '';
            const iter = db
              .prepare(`SELECT ${selectCols.join(', ')} FROM steps ${orderSql} LIMIT ${MAX_STEPS_RESCUE}`)
              .iterate() as Iterable<Record<string, unknown>>;

            for (const row of iter) {
              stats.totalRowsScanned += 1;
              try {
                const idx = Number(row.idx ?? stats.totalRowsScanned);
                const stepType = Number(row.step_type ?? 0);
                const status = Number(row.status ?? 3);
                if (TRANSPARENT_HANDOFF_STEP_TYPES.has(stepType)) continue;

                const metaBuf = toUint8Array(row.metadata);
                const payloadBuf = toUint8Array(row.step_payload);
                const dataBuf = toUint8Array(row.data);
                const renderInfoBuf = toUint8Array(row.render_info);

                // Validate each Protobuf frame; skip totally broken frames & count them, while still allowing valid sibling frames
                let rowHasCorruptFrame = false;
                const safeBlobs: Uint8Array[] = [];
                for (const candidate of [payloadBuf, dataBuf, renderInfoBuf]) {
                  if (!candidate) continue;
                  const check = inspectProtobufFrameHealth(candidate);
                  if (!check.valid) {
                    stats.corruptedFramesSkipped += 1;
                    rowHasCorruptFrame = true;
                    // Only keep prefix if lenient parser still recovered at least one valid field
                    if (check.fieldCount > 0) {
                      safeBlobs.push(candidate);
                    }
                  } else {
                    safeBlobs.push(candidate);
                  }
                }
                let safeMetaBuf = metaBuf;
                if (metaBuf) {
                  const mCheck = inspectProtobufFrameHealth(metaBuf);
                  if (!mCheck.valid) {
                    stats.corruptedFramesSkipped += 1;
                    rowHasCorruptFrame = true;
                    if (mCheck.fieldCount === 0) safeMetaBuf = null;
                  }
                }

                if (safeBlobs.length === 0 && !safeMetaBuf && rowHasCorruptFrame) {
                  stats.corruptedRowsSkipped += 1;
                  continue;
                }

                const parsedMeta = parseStepMetadataBlob(
                  idx,
                  stepType,
                  status,
                  safeMetaBuf,
                  dataBuf && inspectProtobufFrameHealth(dataBuf).fieldCount > 0 ? dataBuf : null,
                  safeBlobs,
                );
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
                  (parsedMeta.modelName
                    ? resolveDatabaseModelFullName(parsedMeta.modelName, null, null, { canonicalUnknown: false })
                    : undefined);
                const cleanModel = stepModel && stepModel !== '未知模型' ? stepModel : undefined;
                if (cleanModel && !stepModelByIdx.has(idx)) {
                  modelCounts.set(cleanModel, (modelCounts.get(cleanModel) ?? 0) + 1);
                }

                if (stepType === 14) {
                  const rawText = extractUserInputText(safeBlobs);
                  if (!rawText) continue;
                  const text = redact(rawText);
                  stats.userPrompts += 1;
                  stats.salvagedSteps += 1;
                  sqliteExtractedAny = true;
                  entries.push({
                    stepIdx: idx,
                    role: 'user',
                    timestampSeconds: tsSec,
                    text,
                  });
                  extractedSteps.push({
                    idx,
                    stepType,
                    status,
                    role: 'user',
                    timestampSeconds: tsSec,
                    text,
                  });
                  for (const errLine of extractErrorLinesFromText(rawText)) {
                    addErrorSnippet(idx, 'User', errLine);
                  }
                } else if (stepType === 15) {
                  const planner = extractPlannerResponse(safeBlobs);
                  const metaCall = extractToolCallFromMeta(safeMetaBuf);
                  const calls = [...planner.toolCalls];
                  if (metaCall && !calls.some((c) => c.name === metaCall.name && c.id === metaCall.id)) {
                    calls.push(metaCall);
                  }
                  const redText = planner.text ? redact(planner.text) : '';
                  const redThinking = includeThinking && planner.thinking ? redact(planner.thinking) : '';
                  if (!redText && !redThinking && calls.length === 0) continue;

                  stats.assistantReplies += 1;
                  stats.salvagedSteps += 1;
                  sqliteExtractedAny = true;
                  entries.push({
                    stepIdx: idx,
                    role: 'assistant',
                    timestampSeconds: tsSec,
                    ...(cleanModel ? { model: cleanModel } : {}),
                    text: redText || (calls.length > 0 ? `[Tool calls: ${calls.map((c) => c.name).join(', ')}]` : '[Thinking only]'),
                    ...(redThinking ? { thinking: redThinking } : {}),
                  });

                  const redCalls: ConversationToolCall[] = calls.map((tc) => {
                    const argsRed = tc.arguments ? redact(tc.arguments) : undefined;
                    const outRed = tc.output ? redact(tc.output) : undefined;
                    toolSummaries.push({
                      stepIdx: idx,
                      name: tc.name,
                      ...(argsRed ? { argumentsPreview: argsRed.slice(0, 220) } : {}),
                      ...(outRed ? { outputPreview: outRed.slice(0, 260) } : {}),
                      failed: status !== 3 && status !== 0,
                    });
                    stats.toolSummaries = toolSummaries.length;
                    return {
                      ...tc,
                      ...(argsRed ? { arguments: argsRed } : {}),
                      ...(outRed ? { output: outRed } : {}),
                    };
                  });

                  extractedSteps.push({
                    idx,
                    stepType,
                    status,
                    role: 'assistant',
                    timestampSeconds: tsSec,
                    ...(cleanModel ? { model: cleanModel } : {}),
                    ...(redText ? { text: redText } : {}),
                    ...(redThinking ? { thinking: redThinking } : {}),
                    ...(redCalls.length > 0 ? { toolCalls: redCalls } : {}),
                  });
                  for (const errLine of extractErrorLinesFromText(planner.text)) {
                    addErrorSnippet(idx, 'Assistant', errLine);
                  }
                } else if (stepType !== 23) {
                  const metaCall = extractToolCallFromMeta(safeMetaBuf);
                  const toolName = metaCall?.name || parsedMeta.toolCallName || `tool_step_${stepType}`;
                  const rawOut = extractToolOutputText(safeBlobs);
                  const rawArgs = metaCall?.arguments || '';
                  if (!rawOut && !rawArgs && !metaCall) continue;

                  const redArgs = rawArgs ? redact(rawArgs) : '';
                  const redOut = rawOut ? redact(rawOut) : '';
                  const failed = status !== 3 && status !== 0;

                  stats.salvagedSteps += 1;
                  sqliteExtractedAny = true;
                  toolSummaries.push({
                    stepIdx: idx,
                    name: toolName,
                    ...(redArgs ? { argumentsPreview: redArgs.slice(0, 220) } : {}),
                    ...(redOut ? { outputPreview: redOut.slice(0, 320) } : {}),
                    failed,
                  });
                  stats.toolSummaries = toolSummaries.length;

                  const toolBodyParts: string[] = [];
                  if (redArgs) toolBodyParts.push(`Args: \`${redArgs.slice(0, 300)}\``);
                  if (redOut) toolBodyParts.push(redOut.slice(0, 800));
                  entries.push({
                    stepIdx: idx,
                    role: 'tool',
                    timestampSeconds: tsSec,
                    toolName,
                    text: toolBodyParts.join('\n') || toolName,
                  });

                  extractedSteps.push({
                    idx,
                    stepType,
                    status,
                    role: 'tool',
                    timestampSeconds: tsSec,
                    ...(cleanModel ? { model: cleanModel } : {}),
                    toolCall: {
                      ...(metaCall?.id ? { id: metaCall.id } : {}),
                      name: toolName,
                      ...(redArgs ? { arguments: redArgs } : {}),
                      ...(redOut ? { output: redOut } : {}),
                      stepIdx: idx,
                      status,
                      timestampSeconds: tsSec,
                    },
                  });

                  const errLines = extractErrorLinesFromText(rawOut);
                  if (errLines.length > 0) {
                    for (const el of errLines) addErrorSnippet(idx, toolName, el);
                  } else if (failed && rawOut) {
                    addErrorSnippet(idx, toolName, rawOut.slice(0, 240));
                  }
                }
              } catch {
                stats.corruptedRowsSkipped += 1;
              }
            }
          }
        } catch (err) {
          sqliteFailedOrIncomplete = true;
          warnings.push(`steps scan interrupted: ${redact(err instanceof Error ? err.message : String(err))}`);
        }
      } else {
        sqliteFailedOrIncomplete = true;
      }
    } catch (err) {
      sqliteFailedOrIncomplete = true;
      warnings.push(`SQLite read-only open failed: ${redact(err instanceof Error ? err.message : String(err))}`);
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  } else {
    sqliteFailedOrIncomplete = true;
  }

  // Phase 2: Raw read-only file byte stream fallback when SQLite failed, incomplete, or yielded zero turns
  let rawScanUsed = false;
  if (!sqliteExtractedAny || sqliteFailedOrIncomplete || health.status === 'corrupted') {
    const rawFragments: string[] = [];
    const seenLower = new Set<string>(
      entries.map((e) => e.text.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean),
    );

    const addedMain = await scanRawFileBytesForFragments(dbPath, maxRawScanBytes, rawFragments, seenLower).catch(() => 0);
    let addedWal = 0;
    if (health.hasWal && health.walSizeBytes > 0) {
      addedWal = await scanRawFileBytesForFragments(
        `${dbPath}-wal`,
        Math.min(maxRawScanBytes, 16 * 1024 * 1024),
        rawFragments,
        seenLower,
      ).catch(() => 0);
    }

    if (addedMain + addedWal > 0) {
      rawScanUsed = true;
      let syntheticIdx = extractedSteps.length + 1;
      for (const rawFrag of rawFragments) {
        const redFrag = redact(rawFrag);
        if (!redFrag) continue;
        stats.rawFragments += 1;
        stats.salvagedSteps += 1;
        const isError = ERROR_SNIPPET_RE.test(rawFrag);
        if (isError) {
          addErrorSnippet(null, 'raw-scan', rawFrag);
        }
        entries.push({
          stepIdx: null,
          role: isError ? 'error' : 'fragment',
          timestampSeconds: null,
          text: redFrag,
        });
        // Feed salvaged raw fragments into synthetic steps so Smart Handoff can build a useful summary
        if (isError) {
          extractedSteps.push({
            idx: syntheticIdx++,
            stepType: 99,
            status: 4,
            role: 'tool',
            timestampSeconds: null,
            toolCall: {
              name: 'raw_salvaged_error',
              output: redFrag,
            },
          });
        } else if (extractedSteps.filter((s) => s.role === 'user').length === 0) {
          stats.userPrompts += 1;
          extractedSteps.push({
            idx: syntheticIdx++,
            stepType: 14,
            status: 3,
            role: 'user',
            timestampSeconds: null,
            text: redFrag,
          });
        } else {
          stats.assistantReplies += 1;
          extractedSteps.push({
            idx: syntheticIdx++,
            stepType: 15,
            status: 3,
            role: 'assistant',
            timestampSeconds: null,
            text: redFrag,
          });
        }
      }
    }
  }

  const mode: SessionRescueMode = sqliteExtractedAny
    ? rawScanUsed
      ? 'sqlite_partial_plus_raw'
      : 'sqlite_readonly'
    : rawScanUsed
      ? 'raw_byte_scan'
      : 'empty';

  const models = [...modelCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([m]) => m);
  const primaryModel = models[0] ?? '';

  const fallbackTitleFromEntry = entries.find((e) => e.role === 'user' || e.role === 'fragment')?.text ?? '';
  const inferredTitle = metaTitle
    ? redact(metaTitle)
    : fallbackTitleFromEntry
      ? fallbackTitleFromEntry.split(/\r?\n/)[0]!.slice(0, 90)
      : convId;
  const safeTitle = inferredTitle || convId;

  const fallbackTs = health.mtimeMs > 0 ? Math.floor(health.mtimeMs / 1000) : Math.floor(Date.now() / 1000);
  const syntheticConv: ExtractedConversation = {
    convId,
    dbFile,
    title: safeTitle,
    models,
    primaryModel,
    firstTs: firstTs || fallbackTs,
    lastTs: lastTs || fallbackTs,
    mtimeMs: health.mtimeMs,
    sizeBytes: health.sizeBytes,
    turnCount: Math.max(extractedSteps.filter((s) => s.role === 'user').length, extractedSteps.length > 0 ? 1 : 0),
    stepCount: extractedSteps.length,
    totalTokens,
    hasSubagents: false,
    subagentIds: [],
    parentIds: [],
    steps: extractedSteps,
    subagents: [],
    degraded: health.status !== 'healthy' || stats.corruptedFramesSkipped > 0 || rawScanUsed,
    warnings: warnings.map(redact),
  };

  const handoff = buildSmartHandoffFromConversation(syntheticConv, {
    language,
    maxChars: maxHandoffChars,
    includeSubagents: false,
  });

  const rawMarkdown = renderRescueMarkdown({
    convId,
    dbFile,
    title: safeTitle,
    primaryModel,
    language,
    health,
    mode,
    stats,
    entries,
    toolSummaries,
    errorSnippets,
    warnings: warnings.map(redact),
  });
  const finalMarkdown = redactSensitiveText(redactHandoffText(rawMarkdown).text);

  // Merge redaction counts from handoff if it caught anything additional
  const combinedRedaction: HandoffRedactionStats = {
    redacted: redactionStats.redacted || handoff.redaction.redacted,
    totalRedactions: redactionStats.totalRedactions + handoff.redaction.totalRedactions,
    tokensRedacted: redactionStats.tokensRedacted + handoff.redaction.tokensRedacted,
    emailsRedacted: redactionStats.emailsRedacted + handoff.redaction.emailsRedacted,
    pathsRedacted: redactionStats.pathsRedacted + handoff.redaction.pathsRedacted,
  };

  return {
    schemaVersion: 1,
    readOnlyGuaranteed: true,
    rescuedAt: new Date().toISOString(),
    convId,
    dbFile,
    title: safeTitle,
    primaryModel,
    language,
    health,
    mode,
    stats,
    entries,
    toolSummaries,
    errorSnippets,
    markdown: finalMarkdown,
    suggestedFileName: `antigravitybox-rescue-${convId.slice(0, 36)}.md`,
    handoff,
    redaction: combinedRedaction,
    warnings: warnings.map(redact),
  };
}

/**
 * 受信任目录白名单 + 重解析点校验包装：仅允许对 `conversationsDir` 内的常规会话 `.db` 执行只读抢救。
 */
export async function rescueConversationFromDir(
  conversationsDir: string,
  fileOrId: string,
  options: RescueConversationOptions & { checkFileOwner?: ReparsePointChecker } = {},
): Promise<SessionRescueResult> {
  const resolved = await resolveSafeConversationDbPath(conversationsDir, fileOrId);
  await assertNoReparsePointChain(conversationsDir, join(conversationsDir, resolved.dbFile), {
    requireRegularFile: true,
    checkFileOwner: options.checkFileOwner,
  });
  return rescueConversationReadOnly(resolved.dbPath, options);
}
