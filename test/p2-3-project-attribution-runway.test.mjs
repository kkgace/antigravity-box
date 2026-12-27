// AntigravityBox — P2-3: 按项目 / 工作区 / SSH 宿主的成本归因与周配额续航规划器单元测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  LOCAL_HOST_LABEL,
  UNASSIGNED_WORKSPACE_KEY,
  applyPrivacyMaskToAttributionReport,
  buildProjectAttributionReport,
  computeWeeklyRunway,
  formatProjectAttributionCsv,
  formatProjectAttributionMarkdown,
  normalizeWorkspaceKey,
  resolveGitMainRepoRootFromPath,
} from '../dist/core/project-attribution.js';
import { escapeCsvFormulaCell } from '../dist/core/csv.js';
import { projectProjectAttributionReport } from '../dist/core/ipc-projections.js';
import { UsageLedger } from '../dist/core/usage-ledger.js';
import {
  ALLOWED_RUNTIME_PREFERENCE_KEYS,
  sanitizeRuntimePreferencesPatch,
} from '../dist/electron/config-store.js';
import {
  checkProjectWeeklyAlertNotification,
  resetQuotaResetTrackerForTests,
} from '../dist/electron/notifications.js';

const TEST_PRICES = {
  'claude-sonnet-4-6': {
    model: 'claude-sonnet-4-6',
    input: 3.0,
    output: 15.0,
    cached: 0.3,
    cacheWrite: 3.75,
  },
  'gemini-3.8-flash': {
    model: 'gemini-3.8-flash',
    input: 0.5,
    output: 3.0,
    cached: 0.05,
    cacheWrite: 0.625,
  },
};

function makeEvent(overrides = {}) {
  const input = overrides.input_tokens ?? 100_000;
  const output = overrides.output_tokens ?? 20_000;
  const cached = overrides.cached_tokens ?? 400_000;
  const cacheWrite = overrides.cache_write_tokens ?? 0;
  return {
    event_key: overrides.event_key ?? `ev_${Math.random().toString(16).slice(2)}`,
    source_id: overrides.source_id ?? 'src-1',
    generation_index: overrides.generation_index ?? 0,
    model: overrides.model ?? 'claude-sonnet-4-6',
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    ...(cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
    total_tokens: overrides.total_tokens ?? (input + output + cached + cacheWrite),
    timestamp_seconds: overrides.timestamp_seconds ?? Math.floor(Date.now() / 1000) - 3600,
    ...overrides,
  };
}

test('P2-3 ledger schema migration: upgrades legacy usage-ledger-v2.sqlite idempotently without losing history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agbox-p2-3-ledger-'));
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  let ledger;
  try {
    // 构造无 workspace_key / host_label 列的旧版 v2 账本
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE events(
        event_key TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        account_id TEXT,
        model TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX events_time ON events(timestamp);
      PRAGMA user_version=2;
    `);
    const legacyEvent = makeEvent({
      event_key: 'legacy-ev-001',
      timestamp_seconds: 1_760_000_000,
      model: 'claude-sonnet-4-6',
      input_tokens: 50_000,
      output_tokens: 10_000,
      cached_tokens: 100_000,
      total_tokens: 160_000,
    });
    legacyDb.prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES (?,?,?,?,?)')
      .run(legacyEvent.event_key, legacyEvent.timestamp_seconds, 'acc-1', legacyEvent.model, JSON.stringify(legacyEvent));
    legacyDb.close();

    ledger = new UsageLedger(dir);
    // 1. 只读 load 在尚未迁移的旧库上必须无缝读取全部历史记录
    const beforeMigration = await ledger.load();
    assert.equal(beforeMigration.length, 1);
    assert.equal(beforeMigration[0].event_key, 'legacy-ev-001');

    // 2. 写入新事件触发幂等迁移，添加 workspace_key & host_label 列与索引且保留历史记录
    const newLocalEvent = makeEvent({
      event_key: 'new-local-ev-002',
      timestamp_seconds: 1_760_003_600,
      workspace_key: 'D:/work/alpha-app',
      host_label: LOCAL_HOST_LABEL,
    });
    const newSshEvent = makeEvent({
      event_key: 'new-ssh-ev-003',
      timestamp_seconds: 1_760_007_200,
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-box',
      environment_label: 'gpu-box',
      workspace_key: '/home/dev/beta-ml',
      host_label: 'gpu-box',
    });
    await ledger.save([newLocalEvent, newSshEvent]);
    // 再次 save 验证迁移完全幂等
    await ledger.save([newLocalEvent]);

    const afterMigration = await ledger.load();
    assert.equal(afterMigration.length, 3);
    const byKey = new Map(afterMigration.map((e) => [e.event_key, e]));
    assert.equal(byKey.get('legacy-ev-001')?.total_tokens, 160_000);
    assert.equal(byKey.get('new-local-ev-002')?.workspace_key, 'D:/work/alpha-app');
    assert.equal(byKey.get('new-local-ev-002')?.host_label, 'local');
    assert.equal(byKey.get('new-ssh-ev-003')?.workspace_key, '/home/dev/beta-ml');
    assert.equal(byKey.get('new-ssh-ev-003')?.host_label, 'gpu-box');

    // 校验 SQLite 物理表结构已包含新列与索引
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(verifyDb.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
    assert.ok(cols.has('workspace_key'), 'events table should have workspace_key column');
    assert.ok(cols.has('host_label'), 'events table should have host_label column');
    const idxs = new Set(verifyDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((i) => i.name));
    assert.ok(idxs.has('events_workspace_time'), 'events_workspace_time index should exist');
    assert.ok(idxs.has('events_host_time'), 'events_host_time index should exist');
    const colRow = verifyDb.prepare('SELECT workspace_key, host_label FROM events WHERE event_key=?').get('new-ssh-ev-003');
    assert.equal(colRow.workspace_key, '/home/dev/beta-ml');
    assert.equal(colRow.host_label, 'gpu-box');
    verifyDb.close();
  } finally {
    if (ledger) await ledger.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-3 Git worktree auto-merge: read-only .git gitdir resolution with zero child_process + unassigned fallback', () => {
  // 静态安全校验：core/project-attribution.ts 绝不引入 child_process
  const src = readFileSync(new URL('../core/project-attribution.ts', import.meta.url), 'utf8');
  assert.ok(!/child_process|execFile|execSync|spawnSync|\bspawn\s*\(/i.test(src), 'project-attribution must never spawn git subprocesses');

  const rootDir = mkdtempSync(join(tmpdir(), 'agbox-p2-3-wt-'));
  try {
    const mainRepo = join(rootDir, 'payments-core');
    const wtA = join(rootDir, 'wt-payments-refactor');
    const wtB = join(rootDir, 'wt-payments-hotfix');

    mkdirSync(join(mainRepo, '.git', 'worktrees', 'wt-payments-refactor'), { recursive: true });
    mkdirSync(join(mainRepo, '.git', 'worktrees', 'wt-payments-hotfix'), { recursive: true });
    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });

    // 绝对路径 gitdir 指向与相对路径 gitdir 指向均需正确回溯到主仓根目录
    const absGitdirA = join(mainRepo, '.git', 'worktrees', 'wt-payments-refactor');
    writeFileSync(join(wtA, '.git'), `gitdir: ${absGitdirA}\n`, 'utf8');
    writeFileSync(join(wtB, '.git'), `gitdir: ../payments-core/.git/worktrees/wt-payments-hotfix\n`, 'utf8');
    writeFileSync(join(mainRepo, '.git', 'worktrees', 'wt-payments-refactor', 'commondir'), '../..\n', 'utf8');
    writeFileSync(join(mainRepo, '.git', 'worktrees', 'wt-payments-hotfix', 'commondir'), '../..\n', 'utf8');

    const expectedMainNorm = normalizeWorkspaceKey(mainRepo);
    assert.equal(resolveGitMainRepoRootFromPath(mainRepo), expectedMainNorm);
    assert.equal(resolveGitMainRepoRootFromPath(wtA), expectedMainNorm);
    assert.equal(resolveGitMainRepoRootFromPath(wtB), expectedMainNorm);

    const nowSec = 1_765_000_000;
    const events = [
      makeEvent({ event_key: 'm1', timestamp_seconds: nowSec - 1000, workspace_key: mainRepo, host_label: 'local', input_tokens: 100_000, cached_tokens: 400_000, output_tokens: 20_000 }),
      makeEvent({ event_key: 'w1', timestamp_seconds: nowSec - 2000, workspace_key: wtA, host_label: 'local', input_tokens: 100_000, cached_tokens: 400_000, output_tokens: 20_000 }),
      makeEvent({ event_key: 'w2', timestamp_seconds: nowSec - 3000, workspace_key: wtB, host_label: 'local', input_tokens: 100_000, cached_tokens: 400_000, output_tokens: 20_000 }),
      // 缺少工作区元信息的历史 .db / CLI 会话
      makeEvent({ event_key: 'cli1', timestamp_seconds: nowSec - 4000, input_tokens: 50_000, cached_tokens: 0, output_tokens: 10_000 }),
      // SSH 远端宿主事件
      makeEvent({
        event_key: 'ssh1',
        timestamp_seconds: nowSec - 5000,
        environment_kind: 'ssh',
        environment_id: 'ssh:prod-ml-01',
        environment_label: 'prod-ml-01',
        workspace_key: '/srv/ml/trainer',
        host_label: 'prod-ml-01',
        input_tokens: 200_000,
        cached_tokens: 800_000,
        output_tokens: 40_000,
      }),
    ];

    const merged = buildProjectAttributionReport(events, {
      period: 'week',
      mergeWorktrees: true,
      prices: TEST_PRICES,
      nowSec,
    });
    assert.equal(merged.totals.turns, 5);
    assert.equal(merged.projects.length, 3); // payments-core (merged), /srv/ml/trainer, __unassigned__
    const payments = merged.projects.find((p) => p.project_key === expectedMainNorm);
    assert.ok(payments, 'merged main repo entry should exist');
    assert.equal(payments.worktree_count, 3);
    assert.equal(payments.turns, 3);
    assert.equal(payments.worktrees.length, 3);
    assert.equal(payments.cache_hit_rate_pct, 80); // 400k / (100k + 400k) = 80%

    const unassigned = merged.projects.find((p) => p.is_unassigned);
    assert.ok(unassigned, 'unassigned / CLI entry must be preserved');
    assert.equal(unassigned.project_key, UNASSIGNED_WORKSPACE_KEY);
    assert.equal(unassigned.turns, 1);

    assert.equal(merged.hosts.length, 2);
    const sshHost = merged.hosts.find((h) => h.host_label === 'prod-ml-01');
    assert.ok(sshHost);
    assert.equal(sshHost.environment_kind, 'ssh');
    assert.equal(sshHost.turns, 1);

    // 关闭 Git worktree 合并后，应拆分为 3 个独立工作区条目 + 1 个未归属 + 1 个 SSH 项目 = 5
    const unmerged = buildProjectAttributionReport(events, {
      period: 'week',
      mergeWorktrees: false,
      prices: TEST_PRICES,
      nowSec,
    });
    assert.equal(unmerged.projects.length, 5);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('P2-3 Weekly Runway Planner: critical early cap hit, safe margin, and insufficient_data degradation', () => {
  const nowSec = 1_765_000_000;
  const resetIn4DaysIso = new Date((nowSec + 4 * 86_400) * 1000).toISOString();

  // 1. 高速率场景：近 3 天每天烧 25%，当前仅剩 35%，距重置还有 96h -> 约 33.6h 触顶（早于重置 ~62.4h）-> critical
  const fastPoints = [
    { ts: nowSec - 3 * 86_400, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 90, weekly: 100 }] },
    { ts: nowSec - 2 * 86_400, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 70, weekly: 78 }] },
    { ts: nowSec - 1 * 86_400, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 50, weekly: 55 }] },
    { ts: nowSec - 300, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 40, weekly: 35 }] },
  ];
  const criticalRunway = computeWeeklyRunway({
    events: [makeEvent({ timestamp_seconds: nowSec - 3600, estimated_usd: 12 })],
    quotaHistoryPoints: fastPoints,
    accountEmail: 'dev@example.com',
    currentWeeklyRemainingPct: 35,
    weeklyResetTime: resetIn4DaysIso,
    nowSec,
  });
  assert.equal(criticalRunway.status, 'critical');
  assert.ok(criticalRunway.dailyBurnPct > 15);
  assert.ok(criticalRunway.hoursBeforeReset !== null && criticalRunway.hoursBeforeReset > 40);
  assert.ok(criticalRunway.projectedExhaustAt !== null && criticalRunway.projectedExhaustAt < nowSec + 4 * 86_400);
  assert.equal(criticalRunway.projectedRemainingAtResetPct, 0);

  // 2. 低速率场景：每天烧 5%，当前剩 75%，距重置还有 96h（4 天烧 20%，余量 55%）-> safe
  const slowPoints = [
    { ts: nowSec - 4 * 86_400, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 95, weekly: 95 }] },
    { ts: nowSec - 2 * 86_400, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 90, weekly: 85 }] },
    { ts: nowSec - 300, accounts: [{ id: 'a1', email: 'dev@example.com', fiveHour: 88, weekly: 75 }] },
  ];
  const safeRunway = computeWeeklyRunway({
    events: [makeEvent({ timestamp_seconds: nowSec - 3600, estimated_usd: 2 })],
    quotaHistoryPoints: slowPoints,
    accountEmail: 'dev@example.com',
    currentWeeklyRemainingPct: 75,
    weeklyResetTime: resetIn4DaysIso,
    nowSec,
  });
  assert.equal(safeRunway.status, 'safe');
  assert.equal(safeRunway.hoursBeforeReset, null);
  assert.ok(safeRunway.projectedRemainingAtResetPct !== null && safeRunway.projectedRemainingAtResetPct >= 50);

  // 3. 数据不足降级：无周配额余量与历史样本 -> insufficient_data
  const noDataRunway = computeWeeklyRunway({
    events: [],
    quotaHistoryPoints: [],
    currentWeeklyRemainingPct: null,
    weeklyResetTime: null,
    nowSec,
  });
  assert.equal(noDataRunway.status, 'insufficient_data');
  assert.equal(noDataRunway.projectedExhaustAt, null);
  assert.equal(noDataRunway.hoursBeforeReset, null);
});

test('P2-3 config whitelist & single-project weekly alert notification dedup + privacy masking', async () => {
  assert.ok(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('projectWeeklyShareAlertPct'));
  assert.ok(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('projectWeeklyUsdAlert'));

  const sanitized = sanitizeRuntimePreferencesPatch({
    projectWeeklyShareAlertPct: 145,
    projectWeeklyUsdAlert: 25.567,
  });
  assert.equal(sanitized.projectWeeklyShareAlertPct, 100);
  assert.equal(sanitized.projectWeeklyUsdAlert, 25.57);

  const disabledSanitized = sanitizeRuntimePreferencesPatch({
    projectWeeklyShareAlertPct: -5,
    projectWeeklyUsdAlert: 0,
  });
  assert.equal(disabledSanitized.projectWeeklyShareAlertPct, 0);
  assert.equal(disabledSanitized.projectWeeklyUsdAlert, 0);

  resetQuotaResetTrackerForTests();
  const sent = [];
  const deps = {
    enabled: () => true,
    send: (title, body) => sent.push({ title, body }),
  };

  const nowSec = Math.floor(new Date('2026-12-23T10:00:00Z').getTime() / 1000);
  const sampleEvents = [
    makeEvent({
      event_key: 'p-alert-1',
      timestamp_seconds: nowSec - 600,
      workspace_key: 'D:/confidential/secret-trading-bot',
      host_label: 'prod-internal-01.corp',
      environment_kind: 'ssh',
      environment_id: 'ssh:prod-internal-01.corp',
      environment_label: 'prod-internal-01.corp',
      estimated_usd: 35,
    }),
    makeEvent({
      event_key: 'p-alert-2',
      timestamp_seconds: nowSec - 1200,
      workspace_key: 'D:/work/small-utils',
      host_label: 'local',
      estimated_usd: 5,
    }),
  ];

  const mockBackend = {
    async usageProjectAttribution(opts) {
      const report = buildProjectAttributionReport(sampleEvents, {
        period: 'week',
        mergeWorktrees: true,
        disableFilesystemGitProbe: true,
        projectWeeklyShareAlertPct: opts.projectWeeklyShareAlertPct,
        projectWeeklyUsdAlert: opts.projectWeeklyUsdAlert,
        privacyMasked: opts.privacyMasked,
        nowSec,
      });
      return { report };
    },
  };

  const week1 = new Date('2026-12-23T10:00:00Z');
  const fired1 = await checkProjectWeeklyAlertNotification(
    mockBackend,
    deps,
    { projectWeeklyShareAlertPct: 70, projectWeeklyUsdAlert: 20, privacyMasked: true },
    week1,
  );
  assert.equal(fired1, true);
  assert.equal(sent.length, 2); // share + usd both triggered once
  // 隐私模式下通知正文不得泄露真实项目名或内网主机名
  for (const msg of sent) {
    assert.ok(!msg.body.includes('secret-trading-bot'), 'notification must not leak real project name under privacy mask');
    assert.ok(!msg.body.includes('prod-internal-01.corp'), 'notification must not leak real SSH host under privacy mask');
    assert.ok(msg.body.includes('Project #1'), 'notification should use deterministic Project #1 alias');
    assert.ok(msg.body.includes('Remote #1'), 'notification should use deterministic Remote #1 alias');
  }

  // 同自然周内再次检查应完全去重不重复弹窗
  const fired2 = await checkProjectWeeklyAlertNotification(
    mockBackend,
    deps,
    { projectWeeklyShareAlertPct: 70, projectWeeklyUsdAlert: 20, privacyMasked: true },
    new Date('2026-12-24T12:00:00Z'),
  );
  assert.equal(fired2, false);
  assert.equal(sent.length, 2);

  // 跨入下一自然周后允许重新提醒
  const firedNextWeek = await checkProjectWeeklyAlertNotification(
    mockBackend,
    deps,
    { projectWeeklyShareAlertPct: 70, projectWeeklyUsdAlert: 20, privacyMasked: true },
    new Date('2026-12-30T10:00:00Z'),
  );
  assert.equal(firedNextWeek, true);
  assert.equal(sent.length, 4);
  resetQuotaResetTrackerForTests();
});

test('P2-3 deterministic privacy mask across JSON/CSV/Markdown & CSV formula injection protection', () => {
  const nowSec = 1_765_000_000;
  const events = [
    makeEvent({
      event_key: 'sec-1',
      timestamp_seconds: nowSec - 1000,
      workspace_key: 'D:/secret-corp/alpha-billing',
      host_label: 'local',
      estimated_usd: 18.5,
    }),
    makeEvent({
      event_key: 'sec-2',
      timestamp_seconds: nowSec - 2000,
      workspace_key: '/home/ops/beta-secret-ai',
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-cluster-09.intranet',
      environment_label: 'gpu-cluster-09.intranet',
      host_label: 'gpu-cluster-09.intranet',
      estimated_usd: 26.25,
    }),
    makeEvent({
      event_key: 'sec-3',
      timestamp_seconds: nowSec - 3000,
      workspace_key: '/srv/data/=cmd_inject',
      environment_kind: 'ssh',
      environment_id: 'ssh:+evil-host',
      environment_label: '+evil-host',
      host_label: '+evil-host',
      estimated_usd: 4.0,
    }),
  ];

  const rawReport = buildProjectAttributionReport(events, {
    period: 'week',
    mergeWorktrees: true,
    disableFilesystemGitProbe: true,
    privacyMasked: false,
    nowSec,
  });

  // 1. 隐私脱敏确定性校验：无论排序方式如何，同一路径与主机始终映射为相同的 Project #N / Remote #N
  const maskedA = projectProjectAttributionReport(rawReport, { privacyMasked: true });
  const maskedB = applyPrivacyMaskToAttributionReport(
    buildProjectAttributionReport(events, {
      period: 'week',
      mergeWorktrees: true,
      disableFilesystemGitProbe: true,
      sortBy: 'recent',
      privacyMasked: false,
      nowSec,
    }),
    true,
  );
  const maskedJson = JSON.stringify(maskedA);
  const maskedCsv = formatProjectAttributionCsv(maskedA, { locale: 'zh-Hans', privacyMasked: true });
  const maskedMd = formatProjectAttributionMarkdown(maskedA, { locale: 'zh-Hans', privacyMasked: true });

  for (const leak of ['secret-corp', 'alpha-billing', 'beta-secret-ai', 'gpu-cluster-09.intranet', '+evil-host', '=cmd_inject']) {
    assert.ok(!maskedJson.includes(leak), `masked JSON must not leak "${leak}"`);
    assert.ok(!maskedCsv.includes(leak), `masked CSV must not leak "${leak}"`);
    assert.ok(!maskedMd.includes(leak), `masked Markdown must not leak "${leak}"`);
  }
  assert.ok(maskedJson.includes('Project #1'));
  assert.ok(maskedJson.includes('Project #2'));
  assert.ok(maskedJson.includes('Remote #1'));
  assert.ok(maskedJson.includes('Remote #2'));
  assert.ok(maskedCsv.includes('Project #1'));
  assert.ok(maskedCsv.includes('Remote #1'));
  assert.ok(maskedMd.includes('Project #1'));
  assert.ok(maskedMd.includes('Remote #1'));

  // 校验确定性映射：同一 project_id 在不同排序下拿到完全一致的 Project #N 别名
  const aliasMapA = new Map(maskedA.projects.map((p) => [p.project_id, p.project_name]));
  const aliasMapB = new Map(maskedB.projects.map((p) => [p.project_id, p.project_name]));
  for (const [id, name] of aliasMapA.entries()) {
    assert.equal(aliasMapB.get(id), name, 'Project #N alias must be deterministic across sort orders');
  }

  // 2. 非隐私模式下 CSV 导出必须防范 = + - @ 公式注入攻击
  assert.equal(escapeCsvFormulaCell('=1+1'), "'=1+1");
  assert.equal(escapeCsvFormulaCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");
  assert.equal(escapeCsvFormulaCell('-10+5'), "'-10+5");
  assert.equal(escapeCsvFormulaCell('@HYPERLINK("http://x")'), "'@HYPERLINK(\"http://x\")");
  assert.equal(escapeCsvFormulaCell('  =cmd'), "'  =cmd");
  assert.equal(escapeCsvFormulaCell(42.5), 42.5);

  const unmaskedCsv = formatProjectAttributionCsv(rawReport, { locale: 'en', privacyMasked: false });
  assert.ok(unmaskedCsv.startsWith('\uFEFF'), 'CSV export should include UTF-8 BOM');
  assert.ok(unmaskedCsv.includes("'=cmd_inject"), 'formula-like project name must be prefixed with apostrophe in CSV');
  assert.ok(unmaskedCsv.includes("'+evil-host"), 'formula-like host name must be prefixed with apostrophe in CSV');
});
