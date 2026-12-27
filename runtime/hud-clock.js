import { compactRate, durationText } from './hud-metric-format.js';
import {
  isRawNumber,
  finiteNonNeg,
  finiteInt,
  monotonicNowMs,
  computeHudCacheTtlSnapshot,
} from './hud-format.js';

/**
 * HUD 单调时钟与流式/Post-Idle 防倒退状态机。
 * 直接操作 HudInstance 实例上的时钟状态字段（turnClockAnchor / modelClockAnchor / toolClockAnchor /
 * turnHighWaterMark / frozenClockSnapshot / settledIdleTurnState），保持测试契约与生命周期 100% 兼容。
 */

const sharedClockInstances = new Set();
let sharedClockTimer = null;

const sharedCacheTtlInstances = new Set();
let sharedCacheTtlTimer = null;

function ensureSharedCacheTtlClockRunning() {
  if (sharedCacheTtlTimer || sharedCacheTtlInstances.size === 0) return;
  sharedCacheTtlTimer = setInterval(() => {
    for (const inst of [...sharedCacheTtlInstances]) {
      try {
        tickCacheTtlClockStep(inst);
      } catch {}
    }
    if (sharedCacheTtlInstances.size === 0 && sharedCacheTtlTimer) {
      clearInterval(sharedCacheTtlTimer);
      sharedCacheTtlTimer = null;
    }
  }, 1000);
  if (typeof sharedCacheTtlTimer?.unref === 'function') {
    sharedCacheTtlTimer.unref();
  }
}

export function unregisterSharedCacheTtlClock(inst) {
  if (!inst) return;
  sharedCacheTtlInstances.delete(inst);
  inst.cacheTtlAnchor = null;
  if (sharedCacheTtlInstances.size === 0 && sharedCacheTtlTimer) {
    clearInterval(sharedCacheTtlTimer);
    sharedCacheTtlTimer = null;
  }
}

export function syncCacheTtlClockState(inst, metrics) {
  if (!inst || !inst.shadow || !metrics) {
    unregisterSharedCacheTtlClock(inst);
    return;
  }
  const cacheTtl = metrics?.telemetry?.cacheTtl;
  const anchorMs = Number(cacheTtl?.lastCompletedAtMs);
  if (!cacheTtl || !Number.isFinite(anchorMs) || anchorMs <= 0) {
    unregisterSharedCacheTtlClock(inst);
    return;
  }
  const wallNowMs = Date.now();
  const monoNowMs = monotonicNowMs();
  const snap = computeHudCacheTtlSnapshot(cacheTtl, wallNowMs);
  if (snap.phase === 'idle' || snap.phase === 'expired') {
    unregisterSharedCacheTtlClock(inst);
    return;
  }
  inst.cacheTtlAnchor = {
    lastCompletedAtMs: anchorMs,
    ttlSeconds: snap.ttlSeconds,
    coolingRemainingSeconds: cacheTtl.coolingRemainingSeconds ?? 60,
    expiringRemainingSeconds: cacheTtl.expiringRemainingSeconds ?? 15,
    baseWallMs: wallNowMs,
    baseMonoMs: monoNowMs,
    lastRenderedSec: Math.ceil(snap.remainingSeconds),
    lastPhase: snap.phase,
  };
  sharedCacheTtlInstances.add(inst);
  ensureSharedCacheTtlClockRunning();
}

export function tickCacheTtlClockStep(inst) {
  const anchor = inst?.cacheTtlAnchor;
  if (
    !anchor ||
    !inst.shadow ||
    !inst.host ||
    (inst.hostMountedInDom && !inst.host.isConnected)
  ) {
    unregisterSharedCacheTtlClock(inst);
    return;
  }
  if (
    (typeof document !== 'undefined' &&
      (document.hidden === true || document.visibilityState === 'hidden')) ||
    inst.host.style?.display === 'none' ||
    inst.host.hasAttribute?.('hidden')
  ) {
    return;
  }
  const elapsedMono = Math.max(0, monotonicNowMs() - anchor.baseMonoMs);
  const effectiveNowMs = anchor.baseWallMs + elapsedMono;
  const snap = computeHudCacheTtlSnapshot(anchor, effectiveNowMs);
  const ceilSec = snap.phase === 'expired' ? 0 : Math.ceil(snap.remainingSeconds);
  if (ceilSec === anchor.lastRenderedSec && snap.phase === anchor.lastPhase) {
    if (snap.phase === 'expired' || snap.phase === 'idle') {
      unregisterSharedCacheTtlClock(inst);
    }
    return;
  }
  anchor.lastRenderedSec = ceilSec;
  anchor.lastPhase = snap.phase;

  const badgeEl = inst.getShadowEl('#hud-cache-ttl-badge');
  if (badgeEl) {
    badgeEl.classList?.remove('is-ttl-hot', 'is-ttl-cooling', 'is-ttl-expiring', 'is-ttl-expired');
    if (snap.phase === 'idle') {
      badgeEl.textContent = '';
      badgeEl.setAttribute('hidden', '');
      badgeEl.removeAttribute('data-ttl-phase');
    } else {
      badgeEl.textContent = snap.phase === 'expired' ? inst.t('ttlExpiredText') : snap.formattedCompact;
      badgeEl.classList?.add(`is-ttl-${snap.phase}`);
      badgeEl.setAttribute('data-ttl-phase', snap.phase);
      badgeEl.removeAttribute('hidden');
      const ariaKey =
        snap.phase === 'expired'
          ? 'ttlExpiredAria'
          : snap.phase === 'expiring'
          ? 'ttlExpiringAria'
          : snap.phase === 'cooling'
          ? 'ttlCoolingAria'
          : 'ttlHotAria';
      badgeEl.setAttribute('aria-label', inst.t(ariaKey, { time: snap.formattedCompact }));
    }
  }
  const valEl = inst.getShadowEl('#val-cache-ttl');
  if (valEl) {
    valEl.classList?.remove('is-ttl-hot', 'is-ttl-cooling', 'is-ttl-expiring', 'is-ttl-expired');
    if (snap.phase === 'expired') {
      valEl.textContent = inst.t('ttlExpiredText');
      valEl.classList?.add('is-ttl-expired');
    } else if (snap.phase !== 'idle') {
      const stateKey =
        snap.phase === 'expiring'
          ? 'ttlExpiringLabel'
          : snap.phase === 'cooling'
          ? 'ttlCoolingLabel'
          : 'ttlHotLabel';
      valEl.textContent = `${snap.formattedCompact} · ${inst.t(stateKey)}`;
      valEl.classList?.add(`is-ttl-${snap.phase}`);
    }
  }
  if (snap.phase === 'expired' || snap.phase === 'idle') {
    unregisterSharedCacheTtlClock(inst);
  }
}

function ensureSharedClockRunning() {
  if (sharedClockTimer || sharedClockInstances.size === 0) return;
  sharedClockTimer = setInterval(() => {
    for (const inst of [...sharedClockInstances]) {
      try {
        inst.tickTurnClock();
      } catch {}
    }
    if (sharedClockInstances.size === 0 && sharedClockTimer) {
      clearInterval(sharedClockTimer);
      sharedClockTimer = null;
    }
  }, 250);
  if (typeof sharedClockTimer?.unref === 'function') {
    sharedClockTimer.unref();
  }
}

export function unregisterSharedTurnClock(inst) {
  if (!inst) return;
  sharedClockInstances.delete(inst);
  if (inst.turnClockTimer) {
    if (inst.turnClockTimer !== sharedClockTimer) {
      try {
        clearInterval(inst.turnClockTimer);
      } catch {}
    }
    inst.turnClockTimer = null;
  }
  if (!inst.shadow || !inst.host || (inst.hostMountedInDom && !inst.host.isConnected)) {
    unregisterSharedCacheTtlClock(inst);
  }
  if (sharedClockInstances.size === 0 && sharedClockTimer) {
    clearInterval(sharedClockTimer);
    sharedClockTimer = null;
  }
}

export function isSameOrMigratedFirstTurn(hw, turns, refSec = null) {
  return Boolean(
    hw &&
      (hw.turns === turns ||
        (hw.turns === 0 && turns === 1 && (refSec === null || refSec < hw.seconds)))
  );
}

export function isAwaitingPostIdleNewTurnFlush(inst, metrics) {
  const s = metrics?.session || {};
  const rawTurns = isRawNumber(s.turns) ? s.turns : 0;
  const rawSteps = isRawNumber(s.steps) ? s.steps : 0;
  const settled = inst.settledIdleTurnState;
  return Boolean(
    inst.domIsStreaming &&
      !inst.isSubagentRunning &&
      !metrics?.isSubagentRunning &&
      settled &&
      settled.convId === inst.currentConvId &&
      settled.turns === rawTurns &&
      rawSteps <= settled.steps &&
      !(Number(s.activeModelStepCount) > 0) &&
      !(Number(s.activeToolStepCount) > 0)
  );
}

export function getLiveClockSeconds(anchor, nowMs = monotonicNowMs()) {
  if (!anchor) return 0;
  const deltaSec = Math.max(0, (nowMs - anchor.anchorMs) / 1000);
  return Math.max(0, anchor.baseSeconds + deltaSec * anchor.rate);
}

export function capPostIdleBackendTurnSec(inst, rawBackendSec, metrics, nowMs = monotonicNowMs()) {
  if (!isRawNumber(rawBackendSec)) return rawBackendSec;
  const s = metrics?.session || {};
  const rawTurns = isRawNumber(s.turns) ? s.turns : 0;
  const rawSteps = isRawNumber(s.steps) ? s.steps : 0;
  const settled = inst.settledIdleTurnState;
  if (
    settled &&
    settled.convId === inst.currentConvId &&
    settled.turns === rawTurns &&
    rawSteps <= settled.steps &&
    !(Number(s.activeModelStepCount) > 0) &&
    !(Number(s.activeToolStepCount) > 0) &&
    !inst.isSubagentRunning &&
    !metrics?.isSubagentRunning
  ) {
    const elapsedSinceResume =
      inst.streamResumeAtMs > 0 ? Math.max(0, (nowMs - inst.streamResumeAtMs) / 1000) : 0;
    if (inst.isAwaitingPostIdleNewTurnFlush(metrics)) {
      return elapsedSinceResume;
    }
    return Math.min(rawBackendSec, settled.floorSec + elapsedSinceResume);
  }
  return rawBackendSec;
}

export function syncSubClockAnchor(
  inst,
  anchorKey,
  backendTotal,
  completedBase,
  rate,
  isWorkingNow,
  nowMs,
  resumeFloor = 0
) {
  if (!isWorkingNow || !inst.shadow) {
    inst[anchorKey] = null;
    return;
  }
  const flooredBackend = Math.max(backendTotal, resumeFloor);
  const existing = inst[anchorKey];
  if (!existing) {
    inst[anchorKey] = {
      baseSeconds: flooredBackend,
      anchorMs: nowMs,
      rate,
      lastCompletedBase: completedBase,
      lastRenderedSec: Math.max(0, Math.round(flooredBackend)),
    };
    return;
  }
  const prevElapsed = inst.getLiveClockSeconds(existing, nowMs);
  const monotonicFloor = Math.max(prevElapsed, flooredBackend);
  const completedAdvanced = completedBase > existing.lastCompletedBase + 1e-6;
  if (rate !== existing.rate) {
    // 运行期切换阶段时严格维持单调不减，杜绝因刚完结步骤略短于客户端预估而向回闪退 1 秒
    inst[anchorKey] = {
      baseSeconds: monotonicFloor,
      anchorMs: nowMs,
      rate,
      lastCompletedBase: completedBase,
      lastRenderedSec: existing.lastRenderedSec,
    };
    return;
  }
  if (rate > 0) {
    if (
      flooredBackend > prevElapsed + 0.6 ||
      (flooredBackend > prevElapsed && Math.round(flooredBackend) > Math.round(prevElapsed))
    ) {
      inst[anchorKey] = {
        baseSeconds: flooredBackend,
        anchorMs: nowMs,
        rate,
        lastCompletedBase: completedBase,
        lastRenderedSec: existing.lastRenderedSec,
      };
    } else if (completedAdvanced) {
      existing.lastCompletedBase = completedBase;
    }
  } else if (
    flooredBackend > prevElapsed + 0.6 ||
    (flooredBackend > prevElapsed && Math.round(flooredBackend) > Math.round(prevElapsed))
  ) {
    inst[anchorKey] = {
      baseSeconds: monotonicFloor,
      anchorMs: nowMs,
      rate: 0,
      lastCompletedBase: completedBase,
      lastRenderedSec: existing.lastRenderedSec,
    };
  } else if (completedAdvanced) {
    existing.lastCompletedBase = completedBase;
  }
}

export function updateSubClockDomElement(inst, anchor, selector, locale, nowMs) {
  if (!anchor || !inst.shadow || anchor.rate <= 0) return false;
  const elapsedSec = inst.getLiveClockSeconds(anchor, nowMs);
  const roundedSec = Math.max(0, Math.round(elapsedSec));
  if (roundedSec <= anchor.lastRenderedSec) return false;
  anchor.lastRenderedSec = roundedSec;
  const el = inst.getShadowEl(selector);
  if (el) {
    const resolved = locale === true ? 'en' : locale === false ? 'zh-Hans' : (locale || inst.locale);
    const nextText = durationText(elapsedSec, resolved);
    if (el.textContent !== nextText) {
      el.textContent = nextText;
    }
  }
  return true;
}

/**
 * 当 DOM 先检测到轮次暂停/结束而后端权威包尚未抵达时，停止本地定时器并冻结当前高水位，
 * 避免立刻用过期的 this.lastMetrics 刷旧 DOM，等待真实 updateMetrics 到来后再统一校准或恢复。
 */
export function freezeActiveClocksState(inst) {
  const nowMs = monotonicNowMs();
  const s = inst.lastMetrics?.session || {};
  const turns = inst.turnClockAnchor?.turns ?? (isRawNumber(s.turns) ? s.turns : 0);
  const cappedBackendSec = isRawNumber(s.currentTurnDurationSeconds)
    ? inst.capPostIdleBackendTurnSec(s.currentTurnDurationSeconds, inst.lastMetrics, nowMs)
    : 0;
  const matchesTurn = (hw) => inst.isSameOrMigratedFirstTurn(hw, turns, cappedBackendSec);
  const hasSubagent = Boolean(
    inst.isSubagentRunning ||
    inst.lastMetrics?.isSubagentRunning ||
    (isRawNumber(s.runningSubagentCount) && s.runningSubagentCount > 0) ||
    (matchesTurn(inst.turnHighWaterMark) && inst.turnHighWaterMark.hasSubagent)
  );
  const liveTurnSec = inst.turnClockAnchor
    ? Math.max(
        inst.turnClockAnchor.baseSeconds + Math.max(0, (nowMs - inst.turnClockAnchor.anchorMs) / 1000),
        matchesTurn(inst.turnHighWaterMark) ? (inst.turnHighWaterMark.seconds ?? 0) : 0
      )
    : Math.max(
        inst.frozenClockSnapshot?.convId === inst.currentConvId ? (inst.frozenClockSnapshot?.turnSeconds ?? 0) : 0,
        cappedBackendSec
      );
  const liveModelSec = inst.modelClockAnchor
    ? inst.getLiveClockSeconds(inst.modelClockAnchor, nowMs)
    : Math.max(
        inst.frozenClockSnapshot?.convId === inst.currentConvId ? (inst.frozenClockSnapshot?.modelSeconds ?? 0) : 0,
        (isRawNumber(s.modelDurationSeconds) ? s.modelDurationSeconds : 0) +
          (isRawNumber(s.inFlightModelDurationSeconds) ? s.inFlightModelDurationSeconds : 0)
      );
  const liveToolSec = inst.toolClockAnchor
    ? inst.getLiveClockSeconds(inst.toolClockAnchor, nowMs)
    : Math.max(
        inst.frozenClockSnapshot?.convId === inst.currentConvId ? (inst.frozenClockSnapshot?.toolSeconds ?? 0) : 0,
        (isRawNumber(s.toolDurationSeconds) ? s.toolDurationSeconds : 0) +
          (isRawNumber(s.inFlightToolDurationSeconds) ? s.inFlightToolDurationSeconds : 0)
      );
  inst.frozenClockSnapshot = {
    convId: inst.currentConvId,
    turns,
    turnSeconds: Math.max(0, liveTurnSec),
    modelSeconds: Math.max(0, liveModelSec),
    toolSeconds: Math.max(0, liveToolSec),
    hasSubagent,
  };
  if (inst.turnClockAnchor || inst.turnHighWaterMark) {
    const prevHigh = matchesTurn(inst.turnHighWaterMark) ? inst.turnHighWaterMark.seconds : 0;
    inst.turnHighWaterMark = {
      turns,
      seconds: Math.max(liveTurnSec, prevHigh),
      hasSubagent,
    };
  }
  inst.stopTurnClock();
}

export function syncTurnClockState(inst, metrics, isWorkingNow) {
  const s = metrics?.session || {};
  const nowMs = monotonicNowMs();
  const rawBackendSec = isRawNumber(s.currentTurnDurationSeconds) ? Math.max(0, s.currentTurnDurationSeconds) : 0;
  const awaitingNewTurnFlush = isWorkingNow && inst.isAwaitingPostIdleNewTurnFlush(metrics);
  const backendSec = isWorkingNow
    ? inst.capPostIdleBackendTurnSec(rawBackendSec, metrics, nowMs)
    : rawBackendSec;
  const turns = isRawNumber(s.turns) ? s.turns : 0;
  const matchesTurnOrZeroToOne = (hw) =>
    inst.isSameOrMigratedFirstTurn(hw, turns, backendSec);
  const hasSubagentInTurn = Boolean(
    inst.isSubagentRunning ||
    metrics?.isSubagentRunning ||
    (isRawNumber(s.runningSubagentCount) && s.runningSubagentCount > 0) ||
    (matchesTurnOrZeroToOne(inst.turnHighWaterMark) && inst.turnHighWaterMark.hasSubagent)
  );
  if (!isWorkingNow || !inst.shadow) {
    if (inst.turnClockAnchor) {
      if (!inst.turnClockAnchor.awaitingNewTurnFlush) {
        const liveSec = inst.turnClockAnchor.baseSeconds + Math.max(0, (nowMs - inst.turnClockAnchor.anchorMs) / 1000);
        const prevHigh = matchesTurnOrZeroToOne(inst.turnHighWaterMark)
          ? inst.turnHighWaterMark.seconds
          : 0;
        inst.turnHighWaterMark = {
          turns,
          seconds: Math.max(backendSec, liveSec, prevHigh),
          hasSubagent: hasSubagentInTurn,
        };
      }
    }
    inst.stopTurnClock();
    return;
  }
  const frozenMatch =
    !awaitingNewTurnFlush &&
    inst.frozenClockSnapshot &&
    inst.frozenClockSnapshot.convId === inst.currentConvId &&
    inst.isSameOrMigratedFirstTurn(
      { turns: inst.frozenClockSnapshot.turns, seconds: inst.frozenClockSnapshot.turnSeconds },
      turns,
      backendSec
    );
  const frozenTurnFloor = frozenMatch ? inst.frozenClockSnapshot.turnSeconds : 0;
  const frozenModelFloor =
    !awaitingNewTurnFlush &&
    inst.frozenClockSnapshot &&
    inst.frozenClockSnapshot.convId === inst.currentConvId
      ? inst.frozenClockSnapshot.modelSeconds
      : 0;
  const frozenToolFloor =
    !awaitingNewTurnFlush &&
    inst.frozenClockSnapshot &&
    inst.frozenClockSnapshot.convId === inst.currentConvId
      ? inst.frozenClockSnapshot.toolSeconds
      : 0;
  const modelBase = isRawNumber(s.modelDurationSeconds) ? Math.max(0, s.modelDurationSeconds) : 0;
  const modelInFlight = isRawNumber(s.inFlightModelDurationSeconds) ? Math.max(0, s.inFlightModelDurationSeconds) : 0;
  const modelBackendTotal = modelBase + modelInFlight;
  const activeModels = isRawNumber(s.activeModelStepCount) ? Math.max(0, Math.floor(s.activeModelStepCount)) : 0;
  const toolBase = isRawNumber(s.toolDurationSeconds) ? Math.max(0, s.toolDurationSeconds) : 0;
  const toolInFlight = isRawNumber(s.inFlightToolDurationSeconds) ? Math.max(0, s.inFlightToolDurationSeconds) : 0;
  const toolBackendTotal = toolBase + toolInFlight;
  const activeTools = isRawNumber(s.activeToolStepCount) ? Math.max(0, Math.floor(s.activeToolStepCount)) : 0;
  let modelRate = activeModels > 0 ? 1 : 0;
  let toolRate = activeTools > 0 ? 1 : 0;
  const isOptimisticBoot =
    (inst.domIsStreaming || (s.isSubagentTrajectory === true && metrics.isStreaming === true)) &&
    !inst.isSubagentRunning &&
    ((modelBackendTotal === 0 && toolBackendTotal === 0) || s.awaitingFirstTurnStep === true || awaitingNewTurnFlush);
  if (modelRate === 0 && toolRate === 0 && isOptimisticBoot) {
    if (inst.activityPhase === 'executing') toolRate = 1;
    else modelRate = 1;
  }
  inst.syncSubClock('modelClockAnchor', modelBackendTotal, modelBase, modelRate, isWorkingNow, nowMs, frozenModelFloor);
  inst.syncSubClock('toolClockAnchor', toolBackendTotal, toolBase, toolRate, isWorkingNow, nowMs, frozenToolFloor);

  if (!inst.turnClockAnchor) {
    const sameTurnResumeFloor =
      !awaitingNewTurnFlush && matchesTurnOrZeroToOne(inst.turnHighWaterMark)
        ? inst.turnHighWaterMark.seconds
        : 0;
    const startSec = Math.max(backendSec, sameTurnResumeFloor, frozenTurnFloor);
    inst.turnClockAnchor = {
      baseSeconds: startSec,
      anchorMs: nowMs,
      turns,
      lastRenderedSec: Math.round(startSec),
      ...(awaitingNewTurnFlush ? { awaitingNewTurnFlush: true } : {}),
    };
  } else if (turns > inst.turnClockAnchor.turns) {
    const liveSec = inst.turnClockAnchor.baseSeconds + Math.max(0, (nowMs - inst.turnClockAnchor.anchorMs) / 1000);
    if (
      (inst.turnClockAnchor.turns === 0 && turns === 1 && backendSec < liveSec) ||
      (inst.turnClockAnchor.awaitingNewTurnFlush && backendSec <= liveSec + 1.5)
    ) {
      // Delayed SQLite flush of new turn's USER_INPUT row mid-turn: keep live optimistic timer uninterrupted.
      inst.turnClockAnchor.turns = turns;
      delete inst.turnClockAnchor.awaitingNewTurnFlush;
      if (inst.turnHighWaterMark && inst.turnHighWaterMark.turns === 0) {
        inst.turnHighWaterMark.turns = turns;
      }
    } else {
      inst.turnClockAnchor = { baseSeconds: backendSec, anchorMs: nowMs, turns, lastRenderedSec: Math.round(backendSec) };
      inst.turnHighWaterMark = null;
    }
  } else {
    if (!awaitingNewTurnFlush && inst.turnClockAnchor.awaitingNewTurnFlush) {
      delete inst.turnClockAnchor.awaitingNewTurnFlush;
    }
    const liveSec = inst.turnClockAnchor.baseSeconds + Math.max(0, (nowMs - inst.turnClockAnchor.anchorMs) / 1000);
    const highFloor =
      !awaitingNewTurnFlush && matchesTurnOrZeroToOne(inst.turnHighWaterMark)
        ? inst.turnHighWaterMark.seconds
        : 0;
    const effectiveLive = Math.max(liveSec, highFloor);
    if (
      backendSec > effectiveLive + 0.5 ||
      (backendSec > effectiveLive && Math.round(backendSec) > Math.round(effectiveLive))
    ) {
      inst.turnClockAnchor = {
        baseSeconds: backendSec,
        anchorMs: nowMs,
        turns,
        lastRenderedSec: inst.turnClockAnchor.lastRenderedSec,
      };
    }
  }
  inst.frozenClockSnapshot = null;
  if (!awaitingNewTurnFlush) {
    const currentLive = inst.turnClockAnchor.baseSeconds + Math.max(0, (nowMs - inst.turnClockAnchor.anchorMs) / 1000);
    const prevHigh = matchesTurnOrZeroToOne(inst.turnHighWaterMark)
      ? inst.turnHighWaterMark.seconds
      : 0;
    inst.turnHighWaterMark = {
      turns,
      seconds: Math.max(backendSec, currentLive, prevHigh),
      hasSubagent: hasSubagentInTurn,
    };
  }
  if (!inst.turnClockTimer) {
    sharedClockInstances.add(inst);
    ensureSharedClockRunning();
    inst.turnClockTimer = sharedClockTimer;
  }
}

export function resolveLiveClockMetrics(
  inst,
  metrics,
  { rawTurns, clockActive, isWorkingNow, awaitingNewTurnFlush, isRemoteUnbridged, clockNowMs }
) {
  const s = metrics?.session || {};
  const rawBackendTurnSec = isRawNumber(s.currentTurnDurationSeconds)
    ? (isWorkingNow
        ? inst.capPostIdleBackendTurnSec(Math.max(0, s.currentTurnDurationSeconds), metrics, clockNowMs)
        : Math.max(0, s.currentTurnDurationSeconds))
    : null;
  const hwMatchesRawTurns =
    !awaitingNewTurnFlush &&
    inst.isSameOrMigratedFirstTurn(inst.turnHighWaterMark, rawTurns, rawBackendTurnSec);
  const frozenMatchesRawTurns = Boolean(
    !isWorkingNow &&
      inst.frozenClockSnapshot &&
      inst.frozenClockSnapshot.convId === inst.currentConvId &&
      inst.isSameOrMigratedFirstTurn(
        { turns: inst.frozenClockSnapshot.turns, seconds: inst.frozenClockSnapshot.turnSeconds },
        rawTurns,
        rawBackendTurnSec
      )
  );
  const frozenTurnSec = frozenMatchesRawTurns ? inst.frozenClockSnapshot.turnSeconds : 0;
  const highWaterCandidate =
    !isWorkingNow && hwMatchesRawTurns ? inst.turnHighWaterMark.seconds : 0;
  const sameTurnFloor =
    Math.max(
      frozenTurnSec,
      highWaterCandidate > 0 &&
        (inst.turnHighWaterMark?.hasSubagent ||
          isRemoteUnbridged ||
          (s.turnAborted === true &&
            (rawBackendTurnSec === null ||
              rawBackendTurnSec <= 0 ||
              (s.turnAbortedMissingEnd === true && rawBackendTurnSec < highWaterCandidate - 1e-6))) ||
          rawBackendTurnSec === null)
        ? highWaterCandidate
        : 0
    );
  const effectiveIdleTurnSec =
    rawBackendTurnSec !== null
      ? Math.max(rawBackendTurnSec, sameTurnFloor)
      : sameTurnFloor > 0
      ? sameTurnFloor
      : null;
  const liveElapsedSec = clockActive && inst.turnClockAnchor
    ? Math.max(
        inst.turnClockAnchor.baseSeconds + Math.max(0, (clockNowMs - inst.turnClockAnchor.anchorMs) / 1000),
        hwMatchesRawTurns ? inst.turnHighWaterMark.seconds : 0
      )
    : effectiveIdleTurnSec;
  const liveModelSec = clockActive && inst.modelClockAnchor
    ? inst.getLiveClockSeconds(inst.modelClockAnchor, clockNowMs)
    : frozenMatchesRawTurns
    ? Math.max(Number(s.modelDurationSeconds || 0), inst.frozenClockSnapshot.modelSeconds)
    : s.modelDurationSeconds;
  const liveToolSec = clockActive && inst.toolClockAnchor
    ? inst.getLiveClockSeconds(inst.toolClockAnchor, clockNowMs)
    : frozenMatchesRawTurns
    ? Math.max(Number(s.toolDurationSeconds || 0), inst.frozenClockSnapshot.toolSeconds)
    : s.toolDurationSeconds;
  if (inst.turnClockAnchor && isRawNumber(liveElapsedSec)) {
    inst.turnClockAnchor.lastRenderedSec = Math.max(
      inst.turnClockAnchor.lastRenderedSec ?? 0,
      Math.round(liveElapsedSec)
    );
  }
  if (inst.modelClockAnchor && isRawNumber(liveModelSec)) {
    inst.modelClockAnchor.lastRenderedSec = Math.max(
      inst.modelClockAnchor.lastRenderedSec ?? 0,
      Math.round(liveModelSec)
    );
  }
  if (inst.toolClockAnchor && isRawNumber(liveToolSec)) {
    inst.toolClockAnchor.lastRenderedSec = Math.max(
      inst.toolClockAnchor.lastRenderedSec ?? 0,
      Math.round(liveToolSec)
    );
  }
  return { rawBackendTurnSec, sameTurnFloor, liveElapsedSec, liveModelSec, liveToolSec };
}

export function tickTurnClockStep(inst) {
  if (
    !inst.turnClockAnchor ||
    !inst.shadow ||
    !inst.host ||
    (inst.hostMountedInDom && !inst.host.isConnected) ||
    !(inst.hasActiveWork || inst.isStreaming || inst.isSubagentRunning)
  ) {
    inst.stopTurnClock();
    return;
  }
  if (
    (typeof document !== 'undefined' &&
      (document.hidden === true || document.visibilityState === 'hidden')) ||
    inst.host.style?.display === 'none' ||
    inst.host.hasAttribute?.('hidden') ||
    (inst.hostMountedInDom &&
      typeof inst.host.checkVisibility === 'function' &&
      !inst.host.checkVisibility())
  ) {
    return;
  }
  const nowMs = monotonicNowMs();
  const modelAdvanced = inst.updateSubClockDom(inst.modelClockAnchor, '#val-model-dur', inst.locale, nowMs);
  const toolAdvanced = inst.updateSubClockDom(inst.toolClockAnchor, '#val-tool-dur', inst.locale, nowMs);
  if (modelAdvanced || toolAdvanced) {
    const s = inst.lastMetrics?.session || {};
    const rawTurns = finiteInt(s.turns);
    const rawSteps = finiteInt(s.steps);
    const sessionCompCount = finiteInt(s.compactionCount);
    const liveModel = finiteNonNeg(
      inst.modelClockAnchor ? inst.getLiveClockSeconds(inst.modelClockAnchor, nowMs) : s.modelDurationSeconds
    );
    const liveTool = finiteNonNeg(
      inst.toolClockAnchor ? inst.getLiveClockSeconds(inst.toolClockAnchor, nowMs) : s.toolDurationSeconds
    );
    const popSession = inst.getShadowEl('#hud-popover-session');
    if (popSession) {
      popSession.setAttribute(
        'data-exact-summary',
        `turns=${rawTurns}; steps=${rawSteps}; modelSec=${liveModel.toFixed(2)}; toolSec=${liveTool.toFixed(2)}; ttftSec=${finiteNonNeg(s.averageTtftSeconds).toFixed(2)}; tps=${finiteNonNeg(s.outputTps).toFixed(2)}; compactions=${sessionCompCount}`
      );
    }
    const baseModelSnap = finiteNonNeg(s.modelDurationSeconds) + finiteNonNeg(s.inFlightModelDurationSeconds);
    const baseToolSnap = finiteNonNeg(s.toolDurationSeconds) + finiteNonNeg(s.inFlightToolDurationSeconds);
    const liveTurnModel = finiteNonNeg(finiteNonNeg(s.currentTurnModelDurationSeconds) + Math.max(0, liveModel - baseModelSnap));
    const liveTurnTool = finiteNonNeg(finiteNonNeg(s.currentTurnToolDurationSeconds) + Math.max(0, liveTool - baseToolSnap));
    inst.getShadowEl('#val-turn-dur')?.setAttribute(
      'aria-description',
      inst.t('turnBreakdownDesc', {
        model: durationText(liveTurnModel, inst.locale),
        tool: durationText(liveTurnTool, inst.locale),
      })
    );
  }
  const anchorTurnSec = inst.turnClockAnchor.baseSeconds + Math.max(0, (nowMs - inst.turnClockAnchor.anchorMs) / 1000);
  const hwMatchesAnchor = inst.isSameOrMigratedFirstTurn(
    inst.turnHighWaterMark,
    inst.turnClockAnchor.turns,
    anchorTurnSec
  );
  const highTurnSec = hwMatchesAnchor ? inst.turnHighWaterMark.seconds : 0;
  const elapsedSec = Math.max(anchorTurnSec, highTurnSec);
  if (!inst.turnClockAnchor.awaitingNewTurnFlush && hwMatchesAnchor && inst.turnHighWaterMark) {
    inst.turnHighWaterMark.seconds = Math.max(inst.turnHighWaterMark.seconds, elapsedSec);
  }
  const roundedSec = Math.max(0, Math.round(elapsedSec));
  if (inst.ttftWaitAnchor && inst.ttftWaitAnchor.active) {
    const waitSec = Math.max(
      0,
      inst.ttftWaitAnchor.baseSeconds + Math.max(0, (nowMs - inst.ttftWaitAnchor.anchorMs) / 1000)
    );
    const slowSec = inst.ttftWaitAnchor.slowSeconds || 5;
    const stalledSec = inst.ttftWaitAnchor.stalledSeconds || 15;
    const nextGrade = waitSec >= stalledSec ? 'stalled' : waitSec >= slowSec ? 'slow' : 'normal';
    const ttftBadge = inst.getShadowEl('#hud-ttft-badge');
    if (ttftBadge && (nextGrade === 'slow' || nextGrade === 'stalled')) {
      const rateStr = compactRate(waitSec);
      ttftBadge.textContent = inst.t(
        nextGrade === 'stalled' ? 'ttftStalledBadge' : 'ttftSlowBadge',
        { sec: rateStr }
      );
      ttftBadge.classList?.toggle('is-ttft-slow', nextGrade === 'slow');
      ttftBadge.classList?.toggle('is-ttft-stalled', nextGrade === 'stalled');
      ttftBadge.setAttribute('data-ttft-grade', nextGrade);
      ttftBadge.setAttribute(
        'aria-label',
        inst.t(nextGrade === 'stalled' ? 'ttftStalledAria' : 'ttftSlowAria', { sec: rateStr })
      );
      ttftBadge.removeAttribute('hidden');
    }
  }
  if (roundedSec <= inst.turnClockAnchor.lastRenderedSec) return;
  inst.turnClockAnchor.lastRenderedSec = roundedSec;
  const compactTickDur = inst.formatCompactTurnDuration(elapsedSec, inst.locale);
  const tickTurnLabel =
    inst.lastMetrics?.availability === 'remote_unbridged'
      ? inst.t('remoteObservedDur', { dur: inst.formatBareCompactDuration(elapsedSec) })
      : compactTickDur;
  inst.setTurnDurationText(tickTurnLabel);
  const valTurnDurEl = inst.getShadowEl('#val-turn-dur');
  if (valTurnDurEl) {
    const nextCardText = durationText(elapsedSec, inst.locale);
    if (valTurnDurEl.textContent !== nextCardText) {
      valTurnDurEl.textContent = nextCardText;
    }
  }
  const capSession = inst.getShadowEl('.capsule-session');
  if (capSession) {
    const phase =
      inst.activityPhase === 'generating' || inst.activityPhase === 'executing'
        ? inst.activityPhase
        : 'idle';
    const phaseText = phase === 'generating'
      ? inst.t('phaseGenerating')
      : phase === 'executing'
      ? inst.t('phaseExecuting')
      : inst.t('phaseIdle');
    const activeSubs = Math.max(1, inst.runningSubagentCount || 1);
    const sessionReadout = inst.buildSessionReadoutForAria(inst.isSubagentRunning, activeSubs);
    capSession.setAttribute(
      'aria-label',
      inst.t('ariaSessionSummary', { phase: phaseText, readout: sessionReadout })
    );
  }
}
