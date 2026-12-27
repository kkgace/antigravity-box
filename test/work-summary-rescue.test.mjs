// AntigravityBox — P1-3 本地零 LLM 工作日报/周报时间线 + 异常/截断会话只读健康检查与抢救提取测试套件。
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  WORK_SUMMARY_NOTES_FILE,
  applyPrivacyMaskToWorkSummary,
  buildWorkSummaryReport,
  computeWorkSummaryRange,
  formatWorkSummaryMarkdown,
  generateWorkSummaryFromStorage,
  getWorkSummaryNote,
  readWorkSummaryNotes,
  resolveLogicalWorkdayDate,
  saveWorkSummaryNote,
} from '../dist/core/work-summary.js';
import {
  checkConversationFileHealth,
  inspectProtobufFrameHealth,
  rescueConversationFromDir,
  rescueConversationReadOnly,
  scanConversationsHealth,
} from '../dist/core/session-rescue.js';
import { closeSqliteReadPool } from '../dist/core/sqlite-read.js';
import { createIpcDomainRegistry } from '../dist/electron/ipc-domain-registry.js';
import {
  WORK_SUMMARY_IPC_CHANNELS,
  WORK_SUMMARY_IPC_DOMAIN,
  assertNoWorkSummaryPathPayload,
  createWorkSummaryIpcDomain,
  resolveSafeRescueConversationTarget,
  validateRescueConversationRef,
} from '../dist/electron/ipc-work-summary-domain.js';
import {
  renderSessionRescueModalBodyHtml,
  renderWorkSummaryMarkdownPreviewHtml,
  renderWorkSummaryTimelineHtml,
} from '../renderer/pages/work-summary.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const tempDirs = [];
function mkTempDir(prefix = 'agbox-p13-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await closeSqliteReadPool();
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function localTs(year, month, day, hour = 12, minute = 0, second = 0) {
  return Math.floor(new Date(year, month - 1, day, hour, minute, second, 0).getTime() / 1000);
}

function encodeVarint(val) {
  let n = typeof val === 'bigint' ? val : BigInt(val);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, payload) {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function pbTimestamp(seconds) {
  return pbVarint(1, seconds);
}

function pbToolCall(id, name, argsJson) {
  return Buffer.concat([
    pbBytes(1, id),
    pbBytes(2, name),
    pbBytes(3, argsJson),
  ]);
}

function pbStepMetadata({ createdAt, toolCall }) {
  const parts = [];
  if (createdAt) parts.push(pbBytes(1, pbTimestamp(createdAt)));
  if (toolCall) parts.push(pbBytes(4, toolCall));
  return Buffer.concat(parts);
}

function pbGenMetadata({ responseModel, startedAt, stepIndices, inputTokens, outputTokens, cachedRead }) {
  const usage = Buffer.concat([
    ...(inputTokens ? [pbVarint(2, inputTokens)] : []),
    ...(outputTokens ? [pbVarint(3, outputTokens)] : []),
    ...(cachedRead ? [pbVarint(5, cachedRead)] : []),
  ]);
  const chatModel = Buffer.concat([
    pbBytes(1, responseModel),
    pbBytes(2, usage),
    ...(startedAt ? [pbBytes(4, pbTimestamp(startedAt))] : []),
  ]);
  const parts = [pbBytes(1, chatModel)];
  for (const idx of stepIndices ?? []) {
    parts.push(pbVarint(5, idx));
  }
  return Buffer.concat(parts);
}

function createHealthyConversationDb(dbPath, { title, baseTs }) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE trajectory_meta (title TEXT);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL,
        status INTEGER NOT NULL,
        metadata BLOB,
        step_payload BLOB
      );
    `);
    db.prepare('INSERT INTO trajectory_meta(title) VALUES (?)').run(title);
    db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)').run(
      0,
      pbGenMetadata({
        responseModel: 'claude-sonnet-4-6',
        startedAt: baseTs,
        stepIndices: [0, 1, 2],
        inputTokens: 4000,
        outputTokens: 800,
        cachedRead: 12000,
      }),
    );

    const userPayload = pbBytes(
      1,
      'Fix auth token refresh in C:\\Users\\alice\\secret-repo\\core\\auth.ts with key sk-ant-api03-secretsecretsecret123456 and contact alice@example.com',
    );
    const assistantPayload = Buffer.concat([
      pbBytes(1, 'Updated core/auth.ts to refresh Bearer ghp_1234567890abcdefghij123456 cleanly.'),
      pbBytes(6, 'Checked token expiry edge case.'),
      pbBytes(3, pbToolCall('tc-1', 'apply_edit', '{"path":"core/auth.ts"}')),
    ]);
    const toolPayload = pbBytes(
      1,
      'TypeError: Cannot read properties of undefined (reading "refreshToken")\nexit code 1',
    );

    const ins = db.prepare('INSERT INTO steps(idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    ins.run(0, 14, 3, pbStepMetadata({ createdAt: baseTs }), userPayload);
    ins.run(1, 15, 3, pbStepMetadata({ createdAt: baseTs + 15 }), assistantPayload);
    ins.run(
      2,
      20,
      4,
      pbStepMetadata({
        createdAt: baseTs + 30,
        toolCall: pbToolCall('tc-2', 'run_command', '{"cmd":"npm test"}'),
      }),
      toolPayload,
    );
  } finally {
    db.close();
  }
}

function createBadProtobufConversationDb(dbPath, { baseTs }) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE trajectory_meta (title TEXT);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL,
        status INTEGER NOT NULL,
        metadata BLOB,
        step_payload BLOB
      );
    `);
    db.prepare('INSERT INTO trajectory_meta(title) VALUES (?)').run('Partial Corrupt Frame Session');
    const ins = db.prepare('INSERT INTO steps(idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    // Valid user turn
    ins.run(0, 14, 3, pbStepMetadata({ createdAt: baseTs }), pbBytes(1, 'Refactor cache layer and run benchmarks.'));
    // Corrupted Protobuf frame: invalid wireType 7 + truncated length-delimited payload
    const totallyBadFrame = Buffer.from([0x0f, 0xff, 0x80, 0x80]);
    ins.run(1, 15, 3, pbStepMetadata({ createdAt: baseTs + 10 }), totallyBadFrame);
    // Truncated length-delimited frame after a valid prefix field
    const truncatedAfterPrefix = Buffer.concat([
      pbBytes(1, 'Salvaged prefix response before truncation.'),
      Buffer.from([0x12, 0x7f, 0x41, 0x42]), // declares 127 bytes, only 2 present
    ]);
    ins.run(2, 15, 3, pbStepMetadata({ createdAt: baseTs + 20 }), truncatedAfterPrefix);
  } finally {
    db.close();
  }
}

function createMockLedgerDb(stateDir, events) {
  const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
  const db = new DatabaseSync(ledgerPath);
  try {
    db.exec('PRAGMA user_version = 2;');
    db.exec(`
      CREATE TABLE events (
        event_key TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        account_id TEXT,
        model TEXT NOT NULL,
        payload TEXT NOT NULL,
        observed_at INTEGER DEFAULT 0,
        workspace_key TEXT,
        host_label TEXT
      );
      CREATE TABLE rate_locks (
        event_key TEXT PRIMARY KEY,
        unit_price TEXT NOT NULL,
        usd REAL NOT NULL
      );
    `);
    const insEv = db.prepare(
      'INSERT INTO events(event_key, timestamp, account_id, model, payload, observed_at, workspace_key, host_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insLock = db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)');
    for (const ev of events) {
      insEv.run(
        ev.event_key,
        ev.timestamp_seconds,
        ev.account_id ?? null,
        ev.model,
        JSON.stringify(ev),
        ev.timestamp_seconds,
        ev.workspace_key ?? null,
        ev.host_label ?? null,
      );
      if (typeof ev._lockedUsd === 'number') {
        insLock.run(ev.event_key, '{}', ev._lockedUsd);
      }
    }
  } finally {
    db.close();
  }
  return ledgerPath;
}

function createMockFtsDb(stateDir, items) {
  const ftsPath = join(stateDir, 'conversation-search-fts.sqlite');
  const db = new DatabaseSync(ftsPath);
  try {
    db.exec(`
      CREATE TABLE indexed_conversations (
        conv_id TEXT PRIMARY KEY,
        db_file TEXT NOT NULL,
        title TEXT NOT NULL,
        primary_model TEXT NOT NULL
      );
      CREATE TABLE indexed_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conv_id TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL
      );
    `);
    const insC = db.prepare('INSERT INTO indexed_conversations(conv_id, db_file, title, primary_model) VALUES (?, ?, ?, ?)');
    const insCh = db.prepare('INSERT INTO indexed_chunks(conv_id, step_idx, role, content) VALUES (?, ?, ?, ?)');
    for (const it of items) {
      insC.run(it.convId, `${it.convId}.db`, it.title, it.primaryModel || 'claude-sonnet-4-6');
      if (it.firstGoal) {
        insCh.run(it.convId, 0, 'user', it.firstGoal);
      }
    }
  } finally {
    db.close();
  }
}

/* =========================================================================
 * 1. Cross-midnight logical workday cutoff tests
 * ========================================================================= */

test('resolveLogicalWorkdayDate assigns 02:30 to previous day and 04:00 to current day (cutoffHour=4)', () => {
  assert.equal(resolveLogicalWorkdayDate(localTs(2026, 12, 27, 2, 30, 0), 4), '2026-12-26');
  assert.equal(resolveLogicalWorkdayDate(localTs(2026, 12, 27, 3, 59, 59), 4), '2026-12-26');
  assert.equal(resolveLogicalWorkdayDate(localTs(2026, 12, 27, 4, 0, 0), 4), '2026-12-27');
  assert.equal(resolveLogicalWorkdayDate(localTs(2026, 12, 27, 23, 45, 0), 4), '2026-12-27');

  // cutoffHour = 0 falls back to standard calendar day
  assert.equal(resolveLogicalWorkdayDate(localTs(2026, 12, 27, 2, 30, 0), 0), '2026-12-27');
});

test('buildWorkSummaryReport accurately groups cross-midnight late-night coding into previous logical day', () => {
  const events = [
    {
      event_key: 'ev-day26-night',
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 4000,
      total_tokens: 5500,
      timestamp_seconds: localTs(2026, 12, 26, 22, 15, 0),
      db_file: 'conv-late.db',
      workspace_key: 'D:/work/alpha-app',
      estimated_usd: 0.12,
    },
    {
      event_key: 'ev-day27-0230',
      model: 'claude-sonnet-4-6',
      input_tokens: 1200,
      output_tokens: 600,
      cached_tokens: 4200,
      total_tokens: 6000,
      timestamp_seconds: localTs(2026, 12, 27, 2, 30, 0),
      db_file: 'conv-late.db',
      workspace_key: 'D:/work/alpha-app',
      estimated_usd: 0.18,
    },
    {
      event_key: 'ev-day27-0400',
      model: 'claude-sonnet-4-6',
      input_tokens: 2000,
      output_tokens: 1000,
      cached_tokens: 5000,
      total_tokens: 8000,
      timestamp_seconds: localTs(2026, 12, 27, 4, 0, 0),
      db_file: 'conv-morning.db',
      workspace_key: 'D:/work/alpha-app',
      estimated_usd: 0.25,
    },
  ];

  const dec26 = buildWorkSummaryReport(events, {
    period: 'day',
    date: '2026-12-26',
    cutoffHour: 4,
    disableFilesystemGitProbe: true,
  });
  assert.equal(dec26.totals.turnCount, 2);
  assert.equal(dec26.totals.sessionCount, 1);
  assert.equal(dec26.totals.totalTokens, 11500);
  assert.equal(dec26.totals.estimatedUsd, 0.3);
  assert.deepEqual(dec26.totals.activeHours, [2, 22]);
  assert.match(dec26.totals.activeWindowLabel, /\+1d/);

  const dec27 = buildWorkSummaryReport(events, {
    period: 'day',
    date: '2026-12-27',
    cutoffHour: 4,
    disableFilesystemGitProbe: true,
  });
  assert.equal(dec27.totals.turnCount, 1);
  assert.equal(dec27.totals.sessionCount, 1);
  assert.equal(dec27.totals.totalTokens, 8000);

  // Weekly range spanning Mon 2026-12-21 .. Sun 2026-12-27 includes all 3 turns
  const weekRange = computeWorkSummaryRange({ period: 'week', date: '2026-12-27', cutoffHour: 4 });
  assert.equal(weekRange.rangeStartDate, '2026-12-21');
  assert.equal(weekRange.rangeEndDate, '2026-12-27');
  assert.equal(weekRange.logicalDates.length, 7);

  const weekly = buildWorkSummaryReport(events, {
    period: 'week',
    date: '2026-12-27',
    cutoffHour: 4,
    disableFilesystemGitProbe: true,
  });
  assert.equal(weekly.totals.turnCount, 3);
  assert.equal(weekly.totals.activeDays, 2);
});

/* =========================================================================
 * 2. Empty ledger & missing storage resilience
 * ========================================================================= */

test('generateWorkSummaryFromStorage handles missing/empty ledger gracefully', async () => {
  const stateDir = mkTempDir('agbox-empty-ledger-');
  const report = await generateWorkSummaryFromStorage({
    stateDir,
    period: 'day',
    date: '2026-12-27',
    cutoffHour: 4,
  });
  assert.equal(report.zeroLlm, true);
  assert.equal(report.totals.turnCount, 0);
  assert.equal(report.totals.sessionCount, 0);
  assert.equal(report.projects.length, 0);
  assert.equal(report.timeline.length, 1);

  const md = formatWorkSummaryMarkdown(report, { locale: 'zh-Hans' });
  assert.match(md, /工作日报（2026-12-27）/);
  assert.match(md, /暂无本地用量记录/);
});

/* =========================================================================
 * 3. Project privacy masking, secret redaction & local notes persistence
 * ========================================================================= */

test('work summary applies deterministic Project #N / Remote #N privacy mask and redacts secrets in Markdown', async () => {
  const stateDir = mkTempDir('agbox-ws-privacy-');
  const ts1 = localTs(2026, 12, 27, 10, 0, 0);
  const ts2 = localTs(2026, 12, 27, 14, 30, 0);

  createMockLedgerDb(stateDir, [
    {
      event_key: 'e1',
      model: 'claude-sonnet-4-6',
      input_tokens: 2000,
      output_tokens: 500,
      cached_tokens: 6000,
      total_tokens: 8500,
      timestamp_seconds: ts1,
      db_file: 'conv-alpha.db',
      workspace_key: 'D:/secret-corp/alpha-billing',
      host_label: 'local',
      _lockedUsd: 0.42,
    },
    {
      event_key: 'e2',
      model: 'gemini-3.1-pro',
      input_tokens: 1500,
      output_tokens: 600,
      cached_tokens: 3000,
      total_tokens: 5100,
      timestamp_seconds: ts2,
      db_file: 'conv-remote.db',
      workspace_key: '/home/bob/private-ml-service',
      environment_kind: 'ssh',
      host_label: 'prod-gpu-01.internal',
      _lockedUsd: 0.31,
    },
  ]);

  createMockFtsDb(stateDir, [
    {
      convId: 'conv-alpha',
      title: 'Fix key sk-ant-api03-supersecretvalue1234567890 for alice@corp.io',
      firstGoal: 'Inspect C:\\Users\\alice\\secret-corp\\alpha-billing\\.env with Bearer ghp_abcdefghijklmnopqrstuvwxyz1234',
      primaryModel: 'claude-sonnet-4-6',
    },
    {
      convId: 'conv-remote',
      title: 'Deploy worker on /home/bob/private-ml-service',
      firstGoal: 'Check postgres://admin:SuperPass999@db.internal/app',
      primaryModel: 'gemini-3.1-pro',
    },
  ]);

  // Save manual note containing a secret to verify redaction on export + atomic persistence
  const saved = await saveWorkSummaryNote(stateDir, {
    key: '2026-12-27',
    period: 'day',
    text: 'Completed billing fix. Rotate AIzaSyDummyKey12345678901234567890 and notify bob@corp.io.',
  });
  assert.equal(saved.saved, true);
  assert.equal(saved.note?.key, '2026-12-27');

  // Verify notes file exists with exact backup filename
  const notesRaw = readFileSync(join(stateDir, WORK_SUMMARY_NOTES_FILE), 'utf8');
  assert.match(notesRaw, /2026-12-27/);
  const loadedNote = await getWorkSummaryNote(stateDir, '2026-12-27', 'day');
  assert.equal(loadedNote?.period, 'day');

  // Also test weekly note persistence & empty-text deletion
  await saveWorkSummaryNote(stateDir, { key: '2026-W52', period: 'week', text: 'Weekly milestone done.' });
  const storeAfterAdd = await readWorkSummaryNotes(stateDir);
  assert.ok(storeAfterAdd.notes['2026-W52']);
  const cleared = await saveWorkSummaryNote(stateDir, { key: '2026-W52', period: 'week', text: '   ' });
  assert.equal(cleared.removed, true);
  assert.equal(await getWorkSummaryNote(stateDir, '2026-W52', 'week'), null);

  // Reject invalid note key
  await assert.rejects(() => saveWorkSummaryNote(stateDir, { key: '../evil', text: 'x' }), /invalid note key/);

  // Generate masked report from storage
  const maskedReport = await generateWorkSummaryFromStorage({
    stateDir,
    period: 'day',
    date: '2026-12-27',
    cutoffHour: 4,
    privacyMasked: true,
    enrichFromConversationsDir: false,
  });
  assert.equal(maskedReport.privacyMasked, true);
  assert.equal(maskedReport.totals.projectCount, 2);
  assert.equal(maskedReport.totals.sessionCount, 2);

  const md = formatWorkSummaryMarkdown(maskedReport, { locale: 'en', privacyMasked: true });

  // Deterministic Project #N / Remote #N labels present
  assert.match(md, /Project #1/);
  assert.match(md, /Project #2/);
  assert.match(md, /Remote #1/);

  // Real project names, paths, SSH hostnames, emails, tokens MUST NOT appear
  for (const forbidden of [
    'alpha-billing',
    'private-ml-service',
    'secret-corp',
    'prod-gpu-01.internal',
    'sk-ant-api03-supersecretvalue1234567890',
    'ghp_abcdefghijklmnopqrstuvwxyz1234',
    'AIzaSyDummyKey12345678901234567890',
    'SuperPass999',
    'alice@corp.io',
    'bob@corp.io',
    'C:\\Users\\alice',
  ]) {
    assert.equal(md.includes(forbidden), false, `Markdown leaked sensitive string: ${forbidden}`);
  }

  // Idempotency of applyPrivacyMaskToWorkSummary
  const doubleMasked = applyPrivacyMaskToWorkSummary(maskedReport, true);
  assert.deepEqual(
    doubleMasked.projects.map((p) => p.projectName),
    maskedReport.projects.map((p) => p.projectName),
  );
});

/* =========================================================================
 * 4. Session read-only health check & rescue (SHA-256 zero-change invariant!)
 * ========================================================================= */

test('inspectProtobufFrameHealth detects valid, truncated, and invalid wireType frames', () => {
  assert.equal(inspectProtobufFrameHealth(pbBytes(1, 'hello world')).valid, true);
  assert.equal(inspectProtobufFrameHealth(Buffer.from([0x0f, 0x01])).valid, false); // wireType 7
  assert.equal(inspectProtobufFrameHealth(Buffer.from([0x0a, 0x40, 0x61, 0x62])).valid, false); // truncated length
  assert.equal(inspectProtobufFrameHealth(Buffer.from([0x08, 0x80])).valid, false); // unterminated varint
});

test('scanConversationsHealth & rescueConversationReadOnly salvage healthy/bad-frame/truncated/corrupted DBs with ZERO byte modifications', async () => {
  const convDir = mkTempDir('agbox-rescue-convs-');
  const baseTs = localTs(2026, 12, 27, 15, 0, 0);

  // 1) Healthy DB
  const healthyPath = join(convDir, 'healthy-conv.db');
  createHealthyConversationDb(healthyPath, { title: 'Auth Refresh Fix', baseTs });

  // 2) Valid SQLite with corrupted Protobuf frames
  const badProtoPath = join(convDir, 'bad-proto-conv.db');
  createBadProtobufConversationDb(badProtoPath, { baseTs: baseTs + 100 });

  // 3) Zero-byte DB
  const zeroPath = join(convDir, 'zero-byte.db');
  writeFileSync(zeroPath, Buffer.alloc(0));

  // 4) Truncated header + embedded readable UTF-8 conversation & error text (cannot open with SQLite)
  const truncatedPath = join(convDir, 'truncated-crash.db');
  const truncatedPayload = Buffer.concat([
    Buffer.from('SQLite format 3\0', 'ascii'),
    Buffer.from([0x00, 0x10, 0x01, 0x01]),
    pbBytes(1, 'Need to migrate payment webhook handler before Friday release with sk-ant-api03-leak1234567890abcdef.'),
    Buffer.from([0x00, 0xff, 0xfe, 0x00]),
    pbBytes(1, 'AssertionError: webhook signature mismatch on /Users/devuser/payments/verify.ts exit code 1'),
  ]);
  writeFileSync(truncatedPath, truncatedPayload);

  // 5) Corrupted SQLite (valid 100-byte header from real DB, mangled pages failing quick_check) + embedded text
  const corruptedSqlitePath = join(convDir, 'corrupted-btree.db');
  const validBuf = Buffer.from(readFileSync(healthyPath));
  // Corrupt page 1 B-tree area (120..4096) and plant a clearly separated salvageable UTF-8 note inside it
  if (validBuf.length > 4096) {
    validBuf.fill(0x00, 120, Math.min(validBuf.length, 4096));
    const salvageMsg = Buffer.from('\0\0Salvaged critical incident note: retry backoff fixed in worker queue.\0\0', 'utf8');
    salvageMsg.copy(validBuf, 512);
  }
  writeFileSync(corruptedSqlitePath, validBuf);

  // 6) Valid SQLite missing `steps` table
  const missingStepsPath = join(convDir, 'missing-steps.db');
  const msDb = new DatabaseSync(missingStepsPath);
  msDb.exec('CREATE TABLE other_table (id INTEGER PRIMARY KEY, note TEXT);');
  msDb.prepare('INSERT INTO other_table(id, note) VALUES (1, ?)').run('Orphaned metadata record for recovery');
  msDb.close();

  // Record SHA-256 of EVERY file BEFORE health scan and rescue
  const allDbFiles = [
    healthyPath,
    badProtoPath,
    zeroPath,
    truncatedPath,
    corruptedSqlitePath,
    missingStepsPath,
  ];
  const beforeHashes = new Map(allDbFiles.map((p) => [p, sha256File(p)]));
  const beforeDirEntries = [...readdirSync(convDir)].sort();

  // Batch health scan
  const scan = await scanConversationsHealth(convDir);
  assert.equal(scan.totalCount, 6);
  assert.equal(scan.healthyCount, 1);
  assert.equal(scan.warningCount, 1);
  assert.equal(scan.corruptedCount, 4);

  const byFile = new Map(scan.items.map((it) => [it.dbFile, it]));
  assert.equal(byFile.get('healthy-conv.db')?.status, 'healthy');
  assert.equal(byFile.get('bad-proto-conv.db')?.status, 'warning');
  assert.ok((byFile.get('bad-proto-conv.db')?.corruptedFrameCount ?? 0) >= 2);
  assert.equal(byFile.get('zero-byte.db')?.status, 'corrupted');
  assert.equal(byFile.get('truncated-crash.db')?.status, 'corrupted');
  assert.equal(byFile.get('corrupted-btree.db')?.status, 'corrupted');
  assert.equal(byFile.get('missing-steps.db')?.status, 'corrupted');

  // Rescue healthy DB (verifies extraction + mandatory redaction + Smart Handoff compatibility)
  const resHealthy = await rescueConversationReadOnly(healthyPath, { language: 'zh-Hans' });
  assert.equal(resHealthy.readOnlyGuaranteed, true);
  assert.equal(resHealthy.mode, 'sqlite_readonly');
  assert.equal(resHealthy.stats.userPrompts, 1);
  assert.equal(resHealthy.stats.assistantReplies, 1);
  assert.ok(resHealthy.stats.toolSummaries >= 1);
  assert.ok(resHealthy.stats.errorSnippets >= 1);
  assert.ok(resHealthy.redaction.totalRedactions >= 3);
  // Secrets/emails/paths must be redacted in BOTH markdown and compact handoff
  for (const leak of ['sk-ant-api03-secretsecretsecret123456', 'ghp_1234567890abcdefghij123456', 'alice@example.com', 'C:\\Users\\alice']) {
    assert.equal(resHealthy.markdown.includes(leak), false, `Rescue markdown leaked ${leak}`);
    assert.equal(resHealthy.handoff.markdown.includes(leak), false, `Rescue handoff leaked ${leak}`);
  }
  // Smart Handoff schema compatibility
  assert.equal(resHealthy.handoff.schemaVersion, 1);
  assert.ok(Array.isArray(resHealthy.handoff.sections.coreGoal));
  assert.ok(Array.isArray(resHealthy.handoff.sections.unresolvedErrors));
  assert.ok(resHealthy.handoff.sections.unresolvedErrors.length >= 1);

  // Rescue bad Protobuf frame DB (skips bad frame, counts it, salvages valid turns)
  const resBadProto = await rescueConversationReadOnly(badProtoPath, { language: 'en' });
  assert.equal(resBadProto.mode, 'sqlite_readonly');
  assert.ok(resBadProto.stats.corruptedFramesSkipped >= 2);
  assert.equal(resBadProto.stats.userPrompts, 1);
  assert.match(resBadProto.markdown, /Refactor cache layer/);
  assert.match(resBadProto.markdown, /Salvaged prefix response/);
  assert.match(resBadProto.handoff.markdown, /Refactor cache layer/);

  // Rescue truncated header DB -> raw byte scan fallback
  const resTruncated = await rescueConversationReadOnly(truncatedPath, { language: 'en' });
  assert.equal(resTruncated.mode, 'raw_byte_scan');
  assert.ok(resTruncated.stats.rawFragments >= 1);
  assert.ok(resTruncated.stats.errorSnippets >= 1);
  assert.match(resTruncated.markdown, /payment webhook handler/);
  assert.match(resTruncated.markdown, /webhook signature mismatch/);
  assert.equal(resTruncated.markdown.includes('sk-ant-api03-leak1234567890abcdef'), false);
  assert.equal(resTruncated.markdown.includes('/Users/devuser/'), false);
  assert.match(resTruncated.handoff.markdown, /payment webhook handler/);

  // Rescue corrupted B-Tree SQLite DB -> raw byte fallback
  const resCorruptBtree = await rescueConversationReadOnly(corruptedSqlitePath, { language: 'zh-Hans' });
  assert.ok(resCorruptBtree.mode === 'raw_byte_scan' || resCorruptBtree.mode === 'sqlite_partial_plus_raw');
  assert.match(resCorruptBtree.markdown, /retry backoff fixed in worker queue/);
  assert.equal(resCorruptBtree.markdown.includes('4567890abcdefghij123456'), false, 'Raw scan must not slice & leak partial secret token');
  assert.equal(resCorruptBtree.markdown.includes('secretsecretsecret'), false, 'Raw scan must redact embedded API keys');

  // Rescue zero-byte DB -> empty mode, no crash
  const resZero = await rescueConversationReadOnly(zeroPath, { language: 'zh-Hans' });
  assert.equal(resZero.mode, 'empty');
  assert.equal(resZero.stats.salvagedSteps, 0);

  // Rescue missing-steps DB -> raw byte fallback salvages text
  const resMissing = await rescueConversationReadOnly(missingStepsPath, { language: 'en' });
  assert.equal(resMissing.mode, 'raw_byte_scan');
  assert.match(resMissing.markdown, /Orphaned metadata record/);

  // CRITICAL INVARIANT: EVERY SINGLE .db file SHA-256 must be 100% UNCHANGED and no stray WAL/SHM created!
  for (const p of allDbFiles) {
    assert.equal(sha256File(p), beforeHashes.get(p), `Original DB was modified: ${p}`);
  }
  const afterDirEntries = [...readdirSync(convDir)].sort();
  assert.deepEqual(afterDirEntries, beforeDirEntries, 'Read-only health check / rescue must not create sibling files');
});

/* =========================================================================
 * 5. IPC domain registration, end-to-end dispatch & path traversal blocking
 * ========================================================================= */

test('createWorkSummaryIpcDomain registers cleanly in IpcDomainRegistry and blocks path traversal / reparse points', async () => {
  const rootDir = mkTempDir('agbox-ipc-ws-');
  const stateDir = join(rootDir, 'state');
  const convDir = join(rootDir, 'conversations');
  const outsideDir = join(rootDir, 'outside');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(convDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const ts = localTs(2026, 12, 27, 11, 30, 0);
  createMockLedgerDb(stateDir, [
    {
      event_key: 'ipc-e1',
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 2000,
      total_tokens: 3400,
      timestamp_seconds: ts,
      db_file: 'valid-sess.db',
      workspace_key: 'D:/work/demo-repo',
      _lockedUsd: 0.15,
    },
  ]);

  const validConvPath = join(convDir, 'valid-sess.db');
  createHealthyConversationDb(validConvPath, { title: 'Valid IPC Session', baseTs: ts });
  const outsideSecretPath = join(outsideDir, 'secret.db');
  createHealthyConversationDb(outsideSecretPath, { title: 'Outside Secret', baseTs: ts });

  let clipboardText = '';
  let savedFileName = '';

  const registry = createIpcDomainRegistry([
    createWorkSummaryIpcDomain({
      getStateDir: () => stateDir,
      getConversationsDir: () => convDir,
      writeClipboard: (txt) => { clipboardText = txt; },
      saveMarkdownFile: async (_content, suggestedFileName) => {
        savedFileName = suggestedFileName;
        return { saved: true };
      },
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
  ]);

  assert.equal(WORK_SUMMARY_IPC_DOMAIN.domain, 'work-summary');
  for (const ch of Object.values(WORK_SUMMARY_IPC_CHANNELS)) {
    assert.equal(registry.has(ch), true, `Missing registered IPC channel: ${ch}`);
  }

  const dispatch = registry.createDispatcher();

  // 1) Save note & get note
  const saveRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.saveNote, {
    key: '2026-12-27',
    period: 'day',
    text: 'Shipped P1-3 work summary & session rescue.',
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.saved, true);

  const getNoteRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.getNote, { key: '2026-12-27' });
  assert.equal(getNoteRes.ok, true);
  assert.equal(getNoteRes.note.text, 'Shipped P1-3 work summary & session rescue.');

  // 2) Generate report
  const repRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.generateReport, {
    period: 'day',
    date: '2026-12-27',
    cutoffHour: 4,
    privacyMasked: true,
  });
  assert.equal(repRes.ok, true);
  assert.equal(repRes.report.totals.turnCount, 1);
  assert.equal(repRes.report.projects[0].projectName, 'Project #1');
  assert.match(repRes.markdown, /Shipped P1-3 work summary/);

  // 3) Export Markdown to clipboard & save dialog
  const clipRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.exportMarkdown, {
    period: 'day',
    date: '2026-12-27',
    mode: 'clipboard',
    privacyMasked: true,
  });
  assert.equal(clipRes.ok, true);
  assert.equal(clipRes.copiedToClipboard, true);
  assert.ok(clipboardText.includes('Project #1'));

  const fileRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.exportMarkdown, {
    period: 'day',
    date: '2026-12-27',
    mode: 'save',
  });
  assert.equal(fileRes.ok, true);
  assert.equal(fileRes.saved, true);
  assert.match(savedFileName, /^antigravitybox-work-summary-day-2026-12-27\.md$/);

  // 4) Scan health & rescue valid session
  const healthRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.scanHealth, {});
  assert.equal(healthRes.ok, true);
  assert.equal(healthRes.health.totalCount, 1);
  assert.equal(healthRes.health.healthyCount, 1);

  const rescueRes = await dispatch(WORK_SUMMARY_IPC_CHANNELS.rescueSession, {
    convId: 'valid-sess',
    deliveryMode: 'clipboard_handoff',
  });
  assert.equal(rescueRes.ok, true);
  assert.equal(rescueRes.copiedToClipboard, true);
  assert.equal(rescueRes.copiedKind, 'handoff');
  assert.equal(rescueRes.rescue.readOnlyGuaranteed, true);

  // 5) Path traversal & forbidden path payload rejection
  for (const badPayload of [
    { path: 'C:\\Windows\\win.ini' },
    { dbPath: outsideSecretPath },
    { conversationsDir: outsideDir },
    { stateDir: outsideDir },
    { filePath: validConvPath },
  ]) {
    assert.throws(() => assertNoWorkSummaryPathPayload(badPayload), /不允许渲染层直接传入文件系统路径/);
    const denied = await dispatch(WORK_SUMMARY_IPC_CHANNELS.rescueSession, { convId: 'valid-sess', ...badPayload });
    assert.equal(denied.ok, false);
  }

  for (const badRef of [
    '../outside/secret.db',
    '..\\outside\\secret.db',
    'C:\\Windows\\System32\\cmd.exe',
    '/etc/passwd',
    'sub/dir.db',
    'conversation_summaries.db',
    'usage-ledger-v2.sqlite',
    'state.vscdb',
    'notes.json',
    '.hidden.db',
    '',
  ]) {
    assert.throws(() => validateRescueConversationRef(badRef), /invalid conversation file/);
    const denied = await dispatch(WORK_SUMMARY_IPC_CHANNELS.rescueSession, { file: badRef });
    assert.equal(denied.ok, false, `Expected IPC to reject traversal/reserved ref: ${badRef}`);
  }

  // 6) Reparse point / symlink interception
  await assert.rejects(
    () =>
      resolveSafeRescueConversationTarget(convDir, 'valid-sess.db', {
        checkFileOwner: async (p) => ({
          ownedByCurrentUser: true,
          isReparsePoint: p.toLowerCase().endsWith('valid-sess.db'),
        }),
      }),
    /重解析点|符号链接|reparse/i,
  );

  // Real symlink test (best-effort on Windows without Developer Mode)
  const symlinkPath = join(convDir, 'linked-evil.db');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideSecretPath, symlinkPath, 'file');
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege
  }
  if (symlinkCreated) {
    const symDenied = await dispatch(WORK_SUMMARY_IPC_CHANNELS.rescueSession, { file: 'linked-evil.db' });
    assert.equal(symDenied.ok, false);
    await assert.rejects(() => rescueConversationFromDir(convDir, 'linked-evil.db'));
  }
});

/* =========================================================================
 * 6. Renderer pure HTML helpers & XSS escaping verification
 * ========================================================================= */

test('renderer pure HTML helpers render timeline, markdown preview & rescue modal safely without XSS', () => {
  const xss = '<img src=x onerror=alert(1)>';
  const report = buildWorkSummaryReport(
    [
      {
        event_key: 'xss-1',
        model: 'claude-sonnet-4-6',
        input_tokens: 500,
        output_tokens: 200,
        cached_tokens: 1000,
        total_tokens: 1700,
        timestamp_seconds: localTs(2026, 12, 27, 13, 0, 0),
        db_file: 'xss-conv.db',
        workspace_key: 'D:/work/my-proj',
        estimated_usd: 0.05,
      },
    ],
    {
      period: 'day',
      date: '2026-12-27',
      cutoffHour: 4,
      disableFilesystemGitProbe: true,
      sessionMetaById: {
        'xss-conv': {
          convId: 'xss-conv',
          title: `Title ${xss}`,
          firstGoal: `Goal ${xss}`,
        },
      },
      notesByKey: {
        '2026-12-27': {
          key: '2026-12-27',
          period: 'day',
          text: `Note ${xss}`,
          updatedAt: new Date().toISOString(),
        },
      },
    },
  );

  const timelineHtml = renderWorkSummaryTimelineHtml(report, 'zh-Hans');
  assert.equal(timelineHtml.includes('<img src=x'), false);
  assert.match(timelineHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const mdHtml = renderWorkSummaryMarkdownPreviewHtml(`# Header ${xss}`, report, 'en');
  assert.equal(mdHtml.includes('<img src=x'), false);

  const rescueHtml = renderSessionRescueModalBodyHtml(
    {
      mode: 'scan',
      healthReport: {
        totalCount: 1,
        healthyCount: 0,
        warningCount: 0,
        corruptedCount: 1,
        items: [
          {
            convId: 'bad-1',
            dbFile: 'bad-1.db',
            status: 'corrupted',
            sizeBytes: 128,
            stepCount: 0,
            corruptedFrameCount: 2,
            issues: [
              {
                code: 'invalid_sqlite_header',
                severity: 'error',
                messageZh: `损坏 ${xss}`,
                messageEn: `Corrupt ${xss}`,
              },
            ],
          },
        ],
      },
    },
    'zh-Hans',
  );
  assert.equal(rescueHtml.includes('<img src=x'), false);
  assert.match(rescueHtml, /data-rescue-file="bad-1\.db"/);
});
