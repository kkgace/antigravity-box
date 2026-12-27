import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  analyzeTurnCacheBehavior,
  computeHudSessionDiagnostics,
  diagnoseUsageSessions,
} from '../dist/core/usage-diagnostics.js';
import { projectUsageSessionDiagnostics } from '../dist/core/ipc-projections.js';
import { buildConversationHudMetrics } from '../dist/core/hud/metrics-builder.js';

const BASE_TS = 1_770_000_000;

function makeLedgerEvent(overrides = {}) {
  const inp = overrides.input_tokens ?? 10_000;
  const cac = overrides.cached_tokens ?? 0;
  const cw = overrides.cache_write_tokens ?? 0;
  const out = overrides.output_tokens ?? 1_000;
  return {
    event_key: overrides.event_key ?? `ev-${Math.random().toString(36).slice(2)}`,
    db_file: overrides.db_file ?? 'sess-default.db',
    model: overrides.model ?? 'claude-sonnet-4-6',
    input_tokens: inp,
    cached_tokens: cac,
    ...(cw > 0 ? { cache_write_tokens: cw } : {}),
    output_tokens: out,
    total_tokens: inp + cac + cw + out,
    timestamp_seconds: overrides.timestamp_seconds ?? BASE_TS,
    ...(overrides.thinking_effort ? { thinking_effort: overrides.thinking_effort } : {}),
    ...(overrides.generation_index !== undefined ? { generation_index: overrides.generation_index } : {}),
    ...(overrides.is_compaction !== undefined ? { is_compaction: overrides.is_compaction } : {}),
    ...(overrides.compaction_count !== undefined ? { compaction_count: overrides.compaction_count } : {}),
  };
}

test('TTL expiry (> 5 min) and model switch are classified as normal expiry, not cache bust', () => {
  // 1) Every turn separated by > 300s (TTL = 5 min) -> normal expiry, 0 cache bust
  const ttlEvents = [
    makeLedgerEvent({ db_file: 'sess-ttl.db', timestamp_seconds: BASE_TS, input_tokens: 80_000, cached_tokens: 0 }),
    makeLedgerEvent({ db_file: 'sess-ttl.db', timestamp_seconds: BASE_TS + 360, input_tokens: 85_000, cached_tokens: 2_000 }),
    makeLedgerEvent({ db_file: 'sess-ttl.db', timestamp_seconds: BASE_TS + 780, input_tokens: 90_000, cached_tokens: 0 }),
  ];
  const ttlReport = diagnoseUsageSessions(ttlEvents, { period: 'all', nowSec: BASE_TS + 1000 });
  assert.equal(ttlReport.sessions.length, 1);
  const ttlSession = ttlReport.sessions[0];
  assert.equal(ttlSession.cache_bust_count, 0);
  assert.equal(ttlSession.cache_bust_streaks, 0);
  assert.equal(ttlSession.cache_bust_active, false);
  assert.equal(ttlSession.normal_expiry_count, 2);
  assert.equal(ttlSession.culprit_tags.includes('cache_bust'), false);

  // 2) Switching models within TTL -> normal expiry, 0 cache bust
  const switchEvents = [
    makeLedgerEvent({ db_file: 'sess-switch.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS, input_tokens: 75_000, cached_tokens: 0 }),
    makeLedgerEvent({ db_file: 'sess-switch.db', model: 'gemini-3.8-pro', timestamp_seconds: BASE_TS + 45, input_tokens: 80_000, cached_tokens: 0 }),
    makeLedgerEvent({ db_file: 'sess-switch.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 90, input_tokens: 82_000, cached_tokens: 5_000 }),
  ];
  const switchReport = diagnoseUsageSessions(switchEvents, { period: 'all', nowSec: BASE_TS + 200 });
  const switchSession = switchReport.sessions[0];
  assert.equal(switchSession.cache_bust_count, 0);
  assert.equal(switchSession.normal_expiry_count, 2);
  assert.equal(switchSession.culprit_tags.includes('cache_bust'), false);

  // 3) Single isolated miss followed by warm cache hit -> not a cache bust
  const singleMissEvents = [
    makeLedgerEvent({ db_file: 'sess-single.db', timestamp_seconds: BASE_TS, input_tokens: 10_000, cached_tokens: 90_000 }),
    makeLedgerEvent({ db_file: 'sess-single.db', timestamp_seconds: BASE_TS + 60, input_tokens: 80_000, cached_tokens: 5_000 }),
    makeLedgerEvent({ db_file: 'sess-single.db', timestamp_seconds: BASE_TS + 120, input_tokens: 4_000, cached_tokens: 92_000 }),
  ];
  const singleReport = diagnoseUsageSessions(singleMissEvents, { period: 'all', nowSec: BASE_TS + 200 });
  assert.equal(singleReport.sessions[0].cache_bust_count, 0);
  assert.equal(singleReport.sessions[0].culprit_tags.includes('cache_bust'), false);
});

test('consecutive >=2 same-model misses within TTL with uncachedInput > 50K and hit < 30% trigger cache_bust with loss estimate', () => {
  const events = [
    makeLedgerEvent({ db_file: 'sess-bust.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS, input_tokens: 8_000, cached_tokens: 80_000, output_tokens: 1_000 }),
    makeLedgerEvent({ db_file: 'sess-bust.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 60, input_tokens: 72_000, cached_tokens: 8_000, output_tokens: 1_200 }),
    makeLedgerEvent({ db_file: 'sess-bust.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 130, input_tokens: 85_000, cached_tokens: 10_000, output_tokens: 1_500 }),
  ];
  const report = diagnoseUsageSessions(events, { period: 'all', nowSec: BASE_TS + 300 });
  assert.equal(report.sessions.length, 1);
  const s = report.sessions[0];
  assert.equal(s.culprit_tags.includes('cache_bust'), true);
  assert.equal(s.cache_bust_streaks, 1);
  assert.equal(s.cache_bust_count, 2);
  assert.equal(s.cache_bust_active, true);
  assert.ok(s.cache_bust_loss_usd > 0, `expected positive loss estimate, got ${s.cache_bust_loss_usd}`);
  assert.equal(s.cache_bust_turns.length, 2);
  assert.equal(s.cache_bust_turns[0].turn_index, 2);
  assert.equal(s.cache_bust_turns[0].gap_seconds, 60);
  assert.equal(s.cache_bust_turns[1].turn_index, 3);
  assert.equal(s.cache_bust_turns[1].gap_seconds, 70);
  assert.ok(s.anomaly_turns.some((t) => t.kind === 'cache_bust' && t.turn_index === 2));
  assert.ok(s.anomaly_turns.some((t) => t.kind === 'cache_bust' && t.turn_index === 3));
});

test('compaction tracking counts explicit markers and same-model cliff drops without Orchestrator false positives', () => {
  // Context cliff drop on same model: 180K -> 65K (-63.9%), then grows to 170K -> 55K (-67.6%)
  const dropEvents = [
    makeLedgerEvent({ db_file: 'sess-comp.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS, input_tokens: 10_000, cached_tokens: 170_000 }),
    makeLedgerEvent({ db_file: 'sess-comp.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 90, input_tokens: 5_000, cached_tokens: 60_000 }),
    makeLedgerEvent({ db_file: 'sess-comp.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 180, input_tokens: 10_000, cached_tokens: 160_000 }),
    makeLedgerEvent({ db_file: 'sess-comp.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 240, input_tokens: 5_000, cached_tokens: 50_000 }),
  ];
  const dropReport = diagnoseUsageSessions(dropEvents, { period: 'all', nowSec: BASE_TS + 300 });
  const compSess = dropReport.sessions[0];
  assert.equal(compSess.compaction_count, 2);
  assert.equal(compSess.last_compaction_at, BASE_TS + 240);
  assert.equal(compSess.compaction_events.length, 2);
  assert.equal(compSess.compaction_events[0].source, 'context_drop');

  // Explicit compaction field on event
  const explicitEvents = [
    makeLedgerEvent({ db_file: 'sess-explicit.db', timestamp_seconds: BASE_TS, input_tokens: 20_000, cached_tokens: 20_000 }),
    makeLedgerEvent({ db_file: 'sess-explicit.db', timestamp_seconds: BASE_TS + 100, input_tokens: 15_000, cached_tokens: 15_000, is_compaction: true }),
  ];
  const explicitReport = diagnoseUsageSessions(explicitEvents, { period: 'all', nowSec: BASE_TS + 200 });
  assert.equal(explicitReport.sessions[0].compaction_count, 1);
  assert.equal(explicitReport.sessions[0].last_compaction_at, BASE_TS + 100);
  assert.equal(explicitReport.sessions[0].compaction_events[0].source, 'explicit');

  // Orchestrator planner/executor alternation should NOT trigger false compaction
  const orchEvents = [
    makeLedgerEvent({ db_file: 'sess-orch.db', model: 'gemini-4-carbon', timestamp_seconds: BASE_TS, input_tokens: 10_000, cached_tokens: 170_000 }),
    makeLedgerEvent({ db_file: 'sess-orch.db', model: 'gemini-3.8-flash', timestamp_seconds: BASE_TS + 10, input_tokens: 5_000, cached_tokens: 35_000 }),
    makeLedgerEvent({ db_file: 'sess-orch.db', model: 'gemini-4-carbon', timestamp_seconds: BASE_TS + 25, input_tokens: 8_000, cached_tokens: 180_000 }),
    makeLedgerEvent({ db_file: 'sess-orch.db', model: 'gemini-3.8-flash', timestamp_seconds: BASE_TS + 35, input_tokens: 6_000, cached_tokens: 40_000 }),
  ];
  const orchReport = diagnoseUsageSessions(orchEvents, { period: 'all', nowSec: BASE_TS + 100 });
  assert.equal(orchReport.sessions[0].compaction_count, 0);
  assert.equal(orchReport.sessions[0].last_compaction_at, null);
});

test('session aggregation tags all three culprits, computes period shares, filters and sorts accurately', () => {
  const events = [
    // Session A: cache_bust (high uncached input)
    makeLedgerEvent({ db_file: 'sess-a.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS, input_tokens: 90_000, cached_tokens: 5_000, output_tokens: 2_000 }),
    makeLedgerEvent({ db_file: 'sess-a.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 50, input_tokens: 95_000, cached_tokens: 5_000, output_tokens: 2_000 }),

    // Session B: high_watermark (200K context, high cache hit -> NOT cache_bust)
    makeLedgerEvent({ db_file: 'sess-b.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 10, input_tokens: 6_000, cached_tokens: 194_000, output_tokens: 1_500 }),
    makeLedgerEvent({ db_file: 'sess-b.db', model: 'claude-sonnet-4-6', timestamp_seconds: BASE_TS + 70, input_tokens: 5_000, cached_tokens: 205_000, output_tokens: 1_500 }),

    // Session C: extra_high_effort (xhigh thinking effort, huge cost)
    makeLedgerEvent({ db_file: 'sess-c.db', model: 'claude-opus-4-6', thinking_effort: 'xhigh', timestamp_seconds: BASE_TS + 20, input_tokens: 30_000, cached_tokens: 80_000, output_tokens: 25_000 }),
    makeLedgerEvent({ db_file: 'sess-c.db', model: 'claude-opus-4-6', thinking_effort: 'xhigh', timestamp_seconds: BASE_TS + 80, input_tokens: 25_000, cached_tokens: 90_000, output_tokens: 30_000 }),

    // Session D: normal healthy session
    makeLedgerEvent({ db_file: 'sess-d.db', model: 'gemini-3.8-flash', thinking_effort: 'low', timestamp_seconds: BASE_TS + 30, input_tokens: 4_000, cached_tokens: 16_000, output_tokens: 500 }),
  ];

  // Default sort: by cost
  const byCost = diagnoseUsageSessions(events, { period: 'all', sortBy: 'cost', nowSec: BASE_TS + 300 });
  assert.equal(byCost.overview.total_sessions, 4);
  assert.equal(byCost.overview.culprit_sessions, 3);
  assert.equal(byCost.overview.cache_bust_sessions, 1);
  assert.equal(byCost.overview.high_watermark_sessions, 1);
  assert.equal(byCost.overview.extra_high_effort_sessions, 1);
  // Session C (Opus xhigh with 55K output tokens) should be #1 by cost
  assert.equal(byCost.sessions[0].session_id, 'sess-c');
  assert.deepEqual(byCost.sessions[0].culprit_tags, ['extra_high_effort']);
  // Shares sum to ~100%
  const totalShare = byCost.sessions.reduce((sum, s) => sum + s.cost_share_pct, 0);
  assert.ok(totalShare >= 99 && totalShare <= 101, `expected shares to sum ~100%, got ${totalShare}`);

  // Sort by uncached_input -> Session A (185K uncached) is #1
  const byUncached = diagnoseUsageSessions(events, { period: 'all', sortBy: 'uncached_input', nowSec: BASE_TS + 300 });
  assert.equal(byUncached.sessions[0].session_id, 'sess-a');
  assert.equal(byUncached.sessions[0].culprit_tags.includes('cache_bust'), true);

  // Sort by share -> matches cost share descending
  const byShare = diagnoseUsageSessions(events, { period: 'all', sortBy: 'share', nowSec: BASE_TS + 300 });
  for (let i = 1; i < byShare.sessions.length; i++) {
    assert.ok(byShare.sessions[i - 1].cost_share_pct >= byShare.sessions[i].cost_share_pct);
  }

  // Filter by each culprit tag
  const bustOnly = diagnoseUsageSessions(events, { period: 'all', tagFilter: 'cache_bust', nowSec: BASE_TS + 300 });
  assert.deepEqual(bustOnly.sessions.map((s) => s.session_id), ['sess-a']);

  const wmOnly = diagnoseUsageSessions(events, { period: 'all', tagFilter: 'high_watermark', nowSec: BASE_TS + 300 });
  assert.deepEqual(wmOnly.sessions.map((s) => s.session_id), ['sess-b']);

  const xhOnly = diagnoseUsageSessions(events, { period: 'all', tagFilter: 'extra_high_effort', nowSec: BASE_TS + 300 });
  assert.deepEqual(xhOnly.sessions.map((s) => s.session_id), ['sess-c']);
  assert.equal(xhOnly.sessions[0].extra_high_turns, 2);

  // IPC projection sanitizes paths
  const dirtyReport = diagnoseUsageSessions([
    makeLedgerEvent({ db_file: 'C:\\Users\\alice\\.gemini\\antigravity\\conversations\\secret-id.db', timestamp_seconds: BASE_TS }),
  ], { period: 'all', nowSec: BASE_TS + 100 });
  const projected = projectUsageSessionDiagnostics(dirtyReport);
  assert.equal(projected.sessions[0].db_file, 'secret-id.db');
  assert.equal(projected.sessions[0].session_id, 'secret-id');
  assert.equal(projected.sessions[0].session_id.includes('alice'), false);
});

test('HUD metrics builder projects cache bust alerts, compaction counts, and advice cleanly', () => {
  // 1) Normal expiry (> 300s gap) should NOT raise HUD cacheBustActive
  const hudNormal = buildConversationHudMetrics({
    conversationId: 'hud-normal',
    modelId: 'claude-sonnet-4-6',
    steps: [
      { stepType: 14, status: 3, startTimeSeconds: BASE_TS },
      { stepType: 15, status: 3, startTimeSeconds: BASE_TS + 1, endTimeSeconds: BASE_TS + 5, rawInputTokens: 70_000, cachedReadTokens: 0, outputTokens: 800, modelName: 'claude-sonnet-4-6' },
      { stepType: 14, status: 3, startTimeSeconds: BASE_TS + 400 },
      { stepType: 15, status: 3, startTimeSeconds: BASE_TS + 401, endTimeSeconds: BASE_TS + 405, rawInputTokens: 75_000, cachedReadTokens: 0, outputTokens: 900, modelName: 'claude-sonnet-4-6' },
    ],
  });
  assert.ok(hudNormal.diagnostics);
  assert.equal(hudNormal.diagnostics.cacheBustActive, false);
  assert.equal(hudNormal.diagnostics.cacheBustCount, 0);
  assert.equal(hudNormal.diagnostics.normalExpiryCount, 1);

  // 2) Consecutive within-TTL misses + explicit step_type=23 compaction
  const hudBust = buildConversationHudMetrics({
    conversationId: 'hud-bust',
    modelId: 'claude-sonnet-4-6',
    steps: [
      { stepType: 14, status: 3, startTimeSeconds: BASE_TS },
      { stepType: 15, status: 3, startTimeSeconds: BASE_TS + 1, endTimeSeconds: BASE_TS + 5, rawInputTokens: 5_000, cachedReadTokens: 95_000, outputTokens: 600, modelName: 'claude-sonnet-4-6' },
      { stepType: 23, status: 3, startTimeSeconds: BASE_TS + 40, endTimeSeconds: BASE_TS + 42 },
      { stepType: 14, status: 3, startTimeSeconds: BASE_TS + 50 },
      { stepType: 15, status: 3, startTimeSeconds: BASE_TS + 51, endTimeSeconds: BASE_TS + 55, rawInputTokens: 78_000, cachedReadTokens: 5_000, outputTokens: 700, modelName: 'claude-sonnet-4-6' },
      { stepType: 14, status: 3, startTimeSeconds: BASE_TS + 110 },
      { stepType: 15, status: 3, startTimeSeconds: BASE_TS + 111, endTimeSeconds: BASE_TS + 116, rawInputTokens: 82_000, cachedReadTokens: 4_000, outputTokens: 900, modelName: 'claude-sonnet-4-6' },
    ],
  });
  assert.ok(hudBust.diagnostics);
  assert.equal(hudBust.diagnostics.cacheBustActive, true);
  assert.equal(hudBust.diagnostics.cacheBustCount, 2);
  assert.equal(hudBust.diagnostics.compactionCount, 1);
  assert.equal(hudBust.diagnostics.lastCompactionAt, BASE_TS + 42);
  assert.equal(hudBust.diagnostics.alertLevel, 'danger');
  assert.equal(hudBust.diagnostics.adviceCode, 'cache_bust_new_chat');
  assert.ok(hudBust.diagnostics.cacheBustLossUsd > 0);
  assert.ok(hudBust.diagnostics.adviceZh && hudBust.diagnostics.adviceZh.length > 0);
  assert.ok(hudBust.diagnostics.adviceEn && hudBust.diagnostics.adviceEn.length > 0);

  // 3) Direct computeHudSessionDiagnostics helper with 2 compactions and no bust -> warn advice
  const compOnly = computeHudSessionDiagnostics({
    steps: [],
    explicitCompactionCount: 2,
    explicitLastCompactionAt: BASE_TS + 500,
    usedRatio: 0.4,
  });
  assert.equal(compOnly.cacheBustActive, false);
  assert.equal(compOnly.compactionCount, 2);
  assert.equal(compOnly.alertLevel, 'warn');
  assert.equal(compOnly.adviceCode, 'compacted_trim_context');

  // 4) Built HUD runtime bundle includes cache bust badge and popover advice nodes
  const hudRuntime = readFileSync(join(process.cwd(), 'dist', 'core', 'hud-runtime.js'), 'utf8');
  assert.ok(hudRuntime.includes('hud-cache-bust-badge'), 'expected hud-cache-bust-badge in dist/core/hud-runtime.js');
  assert.ok(hudRuntime.includes('has-cache-bust'), 'expected has-cache-bust in dist/core/hud-runtime.js');
  assert.ok(hudRuntime.includes('row-cache-bust'), 'expected row-cache-bust in dist/core/hud-runtime.js');
  assert.ok(hudRuntime.includes('hud-tokens-advice-note'), 'expected hud-tokens-advice-note in dist/core/hud-runtime.js');
  assert.ok(hudRuntime.includes('hud-ctx-advice-note'), 'expected hud-ctx-advice-note in dist/core/hud-runtime.js');
});

test('analyzeTurnCacheBehavior recovers cacheBustActive after genuine warm cache recovery', () => {
  const analysis = analyzeTurnCacheBehavior([
    { turnIndex: 1, timestampSeconds: BASE_TS, model: 'claude-sonnet-4-6', uncachedInputTokens: 70_000, cachedTokens: 0, outputTokens: 500 },
    { turnIndex: 2, timestampSeconds: BASE_TS + 40, model: 'claude-sonnet-4-6', uncachedInputTokens: 75_000, cachedTokens: 2_000, outputTokens: 500 },
    { turnIndex: 3, timestampSeconds: BASE_TS + 80, model: 'claude-sonnet-4-6', uncachedInputTokens: 5_000, cachedTokens: 75_000, outputTokens: 500 },
  ]);
  assert.equal(analysis.cacheBustDetected, true);
  assert.equal(analysis.cacheBustActive, false);
  assert.equal(analysis.cacheBustTurns.length, 2);
});
