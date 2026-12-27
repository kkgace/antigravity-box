import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_KV_CACHE_TTL_SECONDS,
  DEFAULT_KV_CACHE_COOLING_SECONDS,
  DEFAULT_KV_CACHE_EXPIRING_SECONDS,
  CacheTtlTracker,
  computeCacheTtlState,
  extractLastModelCompletedAtMs,
  formatCacheTtlCompact,
} from '../dist/core/hud/cache-ttl-tracker.js';
import {
  DEFAULT_TTFT_SLOW_SECONDS,
  DEFAULT_TTFT_STALLED_SECONDS,
  classifyHudFailure,
  classifyTtftWait,
  extractLatestTtftFromSteps,
} from '../dist/core/hud/failure-classifier.js';
import {
  buildConversationHudMetrics,
  formatLocalResetTime,
  computeWeeklyQuotaPace,
} from '../dist/core/hud/metrics-builder.js';
import { HUD_TELEMETRY_I18N, hudText } from '../runtime/hud-i18n.js';
import {
  computeHudCacheTtlSnapshot,
  formatHudLocalResetTime,
  computeHudWeeklyPace,
} from '../runtime/hud-format.js';
import { computeQuotaPaceTickPercent } from '../runtime/hud-popover.js';
import { hudInstanceApplyMetricsToDom } from '../runtime/hud-instance-render.js';
import { unregisterSharedCacheTtlClock } from '../runtime/hud-clock.js';
import {
  HUD_DOM_PROBE_SCHEMA_VERSION,
  HUD_CRITICAL_SELECTOR_SPECS,
  runDomSelectorSelfCheck,
  getLastDomSelectorHealthReport,
  discoverPaneViewsInDocument,
  resolveComposerElementFromDom,
  resolveActiveModelFromDom,
  resolveActiveModelCapacityFromDom,
} from '../runtime/hud-dom-probe.js';

// ---------------------------------------------------------------------------
// 1. KV-Cache 5 分钟 TTL 倒计时状态机
// ---------------------------------------------------------------------------

test('KV-Cache TTL state machine covers idle / hot / cooling / expiring / expired boundaries', () => {
  assert.equal(DEFAULT_KV_CACHE_TTL_SECONDS, 300);
  assert.equal(DEFAULT_KV_CACHE_COOLING_SECONDS, 60);
  assert.equal(DEFAULT_KV_CACHE_EXPIRING_SECONDS, 15);

  const idle = computeCacheTtlState(null, 1_700_000_000_000);
  assert.equal(idle.phase, 'idle');
  assert.equal(idle.formattedCompact, '—');
  assert.equal(idle.remainingSeconds, 0);
  assert.equal(idle.remainingPct, 0);

  const baseMs = 1_750_000_000_000;

  // 刚完成（剩余 300s -> hot）
  const atStart = computeCacheTtlState(baseMs, baseMs);
  assert.equal(atStart.phase, 'hot');
  assert.equal(atStart.remainingSeconds, 300);
  assert.equal(atStart.remainingPct, 100);
  assert.equal(atStart.formattedCompact, '5:00');
  assert.equal(atStart.expiresAtMs, baseMs + 300_000);

  // 剩余 61s -> 仍为 hot
  const hotEdge = computeCacheTtlState(baseMs, baseMs + 239_000);
  assert.equal(hotEdge.phase, 'hot');
  assert.equal(hotEdge.remainingSeconds, 61);
  assert.equal(hotEdge.formattedCompact, '1:01');

  // 边界：剩余恰好 60s -> cooling（黄）
  const coolingEdge = computeCacheTtlState(baseMs, baseMs + 240_000);
  assert.equal(coolingEdge.phase, 'cooling');
  assert.equal(coolingEdge.remainingSeconds, 60);
  assert.equal(coolingEdge.remainingPct, 20);
  assert.equal(coolingEdge.formattedCompact, '1:00');

  // 剩余 16s -> cooling
  const coolingLow = computeCacheTtlState(baseMs, baseMs + 284_000);
  assert.equal(coolingLow.phase, 'cooling');
  assert.equal(coolingLow.formattedCompact, '0:16');

  // 边界：剩余恰好 15s -> expiring（红）
  const expiringEdge = computeCacheTtlState(baseMs, baseMs + 285_000);
  assert.equal(expiringEdge.phase, 'expiring');
  assert.equal(expiringEdge.remainingSeconds, 15);
  assert.equal(expiringEdge.remainingPct, 5);
  assert.equal(expiringEdge.formattedCompact, '0:15');

  // 剩余 0.4s -> expiring 且向上取整为 0:01（避免提前显示 0:00）
  const subSecond = computeCacheTtlState(baseMs, baseMs + 299_600);
  assert.equal(subSecond.phase, 'expiring');
  assert.equal(subSecond.formattedCompact, '0:01');

  // 边界：恰好 300s / 超出 300s -> expired
  const exactExpired = computeCacheTtlState(baseMs, baseMs + 300_000);
  assert.equal(exactExpired.phase, 'expired');
  assert.equal(exactExpired.remainingSeconds, 0);
  assert.equal(exactExpired.remainingPct, 0);
  assert.equal(exactExpired.formattedCompact, '0:00');
  assert.equal(exactExpired.formattedZh, '已过期');
  assert.equal(exactExpired.formattedEn, 'Expired');

  const pastExpired = computeCacheTtlState(baseMs, baseMs + 900_000);
  assert.equal(pastExpired.phase, 'expired');
  assert.equal(pastExpired.remainingSeconds, 0);

  // 墙钟小幅回拨（nowMs < baseMs）安全夹紧至 ttlSeconds
  const clockSkew = computeCacheTtlState(baseMs, baseMs - 5_000);
  assert.equal(clockSkew.phase, 'hot');
  assert.equal(clockSkew.elapsedSeconds, 0);
  assert.equal(clockSkew.remainingSeconds, 300);

  // 自定义 TTL 与阈值
  const custom = computeCacheTtlState(baseMs, baseMs + 140_000, {
    ttlSeconds: 180,
    coolingRemainingSeconds: 45,
    expiringRemainingSeconds: 10,
  });
  assert.equal(custom.phase, 'cooling');
  assert.equal(custom.remainingSeconds, 40);
  assert.equal(custom.formattedCompact, '0:40');

  assert.equal(formatCacheTtlCompact(0, 'expired'), '0:00');
  assert.equal(formatCacheTtlCompact(120, 'idle'), '—');
});

test('CacheTtlTracker handles completions, model switches, and client parity', () => {
  const tracker = new CacheTtlTracker({ ttlSeconds: 300 });
  assert.equal(tracker.snapshot(1_750_000_000_000).phase, 'idle');

  const t0 = 1_750_000_000_000;
  tracker.recordCompletion(t0, 'claude-sonnet-4-5');
  const s1 = tracker.snapshot(t0 + 250_000);
  assert.equal(s1.phase, 'cooling');
  assert.equal(s1.remainingSeconds, 50);

  // 同模型不清空缓存锚点
  tracker.onModelSwitch('claude-sonnet-4-5');
  assert.equal(tracker.snapshot(t0 + 250_000).phase, 'cooling');

  // 切换不同模型清空缓存锚点 -> idle
  tracker.onModelSwitch('gemini-2.5-pro');
  assert.equal(tracker.snapshot(t0 + 251_000).phase, 'idle');

  // 客户端 runtime/hud-format.js 快照与核心状态机结果完全对齐
  const clientSnap = computeHudCacheTtlSnapshot(
    {
      lastCompletedAtMs: t0,
      ttlSeconds: 300,
      coolingRemainingSeconds: 60,
      expiringRemainingSeconds: 15,
    },
    t0 + 286_000
  );
  assert.equal(clientSnap.phase, 'expiring');
  assert.equal(clientSnap.remainingSeconds, 14);
  assert.equal(clientSnap.formattedCompact, '0:14');

  // extractLastModelCompletedAtMs 忽略相对小整数模拟时间戳，仅取合法 Unix 纪元
  assert.equal(
    extractLastModelCompletedAtMs([{ stepType: 15, status: 3, endTimeSeconds: 105 }]),
    null
  );
  assert.equal(
    extractLastModelCompletedAtMs([
      { stepType: 14, status: 3, endTimeSeconds: 1_750_000_010 },
      { stepType: 15, status: 3, finishedGeneratingSeconds: 1_750_000_020 },
      { stepType: 15, status: 2, startTimeSeconds: 1_750_000_030 },
    ]),
    1_750_000_020_000
  );
});

// ---------------------------------------------------------------------------
// 2. 失败分类器（7 类全覆盖 + 零敏感泄露）与 TTFT 慢等待分级
// ---------------------------------------------------------------------------

test('classifyHudFailure accurately classifies all 7 failure categories without leaking sensitive payloads', () => {
  assert.equal(classifyHudFailure(null).hasFailure, false);
  assert.equal(classifyHudFailure({}).category, 'none');

  const cases = [
    { input: { httpStatus: 429, errorMessage: 'Too Many Requests' }, expected: 'rate_limit_429', retryable: true },
    { input: { errorCode: 'RESOURCE_EXHAUSTED', errorMessage: 'rate limit rpm exceeded' }, expected: 'rate_limit_429', retryable: true },
    { input: { httpStatus: 429, errorMessage: 'insufficient_quota: weekly quota exceeded' }, expected: 'quota_exhausted', retryable: false },
    { input: { errorMessage: '当前模型配额已耗尽，请切换账号' }, expected: 'quota_exhausted', retryable: false },
    { input: { httpStatus: 504, errorMessage: 'Gateway Timeout' }, expected: 'timeout', retryable: true },
    { input: { errorCode: 'ETIMEDOUT', errorMessage: 'DEADLINE_EXCEEDED waiting for stream' }, expected: 'timeout', retryable: true },
    { input: { errorCode: 'ECONNRESET', errorMessage: 'socket hang up while reading stream' }, expected: 'network_disconnect', retryable: true },
    { input: { stepStatus: 12 }, expected: 'network_disconnect', retryable: true },
    { input: { httpStatus: 401, errorMessage: 'Unauthorized: invalid_api_key' }, expected: 'auth_verify', retryable: false },
    { input: { errorMessage: 'Account verification required (captcha / 扫码验证)' }, expected: 'auth_verify', retryable: false },
    { input: { httpStatus: 503, errorMessage: 'Service Unavailable: upstream overloaded' }, expected: 'server_error', retryable: true },
    { input: { httpStatus: 500, errorMessage: 'Internal Server Error' }, expected: 'server_error', retryable: true },
    { input: { hasError: true, errorMessage: 'unexpected exotic fault 999' }, expected: 'unknown', retryable: true },
    { input: { stepStatus: 7 }, expected: 'unknown', retryable: true },
  ];

  for (const tc of cases) {
    const res = classifyHudFailure(tc.input);
    assert.equal(res.hasFailure, true);
    assert.equal(res.category, tc.expected, `Expected ${tc.expected} for ${JSON.stringify(tc.input)}`);
    assert.equal(res.retryable, tc.retryable);
    assert.ok(res.badgeZh.length > 0 && res.badgeEn.length > 0);
    assert.ok(res.labelZh.length > 0 && res.labelEn.length > 0);
    assert.ok(res.hintZh.length > 0 && res.hintEn.length > 0);
  }

  // 严格安全校验：原始报错中的 Bearer Token / API Key / 邮箱 / URL 查询参数绝不出现在分类结果中
  const secretToken = 'sk-ant-api03-SUPER_SECRET_KEY_987654321';
  const secretEmail = 'alice.private@corp.example.com';
  const secretUrl = 'https://proxy.internal/v1?access_token=tok_xyz_secret';
  const classified = classifyHudFailure({
    httpStatus: 401,
    errorCode: 'ERR_AUTH_BEARER_EXPIRED',
    errorMessage: `Bearer ${secretToken} rejected for ${secretEmail} at ${secretUrl}`,
  });
  const serialized = JSON.stringify(classified);
  assert.equal(classified.category, 'auth_verify');
  assert.equal(classified.httpStatus, 401);
  assert.equal(serialized.includes(secretToken), false);
  assert.equal(serialized.includes(secretEmail), false);
  assert.equal(serialized.includes(secretUrl), false);
  assert.equal(serialized.includes('ERR_AUTH_BEARER_EXPIRED'), false);
});

test('classifyTtftWait and extractLatestTtftFromSteps grade normal / slow / stalled correctly', () => {
  assert.equal(DEFAULT_TTFT_SLOW_SECONDS, 5);
  assert.equal(DEFAULT_TTFT_STALLED_SECONDS, 15);

  assert.equal(classifyTtftWait(null).grade, 'idle');
  assert.equal(classifyTtftWait(NaN).grade, 'idle');

  const normal = classifyTtftWait(2.4);
  assert.equal(normal.grade, 'normal');
  assert.equal(normal.badgeZh, '');
  assert.equal(normal.badgeEn, '');

  const slow = classifyTtftWait(5.0);
  assert.equal(slow.grade, 'slow');
  assert.match(slow.badgeZh, /首字慢/);
  assert.match(slow.badgeEn, /Slow/);

  const stalled = classifyTtftWait(15.2);
  assert.equal(stalled.grade, 'stalled');
  assert.match(stalled.badgeZh, /首字卡顿/);
  assert.match(stalled.badgeEn, /Stall/);

  // 自定义阈值
  const customStalled = classifyTtftWait(8.5, { slowSeconds: 3, stalledSeconds: 8 });
  assert.equal(customStalled.grade, 'stalled');

  // 流式在途首字等待提取
  const nowSec = 1_750_000_100;
  const inFlight = extractLatestTtftFromSteps(
    [{ stepType: 15, status: 2, startTimeSeconds: nowSec - 18 }],
    { isStreaming: true, nowSeconds: nowSec }
  );
  assert.equal(inFlight.isWaitingFirstToken, true);
  assert.equal(inFlight.grade, 'stalled');
  assert.equal(inFlight.seconds, 18);

  // 已完结模型步 TTFT 提取
  const completed = extractLatestTtftFromSteps(
    [
      { stepType: 15, status: 3, generation: { timeToFirstTokenSeconds: 1.2 } },
      { stepType: 15, status: 3, generation: { timeToFirstTokenSeconds: 7.4 } },
    ],
    { isStreaming: false, nowSeconds: nowSec }
  );
  assert.equal(completed.isWaitingFirstToken, false);
  assert.equal(completed.grade, 'slow');
  assert.equal(completed.seconds, 7.4);
});

// ---------------------------------------------------------------------------
// 3. 精确本地重置时刻（含当日、跨午夜次日、跨多日与已重置）
// ---------------------------------------------------------------------------

test('formatLocalResetTime handles same-day, cross-midnight tomorrow, multi-day, and overdue in local timezone', () => {
  // 同日：本地 10:00 -> 当日 14:40
  const sameDayNow = new Date(2026, 11, 27, 10, 0, 0).getTime();
  const sameDayTarget = new Date(2026, 11, 27, 14, 40, 0).getTime();
  const rSame = formatLocalResetTime(sameDayTarget, sameDayNow);
  assert.ok(rSame);
  assert.equal(rSame.dayOffset, 0);
  assert.equal(rSame.isCrossDay, false);
  assert.equal(rSame.localClock, '14:40');
  assert.equal(rSame.formattedZh, '4h 40m (14:40)');
  assert.equal(rSame.formattedEn, '4h 40m (14:40)');

  // 跨午夜次日：本地 23:15 -> 次日 00:45（虽仅隔 1h30m，但严格按本机自然日识别为跨日/明日）
  const nightNow = new Date(2026, 11, 27, 23, 15, 0).getTime();
  const nextMorning = new Date(2026, 11, 28, 0, 45, 0).getTime();
  const rCross = formatLocalResetTime(nextMorning, nightNow);
  assert.ok(rCross);
  assert.equal(rCross.dayOffset, 1);
  assert.equal(rCross.isCrossDay, true);
  assert.equal(rCross.localClock, '00:45');
  assert.equal(rCross.formattedZh, '1h 30m (明日 00:45)');
  assert.equal(rCross.formattedEn, '1h 30m (Tmrw 00:45)');

  // 跨多日（如 7 天配额重置）
  const multiDayTarget = new Date(2026, 11, 31, 9, 5, 0).getTime();
  const rMulti = formatLocalResetTime(multiDayTarget, sameDayNow);
  assert.ok(rMulti);
  assert.equal(rMulti.dayOffset, 4);
  assert.equal(rMulti.isCrossDay, true);
  assert.equal(rMulti.localClock, '09:05');
  assert.equal(rMulti.localLabelZh, '12/31 09:05');
  assert.match(rMulti.formattedZh, /3d 23h \(12\/31 09:05\)/);

  // 已重置
  const rOverdue = formatLocalResetTime(sameDayNow - 30_000, sameDayNow);
  assert.ok(rOverdue);
  assert.equal(rOverdue.isOverdue, true);
  assert.equal(rOverdue.formattedZh, '已重置');
  assert.equal(rOverdue.formattedEn, 'Reset');

  // 非法值返回 null
  assert.equal(formatLocalResetTime(null, sameDayNow), null);
  assert.equal(formatLocalResetTime('not-a-timestamp', sameDayNow), null);

  // 客户端 runtime/hud-format.js 格式化结果一致
  const clientCross = formatHudLocalResetTime(nextMorning, nightNow, 'zh-Hans');
  assert.ok(clientCross);
  assert.equal(clientCross.isCrossDay, true);
  assert.equal(clientCross.formatted, '1h 30m (明日 00:45)');
});

// ---------------------------------------------------------------------------
// 4. 7 天匀速配额基准刻度（expectedPct vs actualPct 偏差）
// ---------------------------------------------------------------------------

test('computeWeeklyQuotaPace computes expectedPct, actualPct, deltaPct, and steady pace status', () => {
  const sevenDaysMs = 7 * 86_400_000;
  const windowStartMs = new Date(2026, 11, 20, 0, 0, 0).getTime();
  const resetAtMs = windowStartMs + sevenDaysMs;
  const midWindowNow = windowStartMs + sevenDaysMs / 2; // 3.5d -> expectedPct = 50%

  // 消耗超前（actual 72% vs expected 50% -> +22% ahead）
  const ahead = computeWeeklyQuotaPace({ usedPct: 72, resetAt: resetAtMs }, midWindowNow);
  assert.ok(ahead);
  assert.equal(ahead.expectedPct, 50);
  assert.equal(ahead.actualPct, 72);
  assert.equal(ahead.deltaPct, 22);
  assert.equal(ahead.paceStatus, 'ahead');
  assert.equal(ahead.tickPositionPct, 50);
  assert.equal(ahead.expectedRemainingPct, 50);
  assert.equal(ahead.actualRemainingPct, 28);
  assert.equal(ahead.formattedDelta, '+22%');

  // 传入 remainingPct 视角（remaining 70% => used 30% vs expected 50% -> -20% behind/充裕）
  const behind = computeWeeklyQuotaPace({ remainingPct: 70, resetAt: resetAtMs }, midWindowNow);
  assert.ok(behind);
  assert.equal(behind.actualPct, 30);
  assert.equal(behind.deltaPct, -20);
  assert.equal(behind.paceStatus, 'behind');
  assert.equal(behind.formattedDelta, '-20%');

  // 匀速区间（±5% 内）
  const onPace = computeWeeklyQuotaPace({ usedPct: 53, resetAt: resetAtMs }, midWindowNow);
  assert.ok(onPace);
  assert.equal(onPace.paceStatus, 'on_pace');

  // 周期起点与终点边界夹紧
  const atStart = computeWeeklyQuotaPace({ usedPct: 2, resetAt: resetAtMs }, windowStartMs - 10_000);
  assert.ok(atStart);
  assert.equal(atStart.expectedPct, 0);

  const atEnd = computeWeeklyQuotaPace({ usedPct: 95, resetAt: resetAtMs }, resetAtMs + 60_000);
  assert.ok(atEnd);
  assert.equal(atEnd.expectedPct, 100);

  // 客户端 runtime/hud-format.js 同步一致
  const clientPace = computeHudWeeklyPace({ usedPct: 72, resetAt: resetAtMs }, midWindowNow);
  assert.ok(clientPace);
  assert.equal(clientPace.expectedPct, 50);
  assert.equal(clientPace.deltaPct, 22);
  assert.equal(clientPace.paceStatus, 'ahead');
  assert.equal(computeQuotaPaceTickPercent(120), 100);
  assert.equal(computeQuotaPaceTickPercent(-5), 0);
});

// ---------------------------------------------------------------------------
// 5. buildConversationHudMetrics 集成 + 向后兼容 + Runtime 渲染校验
// ---------------------------------------------------------------------------

test('buildConversationHudMetrics populates telemetry cleanly while preserving backward compatibility', () => {
  const nowMs = new Date(2026, 11, 27, 23, 0, 0).getTime();
  const completedSec = Math.floor((nowMs - 250_000) / 1000); // 4m10s ago -> 50s remaining -> cooling
  const reset5h = new Date(2026, 11, 28, 1, 30, 0).getTime(); // cross-midnight tomorrow
  const reset7d = nowMs + 3.5 * 86_400_000; // halfway through 7d window

  const metrics = buildConversationHudMetrics({
    conversationId: 'conv-v040-test',
    nowMs,
    isStreaming: false,
    latestError: { httpStatus: 429, errorMessage: 'Too Many Requests' },
    quota: {
      fiveHour: { remainingPct: 40, resetAt: reset5h },
      weekly: { usedPct: 75, resetAt: reset7d },
    },
    steps: [
      { stepType: 14, status: 3, startTimeSeconds: completedSec - 12, endTimeSeconds: completedSec - 12 },
      {
        stepType: 15,
        status: 3,
        startTimeSeconds: completedSec - 10,
        endTimeSeconds: completedSec,
        finishedGeneratingSeconds: completedSec,
        rawInputTokens: 2_000,
        cachedReadTokens: 48_000,
        outputTokens: 600,
        hasUsage: true,
        generation: {
          timeToFirstTokenSeconds: 6.4,
          streamingDurationSeconds: 3.6,
          modelDisplayName: 'Claude Sonnet 4.5',
        },
      },
    ],
  });

  // 既有字段完整向后兼容
  assert.equal(metrics.session.turns, 1);
  assert.equal(metrics.tokens.totalTokens, 50_600);
  assert.ok(metrics.diagnostics);

  // 新增 telemetry 字段准确就绪
  assert.ok(metrics.telemetry);
  assert.equal(metrics.telemetry.cacheTtl.phase, 'cooling');
  assert.equal(metrics.telemetry.cacheTtl.remainingSeconds, 50);
  assert.equal(metrics.telemetry.ttft.grade, 'slow');
  assert.equal(metrics.telemetry.ttft.seconds, 6.4);
  assert.equal(metrics.telemetry.failure.hasFailure, true);
  assert.equal(metrics.telemetry.failure.category, 'rate_limit_429');
  assert.equal(metrics.telemetry.quota?.fiveHour?.reset?.isCrossDay, true);
  assert.equal(metrics.telemetry.quota?.fiveHour?.reset?.localClock, '01:30');
  assert.equal(metrics.telemetry.quota?.weekly?.pace?.expectedPct, 50);
  assert.equal(metrics.telemetry.quota?.weekly?.pace?.actualPct, 75);
  assert.equal(metrics.telemetry.quota?.weekly?.pace?.paceStatus, 'ahead');
});

test('HUD_TELEMETRY_I18N has exact zh-Hans/en key parity and runtime renderer updates v0.4.0 telemetry nodes', () => {
  const zhKeys = Object.keys(HUD_TELEMETRY_I18N['zh-Hans']).sort();
  const enKeys = Object.keys(HUD_TELEMETRY_I18N.en).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.equal(hudText('zh-Hans', 'lblCacheTtl'), 'KV-Cache 有效期');
  assert.equal(hudText('en', 'lblCacheTtl'), 'KV-Cache TTL');

  // 构造轻量 DOM Mock 验证 hudInstanceApplyMetricsToDom 创建并填充全部 v0.4.0 节点
  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.className = '';
      this.textContent = '';
      this.style = {};
      this.attrs = new Map();
      this.children = [];
      this.classSet = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => this.classSet.add(n)),
        remove: (...names) => names.forEach((n) => this.classSet.delete(n)),
        toggle: (n, force) => {
          const on = force !== undefined ? Boolean(force) : !this.classSet.has(n);
          if (on) this.classSet.add(n);
          else this.classSet.delete(n);
        },
        contains: (n) => this.classSet.has(n),
      };
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
  }

  const bySelector = new Map();
  const register = (sel, el) => {
    bySelector.set(sel, el);
    return el;
  };
  const doc = {
    createElement: (tag) => new FakeEl(tag),
  };

  const capSession = register('.capsule-session', new FakeEl('button'));
  const capTokens = register('.capsule-tokens', new FakeEl('button'));
  const capContext = register('.capsule-context', new FakeEl('button'));
  register('.hud-container', new FakeEl('div'));
  register('#hud-txt-session .hud-turns', new FakeEl('span'));
  register('#hud-txt-session .hud-turn-dur', new FakeEl('span'));
  register('#hud-txt-session .hud-speed', new FakeEl('span'));
  register('#hud-txt-tokens .hud-tok-total', new FakeEl('span'));
  register('#hud-txt-tokens .hud-cache-prefix', new FakeEl('span'));
  register('#hud-txt-tokens .hud-cache-label', new FakeEl('span'));
  register('#hud-txt-tokens .hud-cache-val', new FakeEl('span'));
  const bustBadge = register('#hud-cache-bust-badge', new FakeEl('span'));
  capTokens.appendChild(bustBadge);
  register('#hud-popover-session', new FakeEl('div'));
  register('#hud-popover-session .hud-popover-grid', new FakeEl('div'));
  register('#hud-popover-tokens', new FakeEl('div'));
  register('#hud-popover-tokens .hud-popover-grid', new FakeEl('div'));
  const tokensInner = register('#hud-popover-tokens .hud-popover-inner', new FakeEl('div'));
  const tokensAdvice = register('#hud-tokens-advice-note', new FakeEl('div'));
  tokensInner.appendChild(tokensAdvice);
  register('#hud-popover-context', new FakeEl('div'));

  const findInTree = (node, id) => {
    if (!node) return null;
    if (node.id === id) return node;
    for (const ch of node.children || []) {
      const hit = findInTree(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  const shadow = {
    ownerDocument: doc,
    querySelector: (sel) => {
      if (bySelector.has(sel)) return bySelector.get(sel);
      if (sel.startsWith('#') && !sel.includes(' ')) {
        const id = sel.slice(1);
        for (const root of bySelector.values()) {
          const hit = findInTree(root, id);
          if (hit) return hit;
        }
      }
      return null;
    },
  };

  const inst = {
    shadow,
    host: { ownerDocument: doc, isConnected: true, getAttribute: () => 'dark' },
    hostMountedInDom: false,
    locale: 'zh-Hans',
    languageMode: 'zh-Hans',
    isDarkTheme: true,
    activePopoverId: null,
    t: (k, p) => hudText('zh-Hans', k, p),
    getShadowEl: (sel) => shadow.querySelector(sel),
    getShadowCapsules: () => [capSession, capTokens, capContext],
    syncStreamingClass: () => {},
    isAwaitingPostIdleNewTurnFlush: () => false,
    syncTurnClock: () => {},
    capPostIdleBackendTurnSec: (v) => v,
    isSameOrMigratedFirstTurn: () => false,
    formatCompactTurnDuration: (sec) => `本轮 ${Math.round(sec)}s`,
    setTurnDurationText: () => {},
    syncSubagentTagElement: () => {},
    renderModelStagesList: () => {},
    buildSessionReadoutForAria: () => '1轮',
    repositionActivePopover: () => {},
  };

  const nowMs = Date.now();
  const liveMetrics = buildConversationHudMetrics({
    conversationId: 'conv-dom-render',
    nowMs,
    latestError: { httpStatus: 503, errorMessage: 'Service Unavailable' },
    quota: {
      fiveHour: { remainingPct: 60, resetAt: nowMs + 2 * 3_600_000 },
      weekly: { usedPct: 70, resetAt: nowMs + 3.5 * 86_400_000 },
    },
    steps: [
      {
        stepType: 15,
        status: 3,
        finishedGeneratingSeconds: Math.floor((nowMs - 30_000) / 1000),
        rawInputTokens: 1_000,
        cachedReadTokens: 19_000,
        outputTokens: 300,
        hasUsage: true,
        generation: { timeToFirstTokenSeconds: 16.5, streamingDurationSeconds: 2.0 },
      },
    ],
  });

  hudInstanceApplyMetricsToDom(inst, liveMetrics);

  const ttlBadge = shadow.querySelector('#hud-cache-ttl-badge');
  const ttftBadge = shadow.querySelector('#hud-ttft-badge');
  const failureBadge = shadow.querySelector('#hud-failure-badge');
  const paceTick = shadow.querySelector('#hud-weekly-pace-tick');
  const quotaSec = shadow.querySelector('#hud-quota-section');

  assert.ok(ttlBadge && !ttlBadge.hasAttribute('hidden'));
  assert.equal(ttlBadge.getAttribute('data-ttl-phase'), 'hot');
  assert.ok(ttftBadge && !ttftBadge.hasAttribute('hidden'));
  assert.equal(ttftBadge.getAttribute('data-ttft-grade'), 'stalled');
  assert.ok(failureBadge && !failureBadge.hasAttribute('hidden'));
  assert.equal(failureBadge.getAttribute('data-failure-category'), 'server_error');
  assert.ok(quotaSec && !quotaSec.hasAttribute('hidden'));
  assert.ok(paceTick && paceTick.style.left === '50%');

  // 切换到 unavailable 时所有 v0.4.0 徽标与配额区自动静默隐藏并停止倒计时器
  hudInstanceApplyMetricsToDom(inst, { ...liveMetrics, availability: 'unavailable' });
  assert.equal(ttlBadge.hasAttribute('hidden'), true);
  assert.equal(ttftBadge.hasAttribute('hidden'), true);
  assert.equal(failureBadge.hasAttribute('hidden'), true);
  assert.equal(quotaSec.hasAttribute('hidden'), true);

  unregisterSharedCacheTtlClock(inst);
});

// ---------------------------------------------------------------------------
// 6. DOM 选择器自检与静默降级结构化报告（供 core/doctor.ts 集成）
// ---------------------------------------------------------------------------

test('runDomSelectorSelfCheck reports ok / degraded / broken and degrades silently on throwing host DOM', () => {
  assert.equal(HUD_DOM_PROBE_SCHEMA_VERSION, 1);
  assert.ok(HUD_CRITICAL_SELECTOR_SPECS.length >= 5);

  // 场景 A：全部关键选择器主链路命中 -> ok
  const healthyDoc = {
    querySelectorAll: () => [{}],
  };
  const okReport = runDomSelectorSelfCheck(healthyDoc, { nowMs: 1_750_000_000_000 });
  assert.equal(okReport.schema, 1);
  assert.equal(okReport.checkedAt, 1_750_000_000_000);
  assert.equal(okReport.status, 'ok');
  assert.equal(okReport.degraded, false);
  assert.equal(okReport.hitRate, 1);
  assert.equal(okReport.requiredHitRate, 1);
  assert.deepEqual(okReport.degradedReasons, []);
  assert.equal(getLastDomSelectorHealthReport(), okReport);

  // 场景 B：必选主选择器失配但回退选择器命中 -> degraded
  const fallbackDoc = {
    querySelectorAll: (sel) => {
      if (sel === '[data-testid="conversation-view"]') return [];
      if (sel === '[data-testid="agent-input-box"] > .surface-composer') return [];
      if (sel === '[data-testid="agent-input-box"]') return [{}];
      return [{}];
    },
  };
  const degradedReport = runDomSelectorSelfCheck(fallbackDoc, { nowMs: 1_750_000_001_000 });
  assert.equal(degradedReport.status, 'degraded');
  assert.equal(degradedReport.degraded, true);
  assert.equal(degradedReport.requiredHitRate, 1);
  assert.ok(degradedReport.degradedReasons.includes('fallback_used:pane.mainConversationView'));
  assert.ok(degradedReport.degradedReasons.includes('fallback_used:composer.surface'));
  const paneCheck = degradedReport.checks.find((c) => c.id === 'pane.mainConversationView');
  assert.equal(paneCheck?.matchedVia, 'fallback');
  assert.equal(paneCheck?.fallbackSelector, '[data-testid="agent-input-box"]');

  // 场景 C：必选选择器及全部回退均失配 -> broken
  const emptyDoc = {
    querySelectorAll: () => [],
  };
  const brokenReport = runDomSelectorSelfCheck(emptyDoc, { nowMs: 1_750_000_002_000 });
  assert.equal(brokenReport.status, 'broken');
  assert.equal(brokenReport.degraded, true);
  assert.equal(brokenReport.hitRate, 0);
  assert.equal(brokenReport.requiredHitRate, 0);
  assert.ok(brokenReport.degradedReasons.includes('missing_required_selector:pane.mainConversationView'));
  assert.ok(brokenReport.degradedReasons.includes('missing_required_selector:composer.surface'));

  // 场景 D：宿主 DOM 抛出异常 -> 严格静默降级、绝不抛出未捕获异常、不泄露原始异常文本
  const throwingDoc = {
    querySelectorAll: () => {
      const err = new SyntaxError('sensitive host DOM fragment sk-secret-123');
      throw err;
    },
  };
  const errReport = runDomSelectorSelfCheck(throwingDoc, { nowMs: 1_750_000_003_000 });
  assert.equal(errReport.status, 'broken');
  assert.equal(errReport.degraded, true);
  assert.ok(errReport.checks.every((c) => c.errorCode === 'SyntaxError'));
  assert.equal(JSON.stringify(errReport).includes('sk-secret-123'), false);

  // 其它 DOM 探针函数遇到抛错节点同样静默返回安全回退值，绝不抛出未捕获异常
  const hostileView = {
    getAttribute: () => {
      throw new Error('detached node');
    },
    querySelector: () => {
      throw new Error('mutated DOM');
    },
    querySelectorAll: () => {
      throw new Error('mutated DOM');
    },
  };
  assert.equal(resolveComposerElementFromDom(hostileView), null);
  assert.equal(resolveActiveModelFromDom(hostileView), '');
  assert.equal(resolveActiveModelCapacityFromDom(hostileView), undefined);

  // 全局 document 不可用时同样返回结构化 broken 报告且 discoverPaneViewsInDocument 返回 null
  const noDocReport = runDomSelectorSelfCheck(null, { nowMs: 1_750_000_004_000 });
  assert.equal(noDocReport.status, 'broken');
  assert.deepEqual(noDocReport.degradedReasons, ['document_unavailable']);
  assert.equal(discoverPaneViewsInDocument(), null);
});
