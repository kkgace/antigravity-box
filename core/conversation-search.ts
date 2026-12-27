/**
 * AntigravityBox — 独立派生的会话全文检索库（Node 22+ 内置 node:sqlite + FTS5）。
 *
 * 架构约束：
 * - 索引库单独落盘在自有状态目录（默认 conversation-search-fts.sqlite），绝不触碰 usage-ledger-v2.sqlite 锁协议。
 * - 绝不写官方 conversations/*.db；同步时通过只读 SqliteReadSnapshot 提取文本并按 mtime/size 增量更新。
 * - 超长工具输出与 diff 在建索阶段截断摘要，防止索引膨胀。
 * - 所有命中高亮片段先严格 HTML 转义再插入 <mark>，彻底阻断 XSS。
 */
import { createRequire } from 'node:module';
import { mkdirSync, unlinkSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { extractConversationFromDb, type ExtractedConversation } from './conversation-export.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof NodeDatabaseSync };

const INDEX_SCHEMA_VERSION = '1';
const MAX_TEXT_CHUNK_CHARS = 4000;
const MAX_THINKING_CHUNK_CHARS = 1500;
const MAX_TOOL_CHUNK_CHARS = 800;
const MAX_TOTAL_CHARS_PER_CONV = 48_000;
const MAX_QUERY_TERMS = 8;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface ConversationSearchQuery {
  query?: string;
  model?: string;
  sinceTs?: number;
  untilTs?: number;
  hasSubagents?: boolean | 'all' | 'only' | 'none';
  limit?: number;
  offset?: number;
  sync?: boolean;
}

export interface ConversationSearchHit {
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
  subagentCount: number;
  degraded: boolean;
  matchCount: number;
  matchRole: string;
  matchStepIdx: number;
  snippetText: string;
  snippetHtml: string;
}

export interface ConversationSearchSyncStats {
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  degraded: number;
  durationMs: number;
}

export interface ConversationSearchResponse {
  query: string;
  total: number;
  indexedCount: number;
  models: string[];
  hits: ConversationSearchHit[];
  sync?: ConversationSearchSyncStats;
  durationMs: number;
}

interface StoredConvRow {
  conv_id: string;
  db_file: string;
  title: string;
  models_json: string;
  primary_model: string;
  first_ts: number;
  last_ts: number;
  mtime_ms: number;
  size_bytes: number;
  wal_mtime_ms: number;
  wal_size_bytes: number;
  turn_count: number;
  step_count: number;
  total_tokens: number;
  has_subagents: number;
  subagent_count: number;
  degraded: number;
}

interface IndexChunk {
  stepIdx: number;
  role: 'title' | 'user' | 'assistant' | 'thinking' | 'tool' | 'subagent';
  toolName: string;
  content: string;
}

/** HTML 实体转义（防 XSS）。 */
export function escapeHtml(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 构造安全的 FTS5 双引号短语查询（规避特殊运算符导致的语法报错）。 */
export function buildSafeFts5MatchExpr(terms: readonly string[]): string {
  return terms
    .filter(t => t.length >= 3)
    .map(t => `"${t.replace(/"/g, '""')}"`)
    .join(' AND ');
}

function tokenizeQuery(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(t);
    if (unique.length >= MAX_QUERY_TERMS) break;
  }
  return unique;
}

/**
 * 截取命中上下文片段并生成安全 HTML（严格先转义原始文本再对命中词包裹 `<mark>`）。
 */
export function buildSafeHighlightedSnippet(
  rawText: string,
  terms: readonly string[],
  maxLen = 190,
): { snippetText: string; snippetHtml: string } {
  const normalized = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return { snippetText: '', snippetHtml: '' };
  }

  let start = 0;
  const lower = normalized.toLowerCase();
  if (terms.length > 0 && normalized.length > maxLen) {
    let bestPos = -1;
    for (const term of terms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
        bestPos = idx;
      }
    }
    if (bestPos > 48) {
      start = Math.max(0, bestPos - 48);
    }
  }

  const end = Math.min(normalized.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  const slice = `${prefix}${normalized.slice(start, end)}${suffix}`;

  if (terms.length === 0) {
    return { snippetText: slice, snippetHtml: escapeHtml(slice) };
  }

  const sortedTerms = [...terms]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (sortedTerms.length === 0) {
    return { snippetText: slice, snippetHtml: escapeHtml(slice) };
  }

  const pattern = new RegExp(sortedTerms.map(escapeRegex).join('|'), 'gi');
  let html = '';
  let lastIndex = 0;
  for (const m of slice.matchAll(pattern)) {
    const matchIndex = m.index ?? 0;
    const matchText = m[0];
    if (!matchText) continue;
    if (matchIndex > lastIndex) {
      html += escapeHtml(slice.slice(lastIndex, matchIndex));
    }
    html += `<mark>${escapeHtml(matchText)}</mark>`;
    lastIndex = matchIndex + matchText.length;
  }
  if (lastIndex < slice.length) {
    html += escapeHtml(slice.slice(lastIndex));
  }

  return { snippetText: slice, snippetHtml: html };
}

function truncateForIndex(text: string, maxChars: number): string {
  const clean = text.replace(/\u0000/g, '').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

function buildChunksFromConversation(conv: ExtractedConversation): IndexChunk[] {
  const chunks: IndexChunk[] = [];
  let totalChars = 0;

  const pushChunk = (chunk: IndexChunk, limit: number) => {
    if (totalChars >= MAX_TOTAL_CHARS_PER_CONV) return;
    const remaining = MAX_TOTAL_CHARS_PER_CONV - totalChars;
    const clipped = truncateForIndex(chunk.content, Math.min(limit, remaining));
    if (!clipped) return;
    chunks.push({ ...chunk, content: clipped });
    totalChars += clipped.length;
  };

  if (conv.title) {
    pushChunk({ stepIdx: -1, role: 'title', toolName: '', content: conv.title }, 400);
  }

  for (const step of conv.steps) {
    if (totalChars >= MAX_TOTAL_CHARS_PER_CONV) break;
    if (step.role === 'user' && step.text) {
      pushChunk({ stepIdx: step.idx, role: 'user', toolName: '', content: step.text }, MAX_TEXT_CHUNK_CHARS);
    } else if (step.role === 'assistant') {
      if (step.text) {
        pushChunk({ stepIdx: step.idx, role: 'assistant', toolName: '', content: step.text }, MAX_TEXT_CHUNK_CHARS);
      }
      if (step.thinking) {
        pushChunk({ stepIdx: step.idx, role: 'thinking', toolName: '', content: step.thinking }, MAX_THINKING_CHUNK_CHARS);
      }
      if (step.toolCalls?.length) {
        for (const tc of step.toolCalls) {
          const summary = [tc.name, tc.arguments].filter(Boolean).join(' ');
          if (summary) {
            pushChunk({ stepIdx: step.idx, role: 'tool', toolName: tc.name, content: summary }, MAX_TOOL_CHUNK_CHARS);
          }
        }
      }
    } else if (step.toolCall) {
      const tc = step.toolCall;
      const summary = [tc.name, tc.arguments, tc.output].filter(Boolean).join('\n');
      if (summary) {
        pushChunk(
          {
            stepIdx: step.idx,
            role: step.role === 'subagent' ? 'subagent' : 'tool',
            toolName: tc.name,
            content: summary,
          },
          MAX_TOOL_CHUNK_CHARS,
        );
      }
    }
  }

  return chunks;
}

export class ConversationSearchIndex {
  private readonly dbPath: string;
  private db: NodeDatabaseSync | null = null;
  private syncPromise: Promise<ConversationSearchSyncStats> | null = null;

  constructor(indexDbPath: string) {
    this.dbPath = indexDbPath;
  }

  get path(): string {
    return this.dbPath;
  }

  private ensureOpen(): NodeDatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    let db: NodeDatabaseSync;
    try {
      db = new DatabaseSync(this.dbPath);
      this.initializeSchema(db);
    } catch {
      // 派生索引损坏时自动删库重建，不影响任何官方会话数据
      try { unlinkSync(this.dbPath); } catch {}
      try { unlinkSync(`${this.dbPath}-wal`); } catch {}
      try { unlinkSync(`${this.dbPath}-shm`); } catch {}
      db = new DatabaseSync(this.dbPath);
      this.initializeSchema(db);
    }
    this.db = db;
    return db;
  }

  private initializeSchema(db: NodeDatabaseSync): void {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 1000;');

    db.exec(`
      CREATE TABLE IF NOT EXISTS index_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const verRow = db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined;

    if (verRow?.value !== INDEX_SCHEMA_VERSION) {
      db.exec(`
        DROP TRIGGER IF EXISTS chunks_ai;
        DROP TRIGGER IF EXISTS chunks_ad;
        DROP TRIGGER IF EXISTS chunks_au;
        DROP TABLE IF EXISTS chunks_fts;
        DROP TABLE IF EXISTS indexed_chunks;
        DROP TABLE IF EXISTS indexed_conversations;
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_conversations (
        conv_id TEXT PRIMARY KEY,
        db_file TEXT NOT NULL,
        title TEXT NOT NULL,
        models_json TEXT NOT NULL,
        primary_model TEXT NOT NULL,
        first_ts INTEGER NOT NULL,
        last_ts INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        wal_mtime_ms REAL NOT NULL DEFAULT 0,
        wal_size_bytes INTEGER NOT NULL DEFAULT 0,
        turn_count INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        has_subagents INTEGER NOT NULL DEFAULT 0,
        subagent_count INTEGER NOT NULL DEFAULT 0,
        degraded INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conv_last_ts ON indexed_conversations(last_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_has_subagents ON indexed_conversations(has_subagents);

      CREATE TABLE IF NOT EXISTS indexed_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conv_id TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        role TEXT NOT NULL,
        tool_name TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        FOREIGN KEY (conv_id) REFERENCES indexed_conversations(conv_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_conv_id ON indexed_chunks(conv_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        content,
        conv_id UNINDEXED,
        role UNINDEXED,
        content='indexed_chunks',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON indexed_chunks BEGIN
        INSERT INTO chunks_fts(rowid, content, conv_id, role)
        VALUES (new.id, new.content, new.conv_id, new.role);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON indexed_chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, content, conv_id, role)
        VALUES ('delete', old.id, old.content, old.conv_id, old.role);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON indexed_chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, content, conv_id, role)
        VALUES ('delete', old.id, old.content, old.conv_id, old.role);
        INSERT INTO chunks_fts(rowid, content, conv_id, role)
        VALUES (new.id, new.content, new.conv_id, new.role);
      END;
    `);

    db.prepare("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('schema_version', ?)").run(
      INDEX_SCHEMA_VERSION,
    );
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
    this.db = null;
  }

  /**
   * 增量扫描 conversationsDir 下的 `*.db`（只读快照），按 `(mtime, size, walMtime, walSize)` 更新 FTS5 派生索引。
   */
  async sync(conversationsDir: string, signal?: AbortSignal): Promise<ConversationSearchSyncStats> {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this.runSync(conversationsDir, signal).finally(() => {
      this.syncPromise = null;
    });
    return this.syncPromise;
  }

  private async runSync(conversationsDir: string, signal?: AbortSignal): Promise<ConversationSearchSyncStats> {
    const t0 = Date.now();
    const db = this.ensureOpen();
    const stats: ConversationSearchSyncStats = {
      scanned: 0,
      added: 0,
      updated: 0,
      removed: 0,
      skipped: 0,
      degraded: 0,
      durationMs: 0,
    };

    const existingRows = db
      .prepare('SELECT conv_id, mtime_ms, size_bytes, wal_mtime_ms, wal_size_bytes FROM indexed_conversations')
      .all() as Array<{
      conv_id: string;
      mtime_ms: number;
      size_bytes: number;
      wal_mtime_ms: number;
      wal_size_bytes: number;
    }>;
    const existingMap = new Map(existingRows.map(r => [r.conv_id, r]));

    let entries: string[] = [];
    try {
      entries = await readdir(conversationsDir);
    } catch {
      stats.durationMs = Date.now() - t0;
      return stats;
    }

    const dbFiles = entries.filter(
      name => name.toLowerCase().endsWith('.db') && name.toLowerCase() !== 'conversation_summaries.db',
    );
    const seenConvIds = new Set<string>();

    const upsertConvStmt = db.prepare(`
      INSERT OR REPLACE INTO indexed_conversations(
        conv_id, db_file, title, models_json, primary_model,
        first_ts, last_ts, mtime_ms, size_bytes, wal_mtime_ms, wal_size_bytes,
        turn_count, step_count, total_tokens, has_subagents, subagent_count, degraded, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteChunksStmt = db.prepare('DELETE FROM indexed_chunks WHERE conv_id = ?');
    const insertChunkStmt = db.prepare(
      'INSERT INTO indexed_chunks(conv_id, step_idx, role, tool_name, content) VALUES (?, ?, ?, ?, ?)',
    );
    const deleteConvStmt = db.prepare('DELETE FROM indexed_conversations WHERE conv_id = ?');

    for (const file of dbFiles) {
      if (signal?.aborted) break;
      const fullPath = join(conversationsDir, file);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;

      stats.scanned++;
      const convId = file.replace(/\.db$/i, '');
      seenConvIds.add(convId);

      const walSt = await lstat(`${fullPath}-wal`).catch(() => null);
      const walMtimeMs = walSt && walSt.isFile() ? walSt.mtimeMs : 0;
      const walSizeBytes = walSt && walSt.isFile() ? walSt.size : 0;

      const prev = existingMap.get(convId);
      if (
        prev &&
        Math.abs(prev.mtime_ms - st.mtimeMs) < 1 &&
        prev.size_bytes === st.size &&
        Math.abs(prev.wal_mtime_ms - walMtimeMs) < 1 &&
        prev.wal_size_bytes === walSizeBytes
      ) {
        stats.skipped++;
        continue;
      }

      const conv = await extractConversationFromDb(fullPath, {
        conversationsDir,
        includeSubagents: false,
        signal,
      });

      const chunks = buildChunksFromConversation(conv);
      const nowSec = Math.floor(Date.now() / 1000);

      db.exec('BEGIN IMMEDIATE');
      try {
        deleteChunksStmt.run(convId);
        upsertConvStmt.run(
          conv.convId,
          conv.dbFile,
          conv.title || conv.convId,
          JSON.stringify(conv.models),
          conv.primaryModel,
          conv.firstTs,
          conv.lastTs,
          st.mtimeMs,
          st.size,
          walMtimeMs,
          walSizeBytes,
          conv.turnCount,
          conv.stepCount,
          conv.totalTokens,
          conv.hasSubagents ? 1 : 0,
          conv.subagentIds.length,
          conv.degraded ? 1 : 0,
          nowSec,
        );
        for (const chunk of chunks) {
          insertChunkStmt.run(conv.convId, chunk.stepIdx, chunk.role, chunk.toolName, chunk.content);
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }

      if (conv.degraded) stats.degraded++;
      if (prev) stats.updated++;
      else stats.added++;
    }

    // 清理磁盘上已移除的会话
    const toRemove = [...existingMap.keys()].filter(id => !seenConvIds.has(id));
    if (toRemove.length > 0 && !signal?.aborted) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of toRemove) {
          deleteConvStmt.run(id);
          stats.removed++;
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    }

    stats.durationMs = Date.now() - t0;
    return stats;
  }

  /**
   * 检索会话：支持关键词（FTS5 trigram + 短词回退）、模型、时间范围、是否含子代理筛选，并返回 XSS 安全高亮片段。
   */
  async search(
    queryOptions: ConversationSearchQuery = {},
    conversationsDir?: string,
    signal?: AbortSignal,
  ): Promise<ConversationSearchResponse> {
    const t0 = Date.now();
    let syncStats: ConversationSearchSyncStats | undefined;
    if (conversationsDir && queryOptions.sync !== false) {
      syncStats = await this.sync(conversationsDir, signal);
    }

    const db = this.ensureOpen();
    const rawQuery = typeof queryOptions.query === 'string' ? queryOptions.query.trim() : '';
    const terms = tokenizeQuery(rawQuery);
    const modelFilter = typeof queryOptions.model === 'string' ? queryOptions.model.trim().toLowerCase() : '';
    const sinceTs =
      typeof queryOptions.sinceTs === 'number' && Number.isFinite(queryOptions.sinceTs) && queryOptions.sinceTs > 0
        ? Math.floor(queryOptions.sinceTs)
        : 0;
    const untilTs =
      typeof queryOptions.untilTs === 'number' && Number.isFinite(queryOptions.untilTs) && queryOptions.untilTs > 0
        ? Math.floor(queryOptions.untilTs)
        : 0;

    let subagentMode: 'all' | 'only' | 'none' = 'all';
    if (queryOptions.hasSubagents === true || queryOptions.hasSubagents === 'only') {
      subagentMode = 'only';
    } else if (queryOptions.hasSubagents === false || queryOptions.hasSubagents === 'none') {
      subagentMode = 'none';
    }

    const limit = Math.max(
      1,
      Math.min(MAX_LIMIT, typeof queryOptions.limit === 'number' ? Math.floor(queryOptions.limit) : DEFAULT_LIMIT),
    );
    const offset = Math.max(
      0,
      typeof queryOptions.offset === 'number' ? Math.floor(queryOptions.offset) : 0,
    );

    // 1) 过滤候选会话元数据
    const whereClauses: string[] = [];
    const whereParams: Array<string | number> = [];

    if (sinceTs > 0) {
      whereClauses.push('last_ts >= ?');
      whereParams.push(sinceTs);
    }
    if (untilTs > 0) {
      whereClauses.push('(first_ts <= ? OR last_ts <= ?)');
      whereParams.push(untilTs, untilTs);
    }
    if (subagentMode === 'only') {
      whereClauses.push('has_subagents = 1');
    } else if (subagentMode === 'none') {
      whereClauses.push('has_subagents = 0');
    }
    if (modelFilter && modelFilter !== 'all') {
      whereClauses.push('(lower(primary_model) LIKE ? OR lower(models_json) LIKE ?)');
      const likePat = `%${modelFilter}%`;
      whereParams.push(likePat, likePat);
    }

    const indexedCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM indexed_conversations').get() as
      | { cnt?: number }
      | undefined;
    const indexedCount = Number(indexedCountRow?.cnt ?? 0);

    // 收集索引中所有可用模型，供前端下拉筛选
    const allModelRows = db.prepare('SELECT models_json FROM indexed_conversations').all() as Array<{
      models_json?: string;
    }>;
    const modelSet = new Set<string>();
    for (const r of allModelRows) {
      if (!r.models_json) continue;
      try {
        const arr = JSON.parse(r.models_json) as unknown;
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === 'string' && item.trim()) modelSet.add(item.trim());
          }
        }
      } catch {
        // ignore invalid json
      }
    }
    const availableModels = [...modelSet].sort((a, b) => a.localeCompare(b));

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const candidateRows = db
      .prepare(`SELECT * FROM indexed_conversations ${whereSql} ORDER BY last_ts DESC, mtime_ms DESC`)
      .all(...whereParams) as unknown as StoredConvRow[];

    if (candidateRows.length === 0) {
      return {
        query: rawQuery,
        total: 0,
        indexedCount,
        models: availableModels,
        hits: [],
        ...(syncStats ? { sync: syncStats } : {}),
        durationMs: Date.now() - t0,
      };
    }

    // 2) 无关键词时按筛选条件返回元数据与首条摘要
    if (terms.length === 0) {
      const pageRows = candidateRows.slice(offset, offset + limit);
      const firstChunkStmt = db.prepare(
        "SELECT step_idx, role, content FROM indexed_chunks WHERE conv_id = ? ORDER BY CASE role WHEN 'user' THEN 0 WHEN 'assistant' THEN 1 ELSE 2 END, step_idx ASC LIMIT 1",
      );
      const hits: ConversationSearchHit[] = pageRows.map(row => {
        const chunk = firstChunkStmt.get(row.conv_id) as
          | { step_idx?: number; role?: string; content?: string }
          | undefined;
        const snippet = buildSafeHighlightedSnippet(chunk?.content ?? row.title, []);
        return this.rowToHit(row, {
          matchCount: 0,
          matchRole: chunk?.role ?? 'title',
          matchStepIdx: Number(chunk?.step_idx ?? -1),
          snippetText: snippet.snippetText,
          snippetHtml: snippet.snippetHtml,
        });
      });
      return {
        query: rawQuery,
        total: candidateRows.length,
        indexedCount,
        models: availableModels,
        hits,
        ...(syncStats ? { sync: syncStats } : {}),
        durationMs: Date.now() - t0,
      };
    }

    // 3) 关键词检索：对 >=3 字符词走 FTS5 trigram，对 1-2 字符词（如简短中文词）走 instr 回退，并做多词 AND 交集
    const candidateMap = new Map(candidateRows.map(r => [r.conv_id, r]));
    const termConvSets: Array<Map<string, { matchCount: number; bestChunk: { stepIdx: number; role: string; content: string } }>> = [];

    for (const term of terms) {
      const termHits = new Map<string, { matchCount: number; bestChunk: { stepIdx: number; role: string; content: string } }>();
      let rows: Array<{ conv_id: string; step_idx: number; role: string; content: string }>;
      if (term.length >= 3) {
        const matchExpr = buildSafeFts5MatchExpr([term]);
        rows = db
          .prepare(
            `SELECT c.conv_id, c.step_idx, c.role, c.content
             FROM chunks_fts f
             JOIN indexed_chunks c ON c.id = f.rowid
             WHERE chunks_fts MATCH ?
             ORDER BY bm25(chunks_fts) ASC`,
          )
          .all(matchExpr) as unknown as Array<{ conv_id: string; step_idx: number; role: string; content: string }>;
      } else {
        rows = db
          .prepare(
            `SELECT conv_id, step_idx, role, content
             FROM indexed_chunks
             WHERE instr(lower(content), lower(?)) > 0
             ORDER BY CASE role WHEN 'title' THEN 0 WHEN 'user' THEN 1 WHEN 'assistant' THEN 2 ELSE 3 END, step_idx ASC`,
          )
          .all(term) as unknown as Array<{ conv_id: string; step_idx: number; role: string; content: string }>;
      }

      for (const r of rows) {
        if (!candidateMap.has(r.conv_id)) continue;
        const prev = termHits.get(r.conv_id);
        if (!prev) {
          termHits.set(r.conv_id, {
            matchCount: 1,
            bestChunk: { stepIdx: r.step_idx, role: r.role, content: r.content },
          });
        } else {
          prev.matchCount++;
        }
      }
      termConvSets.push(termHits);
    }

    // 多词 AND 交集：每个词至少在会话中命中一次
    const firstSet = termConvSets[0]!;
    const matchedEntries: Array<{
      row: StoredConvRow;
      matchCount: number;
      bestChunk: { stepIdx: number; role: string; content: string };
    }> = [];

    for (const [convId, info] of firstSet.entries()) {
      let allMatched = true;
      let totalMatches = info.matchCount;
      for (let i = 1; i < termConvSets.length; i++) {
        const other = termConvSets[i]!.get(convId);
        if (!other) {
          allMatched = false;
          break;
        }
        totalMatches += other.matchCount;
      }
      if (!allMatched) continue;
      const row = candidateMap.get(convId);
      if (!row) continue;
      matchedEntries.push({
        row,
        matchCount: totalMatches,
        bestChunk: info.bestChunk,
      });
    }

    matchedEntries.sort(
      (a, b) =>
        b.matchCount - a.matchCount ||
        b.row.last_ts - a.row.last_ts ||
        b.row.mtime_ms - a.row.mtime_ms,
    );

    const paged = matchedEntries.slice(offset, offset + limit);
    const hits: ConversationSearchHit[] = paged.map(entry => {
      const snippet = buildSafeHighlightedSnippet(entry.bestChunk.content, terms);
      return this.rowToHit(entry.row, {
        matchCount: entry.matchCount,
        matchRole: entry.bestChunk.role,
        matchStepIdx: entry.bestChunk.stepIdx,
        snippetText: snippet.snippetText,
        snippetHtml: snippet.snippetHtml,
      });
    });

    return {
      query: rawQuery,
      total: matchedEntries.length,
      indexedCount,
      models: availableModels,
      hits,
      ...(syncStats ? { sync: syncStats } : {}),
      durationMs: Date.now() - t0,
    };
  }

  private rowToHit(
    row: StoredConvRow,
    match: {
      matchCount: number;
      matchRole: string;
      matchStepIdx: number;
      snippetText: string;
      snippetHtml: string;
    },
  ): ConversationSearchHit {
    let models: string[] = [];
    try {
      const parsed = JSON.parse(row.models_json) as unknown;
      if (Array.isArray(parsed)) {
        models = parsed.filter((m): m is string => typeof m === 'string');
      }
    } catch {
      models = row.primary_model ? [row.primary_model] : [];
    }
    return {
      convId: row.conv_id,
      dbFile: row.db_file,
      title: row.title,
      models,
      primaryModel: row.primary_model,
      firstTs: row.first_ts,
      lastTs: row.last_ts,
      mtimeMs: row.mtime_ms,
      sizeBytes: row.size_bytes,
      turnCount: row.turn_count,
      stepCount: row.step_count,
      totalTokens: row.total_tokens,
      hasSubagents: row.has_subagents === 1,
      subagentCount: row.subagent_count,
      degraded: row.degraded === 1,
      matchCount: match.matchCount,
      matchRole: match.matchRole,
      matchStepIdx: match.matchStepIdx,
      snippetText: match.snippetText,
      snippetHtml: match.snippetHtml,
    };
  }
}
