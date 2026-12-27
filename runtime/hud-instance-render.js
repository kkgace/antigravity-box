import { compactBarNumber, compactRate, compactUsd, durationText } from './hud-metric-format.js';
import { normalizeHudLocale } from './hud-i18n.js';
import { computeContextProgressColor } from './hud-color-theme.js';
import {
  isRawNumber,
  finiteNonNeg,
  finiteInt,
  monotonicNowMs,
  formatDetailCompactNumber,
  formatBarCompactCount,
  formatBarTokenCount,
  formatTokenCount,
  formatRateMetric,
  formatPopoverPercent,
  formatConciseStageModelName,
  formatPercent,
  formatDuration,
  computeHudCacheTtlSnapshot,
  formatHudLocalResetTime,
  computeHudWeeklyPace,
} from './hud-format.js';
import {
  resolveLiveClockMetrics,
  syncCacheTtlClockState,
  unregisterSharedCacheTtlClock,
} from './hud-clock.js';
import { computeQuotaPaceTickPercent } from './hud-popover.js';
import { renderUnavailableOrRemoteFallback } from './hud-templates.js';

/**
 * HudInstance DOM 指标渲染模块：将真实底层指标同步至三段胶囊与三张向上展开卡片。
 * 统一使用 hudInstance* 前缀，在经典 IIFE 中位于 hud-instance.js 之前加载。
 */

function resolveShadowOwnerDocument(inst) {
  const shadow = inst?.shadow;
  if (shadow?.ownerDocument && typeof shadow.ownerDocument.createElement === 'function') {
    return shadow.ownerDocument;
  }
  if (inst?.host?.ownerDocument && typeof inst.host.ownerDocument.createElement === 'function') {
    return inst.host.ownerDocument;
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    return document;
  }
  return null;
}

function ensureV040TelemetryDomNodes(inst) {
  if (!inst?.shadow) return;
  const doc = resolveShadowOwnerDocument(inst);
  if (!doc) return;
  const q = (sel) => inst.getShadowEl(sel);

  // 1. 会话胶囊：TTFT 慢等待徽标 & 失败分类徽标
  const sessionCapsule = q('.capsule-session');
  if (sessionCapsule && typeof sessionCapsule.appendChild === 'function') {
    if (!q('#hud-ttft-badge')) {
      const badge = doc.createElement('span');
      badge.className = 'hud-ttft-badge';
      badge.id = 'hud-ttft-badge';
      badge.setAttribute('hidden', '');
      sessionCapsule.appendChild(badge);
    }
    if (!q('#hud-failure-badge')) {
      const badge = doc.createElement('span');
      badge.className = 'hud-failure-badge';
      badge.id = 'hud-failure-badge';
      badge.setAttribute('hidden', '');
      sessionCapsule.appendChild(badge);
    }
  }

  // 2. Token 胶囊：KV-Cache 5 分钟 TTL 倒计时徽标
  const tokensCapsule = q('.capsule-tokens');
  if (tokensCapsule && typeof tokensCapsule.appendChild === 'function' && !q('#hud-cache-ttl-badge')) {
    const ttlBadge = doc.createElement('span');
    ttlBadge.className = 'hud-cache-ttl-badge';
    ttlBadge.id = 'hud-cache-ttl-badge';
    ttlBadge.setAttribute('hidden', '');
    const bustBadge = q('#hud-cache-bust-badge');
    if (bustBadge && typeof tokensCapsule.insertBefore === 'function') {
      tokensCapsule.insertBefore(ttlBadge, bustBadge);
    } else {
      tokensCapsule.appendChild(ttlBadge);
    }
  }

  // 3. Session Popover：最近请求失败分类行
  const sessionGrid = q('#hud-popover-session .hud-popover-grid');
  if (sessionGrid && typeof sessionGrid.appendChild === 'function' && !q('#row-failure-status')) {
    const row = doc.createElement('div');
    row.className = 'hud-popover-row';
    row.id = 'row-failure-status';
    row.setAttribute('hidden', '');
    const lbl = doc.createElement('span');
    lbl.className = 'hud-popover-label';
    lbl.id = 'lbl-failure-status';
    const val = doc.createElement('span');
    val.className = 'hud-popover-val hud-failure-val';
    val.id = 'val-failure-status';
    row.appendChild(lbl);
    row.appendChild(val);
    sessionGrid.appendChild(row);
  }

  // 4. Tokens Popover：KV-Cache TTL 行 + 精确本地重置时刻与 7 天匀速配额条
  const tokensGrid = q('#hud-popover-tokens .hud-popover-grid');
  if (tokensGrid && typeof tokensGrid.appendChild === 'function' && !q('#row-cache-ttl')) {
    const row = doc.createElement('div');
    row.className = 'hud-popover-row';
    row.id = 'row-cache-ttl';
    row.setAttribute('hidden', '');
    const lbl = doc.createElement('span');
    lbl.className = 'hud-popover-label';
    lbl.id = 'lbl-cache-ttl';
    const val = doc.createElement('span');
    val.className = 'hud-popover-val hud-ttl-val';
    val.id = 'val-cache-ttl';
    row.appendChild(lbl);
    row.appendChild(val);
    tokensGrid.appendChild(row);
  }

  const tokensInner = q('#hud-popover-tokens .hud-popover-inner');
  if (tokensInner && typeof tokensInner.appendChild === 'function' && !q('#hud-quota-section')) {
    const sec = doc.createElement('div');
    sec.className = 'hud-quota-section';
    sec.id = 'hud-quota-section';
    sec.setAttribute('hidden', '');

    const div = doc.createElement('div');
    div.className = 'hud-popover-divider-dashed';
    sec.appendChild(div);

    const grid = doc.createElement('div');
    grid.className = 'hud-popover-grid';

    const row5h = doc.createElement('div');
    row5h.className = 'hud-popover-row';
    row5h.id = 'row-quota-5h';
    row5h.setAttribute('hidden', '');
    const lbl5h = doc.createElement('span');
    lbl5h.className = 'hud-popover-label';
    lbl5h.id = 'lbl-quota-5h';
    const val5h = doc.createElement('span');
    val5h.className = 'hud-popover-val';
    val5h.id = 'val-quota-5h';
    row5h.appendChild(lbl5h);
    row5h.appendChild(val5h);
    grid.appendChild(row5h);

    const row7d = doc.createElement('div');
    row7d.className = 'hud-popover-row';
    row7d.id = 'row-quota-7d';
    row7d.setAttribute('hidden', '');
    const lbl7d = doc.createElement('span');
    lbl7d.className = 'hud-popover-label';
    lbl7d.id = 'lbl-quota-7d';
    const val7d = doc.createElement('span');
    val7d.className = 'hud-popover-val';
    val7d.id = 'val-quota-7d';
    row7d.appendChild(lbl7d);
    row7d.appendChild(val7d);
    grid.appendChild(row7d);

    sec.appendChild(grid);

    const paceWrap = doc.createElement('div');
    paceWrap.className = 'hud-weekly-pace-wrap';
    paceWrap.id = 'hud-weekly-pace-wrap';
    paceWrap.setAttribute('hidden', '');

    const track = doc.createElement('div');
    track.className = 'hud-quota-bar-track';
    track.id = 'hud-weekly-bar-track';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');

    const fill = doc.createElement('div');
    fill.className = 'hud-quota-bar-fill';
    fill.id = 'hud-weekly-bar-fill';
    track.appendChild(fill);

    const tick = doc.createElement('div');
    tick.className = 'hud-quota-pace-tick';
    tick.id = 'hud-weekly-pace-tick';
    track.appendChild(tick);

    paceWrap.appendChild(track);

    const meta = doc.createElement('div');
    meta.className = 'hud-weekly-pace-meta';
    const expSpan = doc.createElement('span');
    expSpan.className = 'hud-weekly-pace-expected';
    expSpan.id = 'hud-weekly-pace-expected';
    const statusSpan = doc.createElement('span');
    statusSpan.className = 'hud-pace-badge';
    statusSpan.id = 'hud-weekly-pace-status';
    meta.appendChild(expSpan);
    meta.appendChild(statusSpan);
    paceWrap.appendChild(meta);

    sec.appendChild(paceWrap);

    const adviceEl = q('#hud-tokens-advice-note');
    if (adviceEl && typeof tokensInner.insertBefore === 'function') {
      tokensInner.insertBefore(sec, adviceEl);
    } else {
      tokensInner.appendChild(sec);
    }
  }
}

function resolveFailureBadgeKey(category) {
  switch (category) {
    case 'rate_limit_429':
      return 'failureRateLimitBadge';
    case 'quota_exhausted':
      return 'failureQuotaBadge';
    case 'timeout':
      return 'failureTimeoutBadge';
    case 'network_disconnect':
      return 'failureNetworkBadge';
    case 'auth_verify':
      return 'failureAuthBadge';
    case 'server_error':
      return 'failureServerBadge';
    default:
      return 'failureUnknownBadge';
  }
}

function renderV040RealtimeTelemetry(inst, metrics, { locale, isZh, hasTelemetry, q, setTxt }) {
  const telemetry = hasTelemetry ? metrics?.telemetry : null;
  const sessionCapsule = q('.capsule-session');
  const tokensCapsule = q('.capsule-tokens');

  // A. KV-Cache 5 分钟 TTL 倒计时胶囊 + Popover 行
  const ttlBadge = q('#hud-cache-ttl-badge');
  const ttlRow = q('#row-cache-ttl');
  const ttlVal = q('#val-cache-ttl');
  setTxt('#lbl-cache-ttl', inst.t('lblCacheTtl'));
  const rawCacheTtl = telemetry?.cacheTtl;
  const ttlSnap = rawCacheTtl
    ? computeHudCacheTtlSnapshot(rawCacheTtl, Date.now())
    : { phase: 'idle', remainingSeconds: 0, remainingPct: 0, formattedCompact: '—', ttlSeconds: 300 };

  if (ttlBadge) {
    ttlBadge.classList?.remove('is-ttl-hot', 'is-ttl-cooling', 'is-ttl-expiring', 'is-ttl-expired');
    if (!hasTelemetry || ttlSnap.phase === 'idle') {
      ttlBadge.textContent = '';
      ttlBadge.setAttribute('hidden', '');
      ttlBadge.removeAttribute('data-ttl-phase');
      ttlBadge.removeAttribute('aria-label');
      tokensCapsule?.classList?.remove('has-cache-ttl');
    } else {
      ttlBadge.textContent =
        ttlSnap.phase === 'expired' ? inst.t('ttlExpiredText') : ttlSnap.formattedCompact;
      ttlBadge.classList?.add(`is-ttl-${ttlSnap.phase}`);
      ttlBadge.setAttribute('data-ttl-phase', ttlSnap.phase);
      const ariaKey =
        ttlSnap.phase === 'expired'
          ? 'ttlExpiredAria'
          : ttlSnap.phase === 'expiring'
          ? 'ttlExpiringAria'
          : ttlSnap.phase === 'cooling'
          ? 'ttlCoolingAria'
          : 'ttlHotAria';
      ttlBadge.setAttribute('aria-label', inst.t(ariaKey, { time: ttlSnap.formattedCompact }));
      ttlBadge.removeAttribute('hidden');
      tokensCapsule?.classList?.add('has-cache-ttl');
    }
  }
  if (ttlRow && ttlVal) {
    ttlVal.classList?.remove('is-ttl-hot', 'is-ttl-cooling', 'is-ttl-expiring', 'is-ttl-expired');
    if (!hasTelemetry || ttlSnap.phase === 'idle') {
      ttlRow.setAttribute('hidden', '');
      ttlVal.textContent = '—';
    } else {
      ttlRow.removeAttribute('hidden');
      if (ttlSnap.phase === 'expired') {
        ttlVal.textContent = inst.t('ttlExpiredText');
      } else {
        const stateKey =
          ttlSnap.phase === 'expiring'
            ? 'ttlExpiringLabel'
            : ttlSnap.phase === 'cooling'
            ? 'ttlCoolingLabel'
            : 'ttlHotLabel';
        ttlVal.textContent = `${ttlSnap.formattedCompact} · ${inst.t(stateKey)}`;
      }
      ttlVal.classList?.add(`is-ttl-${ttlSnap.phase}`);
    }
  }
  if (hasTelemetry && rawCacheTtl && ttlSnap.phase !== 'idle' && ttlSnap.phase !== 'expired') {
    syncCacheTtlClockState(inst, metrics);
  } else {
    unregisterSharedCacheTtlClock(inst);
  }

  // B. TTFT 慢等待分级徽标
  const ttftBadge = q('#hud-ttft-badge');
  const ttft = telemetry?.ttft;
  if (hasTelemetry && ttft?.isWaitingFirstToken && isRawNumber(ttft.seconds)) {
    inst.ttftWaitAnchor = {
      active: true,
      baseSeconds: ttft.seconds,
      anchorMs: monotonicNowMs(),
      slowSeconds: ttft.slowThresholdSeconds || 5,
      stalledSeconds: ttft.stalledThresholdSeconds || 15,
    };
  } else {
    inst.ttftWaitAnchor = null;
  }
  if (ttftBadge) {
    ttftBadge.classList?.remove('is-ttft-slow', 'is-ttft-stalled');
    if (
      hasTelemetry &&
      ttft &&
      (ttft.grade === 'slow' || ttft.grade === 'stalled') &&
      isRawNumber(ttft.seconds)
    ) {
      const rateStr = compactRate(ttft.seconds);
      const badgeText =
        (isZh ? ttft.badgeZh : ttft.badgeEn) ||
        inst.t(ttft.grade === 'stalled' ? 'ttftStalledBadge' : 'ttftSlowBadge', { sec: rateStr });
      ttftBadge.textContent = badgeText;
      ttftBadge.classList?.add(ttft.grade === 'stalled' ? 'is-ttft-stalled' : 'is-ttft-slow');
      ttftBadge.setAttribute('data-ttft-grade', ttft.grade);
      ttftBadge.setAttribute(
        'aria-label',
        inst.t(ttft.grade === 'stalled' ? 'ttftStalledAria' : 'ttftSlowAria', { sec: rateStr })
      );
      ttftBadge.removeAttribute('hidden');
      sessionCapsule?.classList?.add('has-ttft-alert');
    } else {
      ttftBadge.textContent = '';
      ttftBadge.setAttribute('hidden', '');
      ttftBadge.removeAttribute('data-ttft-grade');
      ttftBadge.removeAttribute('aria-label');
      sessionCapsule?.classList?.remove('has-ttft-alert');
    }
  }

  // C. 最近请求失败分类胶囊 + Session Popover 明细行（严格零敏感载荷）
  const failureBadge = q('#hud-failure-badge');
  const failureRow = q('#row-failure-status');
  const failureVal = q('#val-failure-status');
  setTxt('#lbl-failure-status', inst.t('lblFailureStatus'));
  const failure = telemetry?.failure;
  const hasFailure = Boolean(hasTelemetry && failure && failure.hasFailure && failure.category !== 'none');
  if (failureBadge) {
    failureBadge.classList?.remove('is-failure-warn', 'is-failure-error');
    if (hasFailure) {
      const badgeText =
        (isZh ? failure.badgeZh : failure.badgeEn) ||
        inst.t(resolveFailureBadgeKey(failure.category));
      const hintText = (isZh ? failure.hintZh : failure.hintEn) || '';
      const labelText = (isZh ? failure.labelZh : failure.labelEn) || badgeText;
      failureBadge.textContent = badgeText;
      failureBadge.classList?.add(failure.severity === 'warn' ? 'is-failure-warn' : 'is-failure-error');
      failureBadge.setAttribute('data-failure-category', String(failure.category));
      failureBadge.setAttribute('aria-label', hintText ? `${labelText}: ${hintText}` : labelText);
      failureBadge.setAttribute('title', hintText || labelText);
      failureBadge.removeAttribute('hidden');
      sessionCapsule?.classList?.add('has-failure-alert');
    } else {
      failureBadge.textContent = '';
      failureBadge.setAttribute('hidden', '');
      failureBadge.removeAttribute('data-failure-category');
      failureBadge.removeAttribute('aria-label');
      failureBadge.removeAttribute('title');
      sessionCapsule?.classList?.remove('has-failure-alert');
    }
  }
  if (failureRow && failureVal) {
    failureVal.classList?.remove('is-failure-warn', 'is-failure-error');
    if (hasFailure) {
      const labelText = (isZh ? failure.labelZh : failure.labelEn) || inst.t(resolveFailureBadgeKey(failure.category));
      const hintText = (isZh ? failure.hintZh : failure.hintEn) || '';
      failureVal.textContent = labelText;
      failureVal.classList?.add(failure.severity === 'warn' ? 'is-failure-warn' : 'is-failure-error');
      if (hintText) failureVal.setAttribute('title', hintText);
      else failureVal.removeAttribute('title');
      failureRow.removeAttribute('hidden');
    } else {
      failureRow.setAttribute('hidden', '');
      failureVal.textContent = '—';
      failureVal.removeAttribute('title');
    }
  }

  // D. 精确本地重置时刻 + 7 天匀速配额基准刻度线（Tokens Popover）
  const quotaSec = q('#hud-quota-section');
  const row5h = q('#row-quota-5h');
  const val5h = q('#val-quota-5h');
  const row7d = q('#row-quota-7d');
  const val7d = q('#val-quota-7d');
  const paceWrap = q('#hud-weekly-pace-wrap');
  const barTrack = q('#hud-weekly-bar-track');
  const barFill = q('#hud-weekly-bar-fill');
  const paceTick = q('#hud-weekly-pace-tick');
  const paceExpectedEl = q('#hud-weekly-pace-expected');
  const paceStatusEl = q('#hud-weekly-pace-status');

  setTxt('#lbl-quota-5h', inst.t('lblQuotaFiveHour'));
  setTxt('#lbl-quota-7d', inst.t('lblQuotaWeekly'));

  const quota = telemetry?.quota;
  const q5 = quota?.fiveHour;
  const q7 = quota?.weekly;

  const formatResetText = (resetObj) => {
    if (!resetObj) return '';
    if (typeof resetObj === 'object' && (resetObj.formattedZh || resetObj.formattedEn)) {
      return isZh ? (resetObj.formattedZh || '') : (resetObj.formattedEn || '');
    }
    const parsed = formatHudLocalResetTime(resetObj?.resetAtIso ?? resetObj?.resetAtMs ?? resetObj, Date.now(), locale);
    return parsed ? parsed.formatted : '';
  };

  let hasAnyQuota = false;
  if (row5h && val5h) {
    const r5 = formatResetText(q5?.reset);
    const pct5 = isRawNumber(q5?.usedPct) ? `${Math.round(q5.usedPct)}%` : '';
    if (hasTelemetry && (r5 || pct5)) {
      hasAnyQuota = true;
      val5h.textContent = pct5 && r5 ? `${pct5} · ${r5}` : (r5 || pct5);
      row5h.removeAttribute('hidden');
    } else {
      row5h.setAttribute('hidden', '');
      val5h.textContent = '—';
    }
  }

  if (row7d && val7d) {
    const r7 = formatResetText(q7?.reset);
    const pct7 = isRawNumber(q7?.usedPct) ? `${Math.round(q7.usedPct)}%` : '';
    if (hasTelemetry && (r7 || pct7)) {
      hasAnyQuota = true;
      val7d.textContent = pct7 && r7 ? `${pct7} · ${r7}` : (r7 || pct7);
      row7d.removeAttribute('hidden');
    } else {
      row7d.setAttribute('hidden', '');
      val7d.textContent = '—';
    }
  }

  const pace =
    q7?.pace ||
    (q7 && q7.reset?.resetAtMs
      ? computeHudWeeklyPace({ usedPct: q7.usedPct, remainingPct: q7.remainingPct, resetAt: q7.reset.resetAtMs }, Date.now())
      : null);

  if (paceWrap) {
    if (hasTelemetry && pace && isRawNumber(pace.expectedPct) && isRawNumber(pace.actualPct)) {
      hasAnyQuota = true;
      const fillPct = computeQuotaPaceTickPercent(pace.actualPct);
      const tickPct = computeQuotaPaceTickPercent(pace.tickPositionPct ?? pace.expectedPct);
      if (barTrack) {
        barTrack.setAttribute('aria-valuenow', String(Math.round(fillPct)));
        barTrack.setAttribute('data-pace-status', String(pace.paceStatus || 'on_pace'));
      }
      if (barFill) {
        barFill.style.width = `${fillPct}%`;
        barFill.classList?.remove('is-pace-ahead', 'is-pace-behind', 'is-pace-on_pace');
        barFill.classList?.add(`is-pace-${pace.paceStatus || 'on_pace'}`);
      }
      if (paceTick) {
        paceTick.style.left = `${tickPct}%`;
        paceTick.setAttribute('data-expected-pct', String(tickPct));
      }
      if (paceExpectedEl) {
        paceExpectedEl.textContent = inst.t('paceExpectedLabel', {
          expected: Math.round(pace.expectedPct),
          actual: Math.round(pace.actualPct),
        });
      }
      if (paceStatusEl) {
        const statusText =
          (isZh ? pace.labelZh : pace.labelEn) ||
          (pace.paceStatus === 'ahead'
            ? inst.t('paceAhead', { delta: pace.formattedDelta })
            : pace.paceStatus === 'behind'
            ? inst.t('paceBehind', { delta: pace.formattedDelta })
            : inst.t('paceOnPace'));
        paceStatusEl.textContent = statusText;
        paceStatusEl.classList?.remove('is-pace-ahead', 'is-pace-behind', 'is-pace-on_pace');
        paceStatusEl.classList?.add(`is-pace-${pace.paceStatus || 'on_pace'}`);
      }
      paceWrap.removeAttribute('hidden');
    } else {
      paceWrap.setAttribute('hidden', '');
    }
  }

  if (quotaSec) {
    if (hasTelemetry && hasAnyQuota) {
      quotaSec.removeAttribute('hidden');
    } else {
      quotaSec.setAttribute('hidden', '');
    }
  }
}

export function hudInstanceApplyMetricsToDom(inst, metrics) {
  if (!inst.shadow || !metrics) return;
  const locale = inst.locale || normalizeHudLocale(inst.languageMode);
  const isZh = locale === 'zh-Hans';
  const q = (sel) => inst.getShadowEl(sel);
  const setElText = (el, val) => {
    if (el && el.textContent !== val) el.textContent = val;
  };
  const setTxt = (sel, val) => {
    setElText(q(sel), val);
  };

  ensureV040TelemetryDomNodes(inst);

  const capsules = inst.getShadowCapsules();
  for (const c of capsules) {
    if (c.classList) c.classList.remove('is-skeleton');
  }
  inst.syncStreamingClass();

  const s = metrics.session || {};
  const t = metrics.tokens || {};
  const c = metrics.context || {};
  const d = metrics.diagnostics || {};
  const b = c.breakdown || {};
  const isRemoteUnbridged = metrics.availability === 'remote_unbridged';
  const isRemoteStale = metrics.availability === 'remote_stale';
  const unavailable = metrics.availability === 'unavailable' || metrics.availability === 'loading';
  const hasTelemetry = !unavailable && !isRemoteUnbridged;
  const hasContextUsage = hasTelemetry && c.hasUsageData !== false;

  const subagentRunning = Boolean(
    metrics.isSubagentRunning ||
      inst.isSubagentRunning ||
      finiteInt(s.runningSubagentCount) > 0 ||
      finiteInt(inst.runningSubagentCount) > 0
  );
  const activeSubagents = Math.max(
    finiteInt(metrics.runningSubagentCount),
    finiteInt(s.runningSubagentCount),
    finiteInt(inst.runningSubagentCount),
    subagentRunning ? 1 : 0
  );
  const totalSubagents = Math.max(finiteInt(s.subagentCount), activeSubagents);

  // 1. 更新分段 1 (会话统计 + 子智能体实时工作状态 - 采用紧凑数字表示法)
  const turnsEl = q('#hud-txt-session .hud-turns');
  const turnDurEl = q('#hud-txt-session .hud-turn-dur');
  const speedEl = q('#hud-txt-session .hud-speed');
  const subagentTagEl = q('#hud-txt-session .hud-subagent-tag');
  const rawTurns = isRawNumber(s.turns) ? s.turns : 0;
  const rawSteps = isRawNumber(s.steps) ? s.steps : 0;
  const turnsBarCount = formatBarCompactCount(rawTurns);
  const turnsPopCount = formatDetailCompactNumber(rawTurns);
  const stepsPopCount = formatDetailCompactNumber(rawSteps);
  const activeSubagentsBar = formatBarCompactCount(activeSubagents);
  const isWorkingNow = Boolean(inst.hasActiveWork || inst.isStreaming || inst.isSubagentRunning);
  const awaitingNewTurnFlush = isWorkingNow && inst.isAwaitingPostIdleNewTurnFlush(metrics);
  const isFrozenRemoteStale = isRemoteStale && (!inst.isStreaming || !metrics.isStreaming);
  const clockActive =
    isWorkingNow &&
    !unavailable &&
    !isFrozenRemoteStale &&
    (metrics.availability !== 'cached' || Boolean(inst.turnClockAnchor));
  inst.syncTurnClock(metrics, clockActive);
  const clockNowMs = monotonicNowMs();
  const {
    rawBackendTurnSec,
    sameTurnFloor,
    liveElapsedSec,
    liveModelSec,
    liveToolSec,
  } = resolveLiveClockMetrics(inst, metrics, {
    rawTurns,
    clockActive,
    isWorkingNow,
    awaitingNewTurnFlush,
    isRemoteUnbridged,
    clockNowMs,
  });
  const isPendingTps =
    s.outputTpsPending === true ||
    s.outputTpsFormatted === '计算中...' ||
    s.outputTpsFormatted === '计算中…' ||
    s.outputTpsFormatted === 'Calculating...' ||
    s.outputTpsFormatted === 'Measuring…' ||
    (isWorkingNow && !(Number(s.samples?.timed) > 0) && s.outputTpsFormatted === '—');
  const barSpeedText = isPendingTps
    ? inst.t('tpsMeasuring')
    : s.outputTpsFormatted === '—' || !isRawNumber(s.outputTps)
    ? '—'
    : `${compactBarNumber(Math.round(s.outputTps))} tok/s`;
  const popTpsText = isPendingTps
    ? inst.t('tpsMeasuring')
    : formatRateMetric(s.outputTps, s.outputTpsFormatted, ' tok/s');

  const isSubagentSession = Boolean(inst.paneKind === 'subagent' || s.isSubagentTrajectory === true);
  if (turnsEl) {
    turnsEl.textContent =
      isSubagentSession && rawTurns === 0 && rawSteps > 0
        ? ''
        : inst.t('turnsUnit', { count: turnsBarCount });
  }
  if (turnDurEl) {
    let compactDur;
    if (liveElapsedSec !== null && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0))) {
      compactDur = inst.formatCompactTurnDuration(liveElapsedSec, locale);
    } else {
      compactDur = isZh
        ? (s.currentTurnDurationCompactZh || (liveElapsedSec !== null ? inst.formatCompactTurnDuration(liveElapsedSec, locale) : inst.t('turnCompactDefault')))
        : (s.currentTurnDurationCompactEn || (liveElapsedSec !== null ? inst.formatCompactTurnDuration(liveElapsedSec, locale) : inst.t('turnCompactDefault')));
    }
    inst.setTurnDurationText(compactDur, Boolean(turnsEl?.textContent));
  }
  setElText(speedEl, ` · ${barSpeedText}`);
  void subagentTagEl;
  inst.syncSubagentTagElement(subagentRunning, activeSubagentsBar, activeSubagents);

  // 2. 更新分段 2 (Token 用量)
  const tokTotalEl = q('#hud-txt-tokens .hud-tok-total');
  const cachePrefixEl = q('#hud-txt-tokens .hud-cache-prefix');
  const cacheLabelEl = q('#hud-txt-tokens .hud-cache-label');
  const cacheValEl = q('#hud-txt-tokens .hud-cache-val');
  setElText(
    tokTotalEl,
    formatBarTokenCount(t.totalTokens, t.totalTokensCompact)
  );
  if (cachePrefixEl) cachePrefixEl.textContent = inst.t('cachePrefix');
  if (cacheLabelEl) cacheLabelEl.textContent = inst.t('cacheLabel');
  setElText(cacheValEl, formatPercent(t.cacheHitRate, t.cacheHitRateFormatted, 0));

  // 2b. 异常缓存击穿徽标（同模型 TTL 内连续高未缓存且低命中时触发，纯只读轻提示）
  const tokensCapsule = q('.capsule-tokens');
  const cacheBustBadgeEl = q('#hud-cache-bust-badge');
  const cacheBustActive = hasTelemetry && d.cacheBustActive === true;
  const cacheBustCount = hasTelemetry ? finiteInt(d.cacheBustCount) : 0;
  if (cacheBustBadgeEl) {
    if (cacheBustActive) {
      cacheBustBadgeEl.textContent = inst.t('cacheBustBadgeText');
      cacheBustBadgeEl.removeAttribute('hidden');
      cacheBustBadgeEl.setAttribute('data-cache-bust', 'true');
      cacheBustBadgeEl.setAttribute('data-cache-bust-count', String(Math.max(1, cacheBustCount)));
      cacheBustBadgeEl.setAttribute(
        'aria-label',
        inst.t('cacheBustBadgeAria', { count: formatDetailCompactNumber(Math.max(1, cacheBustCount)) })
      );
      tokensCapsule?.classList?.add('has-cache-bust');
    } else {
      cacheBustBadgeEl.textContent = '';
      cacheBustBadgeEl.setAttribute('hidden', '');
      cacheBustBadgeEl.removeAttribute('data-cache-bust');
      cacheBustBadgeEl.removeAttribute('data-cache-bust-count');
      cacheBustBadgeEl.removeAttribute('aria-label');
      tokensCapsule?.classList?.remove('has-cache-bust');
    }
  }

  // 3. 更新分段 3 (上下文实况 + 左侧上下文压缩次数徽章)
  const ctxCapsule = q('.capsule-context');
  const compBadgeEl = q('#hud-compaction-badge');
  const modelTagEl = q('#hud-ctx-model-tag');
  const modelFullEl = q('#hud-ctx-model-full');
  const modelShortEl = q('#hud-ctx-model-short');
  const ctxTxtEl = q('#hud-txt-context');
  const meterFillEl = q('#hud-meter-fill');
  const stages = Array.isArray(c.modelStages) ? c.modelStages : [];
  const visibleStages = stages.filter((st) => st && !st.isActive);
  const conciseModelName = formatConciseStageModelName(c.modelDisplayName || '');
  const rawShortLabel = String(
    c.modelShortLabel ||
      (conciseModelName && conciseModelName !== '—' ? conciseModelName : '') ||
      (c.modelId && c.modelId !== 'pending' && c.modelId !== 'unknown' ? c.modelId : '') ||
      ''
  ).trim();
  const validShortLabel =
    rawShortLabel && rawShortLabel !== '—' && rawShortLabel !== 'pending' && rawShortLabel !== 'unknown'
      ? rawShortLabel
      : '';
  const showMultiModel = hasTelemetry && Boolean(c.isMultiModel && visibleStages.length > 0 && validShortLabel);
  const activeStageObj = stages.find((st) => st && st.isActive);
  const sessionCompCount = !hasTelemetry ? 0 : Math.max(finiteInt(s.compactionCount), finiteInt(d.compactionCount));
  const hasPerModelCompaction =
    isRawNumber(c.activeModelCompactionCount) ||
    stages.some((st) => st && isRawNumber(st.compactionCount));
  const effectiveModelCompCount = !hasTelemetry
    ? 0
    : showMultiModel && hasPerModelCompaction
    ? finiteInt(c.activeModelCompactionCount ?? activeStageObj?.compactionCount)
    : sessionCompCount;
  const compCount = effectiveModelCompCount;
  if (compBadgeEl) {
    compBadgeEl.classList?.remove('is-compaction-low', 'is-compaction-warn', 'is-compaction-danger');
    if (compCount >= 1) {
      const compTier = compCount >= 3 ? 'danger' : compCount === 2 ? 'warn' : 'low';
      const compBarText = formatBarCompactCount(compCount);
      compBadgeEl.textContent = compBarText;
      compBadgeEl.removeAttribute('hidden');
      compBadgeEl.setAttribute('data-compaction-tier', compTier);
      compBadgeEl.classList?.add(`is-compaction-${compTier}`);
      compBadgeEl.setAttribute(
        'aria-label',
        compCount === 1
          ? inst.t('compactionAriaOnce')
          : inst.t('compactionAria', { count: compBarText })
      );
      ctxCapsule?.classList?.add('has-compaction');
    } else {
      compBadgeEl.textContent = '';
      compBadgeEl.setAttribute('hidden', '');
      compBadgeEl.removeAttribute('aria-label');
      compBadgeEl.removeAttribute('data-compaction-tier');
      ctxCapsule?.classList?.remove('has-compaction');
    }
  }
  if (modelTagEl) {
    if (showMultiModel) {
      const shortLbl = validShortLabel;
      const compactLbl = String(c.modelCompactLabel || shortLbl.charAt(0).toUpperCase() || '');
      setElText(modelFullEl, shortLbl);
      setElText(modelShortEl, compactLbl);
      modelTagEl.removeAttribute('hidden');
      ctxCapsule?.classList?.add('has-model-tag');
    } else {
      setElText(modelFullEl, '');
      setElText(modelShortEl, '');
      modelTagEl.setAttribute('hidden', '');
      ctxCapsule?.classList?.remove('has-model-tag');
    }
  }

  const ratioClamped = hasContextUsage ? Math.min(1.0, Math.max(0, Number(c.usedRatio) || 0)) : 0;
  const usedCompact = !hasContextUsage
    ? '—'
    : isRawNumber(c.usedTokens)
    ? formatDetailCompactNumber(c.usedTokens, 3)
    : String(c.usedTokensCompact || '0').replace(/\s*tok$/i, '');
  const contextRatio = hasContextUsage ? c.usedRatio : undefined;
  const ctxPctPrefix = hasContextUsage && isRawNumber(contextRatio) && c.isFallbackCapacity ? '~' : '';
  const pctText = `${ctxPctPrefix}${formatPercent(contextRatio, c.usedRatioFormatted, 0)}`;

  if (ctxTxtEl) {
    setElText(ctxTxtEl, pctText);
    ctxTxtEl.setAttribute('data-used-tokens', usedCompact);
  }

  const isDark = Boolean(inst.isDarkTheme || inst.host?.getAttribute?.('data-theme') === 'dark');
  const strokeColor = computeContextProgressColor(ratioClamped, isDark);

  if (meterFillEl) {
    const fillWidth = Number((54 * ratioClamped).toFixed(2));
    meterFillEl.setAttribute('width', String(fillWidth));
    meterFillEl.setAttribute('fill', strokeColor);
  }

  // 上下文高水位预警（>=70% 温和提醒，>=85% 强预警，提示适时新开会话保持缓存命中）
  const ctxLevel = !hasContextUsage
    ? 'normal'
    : ratioClamped >= 0.85
    ? 'danger'
    : ratioClamped >= 0.7
    ? 'warn'
    : 'normal';
  if (ctxCapsule) {
    ctxCapsule.classList?.toggle('is-ctx-warn', ctxLevel === 'warn');
    ctxCapsule.classList?.toggle('is-ctx-danger', ctxLevel === 'danger');
    ctxCapsule.setAttribute('data-context-level', ctxLevel);
    if (ctxLevel === 'danger') {
      ctxCapsule.setAttribute(
        'title',
        isZh
          ? `上下文已用 ${pctText}，接近上限，建议新开会话以避免压缩与缓存命中下降`
          : `Context at ${pctText} — near limit; consider starting a new conversation`
      );
    } else if (ctxLevel === 'warn') {
      ctxCapsule.setAttribute(
        'title',
        isZh
          ? `上下文已用 ${pctText}，水位偏高，建议适时新开会话以保持缓存命中率`
          : `Context at ${pctText} — high usage; consider a new conversation soon`
      );
    } else {
      ctxCapsule.removeAttribute('title');
    }
  }

  // 4. 更新 Popover 1 (会话统计 - 采用紧凑数字表示法)
  setTxt('#pop-session-title', inst.t('popSessionTitle'));
  const rawPopSessionBadge =
    isSubagentSession && rawTurns === 0 && rawSteps > 0
      ? inst.t('popSessionBadge', { turns: 0, steps: stepsPopCount }).replace(/^0\s*(?:轮|turns)\s*/i, '')
      : inst.t('popSessionBadge', { turns: turnsPopCount, steps: stepsPopCount });
  setTxt(
    '#pop-session-badge',
    isZh
      ? rawPopSessionBadge
      : rawPopSessionBadge.replace(/\b1 turns\b/g, '1 turn').replace(/\b1 steps\b/g, '1 step')
  );
  setTxt('#lbl-model-dur', inst.t('lblModelDur'));
  setTxt(
    '#val-model-dur',
    formatDuration(liveModelSec, s.modelDurationFormatted, locale)
  );
  setTxt('#lbl-tool-dur', inst.t('lblToolDur'));
  setTxt(
    '#val-tool-dur',
    formatDuration(liveToolSec, s.toolDurationFormatted, locale)
  );
  setTxt('#lbl-ttft', inst.t('lblTtft'));
  setTxt(
    '#val-ttft',
    formatRateMetric(s.averageTtftSeconds, s.averageTtftFormatted, inst.t('secSuffix'))
  );
  setTxt('#lbl-tps', inst.t('lblTps'));
  setTxt('#val-tps', popTpsText);
  setTxt('#lbl-turn-dur', inst.t('lblTurnDur'));
  const cardTurnSec = liveElapsedSec !== null && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0))
    ? liveElapsedSec
    : s.currentTurnDurationSeconds;
  const turnDurFormatted = isZh
    ? (isRawNumber(cardTurnSec) && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0) || s.currentTurnDurationFormatted !== '—')
      ? durationText(cardTurnSec, locale)
      : (s.currentTurnDurationFormatted || '—'))
    : (isRawNumber(cardTurnSec) && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0) || s.currentTurnDurationFormattedEn !== '—')
      ? durationText(cardTurnSec, locale)
      : (s.currentTurnDurationFormattedEn || '—'));
  setTxt('#val-turn-dur', turnDurFormatted);
  setTxt('#lbl-ttft-latest', inst.t('lblTtftLatest'));
  const latestStepTtftRawFormatted = isZh ? s.latestStepTtftFormatted : s.latestStepTtftFormattedEn;
  const hasLatestStepTtft =
    hasTelemetry &&
    isRawNumber(s.latestStepTtftSeconds) &&
    Boolean(latestStepTtftRawFormatted) &&
    latestStepTtftRawFormatted !== '—';
  const latestStepTtftText = hasLatestStepTtft
    ? formatRateMetric(s.latestStepTtftSeconds, latestStepTtftRawFormatted, inst.t('secSuffix'))
    : '—';
  setTxt('#val-ttft-latest', latestStepTtftText);
  setTxt('#lbl-tps-latest', inst.t('lblTpsLatest'));
  const hasLatestStepTps =
    hasTelemetry &&
    isRawNumber(s.latestStepOutputTps) &&
    Boolean(s.latestStepOutputTpsFormatted) &&
    s.latestStepOutputTpsFormatted !== '—';
  const latestStepTpsText = hasLatestStepTps
    ? formatRateMetric(s.latestStepOutputTps, s.latestStepOutputTpsFormatted, ' tok/s')
    : '—';
  setTxt('#val-tps-latest', latestStepTpsText);
  const baseModelSnap = Number(s.modelDurationSeconds || 0) + Number(s.inFlightModelDurationSeconds || 0);
  const baseToolSnap = Number(s.toolDurationSeconds || 0) + Number(s.inFlightToolDurationSeconds || 0);
  const liveTurnModel = Math.max(
    0,
    Number(s.currentTurnModelDurationSeconds || 0) +
      Math.max(0, Number(liveModelSec || 0) - baseModelSnap)
  );
  const liveTurnTool = Math.max(
    0,
    Number(s.currentTurnToolDurationSeconds || 0) +
      Math.max(0, Number(liveToolSec || 0) - baseToolSnap)
  );
  const modelTurnSec = durationText(liveTurnModel, locale);
  const toolTurnSec = durationText(liveTurnTool, locale);
  q('#val-turn-dur')?.setAttribute(
    'aria-description',
    inst.t('turnBreakdownDesc', { model: modelTurnSec, tool: toolTurnSec })
  );
  const statusNoteEl = q('#hud-session-status-note');
  if (statusNoteEl) {
    if (isRemoteUnbridged) {
      statusNoteEl.textContent = inst.t('remoteUnbridgedNote');
      statusNoteEl.removeAttribute('hidden');
    } else if (
      metrics.availability === 'partial' ||
      metrics.availability === 'cached' ||
      isRemoteStale
    ) {
      const obsLocale = locale === 'en' ? 'en-US' : 'zh-CN';
      const ts = isRemoteStale
        ? (metrics.lastSuccessAt ?? metrics.observedAt)
        : metrics.observedAt;
      let obs = '';
      const hasTs =
        (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) ||
        (typeof ts === 'string' && ts.trim().length > 0);
      if (hasTs) {
        const obsDate = new Date(ts);
        if (Number.isFinite(obsDate.getTime()) && obsDate.getTime() > 0) {
          obs = obsDate.toLocaleTimeString(obsLocale, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
          });
        }
      }
      const baseNote = isRemoteStale
        ? inst.t('remoteStaleNote')
        : metrics.availability === 'cached'
        ? inst.t('noteCached')
        : inst.t('notePartial');
      const timePart = obs ? inst.t('noteTimeParen', { time: obs }) : '';
      statusNoteEl.textContent = `${baseNote}${timePart}`;
      statusNoteEl.removeAttribute('hidden');
    } else {
      statusNoteEl.textContent = '';
      statusNoteEl.setAttribute('hidden', '');
    }
  }
  q('#val-ttft')?.setAttribute('aria-description', inst.t('descTtft'));
  q('#val-tps')?.setAttribute('aria-description', inst.t('descTps'));
  q('#val-ttft-latest')?.setAttribute('aria-description', inst.t('descTtftLatest'));
  q('#val-tps-latest')?.setAttribute('aria-description', inst.t('descTpsLatest'));

  const subagentRow = q('#row-subagent-status');
  setTxt('#lbl-subagent-status', inst.t('lblSubagentStatus'));
  const subStepsCount = finiteInt(s.subagentSteps);
  const subStepsPop = formatDetailCompactNumber(subStepsCount);
  const activeSubagentsPop = formatDetailCompactNumber(activeSubagents);
  const totalSubagentsPop = formatDetailCompactNumber(totalSubagents);
  const rawSubSuffix =
    subStepsCount > 0 ? inst.t('subStepsSuffix', { steps: subStepsPop }) : '';
  const subStepSuffix =
    inst.locale === 'en' ? rawSubSuffix.replace(/\b1 steps\b/g, '1 step') : rawSubSuffix;
  if (subagentRow) {
    if (subagentRunning || totalSubagents > 0) {
      subagentRow.removeAttribute('hidden');
      if (subagentRunning) {
        setTxt(
          '#val-subagent-status',
          inst.t('subRunning', { count: activeSubagentsPop, suffix: subStepSuffix })
        );
      } else {
        setTxt(
          '#val-subagent-status',
          inst.t('subScheduled', { count: totalSubagentsPop, suffix: subStepSuffix })
        );
      }
    } else {
      subagentRow.setAttribute('hidden', '');
      setTxt('#val-subagent-status', '—');
    }
  }

  // 5. 更新 Popover 2 (Token 用量)
  setTxt('#pop-tokens-title', inst.t('popTokensTitle'));
  setTxt('#pop-tokens-badge', formatTokenCount(t.totalTokens, t.totalTokensFormatted));
  setTxt('#lbl-cache-hit', inst.t('lblCacheHit'));
  setTxt('#val-cache-hit', formatPopoverPercent(t.cacheHitRate, t.cacheHitRateFormatted));
  setTxt('#lbl-uncached-in', inst.t('lblUncachedIn'));
  setTxt('#val-uncached-in', formatTokenCount(t.uncachedInputTokens, t.uncachedInputFormatted));
  setTxt('#lbl-cached-read', inst.t('lblCachedRead'));
  setTxt('#val-cached-read', formatTokenCount(t.cachedReadTokens, t.cachedReadFormatted));
  const cacheWriteRow = q('#row-cache-write');
  setTxt('#lbl-cache-write', inst.t('lblCacheWrite'));
  if (cacheWriteRow) {
    const cacheWriteNum = Number(t.cacheWriteTokens);
    if (Number.isFinite(cacheWriteNum) && cacheWriteNum > 0) {
      cacheWriteRow.removeAttribute('hidden');
      setTxt(
        '#val-cache-write',
        formatTokenCount(cacheWriteNum, t.cacheWriteFormatted)
      );
    } else {
      cacheWriteRow.setAttribute('hidden', '');
      setTxt('#val-cache-write', '0 tok');
    }
  }
  setTxt('#lbl-output-tok', inst.t('lblOutputTok'));
  setTxt('#val-output-tok', formatTokenCount(t.outputTokens, t.outputFormatted));

  const reasoningRow = q('#row-reasoning-tok');
  setTxt('#lbl-reasoning-tok', inst.t('lblReasoningTok'));
  if (reasoningRow) {
    const reasoningNum = Number(t.reasoningTokens);
    const candidateNum = Number(t.candidateTokens);
    if (Number.isFinite(reasoningNum) && reasoningNum > 0) {
      reasoningRow.removeAttribute('hidden');
      setTxt(
        '#val-reasoning-tok',
        `${formatDetailCompactNumber(reasoningNum)} / ${formatDetailCompactNumber(Number.isFinite(candidateNum) && candidateNum > 0 ? candidateNum : 0)} tok`
      );
    } else {
      reasoningRow.setAttribute('hidden', '');
      setTxt('#val-reasoning-tok', '0 / 0 tok');
    }
  }

  const formatUsdDisplay = (usd, formatted) => {
    if (!hasTelemetry || formatted === '—') return '—';
    if (isRawNumber(usd)) return compactUsd(usd);
    if (typeof formatted === 'string') {
      const trimmed = formatted.trim();
      if (!trimmed) return '—';
      const numericMatch = trimmed.replace(/,/g, '').match(/^~?\$\s*([0-9]+(?:\.[0-9]+)?)$/);
      if (numericMatch) {
        const parsed = Number(numericMatch[1]);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return compactUsd(parsed);
        }
      }
      return trimmed;
    }
    return '—';
  };
  const rawEstCostText = formatUsdDisplay(t.estimatedCostUsd, t.estimatedCostFormatted);
  const estCostText =
    rawEstCostText !== '—' && t.hasUnpricedSteps === true && isRawNumber(t.estimatedCostUsd) && t.estimatedCostUsd > 0
      ? `≥ ${rawEstCostText.replace(/^~\s*/, '')}`
      : rawEstCostText;
  setTxt('#lbl-est-cost', inst.t('lblEstCost'));
  setTxt('#val-est-cost', estCostText);
  setTxt('#lbl-cache-saved', inst.t('lblCacheSaved'));
  setTxt('#val-cache-saved', formatUsdDisplay(t.cacheSavedUsd, t.cacheSavedFormatted));
  q('#val-est-cost')?.setAttribute('aria-description', inst.t('descEstCost'));
  q('#val-cache-saved')?.setAttribute('aria-description', inst.t('descCacheSaved'));

  const cacheBustRow = q('#row-cache-bust');
  setTxt('#lbl-cache-bust', inst.t('lblCacheBust'));
  if (cacheBustRow) {
    if (hasTelemetry && cacheBustCount > 0) {
      cacheBustRow.removeAttribute('hidden');
      const bustCountText = formatDetailCompactNumber(cacheBustCount);
      const lossText = isRawNumber(d.cacheBustLossUsd) && d.cacheBustLossUsd > 0
        ? compactUsd(d.cacheBustLossUsd).replace(/^~\s*/, '')
        : '';
      setTxt(
        '#val-cache-bust',
        lossText
          ? inst.t('cacheBustRowValueWithLoss', { count: bustCountText, loss: lossText })
          : inst.t('cacheBustRowValue', { count: bustCountText })
      );
    } else {
      cacheBustRow.setAttribute('hidden', '');
      setTxt('#val-cache-bust', '—');
    }
  }
  const tokensAdviceEl = q('#hud-tokens-advice-note');
  if (tokensAdviceEl) {
    if (cacheBustActive) {
      const adviceText = (isZh ? d.adviceZh : d.adviceEn) || inst.t('adviceCacheBustNewChat');
      tokensAdviceEl.textContent = adviceText;
      tokensAdviceEl.setAttribute('data-advice-level', 'danger');
      tokensAdviceEl.removeAttribute('hidden');
    } else {
      tokensAdviceEl.textContent = '';
      tokensAdviceEl.removeAttribute('data-advice-level');
      tokensAdviceEl.setAttribute('hidden', '');
    }
  }

  // 6. 更新 Popover 3 (当前上下文实况 - 100% 真实底层数据)
  const activeRole = activeStageObj?.role;
  const hasActiveRole = activeRole === 'planner' || activeRole === 'executor';
  let popCtxPrefixText = inst.t('popCtxPrefix');
  if (hasTelemetry && (showMultiModel || hasActiveRole) && validShortLabel) {
    popCtxPrefixText = inst.t('popCtxPrefixWithModel', { model: validShortLabel });
  }
  setTxt('#pop-ctx-prefix', popCtxPrefixText);
  const popRoleEl = q('#pop-ctx-role');
  if (popRoleEl) {
    if (hasTelemetry && validShortLabel && (activeRole === 'planner' || activeRole === 'executor')) {
      popRoleEl.textContent =
        activeRole === 'planner' ? inst.t('stageRolePlannerBadge') : inst.t('stageRoleExecutorBadge');
      popRoleEl.className = `hud-role-badge is-role-${activeRole}`;
      popRoleEl.removeAttribute('hidden');
    } else {
      popRoleEl.textContent = '';
      popRoleEl.className = 'hud-role-badge';
      popRoleEl.setAttribute('hidden', '');
    }
  }
  setTxt('#pop-ctx-pct', `${ctxPctPrefix}${formatPopoverPercent(contextRatio, c.usedRatioFormatted)}`);
  const capacityText = isRawNumber(c.capacityTokens) && c.capacityTokens > 0
    ? `${c.isFallbackCapacity ? '~' : ''}${formatDetailCompactNumber(c.capacityTokens)}` : '—';
  const usedText = hasContextUsage && isRawNumber(c.usedTokens) ? formatDetailCompactNumber(c.usedTokens) : '—';
  setTxt(
    '#pop-ctx-capacity',
    `${usedText} / ${capacityText}`
  );

  const trackEl = q('#pop-ctx-track');
  if (trackEl) {
    trackEl.setAttribute('aria-valuenow', String(Math.round(ratioClamped * 100)));
    trackEl.setAttribute('aria-valuetext', formatPopoverPercent(contextRatio, c.usedRatioFormatted));
  }
  const segSysEl = q('#seg-sys');
  const segToolEl = q('#seg-tool');
  const segMsgEl = q('#seg-msg');
  const clampPct = (val) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  };
  const wSys = hasContextUsage ? clampPct(b.cachedContextRatio ?? b.systemRatio) : 0;
  const wTool = hasContextUsage ? clampPct(b.uncachedContextRatio ?? b.toolRatio) : 0;
  if (segSysEl) segSysEl.style.width = `${wSys.toFixed(3)}%`;
  if (segToolEl) segToolEl.style.width = `${wTool.toFixed(3)}%`;
  if (segMsgEl) segMsgEl.style.width = '0%';

  setTxt('#lbl-seg-sys', inst.t('lblSegSys'));
  setTxt('#val-seg-sys', hasContextUsage ? formatTokenCount(b.cachedContextTokens ?? b.systemTokens, b.cachedContextFormatted || b.systemTokensCompact) : '—');
  setTxt('#lbl-seg-tool', inst.t('lblSegTool'));
  setTxt('#val-seg-tool', hasContextUsage ? formatTokenCount(b.uncachedContextTokens ?? b.toolTokens, b.uncachedContextFormatted || b.toolTokensCompact) : '—');
  setTxt('#lbl-seg-msg', inst.t('lblSegMsg'));
  setTxt('#val-seg-msg', hasContextUsage ? formatTokenCount(b.latestOutputTokens ?? b.messageTokens, b.latestOutputFormatted || b.messageTokensCompact) : '—');
  setTxt('#lbl-ctx-step-cache', inst.t('lblCtxStepCache'));
  if (!hasContextUsage || c.stepCacheRatio === null) {
    setTxt('#val-ctx-step-cache', '—');
  } else {
    const cachedStepTok = Number(b.cachedContextTokens ?? b.systemTokens);
    const usedStepTok = Number(c.usedTokens);
    let stepCacheRatio = isRawNumber(c.stepCacheRatio) ? Number(c.stepCacheRatio) : null;
    if (stepCacheRatio === null && Number.isFinite(cachedStepTok) && cachedStepTok >= 0 && Number.isFinite(usedStepTok) && usedStepTok > 0) {
      stepCacheRatio = Math.max(0, Math.min(1, cachedStepTok / usedStepTok));
    }
    setTxt(
      '#val-ctx-step-cache',
      stepCacheRatio !== null
        ? formatPopoverPercent(stepCacheRatio, c.stepCacheRatioFormatted)
        : (typeof c.stepCacheRatioFormatted === 'string' && c.stepCacheRatioFormatted.trim()
          ? c.stepCacheRatioFormatted.trim()
          : '—')
    );
  }

  const effectivePeakCompCount = effectiveModelCompCount;
  const peakRow = q('#row-ctx-peak');
  const compPopText = formatDetailCompactNumber(effectivePeakCompCount);
  if (peakRow) {
    setTxt('#lbl-ctx-peak', showMultiModel ? inst.t('lblCtxModelPeak') : inst.t('lblCtxPeak'));
    const hasPeakData = hasContextUsage || (isRawNumber(c.peakContextTokens) && c.peakContextTokens > 0);
    if (!hasPeakData) {
      setTxt('#val-ctx-peak', '—');
    } else {
      const peakVal = formatTokenCount(
        c.peakContextTokens ?? c.usedTokens,
        c.peakContextFormatted || c.usedTokensFormatted
      );
      // 单模型状态下由独立「上下文压缩」行展示，不再在峰值后重复拼接；多模型阶段列表开启时隐藏独立行并保留模型峰值压缩后缀
      const compSuffix =
        showMultiModel && effectivePeakCompCount > 0 ? inst.t('ctxPeakCompSuffix', { count: compPopText }) : '';
      setTxt('#val-ctx-peak', `${peakVal}${compSuffix}`);
    }
  }
  const compactionsRow = q('#row-ctx-compactions');
  if (compactionsRow) {
    setTxt('#lbl-ctx-compactions', inst.t('lblCtxCompactions'));
    if (showMultiModel) {
      compactionsRow.setAttribute('hidden', '');
    } else {
      compactionsRow.removeAttribute('hidden');
      setTxt(
        '#val-ctx-compactions',
        hasTelemetry ? inst.t('ctxCompactionsCount', { count: compPopText }) : '—'
      );
    }
  }
  const modelRow = q('#row-ctx-model');
  if (modelRow) {
    setTxt('#lbl-ctx-model', inst.t('lblCtxModel'));
    setTxt('#val-ctx-model', c.modelDisplayName || c.modelId || '—');
    if (showMultiModel) modelRow.setAttribute('hidden', '');
    else modelRow.removeAttribute('hidden');
  }
  const stagesWrapEl = q('#hud-ctx-stages-wrap');
  const stagesListEl = q('#hud-ctx-stages-list');
  if (stagesWrapEl) {
    if (showMultiModel) {
      const stagesSectionTitle = visibleStages.every((st) => st.hasUsageData !== true)
        ? inst.t('lblStageSectionPending')
        : inst.t('lblStageSectionMulti');
      setTxt('#lbl-ctx-stages', stagesSectionTitle);
      inst.renderModelStagesList(stagesListEl, visibleStages, isDark);
      stagesWrapEl.removeAttribute('hidden');
    } else {
      stagesWrapEl.setAttribute('hidden', '');
      inst.renderModelStagesList(stagesListEl, [], isDark);
    }
  }

  const ctxAdviceEl = q('#hud-ctx-advice-note');
  if (ctxAdviceEl) {
    let ctxAdvice = '';
    let ctxAdviceLevel = 'warn';
    if (cacheBustActive) {
      ctxAdvice = (isZh ? d.adviceZh : d.adviceEn) || inst.t('adviceCacheBustNewChat');
      ctxAdviceLevel = 'danger';
    } else if (hasContextUsage && ratioClamped >= 0.85) {
      ctxAdvice = (isZh ? d.adviceZh : d.adviceEn) || inst.t('adviceHighContextNewChat');
      ctxAdviceLevel = 'danger';
    } else if (hasTelemetry && sessionCompCount >= 2) {
      ctxAdvice = (isZh ? d.adviceZh : d.adviceEn) || inst.t('adviceCompactedTrimContext', { count: formatDetailCompactNumber(sessionCompCount) });
      ctxAdviceLevel = 'warn';
    }
    if (ctxAdvice) {
      ctxAdviceEl.textContent = ctxAdvice;
      ctxAdviceEl.setAttribute('data-advice-level', ctxAdviceLevel);
      ctxAdviceEl.removeAttribute('hidden');
    } else {
      ctxAdviceEl.textContent = '';
      ctxAdviceEl.removeAttribute('data-advice-level');
      ctxAdviceEl.setAttribute('hidden', '');
    }
  }

  const nextContextWide = Boolean(
    hasTelemetry && (showMultiModel || (hasActiveRole && Boolean(validShortLabel)))
  );
  const contextWidthChanged = inst.contextPopoverNeedsWideLayout !== nextContextWide;
  inst.contextPopoverNeedsWideLayout = nextContextWide;
  const popContextForWidth = q('#hud-popover-context');
  if (popContextForWidth) {
    popContextForWidth.setAttribute('data-layout-width', nextContextWide ? 'wide' : 'compact');
  }
  const shouldForcePopoverReposition = contextWidthChanged && inst.activePopoverId === 'context';

  // 7. 同步多语言无障碍标签 (aria-label) 与可核查精确整数摘要 (data-exact-summary)
  const toolbarEl = q('.hud-container');
  if (toolbarEl) {
    toolbarEl.setAttribute('aria-label', inst.t('toolbarLabel'));
    if (metrics.availability) {
      toolbarEl.setAttribute('data-availability', String(metrics.availability));
    }
  }
  const phase =
    inst.activityPhase === 'generating' || inst.activityPhase === 'executing'
      ? inst.activityPhase
      : 'idle';
  const phaseText = phase === 'generating'
    ? inst.t('phaseGenerating')
    : phase === 'executing'
    ? inst.t('phaseExecuting')
    : inst.t('phaseIdle');

  const capSession = q('.capsule-session');
  const capTokens = q('.capsule-tokens');
  const capContext = q('.capsule-context');
  const sessionReadout = inst.buildSessionReadoutForAria(subagentRunning, activeSubagents);
  const tokensReadout = (q('#hud-txt-tokens')?.textContent || '').replace(/\s+/g, ' ').trim();
  const contextReadout = pctText;
  if (capSession) {
    capSession.setAttribute(
      'aria-label',
      inst.t('ariaSessionSummary', { phase: phaseText, readout: sessionReadout })
    );
  }
  if (capTokens) {
    capTokens.setAttribute(
      'aria-label',
      inst.t('ariaTokensSummary', { readout: tokensReadout })
    );
  }
  if (capContext) {
    const modelNote = showMultiModel
      ? inst.t('ariaContextModelNote', { model: validShortLabel })
      : '';
    let compNote = '';
    if (compCount >= 1) {
      compNote =
        compCount === 1
          ? inst.t('ariaContextCompNoteOnce')
          : inst.t('ariaContextCompNote', { count: formatBarCompactCount(compCount) });
    }
    capContext.setAttribute(
      'aria-label',
      inst.t('ariaContextSummary', { readout: contextReadout, note: `${modelNote}${compNote}` })
    );
  }

  const popSession = q('#hud-popover-session');
  const popTokens = q('#hud-popover-tokens');
  const popContext = q('#hud-popover-context');
  if (popSession) {
    popSession.setAttribute('aria-label', inst.t('popoverSessionAria'));
    popSession.setAttribute(
      'data-exact-summary',
      `turns=${finiteInt(rawTurns)}; steps=${finiteInt(rawSteps)}; modelSec=${finiteNonNeg(liveModelSec).toFixed(2)}; toolSec=${finiteNonNeg(liveToolSec).toFixed(2)}; ttftSec=${finiteNonNeg(s.averageTtftSeconds).toFixed(2)}; tps=${finiteNonNeg(s.outputTps).toFixed(2)}; compactions=${finiteInt(sessionCompCount)}`
    );
  }
  if (popTokens) {
    popTokens.setAttribute('aria-label', inst.t('popoverTokensAria'));
    popTokens.setAttribute(
      'data-exact-summary',
      `total=${finiteInt(t.totalTokens)}; uncachedInput=${finiteInt(t.uncachedInputTokens)}; cachedRead=${finiteInt(t.cachedReadTokens)}; cacheWrite=${finiteInt(t.cacheWriteTokens)}; output=${finiteInt(t.outputTokens)}; reasoning=${finiteInt(t.reasoningTokens)}; reply=${finiteInt(t.candidateTokens)}; cacheBust=${finiteInt(cacheBustCount)}`
    );
  }
  if (popContext) {
    popContext.setAttribute('aria-label', inst.t('popoverContextAria'));
    popContext.setAttribute(
      'data-exact-summary',
      `used=${finiteInt(c.usedTokens)}; capacity=${finiteInt(c.capacityTokens)}; peak=${finiteInt(c.peakContextTokens ?? c.usedTokens)}; compactions=${finiteInt(sessionCompCount)}; modelCompactions=${finiteInt(effectivePeakCompCount)}; model=${c.modelDisplayName || c.modelId || ''}`
    );
  }

  renderV040RealtimeTelemetry(inst, metrics, {
    locale,
    isZh,
    hasTelemetry,
    q,
    setTxt,
  });

  if (unavailable || isRemoteUnbridged) {
    renderUnavailableOrRemoteFallback({
      inst,
      metrics,
      locale,
      unavailable,
      isRemoteUnbridged,
      isWorkingNow,
      liveElapsedSec,
      isDark,
      q,
      setElText,
      setTxt,
      ctxCapsule,
      modelTagEl,
      modelFullEl,
      modelShortEl,
      stagesWrapEl,
      stagesListEl,
      modelRow,
      compactionsRow,
      capSession,
      capTokens,
      capContext,
      popContext,
    });
  }
  if (inst.activePopoverId) inst.repositionActivePopover(shouldForcePopoverReposition);
}
