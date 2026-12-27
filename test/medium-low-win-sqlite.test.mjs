import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  filterProcesses,
  parseProcessCommandsJson,
  parseProcessInfoJson,
  parseProcessTreeJson,
  redactProcessCommandLine,
} from '../dist/windows/processes.js';
import {
  buildLaunchDebugPortSpec,
  buildVerifiedKillScript,
  buildWindowedAntigravityScript,
  launchWithDebugPort,
  matchesAppInstallPath,
} from '../dist/windows/lifecycle.js';
import {
  CSHARP_CREDMAN_SOURCE,
  WindowsCredentialAdapter,
  encodeCredManTargetB64,
  parseCredManReadOutput,
} from '../dist/windows/keyring.js';
import { Win32HelperError } from '../dist/windows/errors.js';
import { runPowerShell } from '../dist/windows/shell.js';
import { queryWin32ProcessIdentity } from '../dist/windows/peb-env.js';
import {
  MAX_ACTIVE_SQLITE_WORKERS,
  SqliteReadSnapshot,
  closeSqliteReadPool,
  getSqliteReadPoolStats,
  runUsageDbScanInWorker,
} from '../dist/core/sqlite-read.js';
import {
  READ_ONLY_LEDGER_OPERATIONS,
  UsageLedger,
} from '../dist/core/usage-ledger.js';

// ============================================================================
// M-06: windows/processes.ts 路径边界、JSON 结构化解析与命令行脱敏
// ============================================================================
test('M-06: filterProcesses 严格校验目录边界，防止 AntigravityEvil 误匹配 Antigravity', () => {
  const list = [
    { pid: 10, name: 'Antigravity.exe', path: 'C:\\Program Files\\Antigravity\\Antigravity.exe' },
    { pid: 11, name: 'language_server.exe', path: 'C:/Program Files/Antigravity/resources/language_server.exe' },
    { pid: 12, name: 'evil.exe', path: 'C:\\Program Files\\AntigravityEvil\\evil.exe' },
    { pid: 13, name: 'AntigravityEvil.exe', path: 'C:\\Program Files\\Antigravity2\\Antigravity.exe' },
    { pid: 14, name: 'helper.exe', path: 'C:\\Program Files\\Antigravity' },
    { pid: 15, name: 'custom.exe', path: 'D:\\Tools\\custom.exe' },
  ];

  const matched = filterProcesses(list, ['C:\\Program Files\\Antigravity\\']);
  assert.deepEqual(matched.map((p) => p.pid), [10, 11, 14]);

  const withImage = filterProcesses(list, ['C:\\Program Files\\Antigravity'], ['custom.exe']);
  assert.deepEqual(withImage.map((p) => p.pid), [10, 11, 14, 15]);

  // 空根路径不得放行所有进程
  const emptyRoot = filterProcesses(list, ['', '   ']);
  assert.deepEqual(emptyRoot, []);
});

test('M-06: ConvertTo-Json 解析器免疫管道符与换行符，且命令行敏感参数统一脱敏', () => {
  const trickyCmd =
    'language_server.exe --app_data_dir="C:\\Users\\a|b\\dir" --csrf_token=SUPER_SECRET_123 ' +
    '--proxy-server="http://alice:p4ssw0rd@127.0.0.1:7890" --note="line1\nline2|pipe"';

  const singleObjJson = JSON.stringify({
    pid: 4242,
    ppid: 100,
    name: 'language_server.exe',
    path: 'C:/Apps/Antigravity/language_server.exe',
    cmd: trickyCmd,
  });

  const parsedInfo = parseProcessInfoJson(singleObjJson);
  assert.equal(parsedInfo.length, 1);
  assert.equal(parsedInfo[0].pid, 4242);
  assert.equal(parsedInfo[0].path, 'C:\\Apps\\Antigravity\\language_server.exe');
  assert.equal(parsedInfo[0].commandLine.includes('SUPER_SECRET_123'), false);
  assert.equal(parsedInfo[0].commandLine.includes('p4ssw0rd'), false);
  assert.equal(parsedInfo[0].commandLine.includes('line1\nline2|pipe'), true);
  assert.equal(parsedInfo[0].commandLine.includes('--app_data_dir="C:\\Users\\a|b\\dir"'), true);

  const cmdJson = JSON.stringify([
    { pid: 5001, command: trickyCmd },
    { pid: 5002, command: 'curl https://bob:mySecret@proxy.internal:8443/api --api_key "K999"' },
  ]);
  const redactedCmds = parseProcessCommandsJson(cmdJson);
  assert.equal(redactedCmds.length, 2);
  assert.equal(redactedCmds[0].command.includes('SUPER_SECRET_123'), false);
  assert.equal(redactedCmds[0].command.includes('p4ssw0rd'), false);
  assert.equal(redactedCmds[1].command.includes('mySecret'), false);
  assert.equal(redactedCmds[1].command.includes('K999'), false);

  // 显式要求 redact: false 时可供内部解析方保留原始命令行
  const rawCmds = parseProcessCommandsJson(cmdJson, { redact: false });
  assert.equal(rawCmds[0].command.includes('SUPER_SECRET_123'), true);

  const tree = parseProcessTreeJson(singleObjJson);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].cmdLine.includes('SUPER_SECRET_123'), false);
  assert.equal(tree[0].cmdLine.includes('p4ssw0rd'), false);

  // 多协议代理规则列表脱敏
  const multiRule = redactProcessCommandLine(
    'Antigravity.exe --proxy-server="http=http://u1:pw1@127.0.0.1:8080;https=https://u2:pw2@127.0.0.1:8443" --remote-debugging-port=0',
  );
  assert.equal(multiRule.includes('pw1'), false);
  assert.equal(multiRule.includes('pw2'), false);
  assert.equal(multiRule.includes('127.0.0.1:8080'), true);
  assert.equal(multiRule.includes('--remote-debugging-port=0'), true);
});

// ============================================================================
// M-07: windows/lifecycle.ts 路径精确过滤、原生 spawn 启动与防 PID 复用强杀校验
// ============================================================================
test('M-07: matchesAppInstallPath、窗口过滤脚本与 buildLaunchDebugPortSpec 正确构造', () => {
  assert.equal(matchesAppInstallPath('C:\\Apps\\Antigravity\\Antigravity.exe', 'C:\\Apps\\Antigravity'), true);
  assert.equal(matchesAppInstallPath('C:/Apps/Antigravity/resources/ls.exe', 'C:\\Apps\\Antigravity\\'), true);
  assert.equal(matchesAppInstallPath('C:\\Apps\\AntigravityEvil\\Antigravity.exe', 'C:\\Apps\\Antigravity'), false);
  assert.equal(matchesAppInstallPath('C:\\Apps\\Antigravity\\Antigravity.exe', 'C:\\Apps\\Antigravity\\Antigravity.exe'), true);
  assert.equal(matchesAppInstallPath('C:\\Apps\\Antigravity\\Other.exe', 'C:\\Apps\\Antigravity\\Antigravity.exe'), false);

  const quitScript = buildWindowedAntigravityScript('quit');
  const countScript = buildWindowedAntigravityScript('count');
  assert.match(quitScript, /\$env:AGBOX_APP_PATH/);
  assert.match(quitScript, /StartsWith\(\$root \+ '\\'\)/);
  assert.match(countScript, /\$env:AGBOX_APP_PATH/);
  assert.match(countScript, /StartsWith\(\$root \+ '\\'\)/);

  const spec = buildLaunchDebugPortSpec(
    'C:\\Apps\\Antigravity\\Antigravity.exe',
    {
      clearProxyAll: true,
      extraArgs: ['--proxy-server=http://127.0.0.1:7890', '--label=hello world "quoted" | $env:PATH'],
      extraEnv: { HTTPS_PROXY: 'http://127.0.0.1:7890', UNDEFINED_KEY: undefined },
    },
    { PATH: 'C:\\Windows\\System32', ALL_PROXY: 'socks5://old:1080', all_proxy: 'socks5://old2:1080' },
  );
  assert.equal(spec.exePath, 'C:\\Apps\\Antigravity\\Antigravity.exe');
  assert.equal(spec.cwd, 'C:\\Apps\\Antigravity');
  assert.deepEqual(spec.args, [
    '--remote-debugging-port=0',
    '--proxy-server=http://127.0.0.1:7890',
    '--label=hello world "quoted" | $env:PATH',
  ]);
  assert.equal(spec.env.ALL_PROXY, '');
  assert.equal(spec.env.all_proxy, '');
  assert.equal(spec.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal('UNDEFINED_KEY' in spec.env, false);
});

test('M-07: launchWithDebugPort 使用原生 child_process.spawn 而非 PowerShell Start-Process', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-m07-spawn-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const lifecycleSrc = await readFile(join(process.cwd(), 'windows', 'lifecycle.ts'), 'utf8');
  assert.equal(lifecycleSrc.includes('Start-Process'), false);
  assert.match(lifecycleSrc, /detached:\s*true/);
  assert.match(lifecycleSrc, /stdio:\s*'ignore'/);
  assert.match(lifecycleSrc, /child\.unref\(\)/);

  // 对不存在的可执行文件立即通过原生 spawn error 拒绝（ENOENT）
  await assert.rejects(
    () => launchWithDebugPort(join(sandbox, 'nonexistent-binary-agbox.exe')),
    /ENOENT/,
  );

  // 真实原生 detached spawn 成功触发 spawn 事件并 unref，不经 PowerShell
  await assert.doesNotReject(() =>
    launchWithDebugPort(process.execPath, {
      clearProxyAll: true,
      extraArgs: ['--note=hello world "quoted" | $env:USERNAME %PATH%'],
      extraEnv: { AGB_TEST_MARKER: 'native-spawn-ok' },
    }),
  );
});

test('M-07: buildVerifiedKillScript 在路径或 StartTime 不匹配（PID 复用）时拒绝误杀，匹配时精确终止', async (t) => {
  if (process.platform !== 'win32') return;

  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  let exited = false;
  child.once('exit', () => { exited = true; });
  t.after(() => {
    if (!exited) {
      try { child.kill('SIGKILL'); } catch {}
    }
  });

  await new Promise((resolve) => child.once('spawn', resolve));
  const pid = child.pid;
  assert.ok(pid && pid > 0);

  const identity = await queryWin32ProcessIdentity(pid);
  assert.equal(identity.alive, true);
  assert.ok(identity.exePath);
  assert.ok(identity.creationTime && identity.creationTime > 0);

  const appDir = dirname(identity.exePath);
  const killScript = buildVerifiedKillScript();

  // 1. StartTime 不一致（模拟 PID 复用）-> 绝不终止
  const wrongTimeTargets = [{ pid, exePath: identity.exePath, creationTime: identity.creationTime - 600_000_000 }];
  const resWrongTime = await runPowerShell(killScript, {
    timeoutMs: 8_000,
    env: {
      AGBOX_APP_PATH: appDir,
      AGBOX_KILL_TARGETS_B64: Buffer.from(JSON.stringify(wrongTimeTargets), 'utf8').toString('base64'),
    },
  });
  assert.match(resWrongTime.stdout, /killed=0/);
  assert.equal(exited, false);

  // 2. 安装目录前缀不匹配（如 AntigravityEvil）-> 绝不终止
  const validTargets = [{ pid, exePath: identity.exePath, creationTime: identity.creationTime }];
  const resWrongRoot = await runPowerShell(killScript, {
    timeoutMs: 8_000,
    env: {
      AGBOX_APP_PATH: `${appDir}Evil`,
      AGBOX_KILL_TARGETS_B64: Buffer.from(JSON.stringify(validTargets), 'utf8').toString('base64'),
    },
  });
  assert.match(resWrongRoot.stdout, /killed=0/);
  assert.equal(exited, false);

  // 3. PID + exePath + StartTime + 安装目录全部一致 -> 精确终止
  const resMatch = await runPowerShell(killScript, {
    timeoutMs: 8_000,
    env: {
      AGBOX_APP_PATH: appDir,
      AGBOX_KILL_TARGETS_B64: Buffer.from(JSON.stringify(validTargets), 'utf8').toString('base64'),
    },
  });
  assert.match(resMatch.stdout, /killed=1/);
  await new Promise((resolve) => {
    if (exited) return resolve();
    child.once('exit', resolve);
    setTimeout(resolve, 2000);
  });
  assert.equal(exited, true);
});

// ============================================================================
// M-08: sqlite-read 并发信号量、closeSqliteReadPool 回收活跃 Worker、
//       sqlite-worker 字节预算保护、usage-ledger 只读免写锁与安全 close()
// ============================================================================
test('M-08: sqlite-read 并发上限信号量与 closeSqliteReadPool 回收活跃 Worker 释放文件句柄', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-m08-pool-'));
  t.after(async () => {
    await closeSqliteReadPool();
    await rm(sandbox, { recursive: true, force: true });
  });

  const dbPath = join(sandbox, 'sample.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)').run(1, Buffer.alloc(256, 0x41));
  db.close();

  await closeSqliteReadPool();
  assert.equal(MAX_ACTIVE_SQLITE_WORKERS, 6);

  // 占满全部 MAX_ACTIVE_SQLITE_WORKERS 个活跃槽位
  const snapshots = [];
  for (let i = 0; i < MAX_ACTIVE_SQLITE_WORKERS; i++) {
    const snap = new SqliteReadSnapshot(dbPath);
    const res = await snap.query('SELECT COUNT(*) AS n FROM gen_metadata;');
    assert.equal(res.ok, true);
    snapshots.push(snap);
  }
  const statsFull = getSqliteReadPoolStats();
  assert.equal(statsFull.activeCount, MAX_ACTIVE_SQLITE_WORKERS);

  // 第 7 个请求进入信号量队列，不得突破 MAX_ACTIVE_SQLITE_WORKERS
  let scanResolved = false;
  const queuedScanPromise = runUsageDbScanInWorker({ dbPath }, undefined, 5_000).then((res) => {
    scanResolved = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 80));
  const statsQueued = getSqliteReadPoolStats();
  assert.equal(statsQueued.activeCount, MAX_ACTIVE_SQLITE_WORKERS);
  assert.equal(statsQueued.queuedCount >= 1, true);
  assert.equal(scanResolved, false);

  // 释放 1 个活跃 Worker 后，排队请求立即执行完成
  await snapshots.pop().close();
  const scanRes = await queuedScanPromise;
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.genRows.length, 1);

  // 仍有多个活跃 Worker 与空闲 Worker 时调用 closeSqliteReadPool()，必须全部终止并释放句柄
  assert.ok(getSqliteReadPoolStats().activeCount > 0);
  await closeSqliteReadPool();
  const statsClosed = getSqliteReadPoolStats();
  assert.equal(statsClosed.activeCount, 0);
  assert.equal(statsClosed.idleCount, 0);
  assert.equal(statsClosed.queuedCount, 0);

  // Windows 下验证文件句柄已完全释放（可立即删除 DB 文件与目录而不报 EBUSY）
  await rm(dbPath, { force: true });
});

test('M-08: sqlite-worker executeUsageScan 总累积缓冲字节预算截断，防止超大库触发 Worker OOM', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-m08-budget-'));
  t.after(async () => {
    await closeSqliteReadPool();
    await rm(sandbox, { recursive: true, force: true });
  });

  const dbPath = join(sandbox, 'large-rows.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  const insert = db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
  // 插入 8 行 8KB 不可投影的原始 BLOB（总计 64KB）
  for (let i = 0; i < 8; i++) {
    insert.run(i, Buffer.alloc(8192, 0xff));
  }
  db.close();

  // 超过 20KB 字节预算 -> 安全返回 bufferBudgetExceeded，绝不崩溃 Worker
  const overBudget = await runUsageDbScanInWorker({ dbPath, maxTotalBufferBytes: 20_000 }, undefined, 8_000);
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.bufferBudgetExceeded, true);
  assert.deepEqual(overBudget.genRows, []);

  // 充足预算 -> 正常完整返回全部 8 行
  const withinBudget = await runUsageDbScanInWorker({ dbPath, maxTotalBufferBytes: 256_000 }, undefined, 8_000);
  assert.equal(withinBudget.ok, true);
  assert.equal(withinBudget.genRows.length, 8);
});

test('M-08: UsageLedger 只读操作免全局写锁，且 close() 给予在途短写事务宽限避免粗暴中止', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-m08-ledger-'));
  const ledgers = [];
  t.after(async () => {
    for (const l of ledgers) {
      await l.close(2000).catch(() => {});
    }
    await rm(sandbox, { recursive: true, force: true });
  });

  // 1. 白名单包含 events / count / load-quota-snapshots
  assert.equal(READ_ONLY_LEDGER_OPERATIONS.has('events'), true);
  assert.equal(READ_ONLY_LEDGER_OPERATIONS.has('count'), true);
  assert.equal(READ_ONLY_LEDGER_OPERATIONS.has('load-quota-snapshots'), true);
  assert.equal(READ_ONLY_LEDGER_OPERATIONS.has('save'), false);
  assert.equal(READ_ONLY_LEDGER_OPERATIONS.has('renew'), false);

  const ledger = new UsageLedger(sandbox);
  ledgers.push(ledger);

  const ev1 = {
    event_key: 'ev-readonly-test-1',
    model: 'claude-sonnet-4-5',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 20,
    total_tokens: 170,
    timestamp_seconds: 1760000000,
  };
  await ledger.save([ev1]);
  const agg = await ledger.aggregate({
    prices: {},
    accounts: [],
    now: Math.floor(Date.now() / 1000),
  });

  // 模拟外部进程持有全局排他写锁 usage-ledger-v2.sqlite.lock
  const lockPath = `${ledger.path}.lock`;
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.pid, token: 'external-holder', at: Date.now() }),
    'utf8',
  );

  // 只读操作必须绕过全局写锁直接成功
  const count = await ledger.count();
  assert.equal(count, 1);
  const page = await ledger.events({
    snapshot: agg.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 10,
  });
  assert.equal(page.total, 1);
  assert.equal(page.rows.length, 1);
  const snapshots = await ledger.loadQuotaCycleSnapshots();
  assert.ok(Array.isArray(snapshots));

  await rm(lockPath, { force: true });

  // 2. 验证在途短写事务触发 close(1) 时不会粗暴中止，写事务正常落盘提交
  const ev2 = {
    event_key: 'ev-graceful-close-2',
    model: 'claude-sonnet-4-5',
    input_tokens: 200,
    output_tokens: 80,
    cached_tokens: 0,
    total_tokens: 280,
    timestamp_seconds: 1760000100,
  };
  const savePromise = ledger.save([ev2]);
  const closePromise = ledger.close(1);
  const [saveResult] = await Promise.all([savePromise, closePromise]);
  assert.equal(saveResult.saved, 1);

  // 重新打开账本确认两条记录均已持久化
  const verifyLedger = new UsageLedger(sandbox);
  ledgers.push(verifyLedger);
  assert.equal(await verifyLedger.count(), 2);
});

// ============================================================================
// L-01: windows/keyring.ts targetName Base64 编码防换行错位 & 空凭据安全处理
// ============================================================================
test('L-01: keyring 对含换行 targetName 做 Base64 编码，且空凭据安全返回空串不抛异常', async () => {
  // 1. C# 源码包含空指针/零长度守卫，防 Marshal.Copy 抛出 ArgumentNullException
  assert.match(CSHARP_CREDMAN_SOURCE, /c\.CredentialBlob\s*!=\s*IntPtr\.Zero\s*&&\s*c\.CredentialBlobSize\s*>\s*0/);

  // 2. 含换行与特殊字符的 service/account 严格 Base64 编码，无原始换行泄漏
  const trickyService = 'gemini\nline2';
  const trickyAccount = "anti\r\ngravity|'quoted";
  const expectedB64 = encodeCredManTargetB64(trickyService, trickyAccount);
  assert.equal(/[\r\n]/.test(expectedB64), false);
  assert.equal(Buffer.from(expectedB64, 'base64').toString('utf8'), `${trickyService}:${trickyAccount}`);

  const seen = [];
  const adapter = new WindowsCredentialAdapter({
    invokeFn: async (action, argsB64) => {
      seen.push({ action, argsB64 });
      for (const a of argsB64) {
        assert.match(a, /^[A-Za-z0-9+/=]*$/);
      }
      if (action === 'read') return 'OK\n|dXNlcg=='; // 存在但 CredentialBlobSize == 0 的空凭据
      return 'OK';
    },
  });

  await adapter.writePassword(trickyService, trickyAccount, 'secret-val');
  const emptyVal = await adapter.readPassword(trickyService, trickyAccount);
  assert.equal(emptyVal, '');
  await adapter.deletePasswordWithStatus(trickyService, trickyAccount);

  assert.equal(seen.length, 3);
  assert.equal(seen[0].argsB64[0], expectedB64);
  assert.equal(seen[1].argsB64[0], expectedB64);
  assert.equal(seen[2].argsB64[0], expectedB64);

  // 3. parseCredManReadOutput 边界验证
  assert.equal(parseCredManReadOutput('NOT_FOUND'), null);
  assert.equal(parseCredManReadOutput('OK\n|'), '');
  assert.equal(parseCredManReadOutput('OK\n|dXNlcg=='), '');
  assert.equal(parseCredManReadOutput(`OK\n${Buffer.from('hello-中文', 'utf8').toString('base64')}|dXNlcg==`), 'hello-中文');
  assert.throws(
    () => parseCredManReadOutput('ERR:5'),
    (err) => err instanceof Win32HelperError && err.code === 'CRED_READ_FAILED',
  );
});
