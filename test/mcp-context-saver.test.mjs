// AntigravityBox — v0.4.0 P2-1 受控省额只读 MCP 工具集单元测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTEXT_SAVER_DEFAULT_MAX_CHARS,
  CONTEXT_SAVER_HARD_MAX_CHARS,
  CONTEXT_SAVER_TOOL_NAMES,
  DEFAULT_CONTEXT_SAVER_CONFIG,
  callContextSaverTool,
  clampContextSaverMaxChars,
  getContextSaverToolDefinitions,
  isContextSaverToolName,
  isDefaultSensitivePath,
  isSensitiveWorkspacePath,
  redactContextSaverText,
  validateSafeRegexPattern,
} from '../dist/core/mcp-context-saver-tools.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function parseResultJson(res) {
  assert.ok(res && Array.isArray(res.content) && res.content.length === 1);
  assert.equal(res.content[0].type, 'text');
  assert.equal(typeof res.content[0].text, 'string');
  assert.ok(
    res.content[0].text.length <= CONTEXT_SAVER_HARD_MAX_CHARS,
    `Expected response <= ${CONTEXT_SAVER_HARD_MAX_CHARS} chars, got ${res.content[0].text.length}`,
  );
  return JSON.parse(res.content[0].text);
}

test('default-off gate: tool definitions hidden when disabled and calls rejected when disabled or allowedWorkspaces empty', async () => {
  assert.equal(DEFAULT_CONTEXT_SAVER_CONFIG.enabled, false);
  assert.deepEqual(DEFAULT_CONTEXT_SAVER_CONFIG.allowedWorkspaces, []);
  assert.equal(DEFAULT_CONTEXT_SAVER_CONFIG.maxResponseChars, 8192);

  assert.deepEqual(getContextSaverToolDefinitions(undefined), []);
  assert.deepEqual(getContextSaverToolDefinitions(null), []);
  assert.deepEqual(getContextSaverToolDefinitions(DEFAULT_CONTEXT_SAVER_CONFIG), []);
  assert.deepEqual(
    getContextSaverToolDefinitions({ enabled: false, allowedWorkspaces: [tmpdir()] }),
    [],
  );

  const defs = getContextSaverToolDefinitions({ enabled: true, allowedWorkspaces: [tmpdir()] });
  assert.equal(defs.length, 3);
  assert.deepEqual(
    defs.map((d) => d.name),
    [...CONTEXT_SAVER_TOOL_NAMES],
  );
  for (const d of defs) {
    assert.equal(d.annotations.readOnlyHint, true);
    assert.equal(d.annotations.destructiveHint, false);
    assert.equal(d.annotations.idempotentHint, true);
    assert.equal(d.annotations.openWorldHint, false);
    assert.equal(isContextSaverToolName(d.name), true);
  }
  assert.equal(isContextSaverToolName('search_conversations'), false);
  assert.equal(isContextSaverToolName('write_file'), false);
  assert.equal(isContextSaverToolName(null), false);

  const ws = makeTempDir('agbox-p2-1-gate-');
  try {
    writeFileSync(join(ws, 'hello.txt'), 'hello world\n', 'utf8');

    // 1) 未传 config 或 enabled=false 时全部拒绝
    for (const toolName of CONTEXT_SAVER_TOOL_NAMES) {
      const r1 = await callContextSaverTool(toolName, {}, undefined);
      assert.equal(r1.isError, true);
      const b1 = parseResultJson(r1);
      assert.match(b1.error, /disabled/i);

      const r2 = await callContextSaverTool(
        toolName,
        {},
        { enabled: false, allowedWorkspaces: [ws] },
      );
      assert.equal(r2.isError, true);
      const b2 = parseResultJson(r2);
      assert.match(b2.error, /disabled/i);

      // 2) enabled=true 但 allowedWorkspaces 为空时全部拒绝（含 sieve_log_fts5）
      const r3 = await callContextSaverTool(
        toolName,
        toolName === 'sieve_log_fts5'
          ? { query: 'error', logText: 'ERROR something failed' }
          : toolName === 'read_file_slices'
            ? { slices: [{ path: 'hello.txt' }] }
            : { queries: ['hello'] },
        { enabled: true, allowedWorkspaces: [] },
      );
      assert.equal(r3.isError, true);
      const b3 = parseResultJson(r3);
      assert.match(b3.error, /allowedWorkspaces/i);
    }

    // 3) 未知工具与非法 arguments 拒绝
    const badTool = await callContextSaverTool(
      'delete_workspace',
      {},
      { enabled: true, allowedWorkspaces: [ws] },
    );
    assert.equal(badTool.isError, true);

    const badArgs = await callContextSaverTool(
      'batch_search_workspace',
      ['not-an-object'],
      { enabled: true, allowedWorkspaces: [ws] },
    );
    assert.equal(badArgs.isError, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('path traversal, drive escape, UNC/ADS, and symlink/junction escapes are strictly blocked', async () => {
  const root = makeTempDir('agbox-p2-1-escape-');
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(outside, { recursive: true });

  const outsideSentinel = 'OUTSIDE_FORBIDDEN_SECRET_991827';
  const outsideFile = join(outside, 'secret.txt');
  const outsideLog = join(outside, 'external.log');
  writeFileSync(join(ws, 'src', 'ok.ts'), 'export const safeFlag = true;\n', 'utf8');
  writeFileSync(outsideFile, `${outsideSentinel}\n`, 'utf8');
  writeFileSync(outsideLog, `ERROR ${outsideSentinel}\n`, 'utf8');

  // 创建指向白名单目录外部的 NTFS Junction（Windows 免管理员权限）或目录符号链接
  const escapeLinkDir = join(ws, 'escape-link-dir');
  symlinkSync(outside, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir');

  // 若平台/权限允许，再额外创建文件符号链接
  let hasFileSymlink = false;
  const escapeLinkFile = join(ws, 'src', 'escape-file.txt');
  try {
    symlinkSync(outsideFile, escapeLinkFile, 'file');
    hasFileSymlink = true;
  } catch {
    hasFileSymlink = false;
  }

  const config = { enabled: true, allowedWorkspaces: [ws] };

  try {
    // 1) read_file_slices 拦截 ../ 路径遍历、跨目录绝对路径、跨盘符路径、UNC 与 ADS
    const traversalTargets = [
      '../outside/secret.txt',
      'src/../../outside/secret.txt',
      outsideFile,
      'Z:\\Windows\\System32\\drivers\\etc\\hosts',
      '\\\\127.0.0.1\\c$\\Windows\\win.ini',
      'src/ok.ts:hiddenstream',
      'C:relative-drive.txt',
    ];
    for (const badPath of traversalTargets) {
      const res = await callContextSaverTool(
        'read_file_slices',
        { slices: [{ path: badPath, startLine: 1, endLine: 10 }] },
        config,
      );
      assert.equal(res.isError, true, `Expected path to be rejected: ${badPath}`);
      assert.ok(!res.content[0].text.includes(outsideSentinel));
    }

    // 2) read_file_slices 拦截 Junction/目录符号链接逃逸
    const juncRes = await callContextSaverTool(
      'read_file_slices',
      { slices: [{ path: 'escape-link-dir/secret.txt', startLine: 1, endLine: 10 }] },
      config,
    );
    assert.equal(juncRes.isError, true);
    assert.match(parseResultJson(juncRes).error, /symlink|junction|escape|denied/i);
    assert.ok(!juncRes.content[0].text.includes(outsideSentinel));

    if (hasFileSymlink) {
      const symFileRes = await callContextSaverTool(
        'read_file_slices',
        { slices: [{ path: 'src/escape-file.txt', startLine: 1, endLine: 10 }] },
        config,
      );
      assert.equal(symFileRes.isError, true);
      assert.ok(!symFileRes.content[0].text.includes(outsideSentinel));
    }

    // 3) batch_search_workspace 跳过 Junction/符号链接且拦截越界 subpath / workspace
    const searchRes = await callContextSaverTool(
      'batch_search_workspace',
      { queries: ['OUTSIDE_FORBIDDEN', 'safeFlag'] },
      config,
    );
    assert.equal(searchRes.isError, false);
    const searchBody = parseResultJson(searchRes);
    assert.equal(searchBody.results[0].totalMatches, 0);
    assert.equal(searchBody.results[0].hits.length, 0);
    assert.equal(searchBody.results[1].totalMatches, 1);
    assert.ok(searchBody.stats.filesSkippedSymlink >= 1);
    assert.ok(!searchRes.content[0].text.includes('SECRET_991827'));

    const badSubpath = await callContextSaverTool(
      'batch_search_workspace',
      { queries: [outsideSentinel], subpath: '../outside' },
      config,
    );
    assert.equal(badSubpath.isError, true);

    const badSubpathJunction = await callContextSaverTool(
      'batch_search_workspace',
      { queries: [outsideSentinel], subpath: 'escape-link-dir' },
      config,
    );
    assert.equal(badSubpathJunction.isError, true);

    const badWorkspace = await callContextSaverTool(
      'batch_search_workspace',
      { queries: [outsideSentinel], workspace: outside },
      config,
    );
    assert.equal(badWorkspace.isError, true);

    // 4) sieve_log_fts5 拒绝越界与 Junction 逃逸日志文件
    const badLogTraversal = await callContextSaverTool(
      'sieve_log_fts5',
      { query: 'ERROR', filePath: '../outside/external.log' },
      config,
    );
    assert.equal(badLogTraversal.isError, true);
    assert.ok(!badLogTraversal.content[0].text.includes(outsideSentinel));

    const badLogJunction = await callContextSaverTool(
      'sieve_log_fts5',
      { query: 'ERROR', filePath: 'escape-link-dir/external.log' },
      config,
    );
    assert.equal(badLogJunction.isError, true);
    assert.ok(!badLogJunction.content[0].text.includes(outsideSentinel));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sensitive files (.env*, *.pem, *.key, id_rsa*, credentials.json, *secret*, .git/config, custom predicate) are blocked', async () => {
  const ws = makeTempDir('agbox-p2-1-sensitive-');
  const sentinel = 'TOP_SECRET_CREDENTIAL_MARKER_774411';

  mkdirSync(join(ws, 'certs'), { recursive: true });
  mkdirSync(join(ws, 'ssh'), { recursive: true });
  mkdirSync(join(ws, 'config'), { recursive: true });
  mkdirSync(join(ws, '.git'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  const sensitiveFiles = [
    '.env',
    '.env.local',
    '.envrc',
    'certs/server.pem',
    'certs/private.key',
    'ssh/id_rsa',
    'ssh/id_ed25519',
    'config/credentials.json',
    'config/app_secret_store.txt',
    '.git/config',
    'config/custom-vault.txt',
  ];

  for (const rel of sensitiveFiles) {
    writeFileSync(join(ws, rel), `KEY=${sentinel}\n`, 'utf8');
  }
  writeFileSync(join(ws, 'src', 'public.ts'), 'export const visibleToken = "hello";\n', 'utf8');

  const config = {
    enabled: true,
    allowedWorkspaces: [ws],
    isSensitivePath: (relPath) => relPath.endsWith('custom-vault.txt'),
  };

  try {
    // 验证内置规则函数
    assert.equal(isDefaultSensitivePath('.env'), true);
    assert.equal(isDefaultSensitivePath('apps/web/.env.production'), true);
    assert.equal(isDefaultSensitivePath('certs/root.pem'), true);
    assert.equal(isDefaultSensitivePath('keys/signing.key'), true);
    assert.equal(isDefaultSensitivePath('ssh/id_rsa'), true);
    assert.equal(isDefaultSensitivePath('config/credentials.json'), true);
    assert.equal(isDefaultSensitivePath('src/my_secret_loader.ts'), true);
    assert.equal(isDefaultSensitivePath('.git/config'), true);
    assert.equal(isDefaultSensitivePath('src/public.ts'), false);

    // 验证外部回调抛错时 fail-closed
    assert.equal(
      isSensitiveWorkspacePath('src/public.ts', {
        isSensitivePath: () => {
          throw new Error('predicate exploded');
        },
      }),
      true,
    );

    // 1) batch_search_workspace 绝不命中或泄漏任何敏感文件内容
    const searchRes = await callContextSaverTool(
      'batch_search_workspace',
      { queries: ['TOP_SECRET_CREDENTIAL', 'visibleToken'] },
      config,
    );
    assert.equal(searchRes.isError, false);
    const searchBody = parseResultJson(searchRes);
    assert.equal(searchBody.results[0].totalMatches, 0);
    assert.equal(searchBody.results[0].hits.length, 0);
    assert.equal(searchBody.results[1].totalMatches, 1);
    assert.ok(searchBody.stats.filesSkippedSensitive >= sensitiveFiles.length - 1);
    assert.ok(!searchRes.content[0].text.includes('MARKER_774411'));

    // 2) read_file_slices 逐个直接读取全部拒绝
    for (const rel of sensitiveFiles) {
      const sliceRes = await callContextSaverTool(
        'read_file_slices',
        { slices: [{ path: rel, startLine: 1, endLine: 5 }] },
        config,
      );
      assert.equal(sliceRes.isError, true, `Expected sensitive file to be blocked: ${rel}`);
      assert.match(parseResultJson(sliceRes).error, /sensitive|blocked|denied/i);
      assert.ok(!sliceRes.content[0].text.includes(sentinel));
    }

    // 3) sieve_log_fts5 直接读敏感文件同样拒绝
    const logRes = await callContextSaverTool(
      'sieve_log_fts5',
      { query: 'KEY', filePath: '.env' },
      config,
    );
    assert.equal(logRes.isError, true);
    assert.ok(!logRes.content[0].text.includes(sentinel));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('ReDoS and malformed regex patterns are blocked while safe code search regexes succeed', async () => {
  const unsafePatterns = [
    '(a+)+$',
    '([a-zA-Z]+)*b',
    '(a|aa)+$',
    '(.*a){20}',
    '((a+)b)+',
    '(foo)\\1',
    '(?=foo)bar',
    'a{1,200}',
    'a'.repeat(161),
    '[unterminated',
    '(unclosed',
    'a++',
    '.*foo.*bar.*',
    '(\\w+)+',
  ];

  for (const pat of unsafePatterns) {
    const check = validateSafeRegexPattern(pat);
    assert.equal(check.ok, false, `Expected unsafe/invalid regex to be rejected: ${pat}`);
  }

  const safePatterns = [
    'export\\s+(?:async\\s+)?function\\s+\\w+',
    'TODO|FIXME',
    'ERR_[A-Z0-9_]{2,20}',
    'const\\s+(?<name>[a-zA-Z_]+)\\s*=',
  ];
  for (const pat of safePatterns) {
    const check = validateSafeRegexPattern(pat);
    assert.equal(check.ok, true, `Expected safe regex to be allowed: ${pat}`);
  }

  const ws = makeTempDir('agbox-p2-1-redos-');
  try {
    writeFileSync(
      join(ws, 'sample.ts'),
      'export async function computeQuota() {\n  // TODO: optimize cache\n  return 42;\n}\n',
      'utf8',
    );
    const config = { enabled: true, allowedWorkspaces: [ws] };

    const rejected = await callContextSaverTool(
      'batch_search_workspace',
      { queries: [{ pattern: '(a+)+$', isRegex: true }] },
      config,
    );
    assert.equal(rejected.isError, true);
    assert.match(parseResultJson(rejected).error, /ReDoS|Unsafe regex|rejected/i);

    const tooLong = await callContextSaverTool(
      'batch_search_workspace',
      { queries: [{ pattern: 'x'.repeat(200), isRegex: true }] },
      config,
    );
    assert.equal(tooLong.isError, true);

    const allowed = await callContextSaverTool(
      'batch_search_workspace',
      {
        queries: [
          { pattern: 'export\\s+(?:async\\s+)?function\\s+\\w+', isRegex: true },
          { pattern: 'TODO|FIXME', isRegex: true },
        ],
      },
      config,
    );
    assert.equal(allowed.isError, false);
    const body = parseResultJson(allowed);
    assert.equal(body.results[0].totalMatches, 1);
    assert.equal(body.results[1].totalMatches, 1);
    assert.equal(body.results[0].hits[0].line, 1);
    assert.equal(body.results[1].hits[0].line, 2);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('batch_search_workspace skips node_modules/.git/dist/binary, redacts secrets/paths, and enforces <= 8192 char ceiling', async () => {
  const ws = makeTempDir('agbox-p2-1-search-');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(ws, 'dist'), { recursive: true });
  mkdirSync(join(ws, '.git'), { recursive: true });

  writeFileSync(
    join(ws, 'src', 'service.ts'),
    [
      'export function connectApi() {',
      '  // Contact alice@example.com with Bearer superSecretBearerToken999999',
      '  const key = "sk-ant-api03-abcdefghijklmnopqrstuvwx";',
      '  const local = "C:\\\\Users\\\\alice\\\\private\\\\repo\\\\file.ts";',
      '  return "BATCH_SEARCH_MARKER";',
      '}',
    ].join('\n'),
    'utf8',
  );
  // 应被自动跳过的目录与二进制文件
  writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'BATCH_SEARCH_MARKER\n', 'utf8');
  writeFileSync(join(ws, 'dist', 'bundle.js'), 'BATCH_SEARCH_MARKER\n', 'utf8');
  writeFileSync(join(ws, '.git', 'HEAD'), 'BATCH_SEARCH_MARKER\n', 'utf8');
  writeFileSync(join(ws, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  writeFileSync(
    join(ws, 'src', 'raw.bin.txt'),
    Buffer.concat([Buffer.from('BATCH_SEARCH_MARKER'), Buffer.from([0x00, 0x01, 0x02])]),
  );

  // 制造大量匹配文件验证 <= 8192 硬上限
  const hugeLines = [];
  for (let i = 0; i < 120; i += 1) {
    hugeLines.push(`const line_${i} = "OVERFLOW_MARKER_${'X'.repeat(120)}_${i}";`);
  }
  writeFileSync(join(ws, 'src', 'many.ts'), hugeLines.join('\n'), 'utf8');

  const config = {
    enabled: true,
    allowedWorkspaces: [ws],
    maxResponseChars: 99999, // 即使配置故意传超大值，也必须硬夹紧至 <= 8192
  };

  try {
    assert.equal(clampContextSaverMaxChars(99999, 99999), CONTEXT_SAVER_DEFAULT_MAX_CHARS);

    const res = await callContextSaverTool(
      'batch_search_workspace',
      {
        queries: ['BATCH_SEARCH_MARKER', 'connectApi', 'alice@example.com'],
        contextLines: 2,
      },
      config,
    );
    assert.equal(res.isError, false);
    const body = parseResultJson(res);
    assert.equal(body.results[0].totalMatches, 1);
    assert.equal(body.results[0].hits[0].file, 'src/service.ts');
    assert.equal(body.results[0].hits[0].line, 5);
    assert.ok(body.stats.filesSkippedBinary >= 2);

    // 脱敏断言：邮箱、Bearer、sk-ant Key 与本机绝对路径均不得出现在返回体中
    const rawOut = res.content[0].text;
    assert.ok(!rawOut.includes('alice@example.com'));
    assert.ok(!rawOut.includes('superSecretBearerToken999999'));
    assert.ok(!rawOut.includes('sk-ant-api03-abcdefghijklmnopqrstuvwx'));
    assert.ok(!rawOut.includes('C:\\\\Users\\\\alice'));
    assert.ok(!rawOut.includes(ws));
    assert.ok(rawOut.includes('[email]') || rawOut.includes('[redacted-token]'));

    // 硬截断上限断言：即便调用方请求 maxChars=50000 且产生超长结果，返回严格 <= 8192 且 truncated=true
    const bigRes = await callContextSaverTool(
      'batch_search_workspace',
      {
        queries: ['OVERFLOW_MARKER', 'const line_'],
        contextLines: 3,
        maxHitsPerQuery: 30,
        maxChars: 50000,
      },
      config,
    );
    assert.equal(bigRes.isError, false);
    assert.ok(bigRes.content[0].text.length <= CONTEXT_SAVER_HARD_MAX_CHARS);
    const bigBody = parseResultJson(bigRes);
    assert.equal(bigBody.truncated, true);
    assert.equal(bigBody.maxChars, CONTEXT_SAVER_HARD_MAX_CHARS);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('read_file_slices reads multiple ranges accurately, blocks binaries, redacts secrets, and enforces <= 8192 ceiling', async () => {
  const ws = makeTempDir('agbox-p2-1-slices-');
  mkdirSync(join(ws, 'src'), { recursive: true });

  const fileA = [
    'line 1 header',
    'line 2 email=bob@corp.example',
    'line 3 token=agbox_mcp_supersecret1234567890',
    'line 4 uri=https://admin:MySuperPass123@db.internal:5432/app',
    'line 5 normal code const x = 1;',
    'line 6 normal code const y = 2;',
  ].join('\n');
  writeFileSync(join(ws, 'src', 'a.ts'), fileA, 'utf8');

  const bigFileLines = Array.from(
    { length: 220 },
    (_, idx) => `row-${idx + 1}: ${'Z'.repeat(160)}`,
  );
  writeFileSync(join(ws, 'src', 'big.ts'), bigFileLines.join('\n'), 'utf8');
  writeFileSync(join(ws, 'src', 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  writeFileSync(join(ws, 'src', 'nul.txt'), Buffer.from([0x41, 0x42, 0x00, 0x43]));

  const config = { enabled: true, allowedWorkspaces: [ws] };

  try {
    const res = await callContextSaverTool(
      'read_file_slices',
      {
        slices: [
          { path: 'src/a.ts', startLine: 2, endLine: 5 },
          { path: 'src/a.ts', startLine: 5, endLine: 6 },
        ],
      },
      config,
    );
    assert.equal(res.isError, false);
    const body = parseResultJson(res);
    assert.equal(body.returnedSlices, 2);
    assert.equal(body.slices[0].path, 'src/a.ts');
    assert.equal(body.slices[0].startLine, 2);
    assert.equal(body.slices[0].endLine, 5);
    assert.equal(body.slices[0].totalLines, 6);
    assert.equal(body.slices[0].lines.length, 4);
    assert.ok(body.slices[1].lines[1].startsWith('6| '));

    // 脱敏校验
    const rawText = res.content[0].text;
    assert.ok(!rawText.includes('bob@corp.example'));
    assert.ok(!rawText.includes('agbox_mcp_supersecret1234567890'));
    assert.ok(!rawText.includes('MySuperPass123'));
    assert.ok(rawText.includes('[email]'));
    assert.ok(rawText.includes('[redacted-token]'));

    // 二进制文件拒绝
    const binExtRes = await callContextSaverTool(
      'read_file_slices',
      { slices: [{ path: 'src/img.png', startLine: 1, endLine: 5 }] },
      config,
    );
    assert.equal(binExtRes.isError, true);

    const binContentRes = await callContextSaverTool(
      'read_file_slices',
      { slices: [{ path: 'src/nul.txt', startLine: 1, endLine: 5 }] },
      config,
    );
    assert.equal(binContentRes.isError, true);

    // 超大批量切片硬截断 <= 8192
    const bigRes = await callContextSaverTool(
      'read_file_slices',
      {
        slices: [
          { path: 'src/big.ts', startLine: 1, endLine: 120 },
          { path: 'src/big.ts', startLine: 121, endLine: 220 },
        ],
        maxChars: 99999,
      },
      config,
    );
    assert.equal(bigRes.isError, false);
    assert.ok(bigRes.content[0].text.length <= CONTEXT_SAVER_HARD_MAX_CHARS);
    const bigBody = parseResultJson(bigRes);
    assert.equal(bigBody.truncated, true);
    assert.equal(bigBody.maxChars, CONTEXT_SAVER_HARD_MAX_CHARS);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('sieve_log_fts5 filters inline and workspace logs via :memory: FTS5, collapses duplicates, redacts, caps <= 8192, and leaves zero disk residue', async () => {
  const ws = makeTempDir('agbox-p2-1-sieve-');
  mkdirSync(join(ws, 'logs'), { recursive: true });

  const logLines = [];
  for (let i = 0; i < 60; i += 1) {
    logLines.push('INFO [worker] heartbeat ok');
  }
  logLines.push('INFO starting tsc compilation');
  logLines.push(
    'ERROR TS2345: TypeError ECONNREFUSED connecting to https://dev:UltraSecret99@api.local/v1 by ops@example.com from C:\\Users\\ops\\proj\\app.ts',
  );
  logLines.push('  at fetchQuota (src/quota.ts:48:12)');
  for (let i = 0; i < 40; i += 1) {
    logLines.push('DEBUG polling cache entry...');
  }
  logLines.push('FATAL ERR_ASSERTION: expected status 200 but received 500 with Bearer topsecret_token_abcdef123456');
  logLines.push('ERROR 编译失败：缺少导出符号');

  const rawLog = logLines.join('\n');
  writeFileSync(join(ws, 'logs', 'build.log'), rawLog, 'utf8');

  const filesBefore = readdirSync(ws).sort();
  const config = { enabled: true, allowedWorkspaces: [ws] };

  try {
    // 1) 内联 logText FTS5 筛滤 + 重复行折叠 + 脱敏
    const inlineRes = await callContextSaverTool(
      'sieve_log_fts5',
      {
        query: 'TypeError ECONNREFUSED',
        logText: rawLog,
        contextLines: 1,
        topK: 5,
      },
      config,
    );
    assert.equal(inlineRes.isError, false);
    const inlineBody = parseResultJson(inlineRes);
    assert.equal(inlineBody.source, 'inline');
    assert.ok(inlineBody.stats.duplicatesCollapsed >= 90);
    assert.ok(inlineBody.blocks.length >= 1);
    const joinedInline = inlineBody.blocks.map((b) => b.lines.join('\n')).join('\n');
    assert.match(joinedInline, /TypeError/);
    assert.match(joinedInline, /ECONNREFUSED/);
    assert.ok(!inlineRes.content[0].text.includes('UltraSecret99'));
    assert.ok(!inlineRes.content[0].text.includes('ops@example.com'));
    assert.ok(!inlineRes.content[0].text.includes('C:\\\\Users\\\\ops'));
    assert.ok(inlineRes.content[0].text.includes('[redacted-token]'));
    assert.ok(inlineRes.content[0].text.includes('[email]'));

    // 2) 白名单工作区日志文件读取 + 特殊 FTS5 运算符/中文查询不报错
    const fileRes = await callContextSaverTool(
      'sieve_log_fts5',
      {
        query: 'ERR_ASSERTION "NOT" 500',
        filePath: 'logs/build.log',
        contextLines: 1,
      },
      config,
    );
    assert.equal(fileRes.isError, false);
    const fileBody = parseResultJson(fileRes);
    assert.ok(fileBody.blocks.length >= 1);
    assert.ok(!fileRes.content[0].text.includes('topsecret_token_abcdef123456'));

    const cjkRes = await callContextSaverTool(
      'sieve_log_fts5',
      {
        query: '编译失败',
        filePath: 'logs/build.log',
        contextLines: 1,
      },
      config,
    );
    assert.equal(cjkRes.isError, false);
    const cjkBody = parseResultJson(cjkRes);
    assert.ok(cjkBody.blocks.length >= 1);
    assert.match(cjkBody.blocks[0].lines.join('\n'), /编译失败/);

    // 3) 防 token-oracle 侧信道：检索明文密钥不会命中或回显
    const oracleRes = await callContextSaverTool(
      'sieve_log_fts5',
      {
        query: 'topsecret_token_abcdef123456',
        logText: rawLog,
      },
      config,
    );
    assert.equal(oracleRes.isError, false);
    const oracleBody = parseResultJson(oracleRes);
    assert.equal(oracleBody.blocks.length, 0);

    // 4) 参数校验：logText 与 filePath 不能同时提供或同时缺省
    const bothRes = await callContextSaverTool(
      'sieve_log_fts5',
      { query: 'ERROR', logText: rawLog, filePath: 'logs/build.log' },
      config,
    );
    assert.equal(bothRes.isError, true);

    const neitherRes = await callContextSaverTool(
      'sieve_log_fts5',
      { query: 'ERROR' },
      config,
    );
    assert.equal(neitherRes.isError, true);

    // 5) 超大高密度报错日志硬截断 <= 8192
    const denseErrors = Array.from(
      { length: 200 },
      (_, idx) => `ERROR [step-${idx}] CRITICAL_FAILURE_XYZ payload=${'E'.repeat(180)} id=${idx}`,
    ).join('\n');
    const denseRes = await callContextSaverTool(
      'sieve_log_fts5',
      {
        query: 'CRITICAL_FAILURE_XYZ',
        logText: denseErrors,
        contextLines: 3,
        topK: 30,
        maxChars: 99999,
      },
      config,
    );
    assert.equal(denseRes.isError, false);
    assert.ok(denseRes.content[0].text.length <= CONTEXT_SAVER_HARD_MAX_CHARS);
    const denseBody = parseResultJson(denseRes);
    assert.equal(denseBody.truncated, true);
    assert.equal(denseBody.maxChars, CONTEXT_SAVER_HARD_MAX_CHARS);

    // 6) 零落盘残留断言（工作区未新增任何 sqlite/db/wal 文件）
    const filesAfter = readdirSync(ws).sort();
    assert.deepEqual(filesAfter, filesBefore);
    const logDirFiles = readdirSync(join(ws, 'logs'));
    assert.deepEqual(logDirFiles, ['build.log']);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('redactContextSaverText scrubs PEM private keys, URI credentials, tokens, emails, and host paths', () => {
  const sample = [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
    'postgres://user:pass123456@localhost:5432/db',
    'Authorization: Bearer my_secret_bearer_token_12345',
    'token=glpat-1234567890abcdef1234',
    'email=dev@example.com',
    'win=D:/work/secret/file.ts',
    'posix=/Users/alice/.ssh/config',
  ].join('\n');

  const out = redactContextSaverText(sample);
  assert.ok(!out.includes('MIIEowIBAAKCAQEAtest'));
  assert.ok(!out.includes('pass123456'));
  assert.ok(!out.includes('my_secret_bearer_token_12345'));
  assert.ok(!out.includes('glpat-1234567890abcdef1234'));
  assert.ok(!out.includes('dev@example.com'));
  assert.ok(!out.includes('D:/work/secret/file.ts'));
  assert.ok(!out.includes('/Users/alice/.ssh/config'));
  assert.ok(out.includes('[redacted-private-key]'));
  assert.ok(out.includes('[redacted-token]'));
  assert.ok(out.includes('[email]'));
  assert.ok(out.includes('[path]'));
});
