// v1.3.2+ 同步与 Windows 2.40.0 核心特性单元测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatReleaseNoteLines } from '../dist/core/release-update-checker.js';
import { buildQuotaCycleOptions, evaluateQuotaPoolEquivalence } from '../dist/core/quota-equivalence.js';
import { parseCustomTimeRange } from '../dist/core/usage-speed.js';
import { AccountsManager } from '../dist/core/accounts.js';
import { redactProxyUrl, normalizeManualProxyUrl } from '../dist/core/proxy.js';

test('formatReleaseNoteLines 正确提取中英文区块并剥离 SHA-256 与样板段落', () => {
  const md = [
    '<!-- app-update-zh',
    '- 新增 **官方额度等效估算** 弹窗',
    '- 优化 Windows PEB 后代进程探测',
    '-->',
    '<!-- app-update-en',
    '- Added official quota equivalence estimator',
    '- Improved Windows PEB descendant probing',
    '-->',
    '## SHA-256 Checksums',
    'deadbeef'.repeat(8) + '  AntigravityBox-Setup.exe',
  ].join('\n');

  const zh = formatReleaseNoteLines(md, '有可用更新', 'zh-Hans');
  assert.equal(zh.length, 2);
  assert.equal(zh[0].text, '新增 官方额度等效估算 弹窗');
  assert.equal(zh[1].text, '优化 Windows PEB 后代进程探测');

  const en = formatReleaseNoteLines(md, 'Update available', 'en');
  assert.equal(en.length, 2);
  assert.equal(en[0].text, 'Added official quota equivalence estimator');
});

test('配额等效估算（quota-equivalence）支持 camelCase/snake_case 契约与池匹配', () => {
  const nowMs = Date.now();
  const reset5h = new Date(nowMs + 3 * 3600_000).toISOString();
  const resetWeekly = new Date(nowMs + 4 * 86400_000).toISOString();

  const contract = {
    quotaGroups: [
      {
        key: 'gemini',
        displayName: 'Gemini',
        isStandalone: false,
        windows: [
          { period: '5h', remaining: 50, known: true, stale: false, resetTime: reset5h, resetCountdown: '3h' },
          { period: 'weekly', remaining: 75, known: true, stale: false, resetTime: resetWeekly, resetCountdown: '4d' },
        ],
      },
      {
        key: 'claude',
        displayName: 'Claude/GPT',
        isStandalone: false,
        windows: [
          { period: '5h', remaining: 90, known: true, stale: false, resetTime: reset5h, resetCountdown: '3h' },
        ],
      },
    ],
  };

  const options = buildQuotaCycleOptions(contract, 'acc-1', 'zh-Hans', nowMs, { separateFamilies: true });
  assert.ok(options.length >= 2);
  const gem5h = options.find(o => o.familyKey === 'gemini' && o.window === '5h');
  assert.ok(gem5h && gem5h.isAvailable);

  const models = [
    { model: 'gemini-4-neon', totalTokens: 100_000, promptTokens: 40_000, cachedTokens: 60_000, estimatedUsd: 1.5, priced: true },
    { model: 'claude-opus-5-5', totalTokens: 50_000, promptTokens: 20_000, cachedTokens: 30_000, estimatedUsd: 2.0, priced: true },
  ];

  const est = evaluateQuotaPoolEquivalence(gem5h, models, false);
  assert.equal(est.status, 'ready');
  assert.equal(est.usedPct, 50);
  assert.equal(est.poolUsd, 1.5);
  assert.equal(est.impliedFullUsd, 3.0);
  assert.equal(est.impliedFullTokens, 200_000);
  assert.equal(est.cacheRatePct, 60);
  assert.equal(est.isRough, false);

  const claude5h = options.find(o => o.familyKey === 'claude' && o.window === '5h');
  assert.ok(claude5h);
  const estLow = evaluateQuotaPoolEquivalence(claude5h, models, false);
  assert.equal(estLow.status, 'ready');
  assert.equal(estLow.usedPct, 10);
  assert.equal(estLow.isRough, true);
});

test('parseCustomTimeRange 同时校验本地日期区段与精确配额周期时间戳', () => {
  const byDate = parseCustomTimeRange({ startDate: '2026-12-01', endDate: '2026-12-03' });
  assert.equal(byDate.dayCount, 3);
  assert.equal(byDate.isExactTimestamp, false);

  const byCycle = parseCustomTimeRange({
    startSec: 1_700_000_000,
    endExclusiveSec: 1_700_018_000,
    cycleWindow: '5h',
    cycleFamily: 'gemini',
  });
  assert.equal(byCycle.isExactTimestamp, true);
  assert.equal(byCycle.useHourly, true);
  assert.equal(byCycle.cycleWindow, '5h');
});

test('本地第三方账号扫描（dryRun/去重）与选择性备份导出', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-v132-accounts-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const stateDir = join(sandbox, 'state');
  const homeDir = join(sandbox, 'home');
  const thirdPartyDir = join(homeDir, '.antigravity_tools');
  await mkdir(stateDir, { recursive: true });
  await mkdir(thirdPartyDir, { recursive: true });

  const mgr = new AccountsManager(stateDir);
  const a1 = await mgr.upsertAccount({ email: 'alpha@example.com', refreshToken: 'r-alpha-123456', accessToken: 'a1', expiresIn: 3600 });
  await mgr.upsertAccount({ email: 'beta@example.com', refreshToken: 'r-beta-123456', accessToken: 'a2', expiresIn: 3600 });

  const scanFile = join(thirdPartyDir, 'accounts.json');
  await writeFile(scanFile, JSON.stringify({
    accounts: [
      { email: 'gamma@example.com', token: { refresh_token: 'r-gamma-123456', access_token: 'a3', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 } },
    ],
  }), 'utf8');

  const preview = await mgr.importAccountsFromLocalScan(homeDir, { dryRun: true, customPaths: [scanFile] });
  assert.equal(preview.found, true);
  assert.equal(preview.imported, 0);

  const imported = await mgr.importAccountsFromLocalScan(homeDir, { dryRun: false, customPaths: [scanFile] });
  assert.equal(imported.imported, 1);

  const backupPath = join(sandbox, 'selected-backup.json');
  await assert.rejects(() => mgr.exportAccountsBackup(backupPath, false, [a1.id]));
  const res = await mgr.exportAccountsBackup(backupPath, true, [a1.id]);
  assert.equal(res.count, 1);

  const exported = JSON.parse(await readFile(backupPath, 'utf8'));
  assert.equal(exported.accounts.length, 1);
  assert.equal(exported.accounts[0].email, 'alpha@example.com');
});

test('代理口令脱敏、双运行时契约与 Windows PEB 导出完整性', async () => {
  assert.equal(normalizeManualProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(redactProxyUrl('http://alice:supersecret@127.0.0.1:7890/'), 'http://alice:[REDACTED]@127.0.0.1:7890');

  const [engineCode, hudCode, pebMod] = await Promise.all([
    readFile(new URL('../dist/core/engine.js', import.meta.url), 'utf8'),
    readFile(new URL('../dist/core/hud-runtime.js', import.meta.url), 'utf8'),
    import('../dist/windows/peb-env.js'),
  ]);
  assert.match(engineCode, /__GRAVITYBOX_ENGINE_V1__/);
  assert.match(hudCode, /bootstrapGravityBoxHud/);
  assert.equal(typeof pebMod.inspectAntigravityPebs, 'function');
  assert.equal(typeof pebMod.checkWin32FileOwner, 'function');
  assert.equal(typeof pebMod.readWin32SafeFile, 'function');
});

test('ASAR 绕过封装（statAsarFile / existsAsarFileSync）能正确识别普通与伪 ASAR 字节文件', async (t) => {
  const { statAsarFile, existsAsarFileSync } = await import('../dist/core/asar.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-asar-stat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeAsar = join(dir, 'app.asar');
  await writeFile(fakeAsar, Buffer.from([4, 0, 0, 0, 8, 0, 0, 0]));
  assert.equal(existsAsarFileSync(fakeAsar), true);
  assert.equal(existsAsarFileSync(join(dir, 'missing.asar')), false);
  const st = await statAsarFile(fakeAsar);
  assert.equal(st.isFile(), true);
  assert.equal(st.size, 8);
});
