// AntigravityBox — P2-2 内置纯本地只读 MCP Server 单元测试（HTTP 安全边界、JSON-RPC、3 只读工具、脱敏与 8K 截断、全局 mcp_config.json 稀疏写回与 stdio）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_LOCAL_MCP_PORT,
  DEFAULT_MCP_MAX_CHARS,
  HARD_MCP_MAX_CHARS,
  LOCAL_MCP_BIND_HOST,
  LOCAL_MCP_READONLY_TOOL_NAMES,
  LOCAL_MCP_SERVER_NAME,
  LocalMcpHttpServer,
  buildMcpClientConfigSnippet,
  generateLocalMcpToken,
  handleMcpJsonRpcRequest,
  inspectGlobalMcpConfigInstallation,
  installToGlobalMcpConfig,
  maskLocalMcpToken,
  redactMcpText,
  removeFromGlobalMcpConfig,
  validateLocalMcpPort,
  verifyBearerToken,
} from '../dist/core/local-mcp-server.js';
import { runMcpStdioLoop } from '../dist/core/mcp-stdio.js';
import { ConversationSearchIndex } from '../dist/core/conversation-search.js';
import { buildInsightsReport } from '../dist/core/insights.js';
import { ALLOWED_RUNTIME_PREFERENCE_KEYS } from '../dist/electron/config-store.js';
import { Backend } from '../dist/electron/backend.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const mkTempDir = () => mkdtempSync(join(tmpdir(), 'agbox-p2-2-mcp-'));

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

function pbStepMetadata({ createdAt, inputTokens, outputTokens }) {
  const parts = [];
  if (createdAt) parts.push(pbBytes(1, pbTimestamp(createdAt)));
  if (inputTokens || outputTokens) {
    const usage = Buffer.concat([
      ...(inputTokens ? [pbVarint(2, inputTokens)] : []),
      ...(outputTokens ? [pbVarint(3, outputTokens)] : []),
    ]);
    parts.push(pbBytes(9, usage));
  }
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
    ...stepIndices.map((idx) => pbVarint(2, idx)),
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
    for (let i = 0; i < genMeta.length; i += 1) {
      insGen.run(i, genMeta[i]);
    }
  } finally {
    db.close();
  }
}

function httpPostRaw({ port, path = '/mcp', method = 'POST', headers = {}, body = '' }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: LOCAL_MCP_BIND_HOST,
        port,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolveReq({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (body) req.write(body);
    req.end();
  });
}

function buildTestDeps(tmpRoot) {
  const convDir = join(tmpRoot, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);

  // 会话 1：包含敏感邮箱、API Key、Bearer 凭据与 Windows/POSIX 绝对路径，以及超长多轮对话用于测试 8K 截断
  const steps1 = [];
  const gen1 = [];
  const longParagraph = 'QuantumCacheAudit architectural notes and diagnostics. '.repeat(65); // ~3575 chars each
  for (let t = 0; t < 6; t += 1) {
    const uIdx = t * 2;
    const aIdx = t * 2 + 1;
    const userMsg =
      t === 0
        ? `Project Aurora: investigate QuantumCacheAudit for alice.secret@corp.example using key sk-secret-abcdef1234567890 at C:\\Users\\alice\\work\\aurora\\main.ts and /Users/alice/.ssh/id_rsa`
        : `Turn ${t} follow-up on QuantumCacheAudit: ${longParagraph}`;
    const assistantMsg =
      t === 0
        ? `Checked D:\\private\\aurora\\config.env with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456 and sk-ant-api03-verysecretkey1234567890 for bob@internal.org. ${longParagraph}`
        : `Turn ${t} detailed analysis for QuantumCacheAudit: ${longParagraph}`;

    steps1.push({
      idx: uIdx,
      stepType: 14,
      metadata: pbStepMetadata({ createdAt: nowSec - 3600 + t * 60 }),
      stepPayload: pbBytes(1, userMsg),
    });
    steps1.push({
      idx: aIdx,
      stepType: 15,
      metadata: pbStepMetadata({ createdAt: nowSec - 3590 + t * 60, inputTokens: 1200, outputTokens: 600 }),
      stepPayload: pbBytes(1, assistantMsg),
    });
    gen1.push(
      pbGenMetadata({
        responseModel: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        startedAt: nowSec - 3590 + t * 60,
        stepIndices: [aIdx],
        inputTokens: 1200,
        outputTokens: 600,
      }),
    );
  }
  createSyntheticConversationDb(join(convDir, 'conv-aurora-001.db'), {
    title: 'Aurora QuantumCacheAudit (alice.secret@corp.example)',
    steps: steps1,
    genMeta: gen1,
  });

  // 会话 2：不同项目、不同时间
  createSyntheticConversationDb(join(convDir, 'conv-nebula-002.db'), {
    title: 'Nebula Billing Migration',
    steps: [
      {
        idx: 0,
        stepType: 14,
        metadata: pbStepMetadata({ createdAt: nowSec - 40 * 86400 }),
        stepPayload: pbBytes(1, 'Project Nebula: review billing migration SQL'),
      },
      {
        idx: 1,
        stepType: 15,
        metadata: pbStepMetadata({ createdAt: nowSec - 40 * 86400 + 15, inputTokens: 400, outputTokens: 200 }),
        stepPayload: pbBytes(1, 'Nebula billing migration looks consistent.'),
      },
    ],
    genMeta: [
      pbGenMetadata({
        responseModel: 'gemini-3-pro',
        displayName: 'Gemini 3 Pro',
        startedAt: nowSec - 40 * 86400 + 15,
        stepIndices: [1],
        inputTokens: 400,
        outputTokens: 200,
      }),
    ],
  });

  const searchIndex = new ConversationSearchIndex(join(tmpRoot, 'fts-index.sqlite'));

  const sampleInsights = buildInsightsReport(
    [
      {
        timestamp_seconds: nowSec - 1800,
        model: 'claude-sonnet-4-6',
        input_tokens: 5000,
        output_tokens: 1500,
        cached_tokens: 20000,
        cache_write_tokens: 1000,
        total_tokens: 27500,
        streaming_duration_seconds: 12.5,
        db_file: 'conv-aurora-001.db',
      },
    ],
    { period: 'week', subscriptionMonthlyUsd: 20, nowSec },
  );

  const deps = {
    conversationsDir: convDir,
    searchIndex,
    getQuotaAndUsageSnapshot: async () => ({
      activeConfigured: true,
      savedAccountsCount: 2,
      subscriptionTier: 'PRO',
      quotaLastUpdated: nowSec - 120,
      fiveHourRemainingPct: 72.5,
      weeklyRemainingPct: 84.0,
      resetCountdown: '2h 15m',
      groups: [
        {
          displayName: 'Shared Pool (alice@corp.example)',
          family: 'claude',
          windows: [{ period: '5h', remainingPct: 72.5, resetCountdown: '2h 15m' }],
        },
      ],
      burnRate: {
        fiveHour: {
          window: 'fiveHour',
          currentRemaining: 72.5,
          pctPerHour: 8.5,
          hoursToExhaust: 8.5,
          sampleCount: 6,
          status: 'steady',
        },
        weekly: null,
      },
      todayUsage: {
        totalTokens: 27500,
        requestCount: 1,
        estimatedUsd: 0.084,
        cacheHitRatePct: 76.9,
      },
      insights: sampleInsights,
    }),
  };

  return { convDir, searchIndex, deps };
}

test('P2-2 安全默认与端口/Token 校验：默认严格关闭、白名单完整、常量时间鉴权', async () => {
  assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('localMcpEnabled'), true);
  assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('localMcpPort'), true);
  assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('localMcpToken'), true);

  assert.equal(validateLocalMcpPort(DEFAULT_LOCAL_MCP_PORT), 17891);
  assert.equal(validateLocalMcpPort('1024'), 1024);
  assert.equal(validateLocalMcpPort(65535), 65535);
  assert.throws(() => validateLocalMcpPort(80));
  assert.throws(() => validateLocalMcpPort(1023));
  assert.throws(() => validateLocalMcpPort(65536));
  assert.throws(() => validateLocalMcpPort(0));
  assert.throws(() => validateLocalMcpPort(17891.5));

  const tok = generateLocalMcpToken();
  assert.ok(tok.length >= 40);
  assert.equal(verifyBearerToken(`Bearer ${tok}`, tok), true);
  assert.equal(verifyBearerToken(`bearer ${tok}`, tok), true);
  assert.equal(verifyBearerToken(`Bearer ${tok}x`, tok), false);
  assert.equal(verifyBearerToken(`Basic ${tok}`, tok), false);
  assert.equal(verifyBearerToken(undefined, tok), false);
  assert.ok(maskLocalMcpToken(tok).includes('••••'));
  assert.equal(maskLocalMcpToken(tok).includes(tok), false);

  const redacted = redactMcpText(
    'mail user@test.org key sk-1234567890abcdef path C:\\Users\\bob\\repo\\a.ts unix /Users/bob/secret.txt',
  );
  assert.equal(redacted.includes('user@test.org'), false);
  assert.equal(redacted.includes('sk-1234567890abcdef'), false);
  assert.equal(redacted.includes('C:\\Users\\bob'), false);
  assert.equal(redacted.includes('/Users/bob'), false);
});

test('P2-2 真实 127.0.0.1 HTTP Server：鉴权(401)、Origin/Host(403)、方法(405)、协议握手与 3 只读工具调用+脱敏+8K硬截断', async (t) => {
  const tmpRoot = mkTempDir();
  const { searchIndex, deps } = buildTestDeps(tmpRoot);
  const server = new LocalMcpHttpServer(deps);
  const token = generateLocalMcpToken();

  t.after(async () => {
    await server.stop();
    searchIndex.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const started = await server.start({ port: 0, token, allowEphemeralPort: true });
  assert.equal(started.host, '127.0.0.1');
  assert.ok(started.port > 0);
  assert.equal(server.isRunning, true);

  const postMcp = (rpcBody, extraHeaders = {}) =>
    httpPostRaw({
      port: started.port,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
      body: typeof rpcBody === 'string' ? rpcBody : JSON.stringify(rpcBody),
    });

  // 1) 缺 Token / 错误 Token -> 401
  const noAuth = await httpPostRaw({
    port: started.port,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(noAuth.status, 401);
  assert.ok(String(noAuth.headers['www-authenticate'] ?? '').includes('Bearer'));

  const badAuth = await httpPostRaw({
    port: started.port,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer agbox_mcp_wrong_token_value_123456',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badAuth.status, 401);

  // 2) 非法 Origin / 非法 Host -> 403（防止 DNS Rebinding 与跨站请求）
  const evilOrigin = await postMcp(
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { Origin: 'https://evil.example' },
  );
  assert.equal(evilOrigin.status, 403);

  const nullOrigin = await postMcp(
    { jsonrpc: '2.0', id: 3, method: 'ping' },
    { Origin: 'null' },
  );
  assert.equal(nullOrigin.status, 403);

  const evilHost = await postMcp(
    { jsonrpc: '2.0', id: 4, method: 'ping' },
    { Host: 'evil.example:17891' },
  );
  assert.equal(evilHost.status, 403);

  // 3) 非 POST -> 405；错误路径 -> 404；非 JSON Content-Type -> 415；超大载荷 -> 413
  const getRes = await httpPostRaw({
    port: started.port,
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.allow, 'POST');

  const wrongPath = await httpPostRaw({
    port: started.port,
    path: '/other',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: '{}',
  });
  assert.equal(wrongPath.status, 404);

  const badCt = await httpPostRaw({
    port: started.port,
    headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${token}` },
    body: '{}',
  });
  assert.equal(badCt.status, 415);

  const oversized = await postMcp('{"x":"' + 'a'.repeat(140 * 1024) + '"}');
  assert.equal(oversized.status, 413);

  // 4) MCP 协议握手 initialize / notifications/initialized / ping / tools/list / 未知方法拒绝
  const initRes = await postMcp({
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } },
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.serverInfo.name, LOCAL_MCP_SERVER_NAME);
  assert.equal(initRes.json.result.protocolVersion, '2025-03-26');

  const notifRes = await postMcp({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notifRes.status, 202);

  const pingRes = await postMcp({ jsonrpc: '2.0', id: 11, method: 'ping' });
  assert.equal(pingRes.status, 200);
  assert.deepEqual(pingRes.json.result, {});

  const listRes = await postMcp({ jsonrpc: '2.0', id: 12, method: 'tools/list' });
  assert.equal(listRes.status, 200);
  const toolNames = listRes.json.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [...LOCAL_MCP_READONLY_TOOL_NAMES]);
  assert.equal(toolNames.length, 3);
  for (const tool of listRes.json.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }

  const unknownMethodRes = await postMcp({ jsonrpc: '2.0', id: 13, method: 'tools/write' });
  assert.equal(unknownMethodRes.status, 200);
  assert.equal(unknownMethodRes.json.error.code, -32601);

  const unknownToolRes = await postMcp({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'delete_conversation', arguments: { id: 'conv-aurora-001' } },
  });
  assert.equal(unknownToolRes.status, 200);
  assert.equal(unknownToolRes.json.error.code, -32602);

  // 5) 工具 1：search_conversations（FTS5 命中 + 严格脱敏 + 长度上限）
  const searchRes = await postMcp({
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: {
      name: 'search_conversations',
      arguments: { query: 'QuantumCacheAudit', project: 'Aurora', since: '7d', limit: 5 },
    },
  });
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.json.result.isError, false);
  const searchText = searchRes.json.result.content[0].text;
  assert.ok(searchText.length <= DEFAULT_MCP_MAX_CHARS);
  assert.equal(searchText.includes('alice.secret@corp.example'), false);
  assert.equal(searchText.includes('sk-secret-abcdef1234567890'), false);
  assert.equal(searchText.includes('C:\\Users\\alice'), false);
  const searchPayload = JSON.parse(searchText);
  assert.equal(searchPayload.total, 1);
  assert.equal(searchPayload.hits[0].id, 'conv-aurora-001');
  assert.equal(searchPayload.hits[0].title.includes('[email]'), true);

  // 6) 工具 2：get_conversation_excerpt（8K 硬截断 + 分页 + 16K 天花板 + 严格脱敏）
  const excerptPage1 = await postMcp({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: {
      name: 'get_conversation_excerpt',
      arguments: { id: 'conv-aurora-001', turnStart: 0, turnLimit: 10 },
    },
  });
  assert.equal(excerptPage1.status, 200);
  assert.equal(excerptPage1.json.result.isError, false);
  const excerptText1 = excerptPage1.json.result.content[0].text;
  assert.ok(excerptText1.length <= DEFAULT_MCP_MAX_CHARS, `expected <= 8000, got ${excerptText1.length}`);
  assert.equal(excerptText1.includes('alice.secret@corp.example'), false);
  assert.equal(excerptText1.includes('bob@internal.org'), false);
  assert.equal(excerptText1.includes('sk-secret-abcdef1234567890'), false);
  assert.equal(excerptText1.includes('sk-ant-api03-verysecretkey1234567890'), false);
  assert.equal(excerptText1.includes('C:\\Users\\alice'), false);
  assert.equal(excerptText1.includes('D:\\private\\aurora'), false);
  assert.equal(excerptText1.includes('/Users/alice'), false);

  const p1 = JSON.parse(excerptText1);
  assert.equal(p1.totalTurns, 6);
  assert.equal(p1.truncated, true);
  assert.equal(p1.hasMore, true);
  assert.ok(typeof p1.nextTurnStart === 'number' && p1.nextTurnStart > 0 && p1.nextTurnStart < 6);

  // 读取下一页并测试 16K 硬天花板
  const excerptPage2 = await postMcp({
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: {
      name: 'get_conversation_excerpt',
      arguments: { id: 'conv-aurora-001', turnStart: p1.nextTurnStart, turnLimit: 10, maxChars: 999999 },
    },
  });
  const excerptText2 = excerptPage2.json.result.content[0].text;
  assert.ok(excerptText2.length <= HARD_MCP_MAX_CHARS, `expected <= 16000, got ${excerptText2.length}`);
  const p2 = JSON.parse(excerptText2);
  assert.equal(p2.maxChars, HARD_MCP_MAX_CHARS);
  assert.equal(p2.turnStart, p1.nextTurnStart);
  assert.ok(p2.returnedTurns >= 1);

  // 路径穿越被安全拒绝
  const traversalRes = await postMcp({
    jsonrpc: '2.0',
    id: 23,
    method: 'tools/call',
    params: {
      name: 'get_conversation_excerpt',
      arguments: { id: '..\\..\\secret.db' },
    },
  });
  assert.equal(traversalRes.status, 200);
  assert.equal(traversalRes.json.result.isError, true);

  // 7) 工具 3：get_quota_and_usage_summary（Zero-PII 配额与用量洞察）
  const quotaRes = await postMcp({
    jsonrpc: '2.0',
    id: 24,
    method: 'tools/call',
    params: {
      name: 'get_quota_and_usage_summary',
      arguments: { range: 'today' },
    },
  });
  assert.equal(quotaRes.status, 200);
  assert.equal(quotaRes.json.result.isError, false);
  const quotaText = quotaRes.json.result.content[0].text;
  assert.ok(quotaText.length <= DEFAULT_MCP_MAX_CHARS);
  assert.equal(quotaText.includes('alice@corp.example'), false);
  const quotaPayload = JSON.parse(quotaText);
  assert.equal(quotaPayload.zeroPii, true);
  assert.equal(quotaPayload.quota.fiveHourRemainingPct, 72.5);
  assert.equal(quotaPayload.quota.burnRate.fiveHour.pctPerHour, 8.5);
  assert.equal(quotaPayload.usageInsights.value.totalTokens, 27500);

  // 8) 运行期 Token 轮换立即生效（旧 Token 立即 401，新 Token 200）
  const newToken = generateLocalMcpToken();
  server.setToken(newToken);
  const oldTokRes = await postMcp({ jsonrpc: '2.0', id: 30, method: 'ping' });
  assert.equal(oldTokRes.status, 401);
  const newTokRes = await postMcp(
    { jsonrpc: '2.0', id: 31, method: 'ping' },
    { Authorization: `Bearer ${newToken}` },
  );
  assert.equal(newTokRes.status, 200);
});

test('P2-2 全局 mcp_config.json 稀疏安全写回与移除：保留其他 server/未知字段 + 生成可撤回备份 + 重解析点拦截', async (t) => {
  const tmpRoot = mkTempDir();
  const geminiDir = join(tmpRoot, 'gemini');
  const stateDir = join(tmpRoot, 'state');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const mcpConfigPath = join(geminiDir, 'config', 'mcp_config.json');
  const originalObj = {
    schemaVersion: 2,
    unknownTopFlag: { keepMe: true, tags: ['a', 'b'] },
    mcpServers: {
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        customServerMeta: 'preserve-me',
      },
      github: {
        url: 'https://api.githubcopilot.com/mcp',
        headers: { Authorization: 'Bearer existing-gh-token' },
      },
    },
  };
  const originalRaw = JSON.stringify(originalObj, null, 2) + '\n';
  writeFileSync(mcpConfigPath, originalRaw, 'utf8');

  const token = generateLocalMcpToken();
  const snippet = buildMcpClientConfigSnippet({ port: 17891, token });
  const parsedSnippet = JSON.parse(snippet);
  assert.equal(parsedSnippet.mcpServers[LOCAL_MCP_SERVER_NAME].url, 'http://127.0.0.1:17891/mcp');
  assert.equal(parsedSnippet.mcpServers[LOCAL_MCP_SERVER_NAME].headers.Authorization, `Bearer ${token}`);

  // 重解析点注入检测：拒绝写入
  await assert.rejects(
    () =>
      installToGlobalMcpConfig({
        geminiDir,
        stateDir,
        port: 17891,
        token,
        checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: true }),
      }),
    /重解析点/,
  );

  // 正常稀疏写入
  const installRes = await installToGlobalMcpConfig({
    geminiDir,
    stateDir,
    port: 17891,
    token,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });
  assert.equal(installRes.installed, true);
  assert.equal(installRes.existedBefore, true);
  assert.ok(installRes.backupPath && existsSync(installRes.backupPath));
  assert.equal(readFileSync(installRes.backupPath, 'utf8'), originalRaw);

  const afterInstall = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
  assert.equal(afterInstall.schemaVersion, 2);
  assert.deepEqual(afterInstall.unknownTopFlag, originalObj.unknownTopFlag);
  assert.deepEqual(afterInstall.mcpServers.filesystem, originalObj.mcpServers.filesystem);
  assert.deepEqual(afterInstall.mcpServers.github, originalObj.mcpServers.github);
  assert.equal(afterInstall.mcpServers[LOCAL_MCP_SERVER_NAME].url, 'http://127.0.0.1:17891/mcp');
  assert.equal(afterInstall.mcpServers[LOCAL_MCP_SERVER_NAME].headers.Authorization, `Bearer ${token}`);

  const inspectAfterInstall = await inspectGlobalMcpConfigInstallation({ geminiDir });
  assert.equal(inspectAfterInstall.installed, true);

  // 稀疏移除
  const removeRes = await removeFromGlobalMcpConfig({
    geminiDir,
    stateDir,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });
  assert.equal(removeRes.removed, true);
  assert.ok(removeRes.backupPath && existsSync(removeRes.backupPath));

  const afterRemove = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
  assert.equal(afterRemove.schemaVersion, 2);
  assert.deepEqual(afterRemove.unknownTopFlag, originalObj.unknownTopFlag);
  assert.deepEqual(afterRemove.mcpServers.filesystem, originalObj.mcpServers.filesystem);
  assert.deepEqual(afterRemove.mcpServers.github, originalObj.mcpServers.github);
  assert.equal(LOCAL_MCP_SERVER_NAME in afterRemove.mcpServers, false);

  const inspectAfterRemove = await inspectGlobalMcpConfigInstallation({ geminiDir });
  assert.equal(inspectAfterRemove.installed, false);
});

test('P2-2 Backend 集成（DPAPI Token 保护 + 默认关闭 + 优雅关闭）与纯 stdio 协议复用', async (t) => {
  const tmpRoot = mkTempDir();
  const stateDir = join(tmpRoot, 'state');
  const geminiDir = join(tmpRoot, 'gemini');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });

  const mockProtector = {
    protect: async (plain) => `agbox-dpapi-v1:${Buffer.from(plain, 'utf8').toString('base64')}`,
    unprotect: async (env) => Buffer.from(env.slice('agbox-dpapi-v1:'.length), 'base64').toString('utf8'),
  };

  const backend = new Backend({
    stateDir,
    geminiDir,
    credentialProtector: mockProtector,
  });

  t.after(async () => {
    await backend.shutdown();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 默认严格关闭且不泄露明文 Token
  const cfg0 = await backend.config();
  assert.equal(cfg0.localMcpEnabled, false);
  assert.equal(cfg0.localMcpPort, DEFAULT_LOCAL_MCP_PORT);
  assert.equal('localMcpToken' in cfg0, false);

  const st0 = await backend.getLocalMcpStatus();
  assert.equal(st0.enabled, false);
  assert.equal(st0.running, false);

  // 轮换 Token 后验证落盘为 DPAPI 信封且明文绝不出现在 prefs 或 status
  const rot = await backend.rotateLocalMcpToken();
  assert.equal(rot.rotated, true);
  assert.equal(rot.status.tokenConfigured, true);
  assert.ok(rot.status.tokenMasked.includes('••••'));
  const savedPrefs = JSON.parse(readFileSync(join(stateDir, 'runtime-preferences.json'), 'utf8'));
  assert.ok(String(savedPrefs.localMcpToken ?? '').startsWith('agbox-dpapi-v1:'));

  // stdio 循环复用同一套只读 JSON-RPC 2.0 分发器
  const { searchIndex, deps } = buildTestDeps(join(tmpRoot, 'stdio-fixture'));
  t.after(() => searchIndex.close());

  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (chunk) => {
    for (const part of chunk.toString('utf8').split('\n')) {
      if (part.trim()) lines.push(JSON.parse(part));
    }
  });

  const loopDone = runMcpStdioLoop(deps, { input, output });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'nonexistent/op' }) + '\n');
  input.end();
  await loopDone;

  assert.equal(lines.length, 3);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, LOCAL_MCP_SERVER_NAME);
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.tools.length, 3);
  assert.equal(lines[2].id, 3);
  assert.equal(lines[2].error.code, -32601);

  // 直接验证 handleMcpJsonRpcRequest 拒绝非对象请求
  const badRpc = await handleMcpJsonRpcRequest(['batch-not-allowed'], deps);
  assert.equal(badRpc.error.code, -32600);
});
