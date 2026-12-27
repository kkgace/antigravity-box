import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  ZipSecurityError,
  computeCrc32,
  createZipBuffer,
  parseZipBuffer,
  readZipFile,
  validateZipEntryPath,
  writeZipFile,
} from '../dist/core/zip-archive.js';
import {
  BACKUP_MANIFEST_FILENAME,
  createBackupArchive,
  isForbiddenCredentialPath,
  previewBackupRestore,
  processMcpConfigContent,
  restoreBackupArchive,
  validateBackupTargetPath,
} from '../dist/core/backup-migration.js';
import {
  BackupPreviewTokenStore,
  handleBackupCreate,
  handleBackupExecuteRestore,
  handleBackupPreviewRestore,
} from '../dist/electron/ipc-backup-guards.js';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** 构造原始未校验路径的恶意 ZIP Buffer，用于测试解包时的 Zip Slip 防护。 */
function buildRawUncheckedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { rawName, data } of entries) {
    const nameBuf = Buffer.from(rawName, 'utf8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = computeCrc32(dataBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x0014, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);

    localParts.push(lh, nameBuf, dataBuf);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + dataBuf.length;
  }

  const cdSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

// ============================================================================
// 1. 零依赖 ZIP 打包/解包 + Zip Slip / Zip Bomb 防护
// ============================================================================
test('P0-4 ZIP: 零依赖打包/解包（含 DEFLATE、STORE、中文路径与 CRC-32 损坏检测）', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-zip-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const textPayload = 'AntigravityBox 备份测试内容 — '.repeat(200);
  const tinyPayload = Buffer.from([1, 2, 3, 4]);
  const emptyPayload = Buffer.alloc(0);

  const zipPath = join(sandbox, 'roundtrip.zip');
  const writeRes = await writeZipFile(zipPath, [
    { path: 'docs/说明文档.txt', data: textPayload },
    { path: 'bin/tiny.bin', data: tinyPayload, storeOnly: true },
    { path: 'empty.txt', data: emptyPayload },
  ]);
  assert.equal(writeRes.entryCount, 3);
  assert.ok(writeRes.bytes > 0);

  const extracted = await readZipFile(zipPath);
  assert.equal(extracted.length, 3);
  const byPath = new Map(extracted.map((e) => [e.path, e]));

  assert.equal(byPath.get('docs/说明文档.txt').data.toString('utf8'), textPayload);
  assert.equal(byPath.get('docs/说明文档.txt').method, 8); // DEFLATE
  assert.deepEqual(byPath.get('bin/tiny.bin').data, tinyPayload);
  assert.equal(byPath.get('bin/tiny.bin').method, 0); // STORE
  assert.equal(byPath.get('empty.txt').data.length, 0);

  // 篡改载荷字节触发 CRC-32 失败
  const rawBuf = Buffer.from(await readFile(zipPath));
  const tinyMarker = rawBuf.indexOf(tinyPayload);
  assert.ok(tinyMarker > 0);
  rawBuf[tinyMarker] ^= 0xff;
  assert.throws(
    () => parseZipBuffer(rawBuf),
    (err) => err instanceof ZipSecurityError && err.code === 'ZIP_CORRUPT',
  );
});

test('P0-4 ZIP: 严格拦截 Zip Slip（.. / 盘符 / 绝对路径 / 反斜杠）', () => {
  const badPaths = [
    '../evil.txt',
    'a/../../evil.txt',
    '/etc/passwd',
    'C:/Windows/win.ini',
    'D:secret.txt',
    'foo\\bar.txt',
    '..\\evil.txt',
    'a/./b.txt',
    'a//b.txt',
    'CON.txt',
  ];
  for (const p of badPaths) {
    assert.throws(
      () => validateZipEntryPath(p),
      (err) => err instanceof ZipSecurityError && err.code === 'ZIP_SLIP',
      `应拦截非法路径: ${p}`,
    );

    const maliciousZip = buildRawUncheckedZip([{ rawName: p, data: 'pwn' }]);
    assert.throws(
      () => parseZipBuffer(maliciousZip),
      (err) => err instanceof ZipSecurityError && err.code === 'ZIP_SLIP',
      `解包应拦截 Zip Slip 路径: ${p}`,
    );
  }
});

test('P0-4 ZIP: 严格拦截 Zip Bomb（条目上限、累计解压字节上限与高压缩比炸弹）', () => {
  // 1. 条目总数超限
  const manyEntries = Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.txt`, data: 'ok' }));
  const manyZip = createZipBuffer(manyEntries);
  assert.throws(
    () => parseZipBuffer(manyZip, { maxEntries: 5 }),
    (err) => err instanceof ZipSecurityError && err.code === 'ZIP_BOMB',
  );

  // 2. 累计解压总字节超限
  const totalZip = createZipBuffer([
    { path: 'a.bin', data: Buffer.alloc(600, 0x41) },
    { path: 'b.bin', data: Buffer.alloc(600, 0x42) },
  ]);
  assert.throws(
    () => parseZipBuffer(totalZip, { maxTotalUncompressedBytes: 1000 }),
    (err) => err instanceof ZipSecurityError && err.code === 'ZIP_BOMB',
  );

  // 3. 高压缩比 Zip Bomb（4 MiB 全零压缩至数 KB）
  const bombBuf = createZipBuffer([{ path: 'bomb.bin', data: Buffer.alloc(4 * 1024 * 1024, 0) }]);
  assert.ok(bombBuf.byteLength < 16 * 1024);
  assert.throws(
    () => parseZipBuffer(bombBuf, { maxCompressionRatio: 100, ratioCheckMinBytes: 64 * 1024 }),
    (err) => err instanceof ZipSecurityError && err.code === 'ZIP_BOMB',
  );
  // 也测试 inflate maxOutputLength 硬限制
  assert.throws(
    () => parseZipBuffer(bombBuf, { maxEntryUncompressedBytes: 256 * 1024, maxTotalUncompressedBytes: 256 * 1024 }),
    (err) => err instanceof ZipSecurityError && err.code === 'ZIP_BOMB',
  );
});

// ============================================================================
// 2. WAL 模式 SQLite VACUUM INTO 一致性备份完整性 + 时间范围筛选
// ============================================================================
test('P0-4 SQLite WAL: VACUUM INTO 在活跃 WAL 写入下导出完整一致快照，且不包含 -wal/-shm 旁路文件', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-wal-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const stateDir = join(sandbox, 'state');
  const outDir = join(sandbox, 'out');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(convDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  // 活跃 WAL 对话库（关闭自动 checkpoint，使新行仅存于 -wal 中）
  const convNewPath = join(convDir, 'conv-recent.db');
  const liveWriter = new DatabaseSync(convNewPath);
  liveWriter.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE messages (id INTEGER PRIMARY KEY, role TEXT, content TEXT);
    INSERT INTO messages VALUES (1, 'user', 'checkpointed-or-wal-1');
  `);
  liveWriter.exec(`INSERT INTO messages VALUES (2, 'assistant', 'wal-only-uncheckpointed-row');`);

  // 一个较旧的历史对话库用于验证时间范围筛选
  const convOldPath = join(convDir, 'conv-old.db');
  const oldDb = new DatabaseSync(convOldPath);
  oldDb.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, content TEXT); INSERT INTO messages VALUES (1, \'old\');');
  oldDb.close();
  const oldDate = new Date(Date.now() - 40 * 86400_000);
  await utimes(convOldPath, oldDate, oldDate);

  // AntigravityBox 用量总账也处于 WAL 模式
  const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
  const ledgerWriter = new DatabaseSync(ledgerPath);
  ledgerWriter.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE events (id INTEGER PRIMARY KEY, model TEXT, tokens INTEGER);
    INSERT INTO events VALUES (1, 'gemini-2.5-pro', 12345);
  `);

  const zipPath = join(outDir, 'wal-snapshot.zip');
  let res;
  try {
    res = await createBackupArchive({
      targetZipPath: zipPath,
      scopes: ['conversations', 'box_data'],
      conversationSinceMs: Date.now() - 7 * 86400_000,
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    });
  } finally {
    try { liveWriter.close(); } catch {}
    try { ledgerWriter.close(); } catch {}
  }

  const entries = await readZipFile(zipPath);
  const paths = entries.map((e) => e.path);

  // 仅包含近 7 天的 conv-recent.db，不包含 conv-old.db，且严禁任何 -wal / -shm
  assert.ok(paths.includes('conversations/antigravity/conv-recent.db'));
  assert.equal(paths.includes('conversations/antigravity/conv-old.db'), false);
  assert.ok(paths.includes('box_data/usage-ledger-v2.sqlite'));
  assert.equal(paths.some((p) => p.endsWith('-wal') || p.endsWith('-shm') || p.endsWith('-journal')), false);
  assert.equal(res.entryCount, 2);

  // 将导出的两个 .db 写到新位置并校验 PRAGMA integrity_check 及 WAL-only 行完整存在
  const verifyDir = join(sandbox, 'verify');
  await mkdir(verifyDir, { recursive: true });
  const restoredConv = join(verifyDir, 'conv-recent.db');
  const restoredLedger = join(verifyDir, 'usage-ledger-v2.sqlite');
  await writeFile(restoredConv, entries.find((e) => e.path === 'conversations/antigravity/conv-recent.db').data);
  await writeFile(restoredLedger, entries.find((e) => e.path === 'box_data/usage-ledger-v2.sqlite').data);

  const checkConv = new DatabaseSync(restoredConv, { readOnly: true });
  try {
    const integrity = checkConv.prepare('PRAGMA integrity_check;').get();
    assert.equal(integrity.integrity_check, 'ok');
    const rows = checkConv.prepare('SELECT id, content FROM messages ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].content, 'wal-only-uncheckpointed-row');
  } finally {
    checkConv.close();
  }

  const checkLedger = new DatabaseSync(restoredLedger, { readOnly: true });
  try {
    const integrity = checkLedger.prepare('PRAGMA integrity_check;').get();
    assert.equal(integrity.integrity_check, 'ok');
    const row = checkLedger.prepare('SELECT model, tokens FROM events WHERE id = 1').get();
    assert.equal(row.model, 'gemini-2.5-pro');
    assert.equal(row.tokens, 12345);
  } finally {
    checkLedger.close();
  }
});

// ============================================================================
// 3. 绝不包含登录凭据 + mcp_config.json 脱敏模板 vs 本机完整保留
// ============================================================================
test('P0-4 隐私硬边界: 绝不打包凭据，mcp_config.json 默认脱敏模板且完整保留需二次确认', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-mcp-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const stateDir = join(sandbox, 'state');
  const outDir = join(sandbox, 'out');
  await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
  await mkdir(join(geminiDir, 'antigravity'), { recursive: true });
  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await mkdir(join(stateDir, 'accounts'), { recursive: true });
  await mkdir(outDir, { recursive: true });

  // 放置高危诱饵凭据文件（绝不允许进入备份包）
  await writeFile(join(geminiDir, 'antigravity', 'state.vscdb'), 'SENSITIVE_VSCDB_TOKEN', 'utf8');
  await writeFile(join(geminiDir, 'jetski-standalone-oauth-token'), '{"refresh_token":"ya29.secret"}', 'utf8');
  await writeFile(join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'), '{"refresh_token":"ya29.cli"}', 'utf8');
  await writeFile(join(geminiDir, 'config', 'rules', 'oauth_creds.json'), '{"refresh_token":"bad"}', 'utf8');
  await writeFile(join(stateDir, 'accounts.json'), '{"accounts":[{"email":"a@b.com"}]}', 'utf8');
  await writeFile(join(stateDir, 'accounts', 'acc1.json'), '{"refresh_token":"1//secret"}', 'utf8');

  // 合法配置 + 含账密代理的 box config.json
  await writeFile(join(geminiDir, 'config', 'rules', 'coding.md'), '# Rules\nAlways test.\n', 'utf8');
  await writeFile(
    join(stateDir, 'config.json'),
    JSON.stringify({
      schema: 2,
      hudEnabled: true,
      antigravityProxyMode: 'manual',
      antigravityProxyManualUrl: 'http://alice:topsecret@127.0.0.1:7890',
    }),
    'utf8',
  );
  await writeFile(
    join(stateDir, 'runtime-preferences.json'),
    JSON.stringify({ language: 'zh-Hans', themeMode: 'dark' }),
    'utf8',
  );

  const mcpSample = {
    mcpServers: {
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: {
          GITHUB_TOKEN: 'ghp_supersecret1234567890',
          OPENAI_API_KEY: 'sk-live-very-secret-key',
          LOG_LEVEL: 'info',
        },
        headers: {
          Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
          'X-API-Key': 'custom-secret-header',
          'Content-Type': 'application/json',
        },
      },
    },
  };
  await writeFile(join(geminiDir, 'config', 'mcp_config.json'), JSON.stringify(mcpSample, null, 2), 'utf8');

  // 验证 isForbiddenCredentialPath 直接拦截
  assert.equal(isForbiddenCredentialPath('antigravity/state.vscdb'), true);
  assert.equal(isForbiddenCredentialPath('jetski-standalone-oauth-token'), true);
  assert.equal(isForbiddenCredentialPath('accounts/acc1.json'), true);
  assert.equal(isForbiddenCredentialPath('config/rules/coding.md'), false);

  // 模式 1：默认密钥脱敏模板
  const redactedZipPath = join(outDir, 'redacted.zip');
  const redactedRes = await createBackupArchive({
    targetZipPath: redactedZipPath,
    scopes: ['global_config', 'box_data'],
    geminiDir,
    stateDir,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });

  assert.equal(redactedRes.mcpSecretMode, 'redacted_template');
  assert.equal(redactedRes.redactedMcpFieldCount, 4);

  const redactedEntries = await readZipFile(redactedZipPath);
  const entryMap = new Map(redactedEntries.map((e) => [e.path, e.data.toString('utf8')]));

  // 确认零凭据文件混入
  for (const p of entryMap.keys()) {
    assert.equal(p.includes('state.vscdb'), false);
    assert.equal(p.includes('oauth'), false);
    assert.equal(p.includes('accounts'), false);
  }
  // 确认 mcp_config.json 敏感键被替换为 <REDACTED_ENV_*>，非敏感字段保留
  const packedMcp = JSON.parse(entryMap.get('global_config/config/mcp_config.json'));
  assert.equal(packedMcp.mcpServers.github.env.GITHUB_TOKEN, '<REDACTED_ENV_GITHUB_TOKEN>');
  assert.equal(packedMcp.mcpServers.github.env.OPENAI_API_KEY, '<REDACTED_ENV_OPENAI_API_KEY>');
  assert.equal(packedMcp.mcpServers.github.env.LOG_LEVEL, 'info');
  assert.equal(packedMcp.mcpServers.github.headers.Authorization, '<REDACTED_ENV_AUTHORIZATION>');
  assert.equal(packedMcp.mcpServers.github.headers['X-API-Key'], '<REDACTED_ENV_X_API_KEY>');
  assert.equal(packedMcp.mcpServers.github.headers['Content-Type'], 'application/json');

  // 确认 box config.json 剔除了含账密的代理 URL
  const packedBoxCfg = JSON.parse(entryMap.get('box_data/config.json'));
  assert.equal(packedBoxCfg.antigravityProxyManualUrl, undefined);
  assert.equal(packedBoxCfg.hudEnabled, true);

  // 模式 2：未二次确认时，拒绝 full_local
  await assert.rejects(
    () => createBackupArchive({
      targetZipPath: join(outDir, 'blocked-full.zip'),
      scopes: ['global_config'],
      mcpSecretMode: 'full_local',
      confirmFullMcpSecrets: false,
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /二次确认/,
  );

  // 模式 3：显式二次确认后，full_local 完整保留 mcp_config.json（但仍绝不含 Google 凭据）
  const fullZipPath = join(outDir, 'full.zip');
  const fullRes = await createBackupArchive({
    targetZipPath: fullZipPath,
    scopes: ['global_config', 'box_data'],
    mcpSecretMode: 'full_local',
    confirmFullMcpSecrets: true,
    geminiDir,
    stateDir,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });
  assert.equal(fullRes.mcpSecretMode, 'full_local');
  assert.equal(fullRes.redactedMcpFieldCount, 0);

  const fullEntries = await readZipFile(fullZipPath);
  const fullMcp = JSON.parse(fullEntries.find((e) => e.path === 'global_config/config/mcp_config.json').data.toString('utf8'));
  assert.equal(fullMcp.mcpServers.github.env.GITHUB_TOKEN, 'ghp_supersecret1234567890');
  assert.equal(fullMcp.mcpServers.github.headers.Authorization, 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');
  assert.equal(fullEntries.some((e) => e.path.includes('state.vscdb') || e.path.includes('oauth') || e.path.includes('accounts')), false);

  // 畸形 JSON 降级脱敏检查
  const malformed = processMcpConfigContent('{"apiKey": "sk-1234567890abcdef", broken', 'redacted_template');
  assert.equal(malformed.redacted, true);
  assert.equal(malformed.text.includes('sk-1234567890abcdef'), false);
  assert.equal(malformed.text.includes('<REDACTED_ENV_KEY>'), true);
});

// ============================================================================
// 4. 目标目录在 ~/.gemini/ 内或通过重解析点/目录联接指向 ~/.gemini/ 时被拦截
// ============================================================================
test('P0-4 路径安全: 拒绝备份输出到 ~/.gemini/、其子目录、状态目录及重解析点/目录联接', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-path-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, '.gemini');
  const stateDir = join(sandbox, 'state');
  const outDir = join(sandbox, 'out');
  await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  // 直接位于 ~/.gemini/ 内
  await assert.rejects(
    () => validateBackupTargetPath(join(geminiDir, 'backup.zip'), {
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /防止递归打包/,
  );

  // 位于 ~/.gemini/ 深层子目录内（即使子目录尚未创建）
  await assert.rejects(
    () => validateBackupTargetPath(join(geminiDir, 'config', 'nested', 'deep', 'backup.zip'), {
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /防止递归打包/,
  );

  // 位于 stateDir 内
  await assert.rejects(
    () => validateBackupTargetPath(join(stateDir, 'self.zip'), {
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /防止递归打包/,
  );

  // 目录联接逃逸指向 ~/.gemini/
  const linkToGemini = join(outDir, 'link-to-gemini');
  await symlink(geminiDir, linkToGemini, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    () => validateBackupTargetPath(join(linkToGemini, 'backup.zip'), {
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /符号链接|重解析点|防止递归打包/,
  );

  // Win32 重解析点钩子返回 isReparsePoint=true 被拒绝
  await assert.rejects(
    () => validateBackupTargetPath(join(outDir, 'ok.zip'), {
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: true }),
    }),
    /重解析点/,
  );

  // 非 .zip 扩展名、相对路径、UNC 路径均拒绝
  await assert.rejects(() => validateBackupTargetPath(join(outDir, 'bad.txt'), { geminiDir, stateDir }), /\.zip/);
  await assert.rejects(() => validateBackupTargetPath('relative/backup.zip', { geminiDir, stateDir }), /绝对路径/);
  await assert.rejects(() => validateBackupTargetPath('\\\\evil\\share\\backup.zip', { geminiDir, stateDir }), /UNC/);
});

// ============================================================================
// 5. 篡改文件导致 SHA-256 校验失败拒绝恢复
// ============================================================================
test('P0-4 完整性防篡改: 篡改归档内文件、夹带未登记文件或注入凭据条目均拒绝预览与恢复', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-tamper-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const srcGemini = join(sandbox, 'src-gemini');
  const srcState = join(sandbox, 'src-state');
  const dstGemini = join(sandbox, 'dst-gemini');
  const dstState = join(sandbox, 'dst-state');
  const outDir = join(sandbox, 'out');
  await mkdir(join(srcGemini, 'config', 'rules'), { recursive: true });
  await mkdir(srcState, { recursive: true });
  await mkdir(dstGemini, { recursive: true });
  await mkdir(dstState, { recursive: true });
  await mkdir(outDir, { recursive: true });

  await writeFile(join(srcGemini, 'config', 'rules', 'r1.md'), 'original-rule-content', 'utf8');

  const validZip = join(outDir, 'valid.zip');
  await createBackupArchive({
    targetZipPath: validZip,
    scopes: ['global_config'],
    geminiDir: srcGemini,
    stateDir: srcState,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });

  // A. 重打包篡改文件正文（ZIP 自身 CRC-32 合法，但与 manifest.json 的 SHA-256 不匹配）
  const origEntries = await readZipFile(validZip);
  const tamperedEntries = origEntries.map((e) =>
    e.path === 'global_config/config/rules/r1.md'
      ? { path: e.path, data: Buffer.from('TAMPERED-RULE-CONTENT', 'utf8') } // 同长度 21 字节，专门测 SHA-256
      : { path: e.path, data: e.data },
  );
  const tamperedZip = join(outDir, 'tampered-sha.zip');
  await writeZipFile(tamperedZip, tamperedEntries);

  await assert.rejects(
    () => previewBackupRestore({
      zipPath: tamperedZip,
      geminiDir: dstGemini,
      stateDir: dstState,
      isAntigravityRunning: async () => false,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /SHA-256/,
  );

  await assert.rejects(
    () => restoreBackupArchive({
      zipPath: tamperedZip,
      conflictStrategy: 'overwrite',
      geminiDir: dstGemini,
      stateDir: dstState,
      isAntigravityRunning: async () => false,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /SHA-256/,
  );

  // 目标目录应完全未被写入
  assert.deepEqual(await readdir(dstGemini), []);

  // B. 夹带未在 manifest.json 中登记的额外文件
  const smuggledZip = join(outDir, 'smuggled.zip');
  await writeZipFile(smuggledZip, [
    ...origEntries.map((e) => ({ path: e.path, data: e.data })),
    { path: 'global_config/config/rules/evil.md', data: 'smuggled' },
  ]);
  await assert.rejects(
    () => previewBackupRestore({
      zipPath: smuggledZip,
      geminiDir: dstGemini,
      stateDir: dstState,
      isAntigravityRunning: async () => false,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /未在 manifest\.json 登记/,
  );

  // C. manifest.json 恶意声明 state.vscdb 凭据条目
  const evilPayload = Buffer.from('fake-vscdb', 'utf8');
  const evilManifest = {
    schema: 1,
    format: 'antigravitybox-backup-v1',
    appVersion: '0.2.4',
    createdAt: new Date().toISOString(),
    platform: 'win32',
    scopes: ['global_config'],
    mcpSecretMode: 'redacted_template',
    redactedMcpFieldCount: 0,
    excludesCredentials: true,
    entryCount: 1,
    totalBytes: evilPayload.byteLength,
    entries: [{
      archivePath: 'global_config/antigravity/state.vscdb',
      scope: 'global_config',
      targetRoot: 'gemini',
      relativeTargetPath: 'antigravity/state.vscdb',
      kind: 'data',
      sizeBytes: evilPayload.byteLength,
      sha256: sha256Hex(evilPayload),
      mtimeMs: Date.now(),
    }],
  };
  const evilCredZip = join(outDir, 'evil-cred.zip');
  await writeZipFile(evilCredZip, [
    { path: BACKUP_MANIFEST_FILENAME, data: JSON.stringify(evilManifest) },
    { path: 'global_config/antigravity/state.vscdb', data: evilPayload },
  ]);
  await assert.rejects(
    () => previewBackupRestore({
      zipPath: evilCredZip,
      geminiDir: dstGemini,
      stateDir: dstState,
      isAntigravityRunning: async () => false,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /禁止恢复的敏感凭据/,
  );
});

// ============================================================================
// 6. 差异预览与 skip / keep_copy / overwrite（覆盖前旧文件送回收站快照）
// ============================================================================
test('P0-4 恢复与冲突策略: 差异预览分组 + skip / keep_copy / overwrite 回收站快照可撤回', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-restore-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const srcGemini = join(sandbox, 'src-gemini');
  const srcState = join(sandbox, 'src-state');
  const outDir = join(sandbox, 'out');
  await mkdir(join(srcGemini, 'config', 'rules'), { recursive: true });
  await mkdir(join(srcGemini, 'antigravity', 'conversations'), { recursive: true });
  await mkdir(srcState, { recursive: true });
  await mkdir(outDir, { recursive: true });

  await writeFile(join(srcGemini, 'config', 'rules', 'same.md'), 'same-content', 'utf8');
  await writeFile(join(srcGemini, 'config', 'rules', 'conflict.md'), 'backup-version', 'utf8');
  await writeFile(join(srcGemini, 'config', 'rules', 'new.md'), 'brand-new-rule', 'utf8');
  await writeFile(join(srcState, 'runtime-preferences.json'), JSON.stringify({ themeMode: 'dark' }), 'utf8');

  const convDb = new DatabaseSync(join(srcGemini, 'antigravity', 'conversations', 'c1.db'));
  convDb.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'backup-db-row\');');
  convDb.close();

  const zipPath = join(outDir, 'migration.zip');
  await createBackupArchive({
    targetZipPath: zipPath,
    scopes: ['conversations', 'global_config', 'box_data'],
    geminiDir: srcGemini,
    stateDir: srcState,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });

  // 辅助：构造包含 same(一致)、conflict(冲突)、new(缺失) 的目标目录
  async function setupTargetEnv(name) {
    const g = join(sandbox, `${name}-gemini`);
    const s = join(sandbox, `${name}-state`);
    const trash = join(sandbox, `${name}-trash`);
    await mkdir(join(g, 'config', 'rules'), { recursive: true });
    await mkdir(join(g, 'antigravity', 'conversations'), { recursive: true });
    await mkdir(s, { recursive: true });
    await writeFile(join(g, 'config', 'rules', 'same.md'), 'same-content', 'utf8');
    await writeFile(join(g, 'config', 'rules', 'conflict.md'), 'local-existing-version', 'utf8');
    const localDb = new DatabaseSync(join(g, 'antigravity', 'conversations', 'c1.db'));
    localDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'local-old-row\');');
    localDb.close();
    // 额外放置残留 -wal 测试 overwrite 时一并归档并清理
    await writeFile(join(g, 'antigravity', 'conversations', 'c1.db-wal'), 'stale-wal-bytes', 'utf8');
    return { g, s, trash };
  }

  // A. 预览差异分组
  const envPreview = await setupTargetEnv('preview');
  const preview = await previewBackupRestore({
    zipPath,
    geminiDir: envPreview.g,
    stateDir: envPreview.s,
    isAntigravityRunning: async () => false,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });
  assert.equal(preview.counts.newCount, 2); // new.md + runtime-preferences.json
  assert.equal(preview.counts.conflictCount, 2); // conflict.md + c1.db
  assert.equal(preview.counts.skipCount, 1); // same.md
  assert.equal(preview.requiresAntigravityStopped, true);
  assert.equal(preview.antigravityRunning, false);

  // B. 策略 skip
  const envSkip = await setupTargetEnv('skip');
  const skipRes = await restoreBackupArchive({
    zipPath,
    conflictStrategy: 'skip',
    geminiDir: envSkip.g,
    stateDir: envSkip.s,
    fallbackTrashDir: envSkip.trash,
    useSystemTrash: false,
    isAntigravityRunning: async () => false,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });
  assert.equal(skipRes.newCount, 2);
  assert.equal(skipRes.overwrittenCount, 0);
  assert.equal(skipRes.skippedCount, 3); // same + 2 conflicts
  assert.equal(await readFile(join(envSkip.g, 'config', 'rules', 'conflict.md'), 'utf8'), 'local-existing-version');
  assert.equal(await readFile(join(envSkip.g, 'config', 'rules', 'new.md'), 'utf8'), 'brand-new-rule');

  // C. 策略 keep_copy
  const envCopy = await setupTargetEnv('copy');
  const copyRes = await restoreBackupArchive({
    zipPath,
    conflictStrategy: 'keep_copy',
    geminiDir: envCopy.g,
    stateDir: envCopy.s,
    fallbackTrashDir: envCopy.trash,
    useSystemTrash: false,
    isAntigravityRunning: async () => false,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });
  assert.equal(copyRes.newCount, 2);
  assert.equal(copyRes.copiedCount, 2);
  assert.equal(copyRes.skippedCount, 1);
  // 原文件完好不动，同时生成了 .restored-* 副本包含备份内容
  assert.equal(await readFile(join(envCopy.g, 'config', 'rules', 'conflict.md'), 'utf8'), 'local-existing-version');
  const copyRuleMeta = copyRes.copiedFiles.find((f) => f.originalRelativePath === 'config/rules/conflict.md');
  assert.ok(copyRuleMeta);
  assert.equal(
    await readFile(join(envCopy.g, ...copyRuleMeta.copyRelativePath.split('/')), 'utf8'),
    'backup-version',
  );

  // D. 策略 overwrite：覆盖前旧文件及 -wal 自动送入回收站快照可撤回
  const envOver = await setupTargetEnv('overwrite');
  const trashedPaths = [];
  const overRes = await restoreBackupArchive({
    zipPath,
    conflictStrategy: 'overwrite',
    geminiDir: envOver.g,
    stateDir: envOver.s,
    fallbackTrashDir: envOver.trash,
    useSystemTrash: true,
    moveToSystemTrash: async (paths) => {
      // 模拟回收站投递前先核验快照目录与恢复清单已完整落盘
      for (const p of paths) {
        const manifestRaw = await readFile(join(p, '恢复清单.json'), 'utf8');
        const m = JSON.parse(manifestRaw);
        assert.equal(m.purpose, 'backup-restore-pre-overwrite');
        assert.ok(m.displaced.some((d) => d.from.endsWith('conflict.md')));
        assert.ok(m.displaced.some((d) => d.from.endsWith('c1.db')));
        assert.ok(m.displaced.some((d) => d.from.endsWith('c1.db-wal') && d.isSidecar === true));
        // 验证旧内容完整保存在回收站快照中可撤回
        const displacedRule = m.displaced.find((d) => d.from.endsWith('conflict.md'));
        assert.equal(await readFile(displacedRule.to, 'utf8'), 'local-existing-version');
      }
      trashedPaths.push(...paths);
      return { moved: paths };
    },
    isAntigravityRunning: async () => false,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });

  assert.equal(overRes.overwrittenCount, 2);
  assert.equal(overRes.newCount, 2);
  assert.equal(overRes.skippedCount, 1);
  assert.equal(overRes.movedToSystemTrash, true);
  assert.equal(trashedPaths.length, 1);
  assert.equal(await readFile(join(envOver.g, 'config', 'rules', 'conflict.md'), 'utf8'), 'backup-version');
  // 覆盖后的 SQLite 可无损读取且残留 -wal 已清除
  const convFilesAfter = await readdir(join(envOver.g, 'antigravity', 'conversations'));
  assert.equal(convFilesAfter.includes('c1.db-wal'), false);
  const checkAfter = new DatabaseSync(join(envOver.g, 'antigravity', 'conversations', 'c1.db'), { readOnly: true });
  try {
    const row = checkAfter.prepare('SELECT v FROM t').get();
    assert.equal(row.v, 'backup-db-row');
  } finally {
    checkAfter.close();
  }
});

// ============================================================================
// 7. Antigravity 运行中或进程探测未知时，严格拒绝恢复官方数据
// ============================================================================
test('P0-4 进程守卫: Antigravity 运行中或探测未知时拒绝恢复官方对话与配置', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-proc-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const srcGemini = join(sandbox, 'src-gemini');
  const dstGemini = join(sandbox, 'dst-gemini');
  const stateDir = join(sandbox, 'state');
  const outDir = join(sandbox, 'out');
  await mkdir(join(srcGemini, 'config', 'rules'), { recursive: true });
  await mkdir(join(dstGemini, 'config', 'rules'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  await writeFile(join(srcGemini, 'config', 'rules', 'r.md'), 'from-backup', 'utf8');
  await writeFile(join(dstGemini, 'config', 'rules', 'r.md'), 'still-local', 'utf8');

  const zipPath = join(outDir, 'guard.zip');
  await createBackupArchive({
    targetZipPath: zipPath,
    scopes: ['global_config'],
    geminiDir: srcGemini,
    stateDir,
    checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
  });

  // 1. 通过 processProbe 返回正在运行的 Antigravity.exe
  const fakeAppPath = 'C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity';
  await assert.rejects(
    () => restoreBackupArchive({
      zipPath,
      conflictStrategy: 'overwrite',
      geminiDir: dstGemini,
      stateDir,
      appPath: fakeAppPath,
      processProbe: async () => [`"${fakeAppPath}\\Antigravity.exe" --remote-debugging-port=9222`],
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /Antigravity 正在运行/,
  );

  // 2. 进程探测失败返回 null（unknown）同样拒绝（fail-closed）
  await assert.rejects(
    () => restoreBackupArchive({
      zipPath,
      conflictStrategy: 'overwrite',
      geminiDir: dstGemini,
      stateDir,
      appPath: fakeAppPath,
      processProbe: async () => null,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    /无法确认 Antigravity 是否已完全退出/,
  );

  // 原文件保持未受任何改动
  assert.equal(await readFile(join(dstGemini, 'config', 'rules', 'r.md'), 'utf8'), 'still-local');
});

// ============================================================================
// 8. IPC 路径守卫（H-01 / M-02）：禁止渲染层绕过对话框传路径 + previewToken 绑定防调包
// ============================================================================
test('P0-4 IPC 守卫: 禁止渲染层传任意读写路径，强制对话框 + previewToken 绑定', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p04-ipc-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const dstGemini = join(sandbox, 'dst-gemini');
  const stateDir = join(sandbox, 'state');
  const dstState = join(sandbox, 'dst-state');
  const outDir = join(sandbox, 'out');
  await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
  await mkdir(dstGemini, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(dstState, { recursive: true });
  await mkdir(outDir, { recursive: true });

  await writeFile(join(geminiDir, 'config', 'rules', 'ipc.md'), 'ipc-rule', 'utf8');
  const chosenZip = join(outDir, 'dialog-picked.zip');

  const fakeBackend = {
    createBackupArchive: (targetZipPath, opts) => createBackupArchive({
      ...opts,
      targetZipPath,
      geminiDir,
      stateDir,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    previewBackupRestore: (zipPath, opts) => previewBackupRestore({
      zipPath,
      selectedScopes: opts?.selectedScopes,
      geminiDir: dstGemini,
      stateDir: dstState,
      isAntigravityRunning: async () => false,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
    restoreBackupArchive: (zipPath, opts) => restoreBackupArchive({
      zipPath,
      conflictStrategy: opts.conflictStrategy,
      selectedScopes: opts.selectedScopes,
      expectedArchiveSha256: opts.expectedArchiveSha256,
      geminiDir: dstGemini,
      stateDir: dstState,
      useSystemTrash: false,
      isAntigravityRunning: async () => false,
      checkFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false }),
    }),
  };

  const dialogs = {
    showSaveDialog: async () => ({ canceled: false, filePath: chosenZip }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [chosenZip] }),
  };
  const tokenStore = new BackupPreviewTokenStore();

  // 渲染层传任意路径必须直接拒绝
  await assert.rejects(
    () => handleBackupCreate({ scopes: ['global_config'], targetZipPath: chosenZip }, fakeBackend, dialogs),
    /不允许渲染层直接传入文件路径/,
  );
  await assert.rejects(
    () => handleBackupPreviewRestore({ zipPath: chosenZip }, fakeBackend, dialogs, tokenStore),
    /不允许渲染层直接传入文件路径/,
  );
  await assert.rejects(
    () => handleBackupExecuteRestore({ previewToken: 'fake', path: chosenZip, conflictStrategy: 'skip' }, fakeBackend, tokenStore),
    /不允许渲染层直接传入文件路径/,
  );

  // 正常流程：对话框保存 -> 对话框预览拿到 previewToken -> 凭 token 恢复
  const createRes = await handleBackupCreate({ scopes: ['global_config'] }, fakeBackend, dialogs);
  assert.equal(createRes.canceled, false);
  assert.equal(createRes.archiveName, 'dialog-picked.zip');

  const previewRes = await handleBackupPreviewRestore({}, fakeBackend, dialogs, tokenStore);
  assert.equal(previewRes.canceled, false);
  assert.equal(typeof previewRes.previewToken, 'string');
  assert.equal(previewRes.preview.counts.newCount, 1);

  const execRes = await handleBackupExecuteRestore(
    { previewToken: previewRes.previewToken, conflictStrategy: 'skip' },
    fakeBackend,
    tokenStore,
  );
  assert.equal(execRes.restored, true);
  assert.equal(execRes.newCount, 1);
  assert.equal(await readFile(join(dstGemini, 'config', 'rules', 'ipc.md'), 'utf8'), 'ipc-rule');

  // 已消费的 previewToken 不可重放
  await assert.rejects(
    () => handleBackupExecuteRestore(
      { previewToken: previewRes.previewToken, conflictStrategy: 'skip' },
      fakeBackend,
      tokenStore,
    ),
    /预览已过期或无效/,
  );
});
