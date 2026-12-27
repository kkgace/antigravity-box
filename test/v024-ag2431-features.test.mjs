// AntigravityBox v0.2.4 — Antigravity 2.43.1 模型别名、缓存净节省、配额重置通知与旧配置兼容回归单元测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchPricingKeys, calculateCacheSavingsUsd } from '../dist/core/pricing.js';
import { resolveDatabaseModelFullName } from '../dist/core/usage-types.js';
import { findGroupForModelByDescription } from '../dist/core/quota.js';
import { projectSingleUsagePeriod } from '../dist/core/ipc-projections.js';
import { Backend } from '../dist/electron/backend.js';
import {
  checkQuotaResetNotification,
  resetQuotaResetTrackerForTests,
} from '../dist/electron/notifications.js';

test('2.43.1 无版本号 Gemini 模型别名与分组描述匹配准确归并', () => {
  assert.equal(matchPricingKeys('Gemini Neon'), 'gemini-4-neon');
  assert.equal(matchPricingKeys('gemini-neon'), 'gemini-4-neon');
  assert.equal(matchPricingKeys('Gemini Carbon'), 'gemini-4-carbon');
  assert.equal(matchPricingKeys('gemini-carbon'), 'gemini-4-carbon');
  assert.equal(matchPricingKeys('Gemini Hydrogen'), 'gemini-4-hydrogen');
  assert.equal(matchPricingKeys('gemini-hydrogen'), 'gemini-4-hydrogen');
  assert.equal(matchPricingKeys('Gemini Argon'), 'gemini-4-argon');
  assert.equal(matchPricingKeys('gemini-argon'), 'gemini-4-argon');

  assert.equal(resolveDatabaseModelFullName('gemini-neon', 'Gemini Neon (High)'), 'gemini-4-neon');
  assert.equal(resolveDatabaseModelFullName('gemini-carbon', 'Gemini Carbon'), 'gemini-4-carbon');
  assert.equal(resolveDatabaseModelFullName('gemini-hydrogen', 'Gemini Hydrogen'), 'gemini-4-hydrogen');

  const groups = [
    {
      group_id: 'gemini-models',
      display_name: 'Gemini',
      description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen',
      family: 'gemini',
      observed_at: null,
      buckets: [],
      stale: false,
      source: 'live',
    },
  ];
  assert.equal(
    findGroupForModelByDescription({ model_id: 'gemini-4-neon', name: 'gemini-4-neon', display_name: 'Gemini 4 Neon' }, groups)?.group_id,
    'gemini-models',
  );
  assert.equal(
    findGroupForModelByDescription({ model_id: 'gemini-4-carbon', name: 'gemini-4-carbon', display_name: 'Gemini 4 Carbon' }, groups)?.group_id,
    'gemini-models',
  );
  assert.equal(
    findGroupForModelByDescription({ model_id: 'gemini-4-hydrogen', name: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' }, groups)?.group_id,
    'gemini-models',
  );
});

test('calculateCacheSavingsUsd 与 projectSingleUsagePeriod 正确计算并投影缓存净节省', () => {
  // Gemini 风格（无缓存写入溢价）：input=4, cached=0.2 => 1M cached 省 3.8
  const geminiSaving = calculateCacheSavingsUsd(1_000_000, 0, {
    model: 'gemini-4-carbon',
    input: 4,
    output: 20,
    cached: 0.2,
  });
  assert.equal(geminiSaving, 3.8);

  // Claude 风格（含缓存写入溢价）：input=4, cached=0.2, cacheWrite=5
  // 读取毛省 = 1M * (4 - 0.2) = 3.8；写入溢价 = 1M * (5 - 4) = 1.0；净省 = 2.8
  const claudeSaving = calculateCacheSavingsUsd(1_000_000, 1_000_000, {
    model: 'claude-opus-5-5',
    input: 4,
    output: 20,
    cached: 0.2,
    cacheWrite: 5,
  });
  assert.equal(claudeSaving, 2.8);

  // 边界：写入溢价大于读取节省时最低为 0；空定价返回 0
  assert.equal(calculateCacheSavingsUsd(100_000, 1_000_000, {
    model: 'test',
    input: 4,
    output: 20,
    cached: 0.2,
    cacheWrite: 6,
  }), 0);
  assert.equal(calculateCacheSavingsUsd(100_000, 0, null), 0);

  const projected = projectSingleUsagePeriod({
    today: {
      totals: { input_tokens: 1000, output_tokens: 500, cached_tokens: 2000, total_tokens: 3500, request_count: 1 },
      estimated_usd: 0.1,
      cache_savings_usd: 0.25,
      by_model: [
        {
          model: 'gemini-4-carbon',
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 2000,
          total_tokens: 3500,
          request_count: 1,
          estimated_usd: 0.1,
          cache_savings_usd: 0.25,
          priced: true,
        },
      ],
    },
    last_7_days: { totals: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, request_count: 0 }, estimated_usd: 0, by_model: [] },
    last_30_days: { totals: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, request_count: 0 }, estimated_usd: 0, by_model: [] },
    all_time: { totals: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, request_count: 0 }, estimated_usd: 0, by_model: [] },
    daily_trends: [],
    today_hourly: [],
    databases_scanned: 1,
    generations_scanned: 1,
    skipped_large_records: 0,
    generated_at: 1,
  }, 'today');
  assert.equal(projected.summary.cacheSavingsUsd, 0.25);
  assert.equal(projected.summary.cache_savings_usd, 0.25);
  assert.equal(projected.byModel[0].cacheSavingsUsd, 0.25);
});

test('checkQuotaResetNotification 状态机与防误报行为正确', async () => {
  resetQuotaResetTrackerForTests();
  const alerts = [];
  const deps = {
    enabled: () => true,
    send: (title, body) => alerts.push({ title, body }),
  };
  let mockAccounts = [
    {
      email: 'dev@example.com',
      quotaGroups: [
        {
          key: 'gemini',
          displayName: 'Gemini',
          windows: [
            { period: '5h', known: true, remaining: 0.2, resetTime: '2026-12-24T16:00:00Z' },
          ],
        },
      ],
    },
  ];
  const fakeBackend = {
    async accountList() {
      return { accounts: mockAccounts };
    },
  };

  const t0 = Date.parse('2026-12-24T15:00:00Z');
  // 1) 首次冷启动只建基线，不误报
  assert.equal(await checkQuotaResetNotification(fakeBackend, deps, true, t0), false);
  assert.equal(alerts.length, 0);

  // 2) 低水位 (0.2) 恢复到高水位 (1.0) 且重置时间推进 -> 触发一次通知
  mockAccounts[0].quotaGroups[0].windows[0] = { period: '5h', known: true, remaining: 1.0, resetTime: '2026-12-24T21:00:00Z' };
  assert.equal(await checkQuotaResetNotification(fakeBackend, deps, true, t0 + 60_000), true);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /重置恢复/);
  assert.match(alerts[0].body, /100%/);

  // 3) 同一周期重复轮询不再重复轰炸
  assert.equal(await checkQuotaResetNotification(fakeBackend, deps, true, t0 + 120_000), false);
  assert.equal(alerts.length, 1);

  // 4) 微幅波动（0.92 -> 1.0）不误报
  mockAccounts[0].quotaGroups[0].windows[0] = { period: '5h', known: true, remaining: 0.92, resetTime: '2026-12-25T02:00:00Z' };
  assert.equal(await checkQuotaResetNotification(fakeBackend, deps, true, t0 + 180_000), false);
  mockAccounts[0].quotaGroups[0].windows[0] = { period: '5h', known: true, remaining: 1.0, resetTime: '2026-12-25T07:00:00Z' };
  assert.equal(await checkQuotaResetNotification(fakeBackend, deps, true, t0 + 240_000), false);
  assert.equal(alerts.length, 1);

  // 5) 开关关闭时静默
  mockAccounts[0].quotaGroups[0].windows[0] = { period: '5h', known: true, remaining: 0.1, resetTime: '2026-12-25T10:00:00Z' };
  await checkQuotaResetNotification(fakeBackend, deps, true, t0 + 300_000);
  mockAccounts[0].quotaGroups[0].windows[0] = { period: '5h', known: true, remaining: 1.0, resetTime: '2026-12-25T15:00:00Z' };
  assert.equal(await checkQuotaResetNotification(fakeBackend, deps, false, t0 + 360_000), false);
  assert.equal(alerts.length, 1);
});

test('Backend 持久化 quotaResetNotifyEnabled 并静默兼容历史汉化配置字段', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agbox-v024-'));
  try {
    // 模拟旧版用户本地配置：含有已移除的 translationEnabled / autoDictionarySync 历史字段
    writeFileSync(
      join(dir, 'runtime-preferences.json'),
      JSON.stringify({
        language: 'zh-Hans',
        hudEnabled: true,
        skinEnhance: true,
        translationEnabled: false,
        autoDictionarySync: true,
      }),
      'utf8',
    );
    const backend = new Backend({ stateDir: dir });
    const cfg = await backend.config();
    assert.equal(cfg.language, 'zh-Hans');
    assert.equal(cfg.hudEnabled, true);
    assert.equal(cfg.skinEnhance, true);
    assert.equal(cfg.quotaResetNotifyEnabled, true);
    assert.equal('translationEnabled' in cfg, false);
    assert.equal('autoDictionarySync' in cfg, false);

    await backend.savePreferences({ quotaResetNotifyEnabled: false });
    assert.equal((await backend.config()).quotaResetNotifyEnabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
