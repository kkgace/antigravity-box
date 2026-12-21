import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { estimateQuotaBurnRate } from '../dist/core/quota-history.js';
import { Backend } from '../dist/electron/backend.js';
import { checkDailyBudgetNotification } from '../dist/electron/notifications.js';

test('estimateQuotaBurnRate computes steady/fast/critical ETA and ignores reset jumps', () => {
  const now = 1_770_000_000;
  const email = 'dev@example.com';

  // Steady consumption: 80% -> 60% over 2 hours => 10%/h, 6h remaining => steady
  const steady = estimateQuotaBurnRate([
    { ts: now - 7200, accounts: [{ id: '1', email, fiveHour: 80, weekly: 90 }] },
    { ts: now - 3600, accounts: [{ id: '1', email, fiveHour: 70, weekly: 88 }] },
    { ts: now, accounts: [{ id: '1', email, fiveHour: 60, weekly: 86 }] },
  ], email, 'fiveHour', now);
  assert.ok(steady);
  assert.equal(steady.pctPerHour, 10);
  assert.equal(steady.hoursToExhaust, 6);
  assert.equal(steady.status, 'steady');

  // Critical consumption: 60% -> 10% over 1 hour => 50%/h, 0.2h remaining => critical
  const critical = estimateQuotaBurnRate([
    { ts: now - 3600, accounts: [{ id: '1', email, fiveHour: 60, weekly: 90 }] },
    { ts: now, accounts: [{ id: '1', email, fiveHour: 10, weekly: 85 }] },
  ], email, 'fiveHour', now);
  assert.ok(critical);
  assert.equal(critical.status, 'critical');
  assert.equal(critical.hoursToExhaust, 0.2);

  // Upward reset jump (> 5%) should be skipped, only counting post-reset drop
  const withReset = estimateQuotaBurnRate([
    { ts: now - 7200, accounts: [{ id: '1', email, fiveHour: 10, weekly: 90 }] },
    { ts: now - 3600, accounts: [{ id: '1', email, fiveHour: 100, weekly: 90 }] },
    { ts: now, accounts: [{ id: '1', email, fiveHour: 80, weekly: 88 }] },
  ], email, 'fiveHour', now);
  assert.ok(withReset);
  assert.equal(withReset.pctPerHour, 20);
  assert.equal(withReset.hoursToExhaust, 4);

  // Insufficient span (< 5 min) returns null
  const tooShort = estimateQuotaBurnRate([
    { ts: now - 120, accounts: [{ id: '1', email, fiveHour: 90, weekly: 90 }] },
    { ts: now, accounts: [{ id: '1', email, fiveHour: 85, weekly: 90 }] },
  ], email, 'fiveHour', now);
  assert.equal(tooShort, null);
});

test('Backend persists and normalizes dailyBudgetUsd runtime preference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agbox-budget-'));
  try {
    const backend = new Backend({ stateDir: dir, engineScript: join(process.cwd(), 'dist/core/engine.js') });
    assert.equal((await backend.config()).dailyBudgetUsd, 0);

    await backend.savePreferences({ dailyBudgetUsd: 12.567 });
    assert.equal((await backend.config()).dailyBudgetUsd, 12.57);

    await backend.savePreferences({ dailyBudgetUsd: -5 });
    assert.equal((await backend.config()).dailyBudgetUsd, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDailyBudgetNotification fires once per calendar day when threshold is reached', async () => {
  const alerts = [];
  const fakeBackend = {
    async usageSummary() {
      return { periods: { today: { summary: { totals: { estimated_usd: 15.25 } } } } };
    },
  };
  const deps = {
    enabled: () => true,
    onClick: () => {},
    send: (title, body) => alerts.push({ title, body }),
  };
  const day1 = new Date('2026-12-20T10:00:00Z');
  const day2 = new Date('2026-12-21T10:00:00Z');

  assert.equal(await checkDailyBudgetNotification(fakeBackend, deps, 0, day1), false);
  assert.equal(await checkDailyBudgetNotification(fakeBackend, deps, 20, day1), false);
  assert.equal(await checkDailyBudgetNotification(fakeBackend, deps, 10, day1), true);
  // Same day deduplicated
  assert.equal(await checkDailyBudgetNotification(fakeBackend, deps, 10, day1), false);
  // Next day fires again
  assert.equal(await checkDailyBudgetNotification(fakeBackend, deps, 10, day2), true);
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].title, /预算上限/);
});

test('built HUD runtime includes context high-usage warning classes and attributes', () => {
  const runtimeSrc = readFileSync(join(process.cwd(), 'dist/core/hud-runtime.js'), 'utf8');
  assert.ok(runtimeSrc.includes('is-ctx-warn'), 'expected is-ctx-warn in dist/core/hud-runtime.js');
  assert.ok(runtimeSrc.includes('is-ctx-danger'), 'expected is-ctx-danger in dist/core/hud-runtime.js');
  assert.ok(runtimeSrc.includes('data-context-level'), 'expected data-context-level in dist/core/hud-runtime.js');
});

test('tools/check-renderer.mjs passes across app.js, tray.js, and renderer/pages/*.js', () => {
  const out = execFileSync(process.execPath, ['tools/check-renderer.mjs'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  assert.match(out, /ALL CHECKS PASSED/);
});
