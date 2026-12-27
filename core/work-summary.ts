/**
 * AntigravityBox — P1-3 本地零 LLM 工作日报 / 周报时间线聚合器与本地备注持久化。
 *
 * 架构与安全边界：
 * 1. 纯本地确定性聚合，零 LLM 调用、零网络请求、零第三方运行期依赖；
 * 2. 只读打开 `usage-ledger-v2.sqlite` 与 `conversation-search-fts.sqlite`（`readOnly: true`），绝不写原库；
 * 3. 支持可配置的「逻辑工作日切分小时」（默认 4 点，即 00:00–03:59 归入前一个逻辑工作日）；
 * 4. 兼容 P2-3 的 `workspace_key` / `host_label` 项目归因与确定性隐私掩码（`Project #N` / `Remote #N`）；
 * 5. Zero-PII Markdown 导出强制经过 `redactSensitiveText` + `redactHandoffText` 脱敏管道；
 * 6. 本地人工备注原子持久化至 `${stateDir}/work-summary-notes.json`（含重解析点校验，供备份清单纳入）。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from './usage-ledger.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
} from './usage-types.js';
import {
  DEFAULT_API_PRICES,
  calculateEstimatedUsd,
  lookupPricingEntry,
  resolveContextTierPricing,
  resolvePricingForTimestamp,
  type ApiPricing,
  type ApiPricingEntry,
} from './pricing.js';
import {
  LOCAL_HOST_LABEL,
  UNASSIGNED_WORKSPACE_KEY,
  extractWorkspaceDisplayName,
  normalizeEventHostLabel,
  normalizeEventWorkspaceKey,
  resolveGitMainRepoRootFromPath,
  workspaceCompareKey,
  type AttributionEventInput,
} from './project-attribution.js';
import {
  extractConversationFromDb,
  redactSensitiveText,
  resolveSafeConversationDbPath,
} from './conversation-export.js';
import { redactHandoffText } from './smart-handoff.js';
import { atomicJson } from './files.js';
import { assertNoReparsePointChain, type ReparsePointChecker } from '../windows/paths.js';

export const WORK_SUMMARY_NOTES_FILE = 'work-summary-notes.json';
export const DEFAULT_LOGICAL_DAY_CUTOFF_HOUR = 4;
export const MIN_LOGICAL_DAY_CUTOFF_HOUR = 0;
export const MAX_LOGICAL_DAY_CUTOFF_HOUR = 6;
export const MAX_WORK_SUMMARY_NOTE_CHARS = 20_000;

export type WorkSummaryPeriod = 'day' | 'week';
export type WorkSummaryLanguage = 'zh-Hans' | 'en';

export interface WorkSummaryNoteEntry {
  key: string;
  period: WorkSummaryPeriod;
  text: string;
  updatedAt: string;
}

export interface WorkSummaryNotesStore {
  schemaVersion: 1;
  updatedAt: string;
  notes: Record<string, WorkSummaryNoteEntry>;
}

export interface WorkSummarySessionMeta {
  convId: string;
  dbFile?: string;
  title?: string;
  firstGoal?: string;
  primaryModel?: string;
}

export interface WorkSummarySessionItem {
  sessionKey: string;
  convId: string;
  dbFile: string;
  title: string;
  firstGoal: string;
  models: string[];
  primaryModel: string;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  estimatedUsd: number;
  firstTs: number;
  lastTs: number;
  logicalDate: string;
}

export interface WorkSummaryProjectGroup {
  projectId: string;
  projectKey: string;
  projectName: string;
  projectPath: string;
  isUnassigned: boolean;
  hostLabel: string;
  environmentKind: 'local' | 'ssh';
  sessionCount: number;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRatePct: number;
  estimatedUsd: number;
  costSharePct: number;
  models: string[];
  firstTs: number;
  lastTs: number;
  sessions: WorkSummarySessionItem[];
}

export interface WorkSummaryTimelineEntry {
  sessionKey: string;
  convId: string;
  dbFile: string;
  logicalDate: string;
  projectId: string;
  projectName: string;
  hostLabel: string;
  environmentKind: 'local' | 'ssh';
  title: string;
  firstGoal: string;
  primaryModel: string;
  turnCount: number;
  totalTokens: number;
  estimatedUsd: number;
  firstTs: number;
  lastTs: number;
}

export interface WorkSummaryDayTimeline {
  logicalDate: string;
  weekday: number;
  sessionCount: number;
  turnCount: number;
  totalTokens: number;
  estimatedUsd: number;
  activeHours: number[];
  firstTs: number | null;
  lastTs: number | null;
  note: string;
  entries: WorkSummaryTimelineEntry[];
}

export interface WorkSummaryHourlyBucket {
  hour: number;
  turns: number;
  tokens: number;
}

export interface WorkSummaryTotals {
  projectCount: number;
  sessionCount: number;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRatePct: number;
  estimatedUsd: number;
  activeDays: number;
  activeHours: number[];
  firstTs: number | null;
  lastTs: number | null;
  activeWindowLabel: string;
}

export interface WorkSummaryReport {
  schemaVersion: 1;
  zeroLlm: true;
  period: WorkSummaryPeriod;
  cutoffHour: number;
  anchorDate: string;
  rangeStartDate: string;
  rangeEndDate: string;
  rangeStartSec: number;
  rangeEndExclusiveSec: number;
  noteKey: string;
  privacyMasked: boolean;
  mergeWorktrees: boolean;
  generatedAt: number;
  totals: WorkSummaryTotals;
  projects: WorkSummaryProjectGroup[];
  timeline: WorkSummaryDayTimeline[];
  hourlyDistribution: WorkSummaryHourlyBucket[];
  note: WorkSummaryNoteEntry | null;
}

export interface BuildWorkSummaryOptions {
  period?: unknown;
  date?: string;
  cutoffHour?: unknown;
  privacyMasked?: boolean;
  mergeWorktrees?: boolean;
  disableFilesystemGitProbe?: boolean;
  repoRootOverrides?: Readonly<Record<string, string>>;
  prices?: Record<string, ApiPricingEntry>;
  rateLocks?: Readonly<Record<string, { usd?: number; price?: ApiPricing }>>;
  sessionMetaById?: ReadonlyMap<string, WorkSummarySessionMeta> | Readonly<Record<string, WorkSummarySessionMeta>>;
  notesByKey?: Readonly<Record<string, WorkSummaryNoteEntry>>;
  nowSec?: number;
  locale?: WorkSummaryLanguage;
}

export interface GenerateWorkSummaryFromStorageOptions {
  stateDir: string;
  conversationsDir?: string;
  period?: unknown;
  date?: string;
  cutoffHour?: unknown;
  privacyMasked?: boolean;
  mergeWorktrees?: boolean;
  enrichFromConversationsDir?: boolean;
  prices?: Record<string, ApiPricingEntry>;
  nowSec?: number;
  locale?: WorkSummaryLanguage;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEK_KEY_RE = /^(\d{4})-W(\d{2})$/;

function round1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function roundUsd(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1e6) / 1e6;
}

function safeNonNegInt(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

export function normalizeWorkSummaryPeriod(raw: unknown): WorkSummaryPeriod {
  if (raw === 'week' || raw === 'weekly' || raw === '7d') return 'week';
  return 'day';
}

export function normalizeLogicalDayCutoffHour(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_LOGICAL_DAY_CUTOFF_HOUR;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LOGICAL_DAY_CUTOFF_HOUR;
  const floored = Math.floor(n);
  return Math.max(MIN_LOGICAL_DAY_CUTOFF_HOUR, Math.min(MAX_LOGICAL_DAY_CUTOFF_HOUR, floored));
}

export function formatLocalDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseDateKeyLocal(dateKey: string): Date | null {
  const m = DATE_KEY_RE.exec(String(dateKey ?? '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const d = new Date(y, mo - 1, da, 0, 0, 0, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da) {
    return null;
  }
  return d;
}

/** 计算给定本地日期的 ISO 周标识（YYYY-Www，周一为一周起始）。 */
export function formatIsoWeekKey(localDate: Date): string {
  const tmp = new Date(localDate.getFullYear(), localDate.getMonth(), localDate.getDate());
  const dayNum = (tmp.getDay() + 6) % 7; // Mon=0 .. Sun=6
  tmp.setDate(tmp.getDate() - dayNum + 3); // Thursday of the same ISO week
  const isoYear = tmp.getFullYear();
  const jan4 = new Date(isoYear, 0, 4);
  const jan4Day = (jan4.getDay() + 6) % 7;
  const week1Mon = new Date(isoYear, 0, 4 - jan4Day);
  const diffDays = Math.round((tmp.getTime() - week1Mon.getTime()) / 86_400_000);
  const weekNum = Math.floor(diffDays / 7) + 1;
  return `${isoYear}-W${String(weekNum).padStart(2, '0')}`;
}

/**
 * 计算任意 Unix 秒级时间戳对应的「逻辑工作日」（YYYY-MM-DD）。
 * 例如 cutoffHour = 4 时：
 * - 2026-12-27 02:30 -> 2026-12-26
 * - 2026-12-27 04:00 -> 2026-12-27
 */
export function resolveLogicalWorkdayDate(
  timestampSec: number,
  cutoffHour = DEFAULT_LOGICAL_DAY_CUTOFF_HOUR,
): string {
  const cut = normalizeLogicalDayCutoffHour(cutoffHour);
  const d = new Date(timestampSec * 1000);
  const logical = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  if (d.getHours() < cut) {
    logical.setDate(logical.getDate() - 1);
  }
  return formatLocalDateKey(logical);
}

/** 计算逻辑日/周的时间窗口（左闭右开 Unix 秒）与包含的所有逻辑日期列表。 */
export function computeWorkSummaryRange(options: {
  period: WorkSummaryPeriod;
  date?: string;
  cutoffHour?: number;
  nowSec?: number;
}): {
  period: WorkSummaryPeriod;
  cutoffHour: number;
  anchorDate: string;
  rangeStartDate: string;
  rangeEndDate: string;
  rangeStartSec: number;
  rangeEndExclusiveSec: number;
  noteKey: string;
  logicalDates: string[];
} {
  const period = normalizeWorkSummaryPeriod(options.period);
  const cutoffHour = normalizeLogicalDayCutoffHour(options.cutoffHour);
  const nowSec =
    typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
      ? Math.floor(options.nowSec)
      : Math.floor(Date.now() / 1000);

  const fallbackLogicalDate = resolveLogicalWorkdayDate(nowSec, cutoffHour);
  const parsedAnchor = options.date ? parseDateKeyLocal(options.date) : null;
  const anchorDateObj = parsedAnchor ?? parseDateKeyLocal(fallbackLogicalDate) ?? new Date();
  const anchorDate = formatLocalDateKey(anchorDateObj);

  if (period === 'day') {
    const startDt = new Date(
      anchorDateObj.getFullYear(),
      anchorDateObj.getMonth(),
      anchorDateObj.getDate(),
      cutoffHour,
      0,
      0,
      0,
    );
    const endDt = new Date(
      anchorDateObj.getFullYear(),
      anchorDateObj.getMonth(),
      anchorDateObj.getDate() + 1,
      cutoffHour,
      0,
      0,
      0,
    );
    return {
      period,
      cutoffHour,
      anchorDate,
      rangeStartDate: anchorDate,
      rangeEndDate: anchorDate,
      rangeStartSec: Math.floor(startDt.getTime() / 1000),
      rangeEndExclusiveSec: Math.floor(endDt.getTime() / 1000),
      noteKey: anchorDate,
      logicalDates: [anchorDate],
    };
  }

  // Weekly: ISO Monday .. Sunday containing anchorDate
  const dayOffsetFromMon = (anchorDateObj.getDay() + 6) % 7;
  const monday = new Date(
    anchorDateObj.getFullYear(),
    anchorDateObj.getMonth(),
    anchorDateObj.getDate() - dayOffsetFromMon,
    0,
    0,
    0,
    0,
  );
  const logicalDates: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i, 0, 0, 0, 0);
    logicalDates.push(formatLocalDateKey(d));
  }
  const startDt = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate(), cutoffHour, 0, 0, 0);
  const endDt = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7, cutoffHour, 0, 0, 0);

  return {
    period,
    cutoffHour,
    anchorDate,
    rangeStartDate: logicalDates[0]!,
    rangeEndDate: logicalDates[logicalDates.length - 1]!,
    rangeStartSec: Math.floor(startDt.getTime() / 1000),
    rangeEndExclusiveSec: Math.floor(endDt.getTime() / 1000),
    noteKey: formatIsoWeekKey(anchorDateObj),
    logicalDates,
  };
}

/** 校验并归一化工作备注键（日：`YYYY-MM-DD`，周：`YYYY-Www`）。 */
export function normalizeWorkSummaryNoteKey(rawKey: unknown, period?: WorkSummaryPeriod): string {
  if (typeof rawKey !== 'string') {
    throw new Error('invalid note key');
  }
  const trimmed = rawKey.trim();
  if (DATE_KEY_RE.test(trimmed)) {
    const parsed = parseDateKeyLocal(trimmed);
    if (!parsed) throw new Error('invalid note date key');
    if (period === 'week') {
      return formatIsoWeekKey(parsed);
    }
    return trimmed;
  }
  const wm = WEEK_KEY_RE.exec(trimmed);
  if (wm) {
    const weekNum = Number(wm[2]);
    if (weekNum < 1 || weekNum > 53) throw new Error('invalid note week key');
    return trimmed;
  }
  throw new Error('invalid note key');
}

function sanitizeNoteText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (cleaned.length <= MAX_WORK_SUMMARY_NOTE_CHARS) return cleaned;
  return cleaned.slice(0, MAX_WORK_SUMMARY_NOTE_CHARS);
}

/** 读取本地人工工作备注存储（`${stateDir}/work-summary-notes.json`）。 */
export async function readWorkSummaryNotes(stateDir: string): Promise<WorkSummaryNotesStore> {
  const empty: WorkSummaryNotesStore = {
    schemaVersion: 1,
    updatedAt: '',
    notes: {},
  };
  if (typeof stateDir !== 'string' || !stateDir.trim()) return empty;
  const filePath = join(stateDir, WORK_SUMMARY_NOTES_FILE);
  try {
    const st = await lstat(filePath).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) return empty;
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkSummaryNotesStore>;
    const notes: Record<string, WorkSummaryNoteEntry> = {};
    if (parsed && typeof parsed === 'object' && parsed.notes && typeof parsed.notes === 'object') {
      for (const [k, val] of Object.entries(parsed.notes)) {
        if (!val || typeof val !== 'object') continue;
        let normalizedKey: string;
        try {
          normalizedKey = normalizeWorkSummaryNoteKey(k);
        } catch {
          continue;
        }
        const text = sanitizeNoteText((val as { text?: unknown }).text);
        if (!text) continue;
        const entryPeriod: WorkSummaryPeriod =
          (val as { period?: unknown }).period === 'week' || WEEK_KEY_RE.test(normalizedKey) ? 'week' : 'day';
        const updatedAt =
          typeof (val as { updatedAt?: unknown }).updatedAt === 'string'
            ? (val as { updatedAt: string }).updatedAt
            : '';
        notes[normalizedKey] = {
          key: normalizedKey,
          period: entryPeriod,
          text,
          updatedAt,
        };
      }
    }
    return {
      schemaVersion: 1,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : '',
      notes,
    };
  } catch {
    return empty;
  }
}

export async function getWorkSummaryNote(
  stateDir: string,
  rawKey: string,
  period?: WorkSummaryPeriod,
): Promise<WorkSummaryNoteEntry | null> {
  const key = normalizeWorkSummaryNoteKey(rawKey, period);
  const store = await readWorkSummaryNotes(stateDir);
  return store.notes[key] ?? null;
}

/** 原子保存（或清空删除）指定日期/周的本地人工备注。 */
export async function saveWorkSummaryNote(
  stateDir: string,
  input: {
    key: string;
    period?: WorkSummaryPeriod;
    text: string;
  },
  options?: { checkFileOwner?: ReparsePointChecker },
): Promise<{ saved: boolean; removed: boolean; note: WorkSummaryNoteEntry | null }> {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('stateDir is required');
  }
  const key = normalizeWorkSummaryNoteKey(input.key, input.period);
  const resolvedPeriod: WorkSummaryPeriod = WEEK_KEY_RE.test(key) ? 'week' : 'day';
  const text = sanitizeNoteText(input.text);

  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const filePath = join(stateDir, WORK_SUMMARY_NOTES_FILE);
  await assertNoReparsePointChain(stateDir, filePath, {
    allowMissingLeaf: true,
    checkFileOwner: options?.checkFileOwner,
  });

  const store = await readWorkSummaryNotes(stateDir);
  const nowIso = new Date().toISOString();
  let removed = false;
  let note: WorkSummaryNoteEntry | null = null;

  if (!text) {
    if (Object.hasOwn(store.notes, key)) {
      delete store.notes[key];
      removed = true;
    }
  } else {
    note = {
      key,
      period: resolvedPeriod,
      text,
      updatedAt: nowIso,
    };
    store.notes[key] = note;
  }

  store.updatedAt = nowIso;
  await atomicJson(filePath, store);
  return { saved: true, removed, note };
}

/**
 * 纯只读查询本地 `usage-ledger-v2.sqlite` 中的账本事件与锁价记录（绝不写原库）。
 */
export async function readLedgerEventsReadOnly(
  stateDir: string,
  range?: { startSec?: number; endExclusiveSec?: number },
): Promise<{
  events: LedgerEvent[];
  rateLocks: Record<string, { usd?: number; price?: ApiPricing }>;
}> {
  const empty = { events: [] as LedgerEvent[], rateLocks: {} as Record<string, { usd?: number; price?: ApiPricing }> };
  if (typeof stateDir !== 'string' || !stateDir.trim()) return empty;
  const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
  if (!existsSync(ledgerPath)) return empty;
  const st = await lstat(ledgerPath).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size === 0) return empty;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON;');
      db.exec('PRAGMA busy_timeout = 1500;');
    } catch {
      // ignore pragma failure on read-only handles
    }

    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('events', 'event_aliases', 'rate_locks')")
          .all() as Array<{ name?: string }>
      )
        .map((r) => String(r.name ?? ''))
        .filter(Boolean),
    );
    if (!tables.has('events')) return empty;

    const eventCols = new Set(
      (db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: string }>).map((c) => String(c.name ?? '')),
    );
    const hasAliases = tables.has('event_aliases');
    const wsCol = eventCols.has('workspace_key') ? (hasAliases ? 'e.workspace_key' : 'workspace_key') : 'NULL AS workspace_key';
    const hostCol = eventCols.has('host_label') ? (hasAliases ? 'e.host_label' : 'host_label') : 'NULL AS host_label';
    const obsCol = eventCols.has('observed_at') ? (hasAliases ? 'e.observed_at' : 'observed_at') : '0 AS observed_at';

    const whereParts: string[] = [];
    const params: number[] = [];
    const tsCol = hasAliases ? 'e.timestamp' : 'timestamp';
    if (hasAliases) {
      whereParts.push('a.legacy_key IS NULL');
    }
    if (typeof range?.startSec === 'number' && Number.isFinite(range.startSec) && range.startSec > 0) {
      whereParts.push(`${tsCol} >= ?`);
      params.push(Math.floor(range.startSec));
    }
    if (typeof range?.endExclusiveSec === 'number' && Number.isFinite(range.endExclusiveSec) && range.endExclusiveSec > 0) {
      whereParts.push(`${tsCol} < ?`);
      params.push(Math.floor(range.endExclusiveSec));
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

    const sql = hasAliases
      ? `SELECT e.payload, ${obsCol}, ${wsCol}, ${hostCol} FROM events e LEFT JOIN event_aliases a ON a.legacy_key = e.event_key ${whereSql} ORDER BY e.timestamp ASC, e.event_key ASC`
      : `SELECT payload, ${obsCol}, ${wsCol}, ${hostCol} FROM events ${whereSql} ORDER BY timestamp ASC, event_key ASC`;

    const events: LedgerEvent[] = [];
    for (const row of db.prepare(sql).iterate(...params) as Iterable<{
      payload?: unknown;
      observed_at?: unknown;
      workspace_key?: unknown;
      host_label?: unknown;
    }>) {
      if (typeof row.payload !== 'string' || !row.payload) continue;
      try {
        const parsed = JSON.parse(row.payload) as LedgerEvent;
        if (!parsed || typeof parsed !== 'object') continue;
        if (Number(row.observed_at) > 0 && !parsed.source_observed_at) {
          parsed.source_observed_at = Number(row.observed_at);
        }
        if (!parsed.workspace_key && typeof row.workspace_key === 'string' && row.workspace_key.trim()) {
          parsed.workspace_key = row.workspace_key.trim();
        }
        if (!parsed.host_label && typeof row.host_label === 'string' && row.host_label.trim()) {
          parsed.host_label = row.host_label.trim();
        }
        events.push(parsed);
      } catch {
        // skip malformed event row without failing report generation
      }
    }

    const rateLocks: Record<string, { usd?: number; price?: ApiPricing }> = {};
    if (tables.has('rate_locks') && events.length > 0) {
      try {
        const neededKeys = new Set(events.map((e) => e.event_key).filter((k): k is string => Boolean(k)));
        for (const r of db.prepare('SELECT event_key, usd, unit_price FROM rate_locks').iterate() as Iterable<{
          event_key?: unknown;
          usd?: unknown;
          unit_price?: unknown;
        }>) {
          const key = typeof r.event_key === 'string' ? r.event_key : '';
          if (!key || !neededKeys.has(key)) continue;
          const usd = typeof r.usd === 'number' && Number.isFinite(r.usd) ? r.usd : undefined;
          let price: ApiPricing | undefined;
          if (typeof r.unit_price === 'string' && r.unit_price) {
            try {
              price = JSON.parse(r.unit_price) as ApiPricing;
            } catch {
              // ignore
            }
          }
          rateLocks[key] = { ...(usd !== undefined ? { usd } : {}), ...(price ? { price } : {}) };
        }
      } catch {
        // rate_locks optional
      }
    }

    return { events, rateLocks };
  } catch {
    return empty;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * 纯只读从 `conversation-search-fts.sqlite`（及可选受限会话库回退）读取会话标题与首轮用户目标。
 */
export async function readSessionMetadataReadOnly(options: {
  stateDir?: string;
  conversationsDir?: string;
  convIds?: ReadonlySet<string> | readonly string[];
  enrichFromConversationsDir?: boolean;
}): Promise<Map<string, WorkSummarySessionMeta>> {
  const result = new Map<string, WorkSummarySessionMeta>();
  const wantedSet = options.convIds
    ? new Set([...options.convIds].map((id) => id.trim().toLowerCase()).filter(Boolean))
    : null;

  if (options.stateDir) {
    const ftsPath = join(options.stateDir, 'conversation-search-fts.sqlite');
    const st = await lstat(ftsPath).catch(() => null);
    if (st && st.isFile() && !st.isSymbolicLink() && st.size > 0) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(ftsPath, { readOnly: true });
        try {
          db.exec('PRAGMA query_only = ON;');
          db.exec('PRAGMA busy_timeout = 1000;');
        } catch {
          // ignore
        }
        const tables = new Set(
          (
            db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('indexed_conversations', 'indexed_chunks')")
              .all() as Array<{ name?: string }>
          ).map((r) => String(r.name ?? '')),
        );
        if (tables.has('indexed_conversations')) {
          const convRows = db
            .prepare('SELECT conv_id, db_file, title, primary_model FROM indexed_conversations')
            .all() as Array<{ conv_id?: string; db_file?: string; title?: string; primary_model?: string }>;
          const firstUserStmt = tables.has('indexed_chunks')
            ? db.prepare("SELECT content FROM indexed_chunks WHERE conv_id = ? AND role = 'user' ORDER BY step_idx ASC LIMIT 1")
            : null;
          for (const row of convRows) {
            const convId = typeof row.conv_id === 'string' ? row.conv_id.trim() : '';
            if (!convId) continue;
            const lower = convId.toLowerCase();
            if (wantedSet && !wantedSet.has(lower)) continue;
            let firstGoal = '';
            if (firstUserStmt) {
              const chunk = firstUserStmt.get(convId) as { content?: string } | undefined;
              if (typeof chunk?.content === 'string') {
                firstGoal = compactOneLine(chunk.content, 180);
              }
            }
            result.set(lower, {
              convId,
              dbFile: typeof row.db_file === 'string' ? row.db_file : `${convId}.db`,
              title: typeof row.title === 'string' ? compactOneLine(row.title, 120) : convId,
              firstGoal,
              primaryModel: typeof row.primary_model === 'string' ? row.primary_model : '',
            });
          }
        }
      } catch {
        // FTS index is optional; degrade silently
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // Optional bounded fallback for sessions missing from FTS index
  if (options.enrichFromConversationsDir && options.conversationsDir && wantedSet && wantedSet.size > 0) {
    let fallbackCount = 0;
    for (const lowerId of wantedSet) {
      if (result.has(lowerId)) continue;
      if (fallbackCount >= 20) break;
      try {
        const resolved = await resolveSafeConversationDbPath(options.conversationsDir, lowerId);
        const conv = await extractConversationFromDb(resolved.dbPath, {
          conversationsDir: options.conversationsDir,
          includeSubagents: false,
        });
        const firstUser = conv.steps.find((s) => s.role === 'user' && s.text?.trim());
        result.set(lowerId, {
          convId: conv.convId,
          dbFile: conv.dbFile,
          title: compactOneLine(conv.title || conv.convId, 120),
          firstGoal: firstUser?.text ? compactOneLine(firstUser.text, 180) : '',
          primaryModel: conv.primaryModel,
        });
        fallbackCount += 1;
      } catch {
        // ignore missing or non-conversation ids
      }
    }
  }

  return result;
}

function compactOneLine(raw: string, maxChars: number): string {
  const clean = String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function deepRedact(raw: string): string {
  if (!raw) return '';
  return redactSensitiveText(redactHandoffText(raw).text);
}

function estimateEventUsd(
  ev: AttributionEventInput,
  prices: Record<string, ApiPricingEntry>,
  rateLocks?: Readonly<Record<string, { usd?: number; price?: ApiPricing }>>,
): number {
  if (typeof ev.estimated_usd === 'number' && Number.isFinite(ev.estimated_usd) && ev.estimated_usd >= 0) {
    return ev.estimated_usd;
  }
  const locked = ev.event_key ? rateLocks?.[ev.event_key] : undefined;
  if (locked && typeof locked.usd === 'number' && Number.isFinite(locked.usd) && locked.usd >= 0) {
    return locked.usd;
  }
  const input = safeNonNegInt(ev.input_tokens);
  const output = safeNonNegInt(ev.output_tokens);
  const cached = safeNonNegInt(ev.cached_tokens);
  const cw = safeNonNegInt(ev.cache_write_tokens);
  const ts = typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds) ? ev.timestamp_seconds : 0;
  const normalizedModel = resolveDatabaseModelFullName(ev.model, null);
  const entry = lookupPricingEntry(prices, normalizedModel)?.entry;
  const resolved = resolvePricingForTimestamp(entry, ts, normalizedModel);
  if (!resolved) return 0;
  const eff = resolveContextTierPricing(resolved, input + cached + cw);
  if (cw > 0 && (!Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0)) {
    return 0;
  }
  try {
    return calculateEstimatedUsd(input, output, cached, eff, cw);
  } catch {
    return 0;
  }
}

function stableProjectId(hostLabel: string, projectCompareKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([hostLabel.toLowerCase(), projectCompareKey]))
    .digest('hex')
    .slice(0, 16);
}

function extractEventConvIdentity(ev: LedgerEvent, logicalDate: string): {
  sessionKey: string;
  convId: string;
  dbFile: string;
} {
  const rawDbFile = typeof ev.db_file === 'string' ? ev.db_file.trim() : '';
  if (rawDbFile) {
    const cleanDb = rawDbFile.replace(/.*[\\/]/, '');
    const convId = cleanDb.replace(/\.db$/i, '');
    return {
      sessionKey: `db:${convId.toLowerCase()}`,
      convId,
      dbFile: cleanDb.toLowerCase().endsWith('.db') ? cleanDb : `${convId}.db`,
    };
  }
  const rawTraj = typeof ev.trajectory_id === 'string' ? ev.trajectory_id.trim() : '';
  if (rawTraj) {
    return {
      sessionKey: `tr:${rawTraj.toLowerCase()}`,
      convId: rawTraj,
      dbFile: `${rawTraj}.db`,
    };
  }
  const rawSrc = typeof ev.source_id === 'string' ? ev.source_id.trim() : '';
  if (rawSrc) {
    return {
      sessionKey: `src:${rawSrc.toLowerCase()}`,
      convId: rawSrc,
      dbFile: '',
    };
  }
  return {
    sessionKey: `day:${logicalDate}`,
    convId: `session-${logicalDate}`,
    dbFile: '',
  };
}

function formatClockHm(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatActiveWindowLabel(firstTs: number | null, lastTs: number | null): string {
  if (!firstTs || !lastTs) return '—';
  const startStr = formatClockHm(firstTs);
  const endStr = formatClockHm(lastTs);
  if (firstTs === lastTs || startStr === endStr) return startStr;
  const d1 = formatLocalDateKey(new Date(firstTs * 1000));
  const d2 = formatLocalDateKey(new Date(lastTs * 1000));
  return d1 !== d2 ? `${startStr} – ${endStr} (+1d)` : `${startStr} – ${endStr}`;
}

function lookupSessionMeta(
  source: BuildWorkSummaryOptions['sessionMetaById'],
  convId: string,
): WorkSummarySessionMeta | undefined {
  if (!source || !convId) return undefined;
  const lower = convId.toLowerCase();
  if (source instanceof Map) {
    return source.get(lower) ?? source.get(convId);
  }
  const rec = source as Record<string, WorkSummarySessionMeta>;
  return rec[lower] ?? rec[convId];
}

/**
 * 确定性隐私掩码：将真实项目路径/目录名与 SSH 主机名映射为 `Project #N` / `Remote #N`，
 * 保持与 P2-3 `applyPrivacyMaskToAttributionReport` 一致的排序与命名语义。
 */
export function applyPrivacyMaskToWorkSummary(
  report: WorkSummaryReport,
  enabled: boolean,
): WorkSummaryReport {
  if (!enabled) return report;
  if (report.privacyMasked) return report;

  const sshHostKeys = [
    ...new Set(
      report.projects
        .filter((p) => p.environmentKind === 'ssh' || p.hostLabel !== LOCAL_HOST_LABEL)
        .map((p) => p.hostLabel)
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const hostAlias = new Map<string, string>();
  sshHostKeys.forEach((rawHost, idx) => {
    hostAlias.set(rawHost, `Remote #${idx + 1}`);
  });
  const maskHost = (host: string, kind: 'local' | 'ssh'): string => {
    if (kind === 'local' && host === LOCAL_HOST_LABEL) return LOCAL_HOST_LABEL;
    return hostAlias.get(host) ?? (host === LOCAL_HOST_LABEL ? LOCAL_HOST_LABEL : 'Remote #1');
  };

  const nonUnassignedKeys = [
    ...new Set(
      report.projects
        .filter((p) => !p.isUnassigned && p.projectKey !== UNASSIGNED_WORKSPACE_KEY)
        .map((p) => p.projectKey),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const projectAlias = new Map<string, { name: string; maskedKey: string }>();
  nonUnassignedKeys.forEach((rawKey, idx) => {
    const n = idx + 1;
    projectAlias.set(rawKey, { name: `Project #${n}`, maskedKey: `masked:project-${n}` });
  });

  const projectNameById = new Map<string, { name: string; host: string }>();

  const maskedProjects: WorkSummaryProjectGroup[] = report.projects.map((p) => {
    const maskedHost = maskHost(p.hostLabel, p.environmentKind);
    if (p.isUnassigned || p.projectKey === UNASSIGNED_WORKSPACE_KEY) {
      projectNameById.set(p.projectId, { name: p.projectName, host: maskedHost });
      return {
        ...p,
        projectKey: UNASSIGNED_WORKSPACE_KEY,
        projectPath: '',
        hostLabel: maskedHost,
        sessions: p.sessions.map((s) => ({
          ...s,
          title: deepRedact(s.title),
          firstGoal: deepRedact(s.firstGoal),
        })),
      };
    }
    const alias = projectAlias.get(p.projectKey) ?? { name: 'Project #1', maskedKey: 'masked:project-1' };
    projectNameById.set(p.projectId, { name: alias.name, host: maskedHost });
    return {
      ...p,
      projectKey: alias.maskedKey,
      projectName: alias.name,
      projectPath: alias.name,
      hostLabel: maskedHost,
      sessions: p.sessions.map((s) => ({
        ...s,
        title: deepRedact(s.title),
        firstGoal: deepRedact(s.firstGoal),
      })),
    };
  });

  const maskedTimeline: WorkSummaryDayTimeline[] = report.timeline.map((day) => ({
    ...day,
    note: deepRedact(day.note),
    entries: day.entries.map((entry) => {
      const mapped = projectNameById.get(entry.projectId);
      return {
        ...entry,
        projectName: mapped?.name ?? entry.projectName,
        hostLabel: mapped?.host ?? maskHost(entry.hostLabel, entry.environmentKind),
        title: deepRedact(entry.title),
        firstGoal: deepRedact(entry.firstGoal),
      };
    }),
  }));

  return {
    ...report,
    privacyMasked: true,
    projects: maskedProjects,
    timeline: maskedTimeline,
    note: report.note ? { ...report.note, text: deepRedact(report.note.text) } : null,
  };
}

/**
 * 纯函数聚合核心：按逻辑工作日切分点聚合工作日报 / 周报时间线。
 */
export function buildWorkSummaryReport(
  events: ReadonlyArray<AttributionEventInput>,
  options: BuildWorkSummaryOptions = {},
): WorkSummaryReport {
  const period = normalizeWorkSummaryPeriod(options.period);
  const cutoffHour = normalizeLogicalDayCutoffHour(options.cutoffHour);
  const mergeWorktrees = options.mergeWorktrees !== false;
  const locale: WorkSummaryLanguage = options.locale === 'en' ? 'en' : 'zh-Hans';
  const nowSec =
    typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
      ? Math.floor(options.nowSec)
      : Math.floor(Date.now() / 1000);
  const prices = options.prices ?? DEFAULT_API_PRICES;

  const range = computeWorkSummaryRange({
    period,
    date: options.date,
    cutoffHour,
    nowSec,
  });

  const fsCache = new Map<string, string | null>();
  const hourly: WorkSummaryHourlyBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    turns: 0,
    tokens: 0,
  }));

  interface SessionAcc {
    sessionKey: string;
    convId: string;
    dbFile: string;
    logicalDate: string;
    projectBucketKey: string;
    projectId: string;
    turnCount: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    estimatedUsd: number;
    firstTs: number;
    lastTs: number;
    models: Map<string, number>;
  }

  interface ProjectAcc {
    projectId: string;
    projectKey: string;
    isUnassigned: boolean;
    hostLabel: string;
    envKind: 'local' | 'ssh';
    turnCount: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    estimatedUsd: number;
    firstTs: number;
    lastTs: number;
    models: Map<string, number>;
    sessions: Map<string, SessionAcc>;
  }

  interface DayAcc {
    logicalDate: string;
    weekday: number;
    turnCount: number;
    totalTokens: number;
    estimatedUsd: number;
    activeHours: Set<number>;
    firstTs: number | null;
    lastTs: number | null;
    sessions: Map<string, SessionAcc>;
  }

  const dayMap = new Map<string, DayAcc>();
  for (const dateStr of range.logicalDates) {
    const parsed = parseDateKeyLocal(dateStr);
    dayMap.set(dateStr, {
      logicalDate: dateStr,
      weekday: parsed ? parsed.getDay() : 0,
      turnCount: 0,
      totalTokens: 0,
      estimatedUsd: 0,
      activeHours: new Set<number>(),
      firstTs: null,
      lastTs: null,
      sessions: new Map(),
    });
  }

  const projectMap = new Map<string, ProjectAcc>();
  const globalActiveHours = new Set<number>();
  const globalSessionKeys = new Set<string>();

  let grandTurns = 0;
  let grandInput = 0;
  let grandOutput = 0;
  let grandCached = 0;
  let grandCacheWrite = 0;
  let grandTotal = 0;
  let grandUsd = 0;
  let grandFirstTs: number | null = null;
  let grandLastTs: number | null = null;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const ts =
      typeof ev.timestamp_seconds === 'number' && Number.isFinite(ev.timestamp_seconds)
        ? Math.floor(ev.timestamp_seconds)
        : 0;
    if (ts <= 0 || ts < range.rangeStartSec || ts >= range.rangeEndExclusiveSec) continue;

    const logicalDate = resolveLogicalWorkdayDate(ts, cutoffHour);
    const dayAcc = dayMap.get(logicalDate);
    if (!dayAcc) continue;

    const evEnv = normalizeEventEnvironment(ev);
    const rawWorkspaceKey = normalizeEventWorkspaceKey(ev);
    const hostLabel = normalizeEventHostLabel(ev);
    const envKind: 'local' | 'ssh' = evEnv.kind === 'ssh' || hostLabel !== LOCAL_HOST_LABEL ? 'ssh' : 'local';

    let logicalProjectKey = rawWorkspaceKey;
    if (mergeWorktrees && rawWorkspaceKey !== UNASSIGNED_WORKSPACE_KEY) {
      const resolvedRoot = resolveGitMainRepoRootFromPath(rawWorkspaceKey, {
        repoRootOverrides: options.repoRootOverrides,
        fsCache,
        disableFilesystemGitProbe: options.disableFilesystemGitProbe || envKind === 'ssh',
      });
      if (resolvedRoot) logicalProjectKey = resolvedRoot;
    }

    const isUnassigned = logicalProjectKey === UNASSIGNED_WORKSPACE_KEY;
    const projCmpKey = workspaceCompareKey(logicalProjectKey);
    const projectBucketKey = `${hostLabel.toLowerCase()}|${projCmpKey}`;
    const projectId = stableProjectId(hostLabel, projCmpKey);

    const inputTokens = safeNonNegInt(ev.input_tokens);
    const outputTokens = safeNonNegInt(ev.output_tokens);
    const cachedTokens = safeNonNegInt(ev.cached_tokens);
    const cacheWriteTokens = safeNonNegInt(ev.cache_write_tokens);
    const totalTokens = safeNonNegInt(ev.total_tokens) || inputTokens + outputTokens + cachedTokens + cacheWriteTokens;
    const usd = estimateEventUsd(ev, prices, options.rateLocks);
    const modelName = resolveDatabaseModelFullName(ev.model, null);

    grandTurns += 1;
    grandInput += inputTokens;
    grandOutput += outputTokens;
    grandCached += cachedTokens;
    grandCacheWrite += cacheWriteTokens;
    grandTotal += totalTokens;
    grandUsd += usd;
    if (grandFirstTs === null || ts < grandFirstTs) grandFirstTs = ts;
    if (grandLastTs === null || ts > grandLastTs) grandLastTs = ts;

    const hr = new Date(ts * 1000).getHours();
    globalActiveHours.add(hr);
    const hb = hourly[hr];
    if (hb) {
      hb.turns += 1;
      hb.tokens += totalTokens;
    }

    let proj = projectMap.get(projectBucketKey);
    if (!proj) {
      proj = {
        projectId,
        projectKey: logicalProjectKey,
        isUnassigned,
        hostLabel,
        envKind,
        turnCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        firstTs: ts,
        lastTs: ts,
        models: new Map(),
        sessions: new Map(),
      };
      projectMap.set(projectBucketKey, proj);
    }
    proj.turnCount += 1;
    proj.inputTokens += inputTokens;
    proj.outputTokens += outputTokens;
    proj.cachedTokens += cachedTokens;
    proj.cacheWriteTokens += cacheWriteTokens;
    proj.totalTokens += totalTokens;
    proj.estimatedUsd += usd;
    if (ts < proj.firstTs) proj.firstTs = ts;
    if (ts > proj.lastTs) proj.lastTs = ts;
    if (modelName) {
      proj.models.set(modelName, (proj.models.get(modelName) ?? 0) + 1);
    }

    const identity = extractEventConvIdentity(ev, logicalDate);
    globalSessionKeys.add(`${projectBucketKey}|${identity.sessionKey}`);

    let sess = proj.sessions.get(identity.sessionKey);
    if (!sess) {
      sess = {
        sessionKey: identity.sessionKey,
        convId: identity.convId,
        dbFile: identity.dbFile,
        logicalDate,
        projectBucketKey,
        projectId,
        turnCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        firstTs: ts,
        lastTs: ts,
        models: new Map(),
      };
      proj.sessions.set(identity.sessionKey, sess);
    }
    sess.turnCount += 1;
    sess.inputTokens += inputTokens;
    sess.outputTokens += outputTokens;
    sess.cachedTokens += cachedTokens;
    sess.cacheWriteTokens += cacheWriteTokens;
    sess.totalTokens += totalTokens;
    sess.estimatedUsd += usd;
    if (ts < sess.firstTs) sess.firstTs = ts;
    if (ts > sess.lastTs) sess.lastTs = ts;
    if (modelName) {
      sess.models.set(modelName, (sess.models.get(modelName) ?? 0) + 1);
    }

    // Per-day timeline session accumulator
    const daySessionKey = `${projectBucketKey}|${identity.sessionKey}`;
    dayAcc.turnCount += 1;
    dayAcc.totalTokens += totalTokens;
    dayAcc.estimatedUsd += usd;
    dayAcc.activeHours.add(hr);
    if (dayAcc.firstTs === null || ts < dayAcc.firstTs) dayAcc.firstTs = ts;
    if (dayAcc.lastTs === null || ts > dayAcc.lastTs) dayAcc.lastTs = ts;

    let dSess = dayAcc.sessions.get(daySessionKey);
    if (!dSess) {
      dSess = {
        sessionKey: identity.sessionKey,
        convId: identity.convId,
        dbFile: identity.dbFile,
        logicalDate,
        projectBucketKey,
        projectId,
        turnCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedUsd: 0,
        firstTs: ts,
        lastTs: ts,
        models: new Map(),
      };
      dayAcc.sessions.set(daySessionKey, dSess);
    }
    dSess.turnCount += 1;
    dSess.inputTokens += inputTokens;
    dSess.outputTokens += outputTokens;
    dSess.cachedTokens += cachedTokens;
    dSess.cacheWriteTokens += cacheWriteTokens;
    dSess.totalTokens += totalTokens;
    dSess.estimatedUsd += usd;
    if (ts < dSess.firstTs) dSess.firstTs = ts;
    if (ts > dSess.lastTs) dSess.lastTs = ts;
    if (modelName) {
      dSess.models.set(modelName, (dSess.models.get(modelName) ?? 0) + 1);
    }
  }

  const calcCacheHit = (inp: number, cac: number, cw: number): number => {
    const denom = inp + cac + cw;
    return denom > 0 ? round1((cac / denom) * 100) : 0;
  };

  const toSessionItem = (s: SessionAcc): WorkSummarySessionItem => {
    const meta = lookupSessionMeta(options.sessionMetaById, s.convId);
    const models = [...s.models.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([m]) => m);
    const primaryModel = models[0] ?? meta?.primaryModel ?? '';
    const rawTitle = meta?.title?.trim() || s.convId;
    const rawGoal = meta?.firstGoal?.trim() || '';
    return {
      sessionKey: s.sessionKey,
      convId: s.convId,
      dbFile: s.dbFile || meta?.dbFile || '',
      title: deepRedact(rawTitle) || s.convId,
      firstGoal: deepRedact(rawGoal),
      models,
      primaryModel,
      turnCount: s.turnCount,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cachedTokens: s.cachedTokens,
      cacheWriteTokens: s.cacheWriteTokens,
      totalTokens: s.totalTokens,
      estimatedUsd: roundUsd(s.estimatedUsd),
      firstTs: s.firstTs,
      lastTs: s.lastTs,
      logicalDate: s.logicalDate,
    };
  };

  const projectMetaById = new Map<string, { name: string; hostLabel: string; envKind: 'local' | 'ssh' }>();

  const projects: WorkSummaryProjectGroup[] = [...projectMap.values()]
    .map((p) => {
      const name = extractWorkspaceDisplayName(p.projectKey, locale);
      projectMetaById.set(p.projectId, { name, hostLabel: p.hostLabel, envKind: p.envKind });
      const sessions = [...p.sessions.values()]
        .map(toSessionItem)
        .sort((a, b) => a.firstTs - b.firstTs || a.convId.localeCompare(b.convId));
      const topModels = [...p.models.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 4)
        .map(([m]) => m);
      const costSharePct =
        grandUsd > 0
          ? round1((p.estimatedUsd / grandUsd) * 100)
          : grandTotal > 0
            ? round1((p.totalTokens / grandTotal) * 100)
            : 0;
      return {
        projectId: p.projectId,
        projectKey: p.projectKey,
        projectName: name,
        projectPath: p.isUnassigned ? '' : p.projectKey,
        isUnassigned: p.isUnassigned,
        hostLabel: p.hostLabel,
        environmentKind: p.envKind,
        sessionCount: sessions.length,
        turnCount: p.turnCount,
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        cachedTokens: p.cachedTokens,
        cacheWriteTokens: p.cacheWriteTokens,
        totalTokens: p.totalTokens,
        cacheHitRatePct: calcCacheHit(p.inputTokens, p.cachedTokens, p.cacheWriteTokens),
        estimatedUsd: roundUsd(p.estimatedUsd),
        costSharePct,
        models: topModels,
        firstTs: p.firstTs,
        lastTs: p.lastTs,
        sessions,
      };
    })
    .sort(
      (a, b) =>
        b.estimatedUsd - a.estimatedUsd ||
        b.totalTokens - a.totalTokens ||
        b.turnCount - a.turnCount ||
        a.projectKey.localeCompare(b.projectKey),
    );

  const notesByKey = options.notesByKey ?? {};
  let activeDays = 0;

  const timeline: WorkSummaryDayTimeline[] = range.logicalDates.map((dateStr) => {
    const acc = dayMap.get(dateStr)!;
    if (acc.turnCount > 0) activeDays += 1;
    const entries: WorkSummaryTimelineEntry[] = [...acc.sessions.values()]
      .map((s) => {
        const item = toSessionItem(s);
        const pMeta = projectMetaById.get(s.projectId) ?? {
          name: extractWorkspaceDisplayName(UNASSIGNED_WORKSPACE_KEY, locale),
          hostLabel: LOCAL_HOST_LABEL,
          envKind: 'local' as const,
        };
        return {
          sessionKey: item.sessionKey,
          convId: item.convId,
          dbFile: item.dbFile,
          logicalDate: dateStr,
          projectId: s.projectId,
          projectName: pMeta.name,
          hostLabel: pMeta.hostLabel,
          environmentKind: pMeta.envKind,
          title: item.title,
          firstGoal: item.firstGoal,
          primaryModel: item.primaryModel,
          turnCount: item.turnCount,
          totalTokens: item.totalTokens,
          estimatedUsd: item.estimatedUsd,
          firstTs: item.firstTs,
          lastTs: item.lastTs,
        };
      })
      .sort((a, b) => a.firstTs - b.firstTs || a.convId.localeCompare(b.convId));

    const dayNote = notesByKey[dateStr]?.text ? deepRedact(notesByKey[dateStr]!.text) : '';

    return {
      logicalDate: dateStr,
      weekday: acc.weekday,
      sessionCount: entries.length,
      turnCount: acc.turnCount,
      totalTokens: acc.totalTokens,
      estimatedUsd: roundUsd(acc.estimatedUsd),
      activeHours: [...acc.activeHours].sort((a, b) => a - b),
      firstTs: acc.firstTs,
      lastTs: acc.lastTs,
      note: dayNote,
      entries,
    };
  });

  const periodNote = notesByKey[range.noteKey] ?? null;

  const baseReport: WorkSummaryReport = {
    schemaVersion: 1,
    zeroLlm: true,
    period,
    cutoffHour,
    anchorDate: range.anchorDate,
    rangeStartDate: range.rangeStartDate,
    rangeEndDate: range.rangeEndDate,
    rangeStartSec: range.rangeStartSec,
    rangeEndExclusiveSec: range.rangeEndExclusiveSec,
    noteKey: range.noteKey,
    privacyMasked: false,
    mergeWorktrees,
    generatedAt: nowSec,
    totals: {
      projectCount: projects.length,
      sessionCount: globalSessionKeys.size,
      turnCount: grandTurns,
      inputTokens: grandInput,
      outputTokens: grandOutput,
      cachedTokens: grandCached,
      cacheWriteTokens: grandCacheWrite,
      totalTokens: grandTotal,
      cacheHitRatePct: calcCacheHit(grandInput, grandCached, grandCacheWrite),
      estimatedUsd: roundUsd(grandUsd),
      activeDays,
      activeHours: [...globalActiveHours].sort((a, b) => a - b),
      firstTs: grandFirstTs,
      lastTs: grandLastTs,
      activeWindowLabel: formatActiveWindowLabel(grandFirstTs, grandLastTs),
    },
    projects,
    timeline,
    hourlyDistribution: hourly,
    note: periodNote ? { ...periodNote } : null,
  };

  return options.privacyMasked ? applyPrivacyMaskToWorkSummary(baseReport, true) : baseReport;
}

/**
 * 端到端纯只读聚合入口：读取本地账本 + FTS 会话元数据 + 本地人工备注，输出工作日报 / 周报。
 */
export async function generateWorkSummaryFromStorage(
  options: GenerateWorkSummaryFromStorageOptions,
): Promise<WorkSummaryReport> {
  const period = normalizeWorkSummaryPeriod(options.period);
  const cutoffHour = normalizeLogicalDayCutoffHour(options.cutoffHour);
  const nowSec =
    typeof options.nowSec === 'number' && Number.isFinite(options.nowSec) && options.nowSec > 0
      ? Math.floor(options.nowSec)
      : Math.floor(Date.now() / 1000);

  const range = computeWorkSummaryRange({
    period,
    date: options.date,
    cutoffHour,
    nowSec,
  });

  const [{ events, rateLocks }, notesStore] = await Promise.all([
    readLedgerEventsReadOnly(options.stateDir, {
      startSec: range.rangeStartSec,
      endExclusiveSec: range.rangeEndExclusiveSec,
    }),
    readWorkSummaryNotes(options.stateDir),
  ]);

  const convIds = new Set<string>();
  for (const ev of events) {
    const id = extractEventConvIdentity(ev, range.anchorDate);
    if (id.convId) convIds.add(id.convId);
  }

  const sessionMetaById =
    convIds.size > 0
      ? await readSessionMetadataReadOnly({
          stateDir: options.stateDir,
          conversationsDir: options.conversationsDir,
          convIds,
          enrichFromConversationsDir: options.enrichFromConversationsDir !== false,
        })
      : new Map<string, WorkSummarySessionMeta>();

  return buildWorkSummaryReport(events, {
    period,
    date: range.anchorDate,
    cutoffHour,
    privacyMasked: options.privacyMasked === true,
    mergeWorktrees: options.mergeWorktrees !== false,
    prices: options.prices,
    rateLocks,
    sessionMetaById,
    notesByKey: notesStore.notes,
    nowSec,
    locale: options.locale,
  });
}

function escapeMdInline(raw: string): string {
  return String(raw ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
}

function formatHostForMd(hostLabel: string, envKind: 'local' | 'ssh', isEn: boolean): string {
  if (envKind === 'local' && hostLabel === LOCAL_HOST_LABEL) {
    return isEn ? 'Local' : '本机';
  }
  return hostLabel;
}

function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/**
 * 导出 Zero-PII 工作日报 / 周报 Markdown：
 * 无论隐私项目掩码是否开启，所有会话标题、首轮目标、人工备注与最终整篇文档均强制经过 `redactSensitiveText` 脱敏。
 */
export function formatWorkSummaryMarkdown(
  report: WorkSummaryReport,
  options?: { locale?: WorkSummaryLanguage; privacyMasked?: boolean },
): string {
  const isEn = options?.locale === 'en';
  const effective =
    options?.privacyMasked === true && !report.privacyMasked
      ? applyPrivacyMaskToWorkSummary(report, true)
      : report;

  const cutStr = `${String(effective.cutoffHour).padStart(2, '0')}:00`;
  const heading =
    effective.period === 'week'
      ? isEn
        ? `# Weekly Work Summary (${effective.rangeStartDate} – ${effective.rangeEndDate})`
        : `# 工作周报（${effective.rangeStartDate} ~ ${effective.rangeEndDate}）`
      : isEn
        ? `# Daily Work Summary (${effective.rangeStartDate})`
        : `# 工作日报（${effective.rangeStartDate}）`;

  const lines: string[] = [heading, ''];
  lines.push(
    isEn
      ? `- **Period**: ${effective.period === 'week' ? `Weekly (${effective.noteKey})` : `Daily (${effective.rangeStartDate})`} · **Logical Day Cutoff**: ${cutStr}`
      : `- **统计周期**：${effective.period === 'week' ? `周报（${effective.noteKey}）` : `日报（${effective.rangeStartDate}）`} · **逻辑切日时间**：${cutStr}`,
  );
  lines.push(
    isEn
      ? `- **Mode**: Local 0-LLM Timeline · **Privacy Mask**: ${effective.privacyMasked ? 'Enabled (`Project #N` / `Remote #N`)' : 'Off (secrets/emails/paths still redacted)'}`
      : `- **生成方式**：纯本地 0-LLM 时间线聚合 · **项目隐私掩码**：${effective.privacyMasked ? '已开启（`Project #N` / `Remote #N`）' : '关闭（密钥/邮箱/本机绝对路径仍强制脱敏）'}`,
  );
  lines.push('');

  // Key Metrics
  const tot = effective.totals;
  lines.push(isEn ? '## Key Metrics' : '## 核心指标');
  lines.push('');
  lines.push(
    isEn
      ? `| Projects | Sessions | Turns | Total Tokens | Cache Hit | Est. Cost (USD) | Active Window |`
      : `| 涉及项目 | 会话数 | 轮次数 | 总 Token | 缓存命中率 | 估算费用 (USD) | 活跃时段 |`,
  );
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  lines.push(
    `| ${tot.projectCount} | ${tot.sessionCount} | ${tot.turnCount} | ${formatTokensCompact(tot.totalTokens)} | ${tot.cacheHitRatePct}% | $${round2(tot.estimatedUsd).toFixed(2)} | ${escapeMdInline(tot.activeWindowLabel)} |`,
  );
  lines.push('');

  // Manual Note
  if (effective.note?.text) {
    lines.push(isEn ? '## Work Notes' : '## 人工工作备注');
    lines.push('');
    lines.push(deepRedact(effective.note.text));
    lines.push('');
  }

  // Projects Grouping
  lines.push(isEn ? '## Breakdown by Project / Workspace' : '## 按项目 / 工作区汇总');
  lines.push('');
  if (effective.projects.length === 0) {
    lines.push(isEn ? '_No recorded activity in this period._' : '_该逻辑周期内暂无本地用量记录。_');
    lines.push('');
  } else {
    for (const p of effective.projects) {
      const hostDisp = formatHostForMd(p.hostLabel, p.environmentKind, isEn);
      lines.push(
        `### ${escapeMdInline(p.projectName)} (${escapeMdInline(hostDisp)}) — ${p.sessionCount} ${isEn ? 'sessions' : '会话'} · ${p.turnCount} ${isEn ? 'turns' : '轮'} · ${formatTokensCompact(p.totalTokens)} tok · $${round2(p.estimatedUsd).toFixed(2)}`,
      );
      lines.push('');
      for (const s of p.sessions) {
        const win = formatActiveWindowLabel(s.firstTs, s.lastTs);
        const goalSuffix =
          s.firstGoal && s.firstGoal !== s.title
            ? ` — ${escapeMdInline(s.firstGoal)}`
            : '';
        const modelTag = s.primaryModel ? ` \`${escapeMdInline(s.primaryModel)}\`` : '';
        lines.push(
          `- **${win}** · ${escapeMdInline(s.title)}${modelTag} (${s.turnCount} ${isEn ? 'turns' : '轮'}, ${formatTokensCompact(s.totalTokens)} tok, $${round2(s.estimatedUsd).toFixed(2)})${goalSuffix}`,
        );
      }
      lines.push('');
    }
  }

  // Chronological Timeline
  lines.push(isEn ? '## Chronological Timeline' : '## 时间线明细');
  lines.push('');
  const nonEmptyDays = effective.timeline.filter((d) => d.entries.length > 0 || d.note);
  if (nonEmptyDays.length === 0) {
    lines.push(isEn ? '_No timeline entries recorded._' : '_暂无时间线条目。_');
    lines.push('');
  } else {
    for (const day of nonEmptyDays) {
      lines.push(
        `### ${day.logicalDate} (${day.sessionCount} ${isEn ? 'sessions' : '会话'} · ${day.turnCount} ${isEn ? 'turns' : '轮'} · ${formatTokensCompact(day.totalTokens)} tok · $${round2(day.estimatedUsd).toFixed(2)})`,
      );
      lines.push('');
      if (day.note && (effective.period === 'week' || day.note !== effective.note?.text)) {
        lines.push(`> ${isEn ? 'Note' : '备注'}: ${escapeMdInline(day.note)}`);
        lines.push('');
      }
      for (const e of day.entries) {
        const win = formatActiveWindowLabel(e.firstTs, e.lastTs);
        lines.push(
          `- \`${win}\` **[${escapeMdInline(e.projectName)}]** ${escapeMdInline(e.title)} (${e.turnCount} ${isEn ? 'turns' : '轮'}, $${round2(e.estimatedUsd).toFixed(2)})`,
        );
      }
      lines.push('');
    }
  }

  lines.push('---');
  lines.push(
    isEn
      ? '_Generated locally by AntigravityBox (0-LLM, Zero-PII redacted; API cost is estimated from public pricing)._'
      : '_由 AntigravityBox 纯本地零 LLM 生成（已强制执行 Zero-PII 敏感信息脱敏；费用基于公开定价表估算）。_',
  );

  const rawMarkdown = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return redactSensitiveText(redactHandoffText(rawMarkdown).text);
}

export function suggestWorkSummaryFileName(report: WorkSummaryReport): string {
  const tag = report.period === 'week' ? report.noteKey : report.rangeStartDate;
  return `antigravitybox-work-summary-${report.period}-${tag}.md`;
}
