// AntigravityBox — P0-3 原生 agy CLI 零依赖状态栏与快照/安装器单元测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_STATUSLINE_STALE_MS,
  STATUSLINE_SNAPSHOT_ENV_VAR,
  STATUSLINE_SNAPSHOT_VERSION,
  containsSensitiveStatuslineData,
  isStatuslineSnapshotStale,
  readStatuslineSnapshot,
  resolveStatuslineSnapshotPath,
  sanitizeStatuslineSnapshot,
  writeStatuslineSnapshot,
} from '../dist/core/statusline-snapshot.js';
import {
  STATUSLINE_THEMES,
  parseCliStatuslineArgs,
  parseGitHeadContent,
  parseStdinContextJson,
  renderCliStatusline,
  resolveGitBranchFromFs,
  runCliStatusline,
  stripAnsi,
} from '../dist/core/cli-statusline.js';
import {
  STATUSLINE_MANAGED_BY,
  buildCliStatuslineCommand,
  getStatuslineStatus,
  installCliStatusline,
  isManagedStatuslineEntry,
  previewCliStatusline,
  rollbackCliStatuslineBackup,
  uninstallCliStatusline,
} from '../dist/core/agy-statusline-installer.js';

const ROOT_DIR = resolve(fileURLToPath(import.meta.url), '..', '..');
const CLI_DIST_PATH = join(ROOT_DIR, 'dist', 'core', 'cli-statusline.js');

const mkTempDir = (prefix = 'agbox-p0-3-statusline-') => mkdtempSync(join(tmpdir(), prefix));

// eslint-disable-next-line no-control-regex
const HAS_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/;

function createDirLinkOrJunction(linkPath, targetPath) {
  if (process.platform === 'win32') {
    const res = spawnSync('cmd.exe', ['/c', 'mklink', '/J', linkPath, targetPath], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`mklink /J failed: ${res.stderr || res.stdout}`);
    }
  } else {
    symlinkSync(targetPath, linkPath, 'dir');
  }
}

function removeDirLinkSafe(linkPath) {
  if (!existsSync(linkPath)) return;
  if (process.platform === 'win32') {
    spawnSync('cmd.exe', ['/c', 'rmdir', linkPath], { encoding: 'utf8' });
  } else {
    rmSync(linkPath, { force: true });
  }
}

/* ==================== 1. 快照原子读写、路径解析、过期判定与隐私断言 ==================== */

test('statusline-snapshot: 原子写入、只读加载、环境变量覆盖与过期判定', async () => {
  const dir = mkTempDir();
  try {
    const nowMs = 1_760_000_000_000;
    const snapPath = resolveStatuslineSnapshotPath({
      env: { [STATUSLINE_SNAPSHOT_ENV_VAR]: join(dir, 'custom-snap.json') },
    });
    assert.equal(snapPath, resolve(join(dir, 'custom-snap.json')));

    const missing = await readStatuslineSnapshot({ snapshotPath: snapPath, nowMs });
    assert.equal(missing.status, 'missing');
    assert.equal(missing.snapshot, null);
    assert.equal(missing.stale, false);

    const written = await writeStatuslineSnapshot(
      {
        updatedAtMs: nowMs,
        quota5hPct: 83.46,
        quota7dPct: 61.2,
        resetAtMs: nowMs + 90 * 60 * 1000,
        contextPct: 44.8,
        cacheTtlSec: 235,
        todayCostUsd: 1.725,
        modelShort: 'claude-sonnet-4.5',
        activeWarnings: ['cache_expiring'],
      },
      { snapshotPath: snapPath },
    );

    assert.equal(written.snapshot.version, STATUSLINE_SNAPSHOT_VERSION);
    assert.equal(written.snapshot.quota5hPct, 83.5);

    const fresh = await readStatuslineSnapshot({
      snapshotPath: snapPath,
      nowMs: nowMs + 30_000,
    });
    assert.equal(fresh.status, 'fresh');
    assert.equal(fresh.stale, false);
    assert.equal(fresh.ageMs, 30_000);
    assert.equal(fresh.snapshot?.quota7dPct, 61.2);
    assert.equal(fresh.snapshot?.todayCostUsd, 1.725);

    const stale = await readStatuslineSnapshot({
      snapshotPath: snapPath,
      nowMs: nowMs + DEFAULT_STATUSLINE_STALE_MS + 5_000,
    });
    assert.equal(stale.status, 'stale');
    assert.equal(stale.stale, true);
    assert.equal(stale.snapshot?.quota5hPct, 83.5);
    assert.equal(
      isStatuslineSnapshotStale(written.snapshot, {
        nowMs: nowMs + 61_000,
        staleThresholdMs: 60_000,
      }),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('statusline-snapshot: 强隐私断言——严禁落盘账号邮箱、OAuth 凭据、API Key 或敏感本机路径', async () => {
  const dir = mkTempDir();
  try {
    const snapPath = join(dir, 'privacy-snap.json');
    const maliciousInput = {
      updatedAtMs: Date.now(),
      quota5hPct: 75,
      quota7dPct: 50,
      // 模拟调用方误传额外敏感字段
      email: 'alice.secret@example.com',
      accountEmail: 'bob@corp.internal',
      access_token: 'ya29.a0AfH6SMC1234567890abcdef1234567890',
      refresh_token: '1//0g1234567890abcdef1234567890abcdef',
      apiKey: 'sk-ant-api03-1234567890abcdef1234567890',
      homePath: 'C:\\Users\\alice\\Documents\\secrets',
      // 模拟字符串字段中夹带敏感内容与 ANSI 逃逸序列
      modelShort: '\x1b[31mclaude-sonnet-4.5 alice@example.com sk-ant-1234567890abcdef C:\\Users\\alice\\proj\x1b[0m',
      activeWarnings: [
        'quota_low for dev@corp.com',
        'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghij12345678',
        'api_key=supersecretvalue12345',
        'path /Users/alice/.gemini/oauth_creds.json',
        '\\\\corp-server\\share\\vault\\key.pem',
        'AIzaSyD1234567890abcdef1234567890abcd',
      ],
    };

    const { snapshot } = await writeStatuslineSnapshot(maliciousInput, { snapshotPath: snapPath });
    const rawOnDisk = readFileSync(snapPath, 'utf8');
    const parsedOnDisk = JSON.parse(rawOnDisk);

    // 仅允许白名单键存在
    const allowedKeys = new Set([
      'version',
      'updatedAtMs',
      'quota5hPct',
      'quota7dPct',
      'resetAtMs',
      'contextPct',
      'cacheTtlSec',
      'todayCostUsd',
      'modelShort',
      'activeWarnings',
    ]);
    for (const k of Object.keys(parsedOnDisk)) {
      assert.ok(allowedKeys.has(k), `快照不得包含非白名单字段: ${k}`);
    }

    assert.equal(containsSensitiveStatuslineData(rawOnDisk), false);
    assert.ok(!rawOnDisk.includes('alice.secret@example.com'));
    assert.ok(!rawOnDisk.includes('alice@example.com'));
    assert.ok(!rawOnDisk.includes('dev@corp.com'));
    assert.ok(!rawOnDisk.includes('ya29.'));
    assert.ok(!rawOnDisk.includes('1//0g'));
    assert.ok(!rawOnDisk.includes('sk-ant-'));
    assert.ok(!rawOnDisk.includes('eyJhbGci'));
    assert.ok(!rawOnDisk.includes('AIzaSyD'));
    assert.ok(!rawOnDisk.includes('supersecretvalue'));
    assert.ok(!rawOnDisk.includes('C:\\\\Users\\\\alice'));
    assert.ok(!rawOnDisk.includes('/Users/alice'));
    assert.ok(!rawOnDisk.includes('corp-server'));
    assert.ok(!HAS_ANSI_RE.test(rawOnDisk));
    assert.equal(snapshot.modelShort, 'claude-sonnet-4.5');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('statusline-snapshot: 畸形 JSON、错误版本与超大文件安全返回 invalid', async () => {
  const dir = mkTempDir();
  try {
    const malformedPath = join(dir, 'malformed.json');
    writeFileSync(malformedPath, '{broken json', 'utf8');
    const r1 = await readStatuslineSnapshot({ snapshotPath: malformedPath });
    assert.equal(r1.status, 'invalid');
    assert.equal(r1.reason, 'malformed_json');

    const badVerPath = join(dir, 'bad-ver.json');
    writeFileSync(badVerPath, JSON.stringify({ version: 99, updatedAtMs: Date.now() }), 'utf8');
    const r2 = await readStatuslineSnapshot({ snapshotPath: badVerPath });
    assert.equal(r2.status, 'invalid');
    assert.equal(r2.reason, 'unsupported_version');

    const hugePath = join(dir, 'huge.json');
    writeFileSync(hugePath, 'a'.repeat(40 * 1024), 'utf8');
    const r3 = await readStatuslineSnapshot({ snapshotPath: hugePath });
    assert.equal(r3.status, 'invalid');
    assert.equal(r3.reason, 'too_large');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ==================== 2. 4 套主题渲染、NO_COLOR 与降级 ==================== */

test('cli-statusline: 4 套主题（minimal/compact/powerline/plain）与 NO_COLOR 渲染正确且严格单行', () => {
  const nowMs = new Date(2026, 11, 27, 13, 0, 0).getTime();
  const resetAtMs = new Date(2026, 11, 27, 14, 40, 0).getTime();
  const snapshot = sanitizeStatuslineSnapshot(
    {
      updatedAtMs: nowMs - 30_000,
      quota5hPct: 82,
      quota7dPct: 64,
      resetAtMs,
      contextPct: 41,
      cacheTtlSec: 210, // 经过 30s 后有效 TTL 为 180s -> 3m
      todayCostUsd: 1.24,
      modelShort: 'claude-sonnet-4.5',
      activeWarnings: ['cache_low'],
    },
    nowMs,
  );

  const outputs = {};
  for (const theme of STATUSLINE_THEMES) {
    const out = renderCliStatusline({
      snapshot,
      snapshotStatus: 'fresh',
      stale: false,
      gitBranch: 'feat/statusline',
      theme,
      env: {},
      nowMs,
    });
    outputs[theme] = out;
    assert.ok(!out.includes('\n') && !out.includes('\r'), `${theme} 必须输出单行`);

    const plain = stripAnsi(out);
    assert.ok(plain.includes('82%'), `${theme} 应包含 5h 配额`);
    assert.ok(plain.includes('14:40'), `${theme} 应包含本地重置时刻`);
    assert.ok(plain.includes('64%'), `${theme} 应包含 7d 配额`);
    assert.ok(plain.includes('41%'), `${theme} 应包含上下文占比`);
    assert.ok(plain.includes('3m'), `${theme} 应反映扣减耗时后的剩余缓存 TTL`);
    assert.ok(plain.includes('$1.24'), `${theme} 应包含今日费用`);
    assert.ok(plain.includes('sonnet-4.5'), `${theme} 应包含简短模型名`);
    assert.ok(plain.includes('feat/statusline'), `${theme} 应包含当前分支`);
    assert.ok(plain.includes('!cache_low'), `${theme} 应包含告警标记`);

    if (theme === 'plain') {
      assert.equal(HAS_ANSI_RE.test(out), false, 'plain 主题严禁包含 ANSI 逃逸码');
    } else {
      assert.equal(HAS_ANSI_RE.test(out), true, `${theme} 主题应包含 ANSI 色彩`);
    }

    // NO_COLOR 环境变量强制无色
    const noColorOut = renderCliStatusline({
      snapshot,
      snapshotStatus: 'fresh',
      gitBranch: 'feat/statusline',
      theme,
      env: { NO_COLOR: '1' },
      nowMs,
    });
    assert.equal(HAS_ANSI_RE.test(noColorOut), false, `NO_COLOR=1 时 ${theme} 不得包含 ANSI 逃逸码`);
  }

  // 确认各主题视觉样式有所区分
  assert.notEqual(outputs.minimal, outputs.compact);
  assert.notEqual(outputs.minimal, outputs.powerline);
  assert.notEqual(outputs.compact, outputs.powerline);
});

test('cli-statusline: 快照缺失与快照陈旧过期（stale）优雅降级', () => {
  const nowMs = 1_760_000_000_000;

  const missingLine = renderCliStatusline({
    snapshot: null,
    snapshotStatus: 'missing',
    stdin: parseStdinContextJson(
      JSON.stringify({
        model: { display_name: 'gemini-2.5-pro' },
        context_window: { used_percentage: 27 },
      }),
    ),
    gitBranch: 'main',
    theme: 'plain',
    env: {},
    nowMs,
  });
  assert.ok(missingLine.includes('quota:--'));
  assert.ok(missingLine.includes('ctx:27%'));
  assert.ok(missingLine.includes('gem-2.5-pro'));
  assert.ok(missingLine.includes('git:main'));

  const staleSnap = sanitizeStatuslineSnapshot(
    {
      updatedAtMs: nowMs - 18 * 60 * 1000,
      quota5hPct: 45,
      quota7dPct: 70,
    },
    nowMs,
  );
  const staleLine = renderCliStatusline({
    snapshot: staleSnap,
    snapshotStatus: 'stale',
    stale: true,
    ageMs: 18 * 60 * 1000,
    theme: 'plain',
    env: {},
    nowMs,
  });
  assert.ok(staleLine.includes('5h:45%'));
  assert.ok(staleLine.includes('stale:18m'));
});

test('cli-statusline: 空 stdin 与畸形 JSON 宽容解析优雅降级', () => {
  const empty = parseStdinContextJson('');
  assert.equal(empty.cwd, null);
  assert.equal(empty.modelShort, null);
  assert.equal(empty.contextPct, null);

  const bad = parseStdinContextJson('{{{ not valid json \n');
  assert.equal(bad.cwd, null);
  assert.equal(bad.contextPct, null);

  const arr = parseStdinContextJson('[1, 2, 3]');
  assert.equal(arr.modelShort, null);

  const valid = parseStdinContextJson(
    JSON.stringify({
      workspace: { current_dir: 'D:\\work\\repo' },
      model: { id: 'claude-opus-4-6-20260101' },
      context_window: {
        context_window_size: 200_000,
        current_usage: { input_tokens: 50_000, cache_read_input_tokens: 30_000 },
      },
      cost: { total_cost_usd: 2.345 },
    }),
  );
  assert.equal(valid.cwd, 'D:\\work\\repo');
  assert.equal(valid.modelShort, 'opus-4-6');
  assert.equal(valid.contextPct, 40);
  assert.equal(valid.costUsd, 2.345);
});

/* ==================== 3. .git/HEAD 零子进程分支解析（普通仓 + worktree） ==================== */

test('cli-statusline: 纯文件解析 .git/HEAD（普通仓库子目录、detached HEAD 与 worktree .git 指针文件）', async () => {
  const dir = mkTempDir('agbox-p0-3-git-');
  try {
    // 1) 普通仓库 + 嵌套子目录向上查找
    const repoDir = join(dir, 'normal-repo');
    const nestedDir = join(repoDir, 'packages', 'sub', 'src');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/v040-p0-3-cli-statusline\n', 'utf8');
    assert.equal(await resolveGitBranchFromFs(nestedDir), 'feat/v040-p0-3-cli-statusline');

    // 2) detached HEAD
    assert.equal(parseGitHeadContent('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n'), '@a1b2c3d');
    assert.equal(parseGitHeadContent('ref: refs/tags/v0.4.0\n'), 'tag:v0.4.0');

    // 3) git worktree .git 指针文件（绝对路径 + 相对路径）
    const wtGitDir = join(repoDir, '.git', 'worktrees', 'wt-demo');
    mkdirSync(wtGitDir, { recursive: true });
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/fix/worktree-branch\n', 'utf8');

    const wtAbs = join(dir, 'wt-abs');
    mkdirSync(join(wtAbs, 'src'), { recursive: true });
    writeFileSync(join(wtAbs, '.git'), `gitdir: ${wtGitDir.replace(/\\/g, '/')}\n`, 'utf8');
    assert.equal(await resolveGitBranchFromFs(join(wtAbs, 'src')), 'fix/worktree-branch');

    const wtRel = join(dir, 'wt-rel');
    mkdirSync(wtRel, { recursive: true });
    writeFileSync(join(wtRel, '.git'), 'gitdir: ../normal-repo/.git/worktrees/wt-demo\n', 'utf8');
    assert.equal(await resolveGitBranchFromFs(wtRel), 'fix/worktree-branch');

    // 4) 非 git 目录返回 null
    const nonGit = join(dir, 'not-a-repo');
    mkdirSync(nonGit, { recursive: true });
    assert.equal(await resolveGitBranchFromFs(nonGit, { maxDepth: 2 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli-statusline: 静态边界断言——严禁导入子进程或网络模块，且 CLI 冷启直接运行通过', async () => {
  const compiledCli = readFileSync(CLI_DIST_PATH, 'utf8');
  assert.ok(!compiledCli.includes('child_process'), 'cli-statusline.js 严禁导入 child_process');
  assert.ok(!compiledCli.includes('node:http'), 'cli-statusline.js 严禁导入 node:http');
  assert.ok(!compiledCli.includes('node:https'), 'cli-statusline.js 严禁导入 node:https');
  assert.ok(!compiledCli.includes('node:net'), 'cli-statusline.js 严禁导入 node:net');
  assert.ok(!/\bfetch\s*\(/.test(compiledCli), 'cli-statusline.js 严禁调用 fetch');

  const dir = mkTempDir('agbox-p0-3-exec-');
  try {
    const repoDir = join(dir, 'repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/release/0.4.0\n', 'utf8');

    const snapPath = join(dir, 'statusline-snapshot.json');
    await writeStatuslineSnapshot(
      {
        updatedAtMs: Date.now(),
        quota5hPct: 91,
        quota7dPct: 77,
        resetAtMs: Date.now() + 3600_000,
        contextPct: 22,
        cacheTtlSec: 260,
        todayCostUsd: 0.56,
        modelShort: 'gemini-2.5-pro',
      },
      { snapshotPath: snapPath },
    );

    // 1) 通过内存流调用 runCliStatusline（测试畸形 stdin 降级 + 完整渲染）
    const stdinStream = new PassThrough();
    stdinStream.end('{malformed');
    let memOut = '';
    const stdoutStream = new PassThrough();
    stdoutStream.on('data', (chunk) => {
      memOut += chunk.toString('utf8');
    });
    const rendered = await runCliStatusline({
      argv: ['--theme=compact', `--snapshot=${snapPath}`, `--cwd=${repoDir}`],
      env: { NO_COLOR: '1' },
      stdin: stdinStream,
      stdout: stdoutStream,
    });
    assert.equal(memOut, `${rendered}\n`);
    assert.ok(rendered.includes('5h:91%'));
    assert.ok(rendered.includes('(release/0.4.0)'));
    assert.equal(HAS_ANSI_RE.test(rendered), false);

    // 2) 直接以 node 独立进程执行编译产物，验证冷启退出码 0、单行输出与毫秒级性能
    const t0 = performance.now();
    const res = spawnSync(
      process.execPath,
      [CLI_DIST_PATH, '--theme=powerline', `--snapshot=${snapPath}`],
      {
        input: JSON.stringify({ cwd: repoDir, context_window: { used_percentage: 55 } }),
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '' },
        timeout: 5000,
      },
    );
    const elapsedMs = performance.now() - t0;
    assert.equal(res.status, 0, `CLI 退出码应为 0，stderr: ${res.stderr}`);
    const lines = res.stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines.length, 1, 'CLI 输出必须为严格单行');
    const plain = stripAnsi(lines[0]);
    assert.ok(plain.includes('5h 91%'));
    assert.ok(plain.includes('ctx 55%')); // stdin 实时值优先覆盖快照 ctx
    assert.ok(plain.includes('release/0.4.0'));
    assert.ok(!plain.includes(repoDir), '状态栏输出绝不能泄露完整本机 cwd 路径');
    assert.ok(elapsedMs < 3000, `CLI 冷启耗时异常偏高: ${elapsedMs.toFixed(1)}ms`);

    // 3) CLI 参数解析器检查
    const parsedArgs = parseCliStatuslineArgs([
      '--theme',
      'minimal',
      '--snapshot',
      snapPath,
      '--stale-ms=120000',
      '--no-color',
    ]);
    assert.equal(parsedArgs.theme, 'minimal');
    assert.equal(parsedArgs.snapshotPath, snapPath);
    assert.equal(parsedArgs.staleThresholdMs, 120000);
    assert.equal(parsedArgs.noColor, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ==================== 4. settings.json 稀疏安全安装、未知字段保留、防误删自定义与回滚 ==================== */

test('agy-statusline-installer: 稀疏安装保留未知字段与格式、更新主题、卸载与备份回滚', async () => {
  const dir = mkTempDir('agbox-p0-3-install-');
  try {
    const geminiDir = join(dir, 'gemini');
    const stateDir = join(dir, 'state');
    const settingsDir = join(geminiDir, 'antigravity-cli');
    const settingsPath = join(settingsDir, 'settings.json');
    mkdirSync(settingsDir, { recursive: true });

    // 预置包含多个未知字段、4 空格缩进与 CRLF 换行的用户 settings.json
    const originalObj = {
      theme: 'dark',
      telemetry: false,
      nestedUserConfig: { keepMe: true, list: [1, 2, 3] },
      mcpServers: { otherServer: { url: 'http://127.0.0.1:9999/mcp' } },
    };
    const originalRaw = JSON.stringify(originalObj, null, 4).replace(/\n/g, '\r\n') + '\r\n';
    writeFileSync(settingsPath, originalRaw, 'utf8');

    const inst1 = await installCliStatusline({
      geminiDir,
      stateDir,
      theme: 'minimal',
      cliScriptPath: CLI_DIST_PATH,
    });
    assert.equal(inst1.installed, true);
    assert.equal(inst1.updated, false);
    assert.equal(inst1.status, 'installed');
    assert.ok(inst1.snapshotId);
    assert.ok(inst1.backupPath && existsSync(inst1.backupPath));

    const afterInstallRaw = readFileSync(settingsPath, 'utf8');
    assert.ok(afterInstallRaw.includes('\r\n'), '应保留原 CRLF 换行');
    assert.ok(afterInstallRaw.includes('\r\n    "theme": "dark"'), '应保留原 4 空格缩进');
    const afterInstall = JSON.parse(afterInstallRaw);
    assert.deepEqual(afterInstall.nestedUserConfig, originalObj.nestedUserConfig);
    assert.deepEqual(afterInstall.mcpServers, originalObj.mcpServers);
    assert.equal(afterInstall.telemetry, false);
    assert.equal(afterInstall.statusLine.managedBy, STATUSLINE_MANAGED_BY);
    assert.equal(afterInstall.statusLine.type, 'command');
    assert.equal(afterInstall.statusLine.theme, 'minimal');
    assert.equal(isManagedStatuslineEntry(afterInstall.statusLine), true);

    // 再次安装切换主题为 powerline
    const inst2 = await installCliStatusline({
      geminiDir,
      stateDir,
      theme: 'powerline',
      cliScriptPath: CLI_DIST_PATH,
    });
    assert.equal(inst2.installed, true);
    assert.equal(inst2.updated, true);
    assert.equal(inst2.status, 'updated');

    const st = await getStatuslineStatus({
      geminiDir,
      stateDir,
      cliScriptPath: CLI_DIST_PATH,
    });
    assert.equal(st.installed, true);
    assert.equal(st.managedByAntigravityBox, true);
    assert.equal(st.hasCustomStatusline, false);
    assert.equal(st.theme, 'powerline');
    assert.equal(st.cliScriptExists, true);
    assert.equal(st.backupCount, 2);

    // 一键卸载：仅移除 statusLine，完整保留未知字段
    const uninst = await uninstallCliStatusline({ geminiDir, stateDir });
    assert.equal(uninst.uninstalled, true);
    assert.equal(uninst.status, 'uninstalled');
    const afterUninst = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal('statusLine' in afterUninst, false);
    assert.deepEqual(afterUninst.nestedUserConfig, originalObj.nestedUserConfig);
    assert.deepEqual(afterUninst.mcpServers, originalObj.mcpServers);

    // 通过最早一次安装备份回滚，恢复与原文件字节完全一致
    const rb = await rollbackCliStatuslineBackup({
      geminiDir,
      stateDir,
      snapshotId: inst1.snapshotId,
    });
    assert.equal(rb.restored, true);
    assert.equal(readFileSync(settingsPath, 'utf8'), originalRaw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy-statusline-installer: 严禁误删或静默覆盖用户自定义 statusLine，覆盖后可完整回滚', async () => {
  const dir = mkTempDir('agbox-p0-3-custom-');
  try {
    const geminiDir = join(dir, 'gemini');
    const stateDir = join(dir, 'state');
    const settingsDir = join(geminiDir, 'antigravity-cli');
    const settingsPath = join(settingsDir, 'settings.json');
    mkdirSync(settingsDir, { recursive: true });

    const customSettings = {
      editor: 'vim',
      statusLine: {
        type: 'command',
        command: 'pwsh -NoProfile -File my-custom-status.ps1',
      },
    };
    const customRaw = JSON.stringify(customSettings, null, 2) + '\n';
    writeFileSync(settingsPath, customRaw, 'utf8');

    // 状态探测应明确标识 hasCustomStatusline=true 且非托管
    const statusBefore = await getStatuslineStatus({ geminiDir, stateDir });
    assert.equal(statusBefore.installed, false);
    assert.equal(statusBefore.managedByAntigravityBox, false);
    assert.equal(statusBefore.hasCustomStatusline, true);

    // 默认安装拒绝静默覆盖自定义 statusLine
    const conflict = await installCliStatusline({
      geminiDir,
      stateDir,
      theme: 'minimal',
      cliScriptPath: CLI_DIST_PATH,
    });
    assert.equal(conflict.installed, false);
    assert.equal(conflict.status, 'conflict_custom_exists');
    assert.equal(readFileSync(settingsPath, 'utf8'), customRaw);

    // 卸载绝不误删用户自定义 statusLine
    const uninst = await uninstallCliStatusline({ geminiDir, stateDir });
    assert.equal(uninst.uninstalled, false);
    assert.equal(uninst.status, 'skipped_custom_statusline');
    assert.equal(readFileSync(settingsPath, 'utf8'), customRaw);

    // 显式允许 overwriteCustom 时先备份再安装，随后可完整回滚恢复用户自定义配置
    const forced = await installCliStatusline({
      geminiDir,
      stateDir,
      theme: 'compact',
      overwriteCustom: true,
      cliScriptPath: CLI_DIST_PATH,
    });
    assert.equal(forced.installed, true);
    assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).statusLine.managedBy, STATUSLINE_MANAGED_BY);

    const restored = await rollbackCliStatuslineBackup({ geminiDir, stateDir });
    assert.equal(restored.restored, true);
    assert.equal(readFileSync(settingsPath, 'utf8'), customRaw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy-statusline-installer: 从零创建 settings.json 后的回滚会清理新建文件，且 previewCliStatusline 正常渲染 4 主题', async () => {
  const dir = mkTempDir('agbox-p0-3-fresh-');
  try {
    const geminiDir = join(dir, 'gemini');
    const stateDir = join(dir, 'state');
    const settingsPath = join(geminiDir, 'antigravity-cli', 'settings.json');

    const inst = await installCliStatusline({
      geminiDir,
      stateDir,
      theme: 'plain',
      cliScriptPath: CLI_DIST_PATH,
    });
    assert.equal(inst.installed, true);
    assert.equal(inst.existedBefore, false);
    assert.equal(existsSync(settingsPath), true);

    const rb = await rollbackCliStatuslineBackup({ geminiDir, stateDir });
    assert.equal(rb.restored, true);
    assert.equal(rb.removedCreatedFile, true);
    assert.equal(existsSync(settingsPath), false);

    // 预览辅助函数（无快照时自动降级为脱敏示例）
    const preview = await previewCliStatusline({
      stateDir,
      theme: 'powerline',
      gitBranch: 'main',
    });
    assert.equal(preview.usingSampleData, true);
    assert.equal(preview.theme, 'powerline');
    assert.equal(HAS_ANSI_RE.test(preview.ansi), true);
    assert.equal(HAS_ANSI_RE.test(preview.plain), false);
    for (const t of STATUSLINE_THEMES) {
      assert.ok(preview.themes[t].plain.length > 0);
    }

    // 命令构造安全校验：拒绝含引号或换行符的恶意路径
    assert.throws(
      () => buildCliStatuslineCommand({ cliScriptPath: 'C:\\evil"\n\\cli-statusline.js' }),
      /非法引号或控制字符/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ==================== 5. 重解析点 / NTFS Junction / 符号链接目录安全拦截 ==================== */

test('agy-statusline-installer: 拦截重解析点 / 符号链接父目录与 checkFileOwner 重解析点报告', async () => {
  const dir = mkTempDir('agbox-p0-3-reparse-');
  const junctionDir = join(dir, 'gemini', 'antigravity-cli');
  try {
    const geminiDir = join(dir, 'gemini');
    const outsideDir = join(dir, 'outside-target');
    const stateDir = join(dir, 'state');
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // 1) 真实目录联结（Windows NTFS Junction）/ 符号链接（POSIX）拦截
    createDirLinkOrJunction(junctionDir, outsideDir);

    await assert.rejects(
      () =>
        installCliStatusline({
          geminiDir,
          stateDir,
          theme: 'minimal',
          cliScriptPath: CLI_DIST_PATH,
        }),
      /符号链接|重解析点/,
    );
    assert.equal(
      existsSync(join(outsideDir, 'settings.json')),
      false,
      '绝不能穿透重解析点/符号链接写入外部目录',
    );

    // 即使外部目录已有 settings.json，卸载也必须拒绝穿透
    writeFileSync(
      join(outsideDir, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'node cli-statusline.js', managedBy: STATUSLINE_MANAGED_BY } }),
      'utf8',
    );
    await assert.rejects(
      () => uninstallCliStatusline({ geminiDir, stateDir }),
      /符号链接|重解析点/,
    );

    // 2) 注入 checkFileOwner 返回 isReparsePoint=true 时也必须拒绝写入
    const cleanGemini = join(dir, 'clean-gemini');
    mkdirSync(join(cleanGemini, 'antigravity-cli'), { recursive: true });
    await assert.rejects(
      () =>
        installCliStatusline({
          geminiDir: cleanGemini,
          stateDir,
          theme: 'minimal',
          cliScriptPath: CLI_DIST_PATH,
          checkFileOwner: async () => ({
            ownedByCurrentUser: true,
            isReparsePoint: true,
            reason: 'synthetic reparse point',
          }),
        }),
      /重解析点/,
    );
    assert.equal(existsSync(join(cleanGemini, 'antigravity-cli', 'settings.json')), false);
  } finally {
    removeDirLinkSafe(junctionDir);
    rmSync(dir, { recursive: true, force: true });
  }
});
