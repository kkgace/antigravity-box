// AntigravityBox — P0-1 会话全文检索（FTS5）、可读导出（Markdown/JSON 含子代理与脱敏）与 HUD 快捷导出测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractConversationFromDb,
  exportConversationsFromDir,
  formatConversationsExport,
  normalizeConversationFileName,
  parseLenientProtobufFields,
  redactSensitiveText,
} from '../dist/core/conversation-export.js';
import {
  ConversationSearchIndex,
  buildSafeFts5MatchExpr,
  buildSafeHighlightedSnippet,
} from '../dist/core/conversation-search.js';
import { CdpHudBridge } from '../dist/core/hud.js';
import { HudInstance } from '../runtime/hud-instance.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const mkTempDir = () => mkdtempSync(join(tmpdir(), 'agbox-p0-1-'));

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

function pbStepMetadata({ createdAt, completedAt, toolCall, inputTokens, outputTokens, cachedRead }) {
  const parts = [];
  if (createdAt) parts.push(pbBytes(1, pbTimestamp(createdAt)));
  if (toolCall) parts.push(pbBytes(4, toolCall));
  if (completedAt) parts.push(pbBytes(8, pbTimestamp(completedAt)));
  if (inputTokens || outputTokens || cachedRead) {
    const usage = Buffer.concat([
      ...(inputTokens ? [pbVarint(2, inputTokens)] : []),
      ...(outputTokens ? [pbVarint(3, outputTokens)] : []),
      ...(cachedRead ? [pbVarint(8, cachedRead)] : []),
    ]);
    parts.push(pbBytes(9, usage));
  }
  // 附加未知未来字段（wireType 0 与 wireType 2）测试宽容跳过
  parts.push(pbVarint(999, 42));
  parts.push(pbBytes(998, 'future-unknown-field'));
  return Buffer.concat(parts);
}

function pbGenMetadata({ responseModel, displayName, startedAt, stepIndices, inputTokens, outputTokens }) {
  const usage = Buffer.concat([
    ...(inputTokens ? [pbVarint(2, inputTokens)] : []),
    ...(outputTokens ? [pbVarint(3, outputTokens)] : []),
  ]);
  const chatModel = Buffer.concat([
    ...(usage.length ? [pbBytes(4, usage)] : []),
    ...(startedAt ? [pbBytes(9, pbBytes(4, pbTimestamp(startedAt)))] : []),
    ...(responseModel ? [pbBytes(19, responseModel)] : []),
    ...(displayName ? [pbBytes(21, displayName)] : []),
  ]);
  return Buffer.concat([
    pbBytes(1, chatModel),
    ...stepIndices.map(idx => pbVarint(2, idx)),
  ]);
}

function createSyntheticConversationDb(dbPath, { steps, genMeta = [], title = '' }) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL,
        status INTEGER NOT NULL DEFAULT 3,
        metadata BLOB,
        data BLOB,
        step_payload BLOB,
        render_info BLOB
      );
      CREATE TABLE gen_metadata (
        idx INTEGER PRIMARY KEY,
        data BLOB
      );
      CREATE TABLE trajectory_meta (
        title TEXT
      );
    `);
    if (title) {
      db.prepare('INSERT INTO trajectory_meta(title) VALUES (?)').run(title);
    }
    const insStep = db.prepare(
      'INSERT INTO steps(idx, step_type, status, metadata, data, step_payload, render_info) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const s of steps) {
      insStep.run(
        s.idx,
        s.stepType,
        s.status ?? 3,
        s.metadata ?? null,
        s.data ?? null,
        s.stepPayload ?? null,
        s.renderInfo ?? null,
      );
    }
    const insGen = db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
    for (const g of genMeta) {
      insGen.run(g.idx, g.data);
    }
  } finally {
    db.close();
  }
}

test('lenient protobuf parser skips unknown wire fields and stops safely on corrupted/invalid wireType', () => {
  const validPart = Buffer.concat([
    pbBytes(1, 'hello world'),
    pbVarint(777, 123456),
    pbBytes(888, 'unknown-extra'),
  ]);
  // 拼接非法 wireType 3（start group）与截断长度
  const corrupted = Buffer.concat([validPart, Buffer.from([0x1b, 0xff, 0xff, 0xff])]);
  const fields = parseLenientProtobufFields(corrupted);
  assert.equal(fields.length, 3);
  assert.equal(fields[0].fieldNum, 1);
  assert.equal(Buffer.from(fields[0].bytes).toString('utf8'), 'hello world');
  assert.equal(fields[1].fieldNum, 777);
  assert.equal(fields[1].varint, 123456n);
  assert.equal(fields[2].fieldNum, 888);
});

test('extractConversationFromDb + Markdown/JSON export with nested subagents, thinking, collapse & privacy redaction (strictly read-only)', async () => {
  const root = mkTempDir();
  try {
    const convDir = join(root, 'conversations');
    mkdirSync(convDir, { recursive: true });

    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const parentDbPath = join(convDir, `${parentId}.db`);
    const childDbPath = join(convDir, `${childId}.db`);
    const tsBase = 1_760_000_000;

    // 子代理数据库
    createSyntheticConversationDb(childDbPath, {
      title: 'Subagent SQLite Audit',
      steps: [
        {
          idx: 0,
          stepType: 14,
          metadata: pbStepMetadata({ createdAt: tsBase + 30 }),
          stepPayload: pbBytes(1, 'Inspect WAL lock behavior for alice@example.com'),
        },
        {
          idx: 1,
          stepType: 15,
          metadata: pbStepMetadata({ createdAt: tsBase + 35, completedAt: tsBase + 38, inputTokens: 400, outputTokens: 120 }),
          stepPayload: Buffer.concat([
            pbBytes(1, 'Confirmed read-only snapshot never opens WAL in write mode.'),
            pbBytes(6, 'Checking PRAGMA query_only=ON semantics.'),
          ]),
        },
      ],
      genMeta: [
        {
          idx: 0,
          data: pbGenMetadata({
            responseModel: 'gemini-3-flash',
            displayName: 'Gemini 3 Flash',
            startedAt: tsBase + 35,
            stepIndices: [1],
            inputTokens: 400,
            outputTokens: 120,
          }),
        },
      ],
    });

    const longToolOutput = 'DIFF_LINE_' + 'X'.repeat(2500);
    // 主会话数据库（含思考、工具输出、隐私信息、嵌套子代理引用）
    createSyntheticConversationDb(parentDbPath, {
      title: 'Fix FTS5 Search Indexing',
      steps: [
        {
          idx: 0,
          stepType: 14,
          metadata: pbStepMetadata({ createdAt: tsBase }),
          stepPayload: Buffer.concat([
            pbBytes(
              1,
              'Contact bob@corp.dev and inspect C:\\Users\\bob\\proj\\secrets.env with key sk-ant-abcdefghijklmnop123456',
            ),
            pbBytes(999, 'unknown-user-extra'),
          ]),
        },
        {
          idx: 1,
          stepType: 15,
          metadata: pbStepMetadata({ createdAt: tsBase + 5, completedAt: tsBase + 10, inputTokens: 1000, outputTokens: 300 }),
          stepPayload: Buffer.concat([
            pbBytes(1, 'I will implement FTS5 indexing and delegate WAL audit to a subagent.'),
            pbBytes(6, 'Need to keep official conversations/*.db strictly read-only.'),
            pbBytes(7, Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02])), // opaque thinking signature
          ]),
        },
        {
          idx: 2,
          stepType: 40,
          metadata: pbStepMetadata({
            createdAt: tsBase + 12,
            completedAt: tsBase + 15,
            toolCall: pbToolCall('tc-1', 'run_shell', '{"cmd":"npm test","token":"ghp_1234567890abcdefghij1234567890"}'),
          }),
          data: pbBytes(1, longToolOutput),
        },
        {
          idx: 3,
          stepType: 85,
          metadata: pbStepMetadata({
            createdAt: tsBase + 20,
            completedAt: tsBase + 40,
            toolCall: pbToolCall('tc-sub', 'invoke_subagent', `{"task":"audit WAL","child":"${childId}"}`),
          }),
          data: pbBytes(1, `Subagent finished: ${childId}`),
        },
      ],
      genMeta: [
        {
          idx: 0,
          data: pbGenMetadata({
            responseModel: 'claude-sonnet-4-5',
            displayName: 'Claude Sonnet 4.5',
            startedAt: tsBase + 5,
            stepIndices: [1],
            inputTokens: 1000,
            outputTokens: 300,
          }),
        },
      ],
    });

    const beforeStat = statSync(parentDbPath);
    const extracted = await extractConversationFromDb(parentDbPath, {
      conversationsDir: convDir,
      includeSubagents: true,
    });
    const afterStat = statSync(parentDbPath);

    // 严禁写官方 .db
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(afterStat.size, beforeStat.size);

    assert.equal(extracted.degraded, false);
    assert.equal(extracted.title, 'Fix FTS5 Search Indexing');
    assert.equal(extracted.turnCount, 1);
    assert.equal(extracted.hasSubagents, true);
    assert.deepEqual(extracted.subagentIds, [childId]);
    assert.equal(extracted.subagents.length, 1);
    assert.equal(extracted.subagents[0].title, 'Subagent SQLite Audit');

    // 1) Markdown 导出（开启思考 + 折叠工具 + 嵌套子代理 + 隐私脱敏）
    const mdRedacted = formatConversationsExport([extracted], {
      format: 'markdown',
      includeThinking: true,
      collapseToolOutput: true,
      includeSubagents: true,
      redactPrivacy: true,
    });
    assert.equal(mdRedacted.format, 'markdown');
    assert.equal(mdRedacted.subagentCount, 1);
    assert.ok(mdRedacted.content.includes('Fix FTS5 Search Indexing'));
    assert.ok(mdRedacted.content.includes('<summary>Thinking Summary</summary>'));
    assert.ok(mdRedacted.content.includes('PRAGMA query_only=ON'));
    assert.ok(mdRedacted.content.includes('Subagent: Subagent SQLite Audit'));
    assert.ok(mdRedacted.content.includes('<details>'));
    assert.ok(mdRedacted.content.includes('[truncated'));
    // 隐私脱敏验证：邮箱、Windows 路径、API 令牌均已抹除
    assert.ok(!mdRedacted.content.includes('bob@corp.dev'));
    assert.ok(!mdRedacted.content.includes('alice@example.com'));
    assert.ok(!mdRedacted.content.includes('C:\\Users\\bob\\proj\\secrets.env'));
    assert.ok(!mdRedacted.content.includes('sk-ant-abcdefghijklmnop123456'));
    assert.ok(!mdRedacted.content.includes('ghp_1234567890abcdefghij1234567890'));
    assert.ok(mdRedacted.content.includes('[email]'));
    assert.ok(mdRedacted.content.includes('[path]'));
    assert.ok(mdRedacted.content.includes('[redacted-token]'));

    // 2) 关闭思考与子代理展开 + 关闭脱敏
    const mdMinimal = formatConversationsExport([extracted], {
      format: 'markdown',
      includeThinking: false,
      collapseToolOutput: false,
      includeSubagents: false,
      redactPrivacy: false,
    });
    assert.ok(!mdMinimal.content.includes('Thinking Summary'));
    assert.ok(!mdMinimal.content.includes('Subagent: Subagent SQLite Audit'));
    assert.ok(mdMinimal.content.includes('bob@corp.dev'));

    // 3) 批量 JSON 导出
    const batchJson = await exportConversationsFromDir(convDir, [parentId, `${childId}.db`], {
      format: 'json',
      includeSubagents: true,
      redactPrivacy: true,
    });
    assert.equal(batchJson.format, 'json');
    assert.equal(batchJson.conversationCount, 2);
    const parsed = JSON.parse(batchJson.content);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.count, 2);
    assert.equal(parsed.conversations[0].subagents.length, 1);
    assert.ok(!batchJson.content.includes('bob@corp.dev'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('redactSensitiveText scrubs emails, Windows/UNC/Unix paths, JWTs, Bearer headers and tokens', () => {
  const raw = [
    'Email: dev.ops@company.org',
    'WinPath: D:\\work\\private\\config.json',
    'UncPath: \\\\fileserver\\share\\secret.txt',
    'UnixPath: /Users/alice/.ssh/id_rsa',
    'Header: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signaturepart123',
    'Key: api_key="my_super_secret_key_value_999"',
    'OpenAI: sk-1234567890abcdefghij1234',
  ].join('\n');
  const out = redactSensitiveText(raw);
  assert.ok(!out.includes('dev.ops@company.org'));
  assert.ok(!out.includes('D:\\work\\private\\config.json'));
  assert.ok(!out.includes('\\\\fileserver\\share\\secret.txt'));
  assert.ok(!out.includes('/Users/alice/.ssh/id_rsa'));
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!out.includes('my_super_secret_key_value_999'));
  assert.ok(!out.includes('sk-1234567890abcdefghij1234'));
});

test('normalizeConversationFileName blocks path traversal and unsafe filenames', async () => {
  assert.equal(normalizeConversationFileName('abc-123'), 'abc-123.db');
  assert.equal(normalizeConversationFileName('abc-123.db'), 'abc-123.db');
  for (const bad of ['../secret.db', 'a/b.db', 'a\\b.db', 'C:\\secret.db', '.hidden.db', 'bad\x00.db', '']) {
    assert.throws(() => normalizeConversationFileName(bad), /invalid conversation file/);
  }
});

test('ConversationSearchIndex: FTS5 incremental sync, keyword/CJK search, filters, bloat truncation & XSS-safe snippets', async () => {
  const root = mkTempDir();
  try {
    const convDir = join(root, 'conversations');
    const stateDir = join(root, 'state');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const convA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const convB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const subB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const nowSec = Math.floor(Date.now() / 1000);

    // Conv A: 含 XSS 攻击载荷与中文关键词、超长工具输出（测试截断防膨胀）
    createSyntheticConversationDb(join(convDir, `${convA}.db`), {
      title: '缓存优化与 <script>alert(1)</script> 安全排查',
      steps: [
        {
          idx: 0,
          stepType: 14,
          metadata: pbStepMetadata({ createdAt: nowSec - 3600 }),
          stepPayload: pbBytes(1, '请排查 <img src=x onerror=alert(1)> 缓存命中与 SQLite WAL 性能问题'),
        },
        {
          idx: 1,
          stepType: 40,
          metadata: pbStepMetadata({
            createdAt: nowSec - 3500,
            toolCall: pbToolCall('t1', 'read_diff', '{"file":"huge.diff"}'),
          }),
          data: pbBytes(1, 'HUGE_DIFF_MARKER ' + 'A'.repeat(150_000)),
        },
      ],
      genMeta: [
        {
          idx: 0,
          data: pbGenMetadata({
            responseModel: 'claude-sonnet-4-5',
            displayName: 'Claude Sonnet 4.5',
            startedAt: nowSec - 3550,
            stepIndices: [1],
            inputTokens: 500,
            outputTokens: 200,
          }),
        },
      ],
    });

    // Conv B: 较早会话 + 含子代理引用 + 不同模型
    createSyntheticConversationDb(join(convDir, `${convB}.db`), {
      title: 'Deploy Telemetry Pipeline',
      steps: [
        {
          idx: 0,
          stepType: 14,
          metadata: pbStepMetadata({ createdAt: nowSec - 10 * 86400 }),
          stepPayload: pbBytes(1, 'Set up distributed telemetry exporter with subagent'),
        },
        {
          idx: 1,
          stepType: 85,
          metadata: pbStepMetadata({
            createdAt: nowSec - 10 * 86400 + 20,
            toolCall: pbToolCall('t2', 'invoke_subagent', `{"child":"${subB}"}`),
          }),
          data: pbBytes(1, subB),
        },
      ],
      genMeta: [
        {
          idx: 0,
          data: pbGenMetadata({
            responseModel: 'gemini-3-flash',
            displayName: 'Gemini 3 Flash',
            startedAt: nowSec - 10 * 86400 + 5,
            stepIndices: [1],
            inputTokens: 300,
            outputTokens: 100,
          }),
        },
      ],
    });

    const indexPath = join(stateDir, 'conversation-search-fts.sqlite');
    const index = new ConversationSearchIndex(indexPath);
    try {
      // 1) 初次同步
      const sync1 = await index.sync(convDir);
      assert.equal(sync1.scanned, 2);
      assert.equal(sync1.added, 2);
      assert.equal(sync1.updated, 0);
      assert.equal(sync1.removed, 0);

      // 2) 未改动再次同步必须全跳过
      const sync2 = await index.sync(convDir);
      assert.equal(sync2.skipped, 2);
      assert.equal(sync2.added, 0);
      assert.equal(sync2.updated, 0);

      // 3) FTS5 英文关键词检索 + XSS 防护验证
      const resSql = await index.search({ query: 'SQLite', sync: false });
      assert.equal(resSql.total, 1);
      assert.equal(resSql.hits[0].convId, convA);
      assert.ok(resSql.hits[0].snippetHtml.includes('<mark>SQLite</mark>'));
      assert.ok(!resSql.hits[0].snippetHtml.includes('<img'));
      assert.ok(resSql.hits[0].snippetHtml.includes('&lt;img'));

      // 4) 2 字符中文短词回退检索（trigram < 3 字符走 instr）
      const resZh = await index.search({ query: '缓存', sync: false });
      assert.equal(resZh.total, 1);
      assert.equal(resZh.hits[0].convId, convA);
      assert.ok(resZh.hits[0].snippetHtml.includes('<mark>缓存</mark>'));

      // 5) 特殊 FTS5 运算符查询不抛语法异常
      assert.equal(buildSafeFts5MatchExpr(['foo"bar', 'OR', 'SQLite']), '"foo""bar" AND "SQLite"');
      const resSpecial = await index.search({ query: 'SQLite "OR NOT * :"', sync: false });
      assert.equal(resSpecial.total, 0);

      // 6) 模型筛选 + 时间范围筛选 + 子代理筛选
      const resModel = await index.search({ model: 'gemini', sync: false });
      assert.equal(resModel.total, 1);
      assert.equal(resModel.hits[0].convId, convB);

      const resRecent = await index.search({ sinceTs: nowSec - 86400, sync: false });
      assert.equal(resRecent.total, 1);
      assert.equal(resRecent.hits[0].convId, convA);

      const resSubOnly = await index.search({ hasSubagents: 'only', sync: false });
      assert.equal(resSubOnly.total, 1);
      assert.equal(resSubOnly.hits[0].convId, convB);

      const resSubNone = await index.search({ hasSubagents: 'none', sync: false });
      assert.equal(resSubNone.total, 1);
      assert.equal(resSubNone.hits[0].convId, convA);

      // 7) 校验超长工具输出已被截断（不会把 150KB 原文塞进索引）
      const rawIdxDb = new DatabaseSync(indexPath, { readOnly: true });
      try {
        const row = rawIdxDb
          .prepare("SELECT length(content) AS len FROM indexed_chunks WHERE conv_id = ? AND role = 'tool'")
          .get(convA);
        assert.ok(row.len <= 805, `expected truncated tool chunk <= 805 chars, got ${row.len}`);
      } finally {
        rawIdxDb.close();
      }

      // 8) 增量更新：往 convB 追加一步并重新同步
      const dbB = new DatabaseSync(join(convDir, `${convB}.db`));
      try {
        dbB.prepare('INSERT INTO steps(idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
          2,
          14,
          3,
          pbBytes(1, 'IncrementalSyncTokenAlpha99'),
        );
      } finally {
        dbB.close();
      }
      const sync3 = await index.sync(convDir);
      assert.equal(sync3.updated, 1);
      assert.equal(sync3.skipped, 1);
      const resInc = await index.search({ query: 'IncrementalSyncTokenAlpha99', sync: false });
      assert.equal(resInc.total, 1);
      assert.equal(resInc.hits[0].convId, convB);

      // 9) 删除文件后同步清理索引
      unlinkSync(join(convDir, `${convB}.db`));
      const sync4 = await index.sync(convDir);
      assert.equal(sync4.removed, 1);
      const resAfterDel = await index.search({ query: 'IncrementalSyncTokenAlpha99', sync: false });
      assert.equal(resAfterDel.total, 0);
    } finally {
      index.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('corrupted or empty .db files degrade safely without crashing extraction or search indexing', async () => {
  const root = mkTempDir();
  try {
    const convDir = join(root, 'conversations');
    const stateDir = join(root, 'state');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const corruptPath = join(convDir, 'corrupt-001.db');
    writeFileSync(corruptPath, Buffer.from('NOT A VALID SQLITE FILE \x00\x01\x02\x03'));

    const emptySqlPath = join(convDir, 'empty-002.db');
    const emptyDb = new DatabaseSync(emptySqlPath);
    emptyDb.close();

    const extractedCorrupt = await extractConversationFromDb(corruptPath, { conversationsDir: convDir });
    assert.equal(extractedCorrupt.degraded, true);
    assert.ok(extractedCorrupt.warnings.length > 0);
    assert.equal(extractedCorrupt.steps.length, 0);

    const extractedEmpty = await extractConversationFromDb(emptySqlPath, { conversationsDir: convDir });
    assert.equal(extractedEmpty.degraded, true);
    assert.ok(extractedEmpty.warnings.some(w => w.includes('steps table')));

    // 导出降级会话依然可用不崩溃
    const exported = formatConversationsExport([extractedCorrupt, extractedEmpty], { format: 'markdown' });
    assert.equal(exported.degraded, true);
    assert.ok(exported.content.includes('corrupt-001'));

    // FTS5 同步对损坏库安全降级
    const index = new ConversationSearchIndex(join(stateDir, 'fts.sqlite'));
    try {
      const stats = await index.sync(convDir);
      assert.equal(stats.scanned, 2);
      assert.equal(stats.degraded, 2);
    } finally {
      index.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildSafeHighlightedSnippet escapes HTML tags before wrapping <mark>', () => {
  const { snippetHtml } = buildSafeHighlightedSnippet(
    'Try <script>alert("xss")</script> with keyword AlphaBeta',
    ['script', 'AlphaBeta'],
  );
  assert.ok(!snippetHtml.includes('<script>'));
  assert.ok(snippetHtml.includes('&lt;<mark>script</mark>&gt;'));
  assert.ok(snippetHtml.includes('<mark>AlphaBeta</mark>'));
});

test('HUD EXPORT_CONVERSATION bridge event invokes async export handler and pushes dispatchExportResult without blocking', async () => {
  const evaluated = [];
  const receivedRequests = [];
  const engine = { getConversationMetrics: async () => null, clearCache() {} };
  const bridge = new CdpHudBridge({
    engine,
    pollIntervalMs: 0,
    onExportConversation: async (req) => {
      receivedRequests.push(req);
      return {
        ok: true,
        conversationId: req.conversationId,
        paneSlotId: req.paneSlotId,
        requestId: req.requestId,
        format: req.format,
        turnCount: 3,
        subagentCount: 1,
      };
    },
  });

  try {
    await bridge.attachToTarget(
      'target-1',
      {
        send: async () => ({}),
        evaluate: async (expr) => {
          evaluated.push(expr);
          return true;
        },
      },
      () => 7,
    );

    bridge.handleRawBindingPayload(
      'target-1',
      JSON.stringify({
        type: 'EXPORT_CONVERSATION',
        conversationId: '11111111-1111-4111-8111-111111111111',
        cascadeId: 'pane-1',
        paneSlotId: 'slot-1',
        sessionRevision: 1,
        format: 'markdown',
        requestId: 'req-42',
        timestamp: Date.now(),
      }),
    );

    await new Promise(r => setTimeout(r, 20));
    assert.equal(receivedRequests.length, 1);
    assert.equal(receivedRequests[0].conversationId, '11111111-1111-4111-8111-111111111111');
    assert.equal(receivedRequests[0].format, 'markdown');
    assert.equal(evaluated.length, 1);
    assert.ok(evaluated[0].includes('dispatchExportResult'));
    assert.ok(evaluated[0].includes('"ok":true'));
    assert.ok(evaluated[0].includes('"requestId":"req-42"'));
    // EXPORT_CONVERSATION 不应污染 activePanes
    assert.equal(bridge.getActivePanes().length, 0);
  } finally {
    bridge.dispose();
  }
});

test('HudInstance export button click emits EXPORT_CONVERSATION and updates state on dispatchExportResult', () => {
  const emitted = [];
  const inst = new HudInstance('pane-main', {
    paneSlotId: 'slot-main',
    locale: 'zh-Hans',
    onBridgeEvent: (payload) => emitted.push(payload),
  });
  inst.currentConvId = '11111111-1111-4111-8111-111111111111';
  inst.sessionRevision = 2;

  inst.handleExportClick({ stopPropagation() {} });
  assert.equal(inst.exportState, 'busy');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, 'EXPORT_CONVERSATION');
  assert.equal(emitted[0].format, 'markdown');
  assert.ok(emitted[0].requestId);

  const accepted = inst.handleExportResult({
    ok: true,
    conversationId: inst.currentConvId,
    requestId: emitted[0].requestId,
  });
  assert.equal(accepted, true);
  assert.equal(inst.exportState, 'copied');
  inst.dispose();
});
