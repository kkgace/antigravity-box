// AntigravityBox — P1-3 个人使用洞察仪表盘（Insights）与 Zero-PII 出图单元测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildInsightsReport,
  computeInsightsStorageFingerprint,
  InsightsReportCache,
} from '../dist/core/insights.js';
import { projectInsightsReport } from '../dist/core/ipc-projections.js';
import { appendQuotaSnapshot, parseQuotaHistory } from '../dist/core/quota-history.js';
import { calculateCacheSavingsUsd, calculateEstimatedUsd } from '../dist/core/pricing.js';
import {
  MAX_INSIGHTS_PNG_BYTES,
  assertNoRendererPngPathPayload,
  handleInsightsSavePng,
  sanitizeInsightsPngFileName,
  validateInsightsPngPayload,
} from '../dist/electron/ipc-insights-guards.js';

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
  'gpt-4o': {
    model: 'gpt-4o',
    input: 2.5,
    output: 10.0,
    cached: 1.25,
  },
};

/** 构造本地时区指定「距今偏移天数 + 小时 + 分钟」的 Unix 秒时间戳，避免跨时区漂移。 */
function localTs(baseDate, dayOffset, hour = 10, minute = 0) {
  const d = new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  );
  return Math.floor(d.getTime() / 1000);
}

function makeEvent(overrides = {}) {
  const inp = overrides.input_tokens ?? 10_000;
  const cac = overrides.cached_tokens ?? 40_000;
  const cw = overrides.cache_write_tokens ?? 0;
  const out = overrides.output_tokens ?? 1_000;
  return {
    event_key: overrides.event_key ?? `ev-${Math.random().toString(36).slice(2)}`,
    db_file: overrides.db_file ?? 'sess-a.db',
    model: overrides.model ?? 'claude-sonnet-4-6',
    input_tokens: inp,
    cached_tokens: cac,
    ...(cw > 0 ? { cache_write_tokens: cw } : {}),
    output_tokens: out,
    total_tokens: overrides.total_tokens ?? (inp + cac + cw + out),
    timestamp_seconds: overrides.timestamp_seconds,
    ...(overrides.streaming_duration_seconds !== undefined
      ? { streaming_duration_seconds: overrides.streaming_duration_seconds }
      : {}),
    ...(overrides.thinking_effort !== undefined ? { thinking_effort: overrides.thinking_effort } : {}),
    ...(overrides.trajectory_id !== undefined ? { trajectory_id: overrides.trajectory_id } : {}),
    ...(overrides.account_email !== undefined ? { account_email: overrides.account_email } : {}),
    ...(overrides.account_id !== undefined ? { account_id: overrides.account_id } : {}),
    ...(overrides.source_id !== undefined ? { source_id: overrides.source_id } : {}),
    ...(overrides.environment_label !== undefined ? { environment_label: overrides.environment_label } : {}),
    ...(overrides.project_id !== undefined ? { project_id: overrides.project_id } : {}),
  };
}

/** 构造合法最小 PNG 字节流（8 字节魔数头 + 13 字节 IHDR + 空 IEND）。 */
function makeMinimalValidPngBuffer() {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length = 13
    0x49, 0x48, 0x44, 0x52, // "IHDR"
    0x00, 0x00, 0x00, 0x01, // width = 1
    0x00, 0x00, 0x00, 0x01, // height = 1
    0x08, 0x06, 0x00, 0x00, 0x00, // RGBA 8-bit
    0x1f, 0x15, 0xc4, 0x89, // CRC
    0x00, 0x00, 0x00, 0x00, // IEND length = 0
    0x49, 0x45, 0x4e, 0x44, // "IEND"
    0xae, 0x42, 0x60, 0x82, // CRC
  ]);
}

const ANCHOR_DATE = new Date(2026, 11, 20, 18, 0, 0, 0); // 2026-12-20 18:00 local
const ANCHOR_NOW_SEC = Math.floor(ANCHOR_DATE.getTime() / 1000);

test('P1-3: 4-period aggregation accuracy, cache savings, ROI leverage and zero-subscription boundary', () => {
  const eWeek = makeEvent({
    timestamp_seconds: localTs(ANCHOR_DATE, -2, 11),
    model: 'claude-sonnet-4-6',
    input_tokens: 100_000,
    cached_tokens: 900_000,
    cache_write_tokens: 20_000,
    output_tokens: 50_000,
  });
  const eMonth = makeEvent({
    timestamp_seconds: localTs(ANCHOR_DATE, -15, 14),
    model: 'claude-sonnet-4-6',
    input_tokens: 200_000,
    cached_tokens: 800_000,
    cache_write_tokens: 0,
    output_tokens: 100_000,
  });
  const e90d = makeEvent({
    timestamp_seconds: localTs(ANCHOR_DATE, -60, 9),
    model: 'gemini-3.8-flash',
    input_tokens: 500_000,
    cached_tokens: 500_000,
    output_tokens: 100_000,
  });
  const eYear = makeEvent({
    timestamp_seconds: localTs(ANCHOR_DATE, -200, 16),
    model: 'gpt-4o',
    input_tokens: 100_000,
    cached_tokens: 100_000,
    output_tokens: 20_000,
  });
  const eTooOld = makeEvent({
    timestamp_seconds: localTs(ANCHOR_DATE, -400, 10),
    model: 'claude-sonnet-4-6',
    input_tokens: 999_000,
    cached_tokens: 0,
    output_tokens: 999_000,
  });

  const events = [eWeek, eMonth, e90d, eYear, eTooOld];

  const rWeek = buildInsightsReport(events, {
    period: 'week',
    subscriptionMonthlyUsd: 20,
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });
  assert.equal(rWeek.period, 'week');
  assert.equal(rWeek.periodDays, 7);
  assert.equal(rWeek.value.requestCount, 1);

  const expectedWeekUsd = calculateEstimatedUsd(100_000, 50_000, 900_000, TEST_PRICES['claude-sonnet-4-6'], 20_000);
  const expectedWeekSavings = calculateCacheSavingsUsd(
    900_000,
    20_000,
    TEST_PRICES['claude-sonnet-4-6'],
    eWeek.timestamp_seconds,
    1_020_000,
  );
  assert.ok(Math.abs(rWeek.value.estimatedUsd - expectedWeekUsd) < 1e-4);
  assert.ok(Math.abs(rWeek.value.cacheSavingsUsd - expectedWeekSavings) < 1e-4);
  // cache hit = 900k / (100k + 900k + 20k) = 88.2%
  assert.equal(rWeek.value.cacheHitRatePct, 88.2);
  assert.equal(rWeek.value.periodSubscriptionUsd, 4.67);
  assert.equal(rWeek.value.leverageMultiple, Math.round((expectedWeekUsd / 4.67) * 10) / 10);
  assert.equal(rWeek.value.disclaimerKey, 'insights.estimate_disclaimer');
  assert.ok(rWeek.value.disclaimerText.includes('非官方实际账单'));

  const rMonth = buildInsightsReport(events, {
    period: 'month',
    subscriptionMonthlyUsd: 20,
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });
  assert.equal(rMonth.value.requestCount, 2);
  assert.equal(rMonth.value.periodSubscriptionUsd, 20);

  const r90d = buildInsightsReport(events, {
    period: '90d',
    subscriptionMonthlyUsd: 20,
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });
  assert.equal(r90d.value.requestCount, 3);
  assert.equal(r90d.value.periodSubscriptionUsd, 60);

  const rYear = buildInsightsReport(events, {
    period: 'year',
    subscriptionMonthlyUsd: 20,
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });
  assert.equal(rYear.value.requestCount, 4); // eTooOld (-400d) excluded
  assert.equal(rYear.value.periodSubscriptionUsd, 240);

  // Boundary: subscriptionMonthlyUsd = 0 or negative -> leverageMultiple = null (no Infinity / NaN)
  const rFree = buildInsightsReport(events, {
    period: 'month',
    subscriptionMonthlyUsd: 0,
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });
  assert.equal(rFree.value.subscriptionMonthlyUsd, 0);
  assert.equal(rFree.value.periodSubscriptionUsd, 0);
  assert.equal(rFree.value.leverageMultiple, null);
  assert.equal(rFree.value.netValueUsd, null);

  const rNeg = buildInsightsReport(events, {
    period: 'month',
    subscriptionMonthlyUsd: -50,
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });
  assert.equal(rNeg.value.subscriptionMonthlyUsd, 0);
  assert.equal(rNeg.value.leverageMultiple, null);
});

test('P1-3: model & thinking effort matrix weighted tok/s, shares, and per-turn averages', () => {
  const events = [
    // Model A (claude-sonnet-4-6): 2 valid speed samples -> (1000 + 2000) / (10 + 10) = 150.0 tok/s
    // + 1 sub-threshold noise sample (output_tokens=5, duration=0.05) which must be ignored by speed tracker
    makeEvent({
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 10),
      model: 'claude-sonnet-4-6',
      thinking_effort: 'high',
      input_tokens: 20_000,
      cached_tokens: 80_000,
      output_tokens: 1_000,
      streaming_duration_seconds: 10,
    }),
    makeEvent({
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 11),
      model: 'claude-sonnet-4-6',
      thinking_effort: 'xhigh',
      input_tokens: 30_000,
      cached_tokens: 70_000,
      output_tokens: 2_000,
      streaming_duration_seconds: 10,
    }),
    makeEvent({
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 12),
      model: 'claude-sonnet-4-6',
      thinking_effort: 'high',
      input_tokens: 1_000,
      cached_tokens: 0,
      output_tokens: 5, // ignored by WeightedSpeedTracker (< 10)
      streaming_duration_seconds: 0.05,
    }),
    // Model B (gemini-3.8-flash-medium): suffix effort 'medium', speed = 500 / 2.5 = 200.0 tok/s
    makeEvent({
      timestamp_seconds: localTs(ANCHOR_DATE, -1, 15),
      model: 'gemini-3.8-flash-medium',
      input_tokens: 10_000,
      cached_tokens: 90_000,
      output_tokens: 500,
      streaming_duration_seconds: 2.5,
    }),
  ];

  const report = buildInsightsReport(events, {
    period: 'week',
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });

  // Overall weighted tok/s = (1000 + 2000 + 500) / (10 + 10 + 2.5) = 3500 / 22.5 = 155.6
  assert.equal(report.efficiency.overallAvgOutputTps, 155.6);
  assert.equal(report.efficiency.overallSpeedSampleCount, 3);
  assert.equal(report.efficiency.models.length, 2);

  const claudeRow = report.efficiency.models.find(m => m.model === 'claude-sonnet-4-6');
  const flashRow = report.efficiency.models.find(m => m.model === 'gemini-3.8-flash');
  assert.ok(claudeRow);
  assert.ok(flashRow);
  assert.equal(claudeRow.requestCount, 3);
  assert.equal(claudeRow.avgOutputTps, 150);
  assert.equal(claudeRow.speedSampleCount, 2);
  assert.equal(flashRow.requestCount, 1);
  assert.equal(flashRow.avgOutputTps, 200);
  assert.ok(Math.abs((claudeRow.costSharePct + flashRow.costSharePct) - 100) <= 0.2);
  assert.ok(Math.abs((claudeRow.tokenSharePct + flashRow.tokenSharePct) - 100) <= 0.2);
  assert.equal(flashRow.avgTokensPerTurn, flashRow.totalTokens);

  // Thinking efforts: high (2), xhigh (1), medium (1)
  const highEff = report.efficiency.efforts.find(e => e.effort === 'high');
  const xhighEff = report.efficiency.efforts.find(e => e.effort === 'xhigh');
  const medEff = report.efficiency.efforts.find(e => e.effort === 'medium');
  assert.equal(highEff?.requestCount, 2);
  assert.equal(highEff?.requestSharePct, 50);
  assert.equal(xhighEff?.requestCount, 1);
  assert.equal(xhighEff?.requestSharePct, 25);
  assert.equal(medEff?.requestCount, 1);
  assert.equal(medEff?.requestSharePct, 25);
  assert.equal(medEff?.avgOutputTps, 200);
});

test('P1-3: 90-day local heatmap intensity levels, streaks, busiest day, and 24h peak hour', () => {
  // Streak 1: days -20, -19, -18, -17 (4 consecutive days)
  // Current streak: days -1, 0 (2 consecutive days)
  // Day -18 is busiest (total_tokens = 400k); Day -20 is lightest (50k) -> levels 1..4
  const events = [
    makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, -20, 9), input_tokens: 45_000, cached_tokens: 0, output_tokens: 5_000 }),
    makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, -19, 14), input_tokens: 150_000, cached_tokens: 0, output_tokens: 5_000 }),
    makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, -18, 14), input_tokens: 390_000, cached_tokens: 0, output_tokens: 10_000 }),
    makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, -17, 14), input_tokens: 240_000, cached_tokens: 0, output_tokens: 10_000 }),
    makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, -1, 22), input_tokens: 90_000, cached_tokens: 0, output_tokens: 10_000 }),
    makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, 0, 14), input_tokens: 90_000, cached_tokens: 0, output_tokens: 10_000 }),
  ];

  const report = buildInsightsReport(events, {
    period: '90d',
    prices: TEST_PRICES,
    nowSec: ANCHOR_NOW_SEC,
  });

  assert.equal(report.rhythm.heatmap90d.length, 90);
  assert.equal(report.rhythm.activeDays90d, 6);
  assert.equal(report.rhythm.longestStreakDays, 4);
  assert.equal(report.rhythm.currentStreakDays, 2);

  const day20 = report.rhythm.heatmap90d[89 - 20];
  const day18 = report.rhythm.heatmap90d[89 - 18];
  const day10 = report.rhythm.heatmap90d[89 - 10];
  assert.equal(day20.level, 1); // 50k / 400k = 0.125 -> 1
  assert.equal(day18.level, 4); // 400k / 400k = 1.0 -> 4
  assert.equal(day10.level, 0); // inactive
  assert.equal(report.rhythm.busiestDay?.date, day18.date);
  assert.equal(report.rhythm.busiestDay?.totalTokens, 400_000);

  // 24h distribution: hour 14 has 4 requests -> peak hour
  assert.equal(report.rhythm.hourly24.length, 24);
  assert.equal(report.rhythm.hourly24[14].requestCount, 4);
  assert.equal(report.rhythm.hourly24[9].requestCount, 1);
  assert.equal(report.rhythm.hourly24[22].requestCount, 1);
  assert.equal(report.rhythm.peakHour?.hour, 14);
  assert.equal(report.rhythm.peakHour?.label, '14:00-15:00');
  assert.equal(report.rhythm.peakHour?.requestCount, 4);
});

test('P1-3: session depth, turn duration median/mean, high-watermark share, and 5h quota cap/low stats', () => {
  const events = [
    // Session 1: 3 turns (2 high watermark >= 150k on 200k Claude)
    makeEvent({
      db_file: 's1.db',
      model: 'claude-sonnet-4-6',
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 9),
      input_tokens: 20_000,
      cached_tokens: 140_000, // prompt = 160k >= 150k (75% of 200k)
      output_tokens: 1_000,
      streaming_duration_seconds: 10,
    }),
    makeEvent({
      db_file: 's1.db',
      model: 'claude-sonnet-4-6',
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 9, 5),
      input_tokens: 10_000,
      cached_tokens: 150_000, // prompt = 160k >= 150k
      output_tokens: 1_000,
      streaming_duration_seconds: 20,
    }),
    makeEvent({
      db_file: 's1.db',
      model: 'claude-sonnet-4-6',
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 9, 10),
      input_tokens: 10_000,
      cached_tokens: 20_000, // prompt = 30k < 150k
      output_tokens: 1_000,
      streaming_duration_seconds: 60,
    }),
    // Session 2: 1 turn on GPT-4o (128k cap -> 75% = 96k): prompt = 100k -> high watermark!
    makeEvent({
      db_file: 's2.db',
      model: 'gpt-4o',
      timestamp_seconds: localTs(ANCHOR_DATE, -1, 16),
      input_tokens: 50_000,
      cached_tokens: 50_000, // prompt = 100k >= 96k
      output_tokens: 500,
      streaming_duration_seconds: 30,
    }),
  ];

  // Quota history points:
  // Cycle 1: 80% -> 18% (low #1) -> 10% (still low) -> 0% (cap #1) -> 0% (deduped)
  // Reset: 100%
  // Cycle 2: 15% (low #2) -> 5% (still low, not cap)
  // Reset: 95%
  // Cycle 3: 0% (low #3 + cap #2)
  const qBase = localTs(ANCHOR_DATE, -2, 10);
  const quotaPoints = [
    { ts: qBase + 0, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 80, weekly: 90 }] },
    { ts: qBase + 600, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 18, weekly: 88 }] },
    { ts: qBase + 1200, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 10, weekly: 87 }] },
    { ts: qBase + 1800, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 0, weekly: 85 }] },
    { ts: qBase + 2400, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 0, weekly: 85 }] },
    { ts: qBase + 3600, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 100, weekly: 85 }] },
    { ts: qBase + 4200, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 15, weekly: 82 }] },
    { ts: qBase + 4800, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 5, weekly: 80 }] },
    { ts: qBase + 7200, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 95, weekly: 80 }] },
    { ts: qBase + 7800, accounts: [{ id: 'a1', email: 'u1@example.com', fiveHour: 0, weekly: 75 }] },
  ];

  const report = buildInsightsReport(events, {
    period: 'week',
    prices: TEST_PRICES,
    quotaHistoryPoints: quotaPoints,
    nowSec: ANCHOR_NOW_SEC,
  });

  assert.equal(report.sessionQuota.totalSessions, 2);
  assert.equal(report.sessionQuota.avgTurnsPerSession, 2);
  assert.equal(report.sessionQuota.maxTurnsInSession, 3);
  // durations sorted: [10, 20, 30, 60] -> avg = 30.0, median = (20+30)/2 = 25.0
  assert.equal(report.sessionQuota.avgTurnDurationSec, 30);
  assert.equal(report.sessionQuota.medianTurnDurationSec, 25);
  assert.equal(report.sessionQuota.durationSampleCount, 4);
  // 3 out of 4 turns are high watermark -> 75.0%
  assert.equal(report.sessionQuota.highWatermarkTurns, 3);
  assert.equal(report.sessionQuota.highWatermarkTurnSharePct, 75);
  // 5h quota stats
  assert.equal(report.sessionQuota.fiveHourCapHits, 2);
  assert.equal(report.sessionQuota.fiveHourLowWarnings, 3);
  assert.equal(report.sessionQuota.lowestFiveHourPct, 0);
  assert.equal(report.sessionQuota.quotaSampleCount, 10);
});

test('P1-3: InsightsReportCache hits on unchanged ledger and invalidates automatically on ledger update', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'agbox-insights-cache-'));
  try {
    const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
    writeFileSync(ledgerPath, 'initial-ledger-v1', 'utf8');

    const cache = new InsightsReportCache();
    let currentEvents = [
      makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, 0, 10), input_tokens: 10_000, cached_tokens: 0, output_tokens: 1_000 }),
    ];
    let loadCalls = 0;

    const query = (period = 'month', subUsd = 20) =>
      cache.getOrCompute({
        period,
        subscriptionMonthlyUsd: subUsd,
        nowSec: ANCHOR_NOW_SEC,
        getFingerprint: () => computeInsightsStorageFingerprint(stateDir),
        loadInputs: async () => {
          loadCalls += 1;
          return { events: currentEvents, prices: TEST_PRICES, quotaHistoryPoints: [] };
        },
      });

    // 1) First query -> miss
    const first = await query('month', 20);
    assert.equal(first.cacheHit, false);
    assert.equal(first.value.requestCount, 1);
    assert.equal(loadCalls, 1);

    // 2) Same query with unchanged disk file -> cache hit without calling loadInputs
    const second = await query('month', 20);
    assert.equal(second.cacheHit, true);
    assert.equal(second.value.requestCount, 1);
    assert.equal(loadCalls, 1);
    assert.equal(cache.stats().hits, 1);

    // 3) Different period -> separate cache entry
    const weekRes = await query('week', 20);
    assert.equal(weekRes.cacheHit, false);
    assert.equal(loadCalls, 2);

    // 4) Mutate ledger file size/mtime -> auto invalidate & recompute
    currentEvents = [
      ...currentEvents,
      makeEvent({ timestamp_seconds: localTs(ANCHOR_DATE, 0, 11), input_tokens: 20_000, cached_tokens: 0, output_tokens: 2_000 }),
    ];
    writeFileSync(ledgerPath, 'updated-ledger-v2-with-more-bytes', 'utf8');

    const third = await query('month', 20);
    assert.equal(third.cacheHit, false);
    assert.equal(third.value.requestCount, 2);
    assert.equal(loadCalls, 3);

    // 5) Mutate quota-history.jsonl -> auto invalidate & recompute
    await appendQuotaSnapshot(
      stateDir,
      [{ id: 'acc-1', email: 'test@example.com', fiveHourRemaining: 0, weeklyRemaining: 50 }],
      localTs(ANCHOR_DATE, 0, 12),
    );
    const fourth = await query('month', 20);
    assert.equal(fourth.cacheHit, false);
    assert.equal(loadCalls, 4);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P1-3: Zero-PII hard constraint strips emails, usernames, disk paths, workspaces, and titles', () => {
  const sensitiveTokens = [
    'alice.secret@private-corp.internal',
    'kaineng_private_user',
    'C:\\Users\\kaineng_private_user\\secret-workspace\\alpha.db',
    '/Users/alice_secret/repos/top-secret-app',
    'secret-workspace',
    'CONFIDENTIAL_CHAT_TITLE_999',
    'proj-secret-vertex-888',
    'ssh-prod-host.internal',
  ];

  const poisonedEvents = [
    {
      ...makeEvent({
        timestamp_seconds: localTs(ANCHOR_DATE, 0, 15),
        db_file: 'C:\\Users\\kaineng_private_user\\secret-workspace\\alpha.db',
        trajectory_id: '/Users/alice_secret/repos/top-secret-app',
        source_id: 'C:\\Users\\kaineng_private_user\\secret-workspace\\alpha.db',
        account_email: 'alice.secret@private-corp.internal',
        account_id: 'alice.secret@private-corp.internal',
        environment_label: 'ssh-prod-host.internal',
        project_id: 'proj-secret-vertex-888',
        model: 'claude-sonnet-4-6',
      }),
      title: 'CONFIDENTIAL_CHAT_TITLE_999',
    },
    // Poisoned model field carrying an email or path must be sanitized out
    makeEvent({
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 16),
      model: 'alice.secret@private-corp.internal',
    }),
    makeEvent({
      timestamp_seconds: localTs(ANCHOR_DATE, 0, 17),
      model: 'C:\\Users\\kaineng_private_user\\secret-workspace\\model.bin',
    }),
  ];

  const quotaRaw = JSON.stringify({
    ts: localTs(ANCHOR_DATE, 0, 15),
    accounts: [{ id: 'kaineng_private_user', email: 'alice.secret@private-corp.internal', fiveHour: 0, weekly: 40 }],
  });
  const quotaPoints = parseQuotaHistory(quotaRaw, 0);

  const rawReport = buildInsightsReport(poisonedEvents, {
    period: 'month',
    prices: TEST_PRICES,
    quotaHistoryPoints: quotaPoints,
    nowSec: ANCHOR_NOW_SEC,
  });
  const projected = projectInsightsReport(rawReport);

  assert.equal(rawReport.zeroPii, true);
  assert.equal(projected.zeroPii, true);

  for (const serialized of [JSON.stringify(rawReport), JSON.stringify(projected)]) {
    for (const secret of sensitiveTokens) {
      assert.equal(
        serialized.includes(secret),
        false,
        `Zero-PII violation: found sensitive string "${secret}" in output`,
      );
    }
    assert.equal(/@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(serialized), false, 'Output must not contain any email pattern');
    assert.equal(/[A-Za-z]:\\/.test(serialized), false, 'Output must not contain any Windows path');
  }
});

test('P1-3: PNG save/copy guards enforce magic header, size limit, filename sanitization, and forbid renderer disk paths', async () => {
  const validPng = makeMinimalValidPngBuffer();
  const validBase64 = validPng.toString('base64');
  const validDataUrl = `data:image/png;base64,${validBase64}`;

  // 1) Valid dataUrl and raw base64 pass
  const ok1 = validateInsightsPngPayload({ dataUrl: validDataUrl, suggestedName: '../../escape/my-report' });
  assert.equal(ok1.ok, true);
  if (ok1.ok) {
    assert.equal(ok1.buffer.equals(validPng), true);
    assert.equal(ok1.fileName, 'my-report.png');
  }

  const ok2 = validateInsightsPngPayload({ base64: validBase64 });
  assert.equal(ok2.ok, true);

  // 2) Reject non-PNG magic header (JPEG, plain text, fake IHDR)
  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 0x41)]);
  assert.equal(validateInsightsPngPayload({ base64: fakeJpeg.toString('base64') }).ok, false);

  const plainText = Buffer.from('not-a-png-file-at-all-1234567890');
  assert.equal(validateInsightsPngPayload({ dataUrl: `data:image/png;base64,${plainText.toString('base64')}` }).ok, false);

  const badIhdr = Buffer.from(validPng);
  badIhdr.write('BAD!', 12, 'ascii');
  assert.equal(validateInsightsPngPayload({ base64: badIhdr.toString('base64') }).ok, false);

  // 3) Reject non-PNG data URL MIME type
  assert.equal(validateInsightsPngPayload({ dataUrl: `data:image/jpeg;base64,${validBase64}` }).ok, false);

  // 4) Reject oversized payload (> maxBytes)
  const customLimit = 1024;
  const bigFakePng = Buffer.concat([validPng, Buffer.alloc(customLimit + 64, 0x00)]);
  const tooBig = validateInsightsPngPayload({ base64: bigFakePng.toString('base64') }, customLimit);
  assert.equal(tooBig.ok, false);
  assert.equal(MAX_INSIGHTS_PNG_BYTES, 10 * 1024 * 1024);

  // 5) Reject renderer-supplied disk path keys
  for (const key of ['path', 'filePath', 'outputPath', 'targetPath', 'savePath', 'dest', 'destination', 'dir']) {
    assert.throws(() => assertNoRendererPngPathPayload({ dataUrl: validDataUrl, [key]: 'C:\\evil.png' }));
    assert.equal(validateInsightsPngPayload({ dataUrl: validDataUrl, [key]: 'C:\\evil.png' }).ok, false);
  }

  // 6) Filename sanitizer strips traversal and enforces .png suffix
  assert.equal(sanitizeInsightsPngFileName('..\\..\\Windows\\system32\\evil.exe'), 'evil.exe.png');
  assert.ok(sanitizeInsightsPngFileName('').endsWith('.png'));

  // 7) handleInsightsSavePng writes through native dialog & respects cancel
  const outDir = mkdtempSync(join(tmpdir(), 'agbox-insights-png-'));
  try {
    const chosenPath = join(outDir, 'review.png');
    const savedRes = await handleInsightsSavePng(
      { dataUrl: validDataUrl, suggestedName: 'insights-month.png' },
      { showSaveDialog: async () => ({ canceled: false, filePath: chosenPath }) },
    );
    assert.equal(savedRes.saved, true);
    assert.equal(savedRes.canceled, false);
    assert.equal(savedRes.bytes, validPng.length);
    assert.equal(readFileSync(chosenPath).equals(validPng), true);

    const cancelRes = await handleInsightsSavePng(
      { dataUrl: validDataUrl },
      { showSaveDialog: async () => ({ canceled: true }) },
    );
    assert.equal(cancelRes.saved, false);
    assert.equal(cancelRes.canceled, true);

    // Rejects renderer path even before dialog opens
    let dialogOpened = false;
    await assert.rejects(() =>
      handleInsightsSavePng(
        { dataUrl: validDataUrl, filePath: chosenPath },
        {
          showSaveDialog: async () => {
            dialogOpened = true;
            return { canceled: false, filePath: chosenPath };
          },
        },
      ),
    );
    assert.equal(dialogOpened, false);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
