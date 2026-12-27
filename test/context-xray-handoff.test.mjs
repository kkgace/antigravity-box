// AntigravityBox — P0-1 10 维上下文透视（Context X-Ray）+ 0-LLM 脱敏智能交接（Smart Handoff）测试套件。
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CONTEXT_DIMENSIONS,
  analyzeConversationContextXRay,
  evaluateDualWatermarks,
  inspectConversationContextXRay,
} from '../dist/core/context-xray.js';
import {
  DEFAULT_HANDOFF_MAX_CHARS,
  HARD_MAX_HANDOFF_CHARS,
  buildSmartHandoffFromConversation,
  generateSmartHandoffFromDir,
  redactHandoffText,
} from '../dist/core/smart-handoff.js';
import { closeSqliteReadPool } from '../dist/core/sqlite-read.js';
import {
  HANDOFF_IPC_CHANNELS,
  HANDOFF_IPC_DOMAIN,
  assertNoHandoffPathPayload,
  buildSmartHandoff,
  createHandoffIpcHandlers,
  getContextXRay,
  resolveReadOnlyConversationTarget,
  validateContextXRayPayload,
  validateConversationRef,
  validateSmartHandoffPayload,
} from '../dist/electron/ipc-handoff-guards.js';
import {
  renderContextDimensionsGridHtml,
  renderContextHogsListHtml,
  renderContextStackedBarSvg,
  renderSmartHandoffPreviewHtml,
} from '../renderer/pages/handoff-drawer.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

after(async () => {
  await closeSqliteReadPool();
});

const mkTempDir = () => mkdtempSync(join(tmpdir(), 'agbox-p01-xray-'));

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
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

function pbStepMetadata({ createdAt, completedAt, toolCall, inputTokens, outputTokens, cachedRead, cacheWrite, reasoning }) {
  const parts = [];
  if (createdAt) parts.push(pbBytes(1, pbTimestamp(createdAt)));
  if (toolCall) parts.push(pbBytes(4, toolCall));
  if (completedAt) parts.push(pbBytes(8, pbTimestamp(completedAt)));
  if (inputTokens || outputTokens || cachedRead || cacheWrite || reasoning) {
    const usage = Buffer.concat([
      ...(inputTokens ? [pbVarint(2, inputTokens)] : []),
      ...(outputTokens ? [pbVarint(3, outputTokens)] : []),
      ...(cacheWrite ? [pbVarint(4, cacheWrite)] : []),
      ...(cachedRead ? [pbVarint(5, cachedRead)] : []),
      ...(reasoning ? [pbVarint(9, reasoning)] : []),
    ]);
    parts.push(pbBytes(9, usage));
  }
  return Buffer.concat(parts);
}

function pbGenMetadata({ responseModel, displayName, startedAt, stepIndices, inputTokens, outputTokens, cachedRead }) {
  const usage = Buffer.concat([
    ...(inputTokens ? [pbVarint(2, inputTokens)] : []),
    ...(outputTokens ? [pbVarint(3, outputTokens)] : []),
    ...(cachedRead ? [pbVarint(5, cachedRead)] : []),
  ]);
  const chatModel = Buffer.concat([
    ...(usage.length ? [pbBytes(4, usage)] : []),
    ...(startedAt ? [pbBytes(9, pbBytes(4, pbTimestamp(startedAt)))] : []),
    ...(responseModel ? [pbBytes(19, responseModel)] : []),
    ...(displayName ? [pbBytes(21, displayName)] : []),
  ]);
  return Buffer.concat([
    pbBytes(1, chatModel),
    ...stepIndices.map((idx) => pbVarint(2, idx)),
  ]);
}

function createSyntheticDb(dbPath, { steps = [], genMeta = [], title = '' } = {}) {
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

test('Context X-Ray: empty conversation returns zeroed 10 dimensions, safe watermark, and empty hogs', async () => {
  const root = mkTempDir();
  try {
    const convDir = join(root, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'empty-session.db');
    createSyntheticDb(dbPath, { title: 'Empty Chat', steps: [] });

    const beforeHash = sha256File(dbPath);
    const xray = await inspectConversationContextXRay(convDir, 'empty-session', {
      includeStaticContext: false,
    });
    const afterHash = sha256File(dbPath);

    assert.equal(beforeHash, afterHash, 'read-only scan must not modify conversation .db');
    assert.equal(xray.isEmpty, true);
    assert.equal(xray.effectiveContextTokens, 0);
    assert.equal(xray.dimensions.length, 10);
    assert.deepEqual(
      xray.dimensions.map((d) => d.key),
      CONTEXT_DIMENSIONS.map((d) => d.key),
    );
    assert.equal(xray.topHogs.length, 0);
    assert.equal(xray.watermarks.overallLevel, 'safe');
    assert.equal(xray.watermarks.tier200k.exceeded, false);
    assert.equal(xray.watermarks.compaction.status, 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Context X-Ray: ranks Top 8 Context Hogs descending with static Rules/Skills/MCP & redacts previews (read-only)', async () => {
  const root = mkTempDir();
  try {
    const convDir = join(root, 'conversations');
    const geminiDir = join(root, 'gemini');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(join(geminiDir, 'config', 'rules'), { recursive: true });
    mkdirSync(join(geminiDir, 'config', 'skills'), { recursive: true });

    // Seed global rules, skill, and MCP config
    writeFileSync(
      join(geminiDir, 'config', 'rules', 'always-style.md'),
      `---\ntrigger: always_on\n---\n${'Prefer strict TypeScript interfaces and clean ESM imports.\n'.repeat(180)}`,
    );
    writeFileSync(
      join(geminiDir, 'config', 'skills', 'audit-skill.md'),
      '# Audit Skill\n' + 'Check SQLite read-only guarantees.\n'.repeat(60),
    );
    writeFileSync(
      join(geminiDir, 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'github-tools': { command: 'node', args: ['server.js'] },
          'disabled-server': { command: 'node', disabled: true },
        },
      }),
    );

    const ts = 1_760_100_000;
    const hugeToolLog = [
      'Running build with token sk-ant-secretvalue123456789012345678 and user dev@example.com at C:\\Users\\alice\\repo\\core\\app.ts',
      'ERROR: Build output log line '.repeat(1400),
    ].join('\n');
    const mediumToolLog = 'grep match result '.repeat(600);
    const largeCodeBlock = '```ts\n' + 'export const line = "heavy code snippet";\n'.repeat(300) + '```';

    const dbPath = join(convDir, 'heavy-session.db');
    createSyntheticDb(dbPath, {
      title: 'Heavy Build Debug Session',
      genMeta: [
        {
          idx: 0,
          data: pbGenMetadata({
            responseModel: 'claude-sonnet-4-5',
            displayName: 'Claude Sonnet 4.5',
            startedAt: ts,
            stepIndices: [1, 4],
            inputTokens: 8_000,
            cachedRead: 12_000,
            outputTokens: 1_500,
          }),
        },
      ],
      steps: [
        {
          idx: 0,
          stepType: 14,
          metadata: pbStepMetadata({ createdAt: ts }),
          stepPayload: pbBytes(1, `Please debug our build failures and inspect this code:\n${largeCodeBlock}`),
        },
        {
          idx: 1,
          stepType: 15,
          metadata: pbStepMetadata({
            createdAt: ts + 5,
            completedAt: ts + 10,
            inputTokens: 4_000,
            cachedRead: 6_000,
            outputTokens: 900,
            reasoning: 1_400,
          }),
          stepPayload: Buffer.concat([
            pbBytes(1, 'I will run the build command and search the workspace for failing imports.'),
            pbBytes(3, pbToolCall('tc-1', 'run_command', '{"command":"npm run build"}')),
            pbBytes(6, 'Thinking through TypeScript ESM resolution and build pipeline steps. '.repeat(40)),
          ]),
        },
        {
          idx: 2,
          stepType: 20,
          metadata: pbStepMetadata({
            createdAt: ts + 12,
            toolCall: pbToolCall('tc-1', 'run_command', '{"command":"npm run build","cwd":"C:\\\\Users\\\\alice\\\\repo"}'),
          }),
          stepPayload: pbBytes(1, hugeToolLog),
        },
        {
          idx: 3,
          stepType: 20,
          metadata: pbStepMetadata({
            createdAt: ts + 20,
            toolCall: pbToolCall('tc-2', 'grep_search', '{"query":"import"}'),
          }),
          stepPayload: pbBytes(1, mediumToolLog),
        },
        {
          idx: 4,
          stepType: 15,
          metadata: pbStepMetadata({
            createdAt: ts + 25,
            inputTokens: 8_000,
            cachedRead: 12_000,
            outputTokens: 1_200,
          }),
          stepPayload: pbBytes(1, 'Found the root cause in core/context-xray.ts. '.repeat(60)),
        },
        {
          idx: 5,
          stepType: 23,
          metadata: pbStepMetadata({ createdAt: ts + 30 }),
          stepPayload: pbBytes(1, 'compaction checkpoint'),
        },
      ],
    });

    const statBefore = statSync(dbPath);
    const hashBefore = sha256File(dbPath);

    const xray = await inspectConversationContextXRay(convDir, 'heavy-session.db', {
      geminiDir,
      includeStaticContext: true,
      maxHogs: 8,
    });

    const statAfter = statSync(dbPath);
    const hashAfter = sha256File(dbPath);
    assert.equal(hashBefore, hashAfter);
    assert.equal(statBefore.mtimeMs, statAfter.mtimeMs);
    assert.equal(statBefore.size, statAfter.size);

    assert.equal(xray.dimensions.length, 10);
    const dimMap = new Map(xray.dimensions.map((d) => [d.key, d]));
    assert.ok(dimMap.get('system_rules').estimatedTokens > 0, 'system_rules should include global rule');
    assert.ok(dimMap.get('skills').estimatedTokens > 0, 'skills should include audit-skill.md');
    assert.ok(dimMap.get('mcp_tools').estimatedTokens > 0, 'mcp_tools should include enabled github-tools');
    assert.ok(dimMap.get('tool_results').estimatedTokens > 5_000, 'tool_results should capture huge output');
    assert.ok(dimMap.get('attachments_code').estimatedTokens > 500, 'attachments_code should capture fenced code block');
    assert.ok(dimMap.get('thinking').estimatedTokens >= 1_400, 'thinking should capture reasoning trace');

    // Share percentages sum close to 100%
    const sumPct = xray.dimensions.reduce((s, d) => s + d.sharePct, 0);
    assert.ok(sumPct >= 99.0 && sumPct <= 101.0, `sumPct should be ~100%, got ${sumPct}`);

    // Top 8 Hogs strictly sorted descending by estimatedTokens
    assert.equal(xray.topHogs.length, 8);
    assert.equal(xray.topHogs[0].dimension, 'tool_results');
    assert.equal(xray.topHogs[0].toolName, 'run_command');
    for (let i = 1; i < xray.topHogs.length; i++) {
      assert.ok(
        xray.topHogs[i - 1].estimatedTokens >= xray.topHogs[i].estimatedTokens,
        `hog #${i} must be >= hog #${i + 1}`,
      );
      assert.equal(xray.topHogs[i].rank, i + 1);
    }

    // Top hog preview must be redacted (no secret, email, or Windows path)
    const topPreview = xray.topHogs[0].redactedPreview;
    assert.ok(!topPreview.includes('sk-ant-secretvalue123456789012345678'));
    assert.ok(!topPreview.includes('dev@example.com'));
    assert.ok(!topPreview.includes('C:\\Users\\alice'));
    assert.ok(topPreview.includes('[redacted-token]'));
    assert.ok(xray.topHogs[0].adviceZh.length > 0 && xray.topHogs[0].adviceEn.length > 0);
    assert.equal(xray.watermarks.compaction.compactionCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Dual watermarks: evaluates <200K safe, approaching warn, >=200K danger, GPT 128K cap, and unknown model fallback', () => {
  // 1) Healthy (<200K and well below compaction)
  const safeWm = evaluateDualWatermarks({
    effectiveContextTokens: 60_000,
    modelName: 'claude-sonnet-4-5',
  });
  assert.equal(safeWm.capacityTokens, 200_000);
  assert.equal(safeWm.isFallbackCapacity, false);
  assert.equal(safeWm.tier200k.status, 'ok');
  assert.equal(safeWm.tier200k.exceeded, false);
  assert.equal(safeWm.compaction.status, 'ok');
  assert.equal(safeWm.overallLevel, 'safe');

  // 2) Approaching compaction (150K / 200K -> compaction threshold 170K -> ratio 88% -> warn)
  const warnWm = evaluateDualWatermarks({
    effectiveContextTokens: 150_000,
    modelName: 'claude-sonnet-4-5',
  });
  assert.equal(warnWm.compaction.thresholdTokens, 170_000);
  assert.equal(warnWm.compaction.status, 'approaching');
  assert.equal(warnWm.overallLevel, 'warn');

  // 3) >= 200K exceeded + compaction critical -> danger
  const dangerWm = evaluateDualWatermarks({
    effectiveContextTokens: 215_000,
    modelName: 'gemini-2.5-pro',
  });
  assert.equal(dangerWm.tier200k.exceeded, true);
  assert.equal(dangerWm.tier200k.status, 'exceeded');
  assert.equal(dangerWm.compaction.status, 'critical');
  assert.equal(dangerWm.overallLevel, 'danger');

  // 4) GPT-4o 128K model capacity: 112K exceeds 85% compaction (~108.8K) while still <200K tier
  const gptWm = evaluateDualWatermarks({
    effectiveContextTokens: 112_000,
    modelName: 'gpt-4o',
  });
  assert.equal(gptWm.capacityTokens, 128_000);
  assert.equal(gptWm.tier200k.exceeded, false);
  assert.equal(gptWm.compaction.status, 'critical');
  assert.equal(gptWm.overallLevel, 'danger');

  // 5) Unknown model falls back cleanly to ~200K with isFallbackCapacity = true
  const unknownWm = evaluateDualWatermarks({
    effectiveContextTokens: 50_000,
    modelName: 'custom-mystery-model-999',
  });
  assert.equal(unknownWm.capacityTokens, 200_000);
  assert.equal(unknownWm.isFallbackCapacity, true);
  assert.equal(unknownWm.overallLevel, 'safe');
});

test('0-LLM Smart Handoff: extracts 5 structured sections, redacts all secrets/PII, supports turn range & char cap trimming', () => {
  const sampleConv = {
    convId: 'conv-handoff-01',
    dbFile: 'conv-handoff-01.db',
    title: 'Implement Context X-Ray for dev@corp.com',
    models: ['claude-sonnet-4-5'],
    primaryModel: 'claude-sonnet-4-5',
    firstTs: 1_760_000_000,
    lastTs: 1_760_000_900,
    mtimeMs: 1_760_000_900_000,
    sizeBytes: 12_000,
    turnCount: 3,
    stepCount: 7,
    totalTokens: 25_000,
    hasSubagents: false,
    subagentIds: [],
    parentIds: [],
    subagents: [],
    degraded: false,
    warnings: [],
    steps: [
      {
        idx: 0,
        stepType: 14,
        status: 3,
        role: 'user',
        timestampSeconds: 1_760_000_000,
        text: [
          'Build the Context X-Ray and 0-LLM Smart Handoff feature.',
          '严禁修改 electron/ipc-router.ts，保持纯只读打开 SQLite。',
          'Do not expose token ghp_1234567890abcdefghij1234567890 or postgres://admin:supersecret99@db.local:5432/app.',
        ].join('\n'),
      },
      {
        idx: 1,
        stepType: 15,
        status: 3,
        role: 'assistant',
        timestampSeconds: 1_760_000_100,
        model: 'claude-sonnet-4-5',
        text: 'Implemented core/context-xray.ts and reviewed core/conversation-export.ts.',
        toolCalls: [
          {
            id: 't1',
            name: 'write_to_file',
            arguments: JSON.stringify({ TargetFile: 'C:\\Users\\kaineng\\repo\\core\\context-xray.ts' }),
          },
          {
            id: 't2',
            name: 'read_file',
            arguments: JSON.stringify({ path: '/Users/kaineng/repo/core/conversation-export.ts' }),
          },
        ],
      },
      {
        idx: 2,
        stepType: 14,
        status: 3,
        role: 'user',
        timestampSeconds: 1_760_000_300,
        text: 'Now run tests and check key Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue12345',
      },
      {
        idx: 3,
        stepType: 20,
        status: 4,
        role: 'tool',
        timestampSeconds: 1_760_000_350,
        toolCall: {
          name: 'run_command',
          arguments: '{"command":"npm test"}',
          output: [
            'TypeError: Cannot read properties of undefined (reading "tier200k") at C:\\Users\\kaineng\\repo\\core\\context-xray.ts:42',
            'api_key=AIzaSyA1234567890abcdefghijklmno',
            'refresh=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz1234567890',
            '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----',
          ].join('\n'),
        },
      },
      {
        idx: 4,
        stepType: 15,
        status: 3,
        role: 'assistant',
        timestampSeconds: 1_760_000_420,
        model: 'claude-sonnet-4-5',
        text: [
          'Identified the missing default on watermarks.',
          '- [ ] Fix tier200k guard in core/context-xray.ts',
          '- [ ] Add IPC symlink rejection test in test/context-xray-handoff.test.mjs',
        ].join('\n'),
      },
      {
        idx: 5,
        stepType: 14,
        status: 3,
        role: 'user',
        timestampSeconds: 1_760_000_800,
        text: 'Finish the remaining tests and verify npm run build passes.',
      },
    ],
  };

  // 1) Full conversation handoff (Chinese)
  const resZh = buildSmartHandoffFromConversation(sampleConv, { language: 'zh-Hans' });
  assert.equal(resZh.turnRange.from, 1);
  assert.equal(resZh.turnRange.to, 3);
  assert.equal(resZh.turnRange.totalTurns, 3);
  assert.equal(resZh.truncation.maxChars, DEFAULT_HANDOFF_MAX_CHARS);
  assert.equal(resZh.truncation.truncated, false);

  // Verify 5 sections present
  assert.ok(resZh.markdown.includes('## 1. 核心目标'));
  assert.ok(resZh.markdown.includes('## 2. 近期进展'));
  assert.ok(resZh.markdown.includes('## 3. 涉及与变更文件'));
  assert.ok(resZh.markdown.includes('## 4. 未解决报错与约束'));
  assert.ok(resZh.markdown.includes('## 5. 下一步待办'));

  // Files properly normalized without user home directory leakage
  assert.ok(resZh.sections.modifiedFiles.includes('core/context-xray.ts'));
  assert.ok(resZh.sections.referencedFiles.includes('core/conversation-export.ts'));
  assert.ok(resZh.sections.unresolvedErrors.some((e) => e.includes('TypeError')));
  assert.ok(resZh.sections.constraints.some((c) => c.includes('严禁修改')));
  assert.ok(resZh.sections.nextSteps.some((n) => n.includes('Fix tier200k guard')));
  assert.ok(resZh.sections.nextSteps.some((n) => n.includes('Finish the remaining tests')));

  // Mandatory redaction checks: ZERO secrets, emails, or raw absolute user paths
  const forbiddenSecrets = [
    'ghp_1234567890abcdefghij1234567890',
    'supersecret99',
    'eyJhbGciOiJIUzI1NiJ9',
    'AIzaSyA1234567890abcdefghijklmno',
    '1//0gAbCdEfGhIjKlMnOpQrStUvWxYz1234567890',
    'MIIEowIBAAKCAQEAtestkeydata',
    'dev@corp.com',
    'C:\\Users\\kaineng',
    '/Users/kaineng',
  ];
  for (const secret of forbiddenSecrets) {
    assert.ok(!resZh.markdown.includes(secret), `handoff markdown must not leak "${secret}"`);
  }
  assert.equal(resZh.redaction.redacted, true);
  assert.ok(resZh.redaction.tokensRedacted >= 4);
  assert.ok(resZh.redaction.emailsRedacted >= 1);

  // 2) Turn range filter (turns 2..2 only) + English output
  const resRangeEn = buildSmartHandoffFromConversation(sampleConv, {
    fromTurn: 2,
    toTurn: 2,
    language: 'en',
  });
  assert.equal(resRangeEn.turnRange.from, 2);
  assert.equal(resRangeEn.turnRange.to, 2);
  assert.ok(resRangeEn.markdown.includes('## 1. Core Goal'));
  assert.ok(resRangeEn.markdown.includes('## 5. Next Steps'));
  assert.ok(!resRangeEn.markdown.includes('Finish the remaining tests'));

  // 3) Character cap trimming (tight limit = 750 chars) & hard ceiling enforcement
  const resTrimmed = buildSmartHandoffFromConversation(sampleConv, { maxChars: 750 });
  assert.equal(resTrimmed.truncation.truncated, true);
  assert.ok(resTrimmed.truncation.finalChars <= 750, `expected <=750, got ${resTrimmed.truncation.finalChars}`);
  assert.ok(resTrimmed.markdown.length <= 750);
  assert.ok(resTrimmed.truncation.omittedChars > 0);

  const resHardCap = buildSmartHandoffFromConversation(sampleConv, { maxChars: 999_999 });
  assert.equal(resHardCap.truncation.maxChars, HARD_MAX_HANDOFF_CHARS);

  // 4) Direct redactHandoffText check for extra tokens
  const extraRed = redactHandoffText('token=npm_123456789012345678901234 and glpat-abcdefghijklmnop1234');
  assert.ok(!extraRed.text.includes('npm_123456789012345678901234'));
  assert.ok(!extraRed.text.includes('glpat-abcdefghijklmnop1234'));
  assert.ok(extraRed.stats.tokensRedacted >= 2);
});

test('IPC Handoff Guards: rejects path traversal, forbidden payload keys, reserved DBs, symlinks, and handles end-to-end delivery', async () => {
  const root = mkTempDir();
  try {
    const convDir = join(root, 'conversations');
    const outsideDir = join(root, 'outside');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validId = 'aaaaaaaa-1111-4222-8333-444444444444';
    const validDbPath = join(convDir, `${validId}.db`);
    const outsideDbPath = join(outsideDir, 'secret.db');
    const summaryDbPath = join(convDir, 'conversation_summaries.db');

    createSyntheticDb(validDbPath, {
      title: 'IPC Guard Test Session',
      steps: [
        {
          idx: 0,
          stepType: 14,
          metadata: pbStepMetadata({ createdAt: 1_760_200_000 }),
          stepPayload: pbBytes(1, 'Investigate API key sk-ant-abcdefghijklmnop12345678 leak in core/smart-handoff.ts'),
        },
        {
          idx: 1,
          stepType: 15,
          metadata: pbStepMetadata({ createdAt: 1_760_200_010, inputTokens: 1200, outputTokens: 300 }),
          stepPayload: pbBytes(1, 'Added mandatory redaction pipeline.\n- [ ] Run full regression suite'),
        },
      ],
    });
    createSyntheticDb(outsideDbPath, { title: 'Outside Secret' });
    createSyntheticDb(summaryDbPath, { title: 'Summaries Index' });

    // 1) Reject traversal & reserved DB filenames
    assert.throws(() => validateConversationRef('../outside/secret.db'), /invalid conversation file/);
    assert.throws(() => validateConversationRef('..\\outside\\secret.db'), /invalid conversation file/);
    assert.throws(() => validateConversationRef('C:\\Windows\\system.db'), /invalid conversation file/);
    assert.throws(() => validateConversationRef('bad\x00name.db'), /invalid conversation file/);
    assert.throws(() => validateConversationRef(''), /invalid conversation file/);
    assert.throws(() => validateConversationRef('conversation_summaries.db'), /invalid conversation file/);
    assert.throws(() => validateConversationRef('state.vscdb'), /invalid conversation file/);

    // 2) Reject forbidden path payload keys from renderer
    assert.throws(() => assertNoHandoffPathPayload({ convId: validId, path: outsideDbPath }), /不允许渲染层/);
    assert.throws(() => validateContextXRayPayload({ convId: validId, dbPath: outsideDbPath }), /不允许渲染层/);
    assert.throws(() => validateSmartHandoffPayload({ convId: validId, conversationsDir: outsideDir }), /不允许渲染层/);
    assert.throws(() => validateSmartHandoffPayload({ convId: validId, workspacePath: outsideDir }), /不允许渲染层/);

    // 3) Reject invalid numeric bounds
    assert.throws(() => validateSmartHandoffPayload({ convId: validId, fromTurn: 5, toTurn: 2 }), /fromTurn cannot exceed toTurn/);
    assert.throws(() => validateSmartHandoffPayload({ convId: validId, maxChars: 100 }), /maxChars must be at least/);
    assert.throws(() => validateContextXRayPayload({ convId: validId, maxHogs: 0 }), /invalid maxHogs/);

    // 4) Reject symlink inside conversationsDir pointing outside (if OS permits creating symlinks)
    const linkPath = join(convDir, 'symlink-escape.db');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideDbPath, linkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlinkSync; skip only the OS symlink creation
    }
    if (symlinkCreated) {
      await assert.rejects(
        () => resolveReadOnlyConversationTarget(convDir, 'symlink-escape.db'),
        /not found|invalid|符号链接|重解析点/i,
      );
    }

    // 5) End-to-end plug-and-play IPC handlers
    const clipboardLog = [];
    let insertShouldSucceed = true;
    const ctx = {
      getConversationsDir: () => convDir,
      writeClipboard: (text) => clipboardLog.push(text),
      insertIntoChat: async (text) => {
        if (insertShouldSucceed) return { ok: true, inserted: true, method: 'dom-exec' };
        return { ok: false, inserted: false, reason: 'no_active_input' };
      },
    };

    const handlers = createHandoffIpcHandlers(ctx);
    assert.equal(HANDOFF_IPC_DOMAIN.domain, 'handoff');
    assert.equal(typeof handlers[HANDOFF_IPC_CHANNELS.getContextXRay], 'function');
    assert.equal(typeof handlers[HANDOFF_IPC_CHANNELS.buildSmartHandoff], 'function');

    // context_xray_get
    const xrayRes = await getContextXRay({ convId: validId, includeStaticContext: false }, ctx);
    assert.equal(xrayRes.xray.convId, validId);
    assert.equal(xrayRes.xray.dimensions.length, 10);
    assert.ok(xrayRes.xray.effectiveContextTokens > 0);

    // smart_handoff_build (mode: return)
    const handoffRes = await buildSmartHandoff({ convId: validId, mode: 'return' }, ctx);
    assert.equal(handoffRes.handoff.convId, validId);
    assert.ok(!handoffRes.handoff.markdown.includes('sk-ant-abcdefghijklmnop12345678'));
    assert.equal(handoffRes.delivered, undefined);

    // smart_handoff_build (mode: clipboard)
    const clipRes = await handlers[HANDOFF_IPC_CHANNELS.buildSmartHandoff]({ file: `${validId}.db`, mode: 'clipboard' });
    assert.equal(clipRes.delivered.copiedToClipboard, true);
    assert.equal(clipboardLog.length, 1);

    // smart_handoff_build (mode: insert succeeds -> does not touch clipboard)
    const insOk = await buildSmartHandoff({ convId: validId, mode: 'insert' }, ctx);
    assert.equal(insOk.delivered.inserted, true);
    assert.equal(insOk.delivered.copiedToClipboard, false);
    assert.equal(clipboardLog.length, 1);

    // smart_handoff_build (mode: insert fails -> automatic fallback to clipboard)
    insertShouldSucceed = false;
    const insFallback = await buildSmartHandoff({ convId: validId, mode: 'insert' }, ctx);
    assert.equal(insFallback.delivered.inserted, false);
    assert.equal(insFallback.delivered.copiedToClipboard, true);
    assert.equal(insFallback.delivered.fallbackReason, 'no_active_input');
    assert.equal(clipboardLog.length, 2);

    // Verify generateSmartHandoffFromDir also leaves DB untouched
    const hashBefore = sha256File(validDbPath);
    await generateSmartHandoffFromDir(convDir, validId);
    assert.equal(sha256File(validDbPath), hashBefore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Handoff Drawer pure renderers: native SVG dual-watermark ruler, XSS-safe Hogs & Markdown preview', () => {
  const mockConv = {
    convId: 'drawer-test',
    dbFile: 'drawer-test.db',
    title: 'Drawer <script>alert(1)</script> Test',
    models: ['claude-sonnet-4-5'],
    primaryModel: 'claude-sonnet-4-5',
    firstTs: 1_760_000_000,
    lastTs: 1_760_000_100,
    mtimeMs: 1_760_000_100_000,
    sizeBytes: 1024,
    turnCount: 1,
    stepCount: 2,
    totalTokens: 5000,
    hasSubagents: false,
    subagentIds: [],
    parentIds: [],
    subagents: [],
    degraded: false,
    warnings: [],
    steps: [
      {
        idx: 0,
        stepType: 14,
        status: 3,
        role: 'user',
        timestampSeconds: 1_760_000_000,
        text: 'Inspect <img src=x onerror=alert(1)> payload with key sk-ant-1234567890abcdefghij',
      },
      {
        idx: 1,
        stepType: 20,
        status: 3,
        role: 'tool',
        timestampSeconds: 1_760_000_010,
        toolCall: {
          name: 'run_command',
          output: 'Error: <b>raw html</b> token=sk-ant-1234567890abcdefghij',
        },
      },
    ],
  };

  const xray = analyzeConversationContextXRay(mockConv);
  const handoff = buildSmartHandoffFromConversation(mockConv, { language: 'en' });

  const svg = renderContextStackedBarSvg(xray, 'en');
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('data-watermark="compaction"'));
  assert.ok(svg.includes('data-watermark="tier200k"'));
  assert.ok(svg.includes('data-dim="tool_results"'));

  const gridHtml = renderContextDimensionsGridHtml(xray, 'zh-Hans');
  assert.ok(gridHtml.includes('系统与规则'));
  assert.ok(gridHtml.includes('工具返回输出'));

  const hogsHtml = renderContextHogsListHtml(xray, 'en');
  assert.ok(!hogsHtml.includes('<script>'));
  assert.ok(!hogsHtml.includes('<img src=x'));
  assert.ok(hogsHtml.includes('&lt;b&gt;raw html&lt;/b&gt;'));
  assert.ok(!hogsHtml.includes('sk-ant-1234567890abcdefghij'));

  const previewHtml = renderSmartHandoffPreviewHtml(handoff, 'en');
  assert.ok(previewHtml.includes('agx-handoff-markdown'));
  assert.ok(previewHtml.includes('Redacted'));
  assert.ok(!previewHtml.includes('<script>alert(1)</script>'));
  assert.ok(previewHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});
