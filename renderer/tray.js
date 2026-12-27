// AntigravityBox — 托盘快捷面板（配额 / 用量 / 账号 三页签 + ··· 快捷菜单 + 隐私脱敏）。
import {
  invoke,
  fmtTokens,
  fmtUsd,
  fmtTps,
  fmtPct,
  barClass,
  tierBadge,
  escapeHtml,
  maskEmail,
  isPrivacyMasked,
  setPrivacyMasked,
} from './common.js';
import { t, setLanguage, getLanguage } from './i18n.js';

const el = id => document.getElementById(id);
let mode = 'quota';
let accounts = null;
let usage = null;
let config = null;
let hudStatus = null;
let recommend = null;
let switchFlow = null;
let agyCliSync = null;
let trendMetric = 'tokens';
let trayLang = 'zh-Hans';

function applyLang() {
  setLanguage(config?.language ?? 'system');
  trayLang = getLanguage();
  document.title = 'AntigravityBox ' + t('快捷面板');
  el('tab-quota').textContent = t('配额');
  el('tab-usage').textContent = t('用量');
  el('tab-accounts').textContent = t('账号');
  el('open-main').textContent = t('打开主界面 ↗');
  el('menu-open-main').textContent = t('打开主界面');
  el('menu-open-prompts').textContent = t('快捷 Prompt 片段');
  el('tray-prompts').title = t('快捷 Prompt 片段');
  el('menu-refresh-quota').textContent = t('刷新配额');
  el('menu-launch-ag').textContent = t('启动 Antigravity');
  el('menu-quit').textContent = t('退出');
  for (const btn of document.querySelectorAll('.menu-lang')) {
    const pref = btn.dataset.lang;
    btn.textContent = pref === 'system' ? t('跟随系统') : pref === 'zh-Hans' ? t('简体中文') : t('English');
    btn.classList.toggle('active', pref === (config?.language ?? 'system'));
  }
  const hudCheck = el('menu-hud');
  hudCheck.checked = hudStatus ? hudStatus.hudEnabled !== false : config?.hudEnabled !== false;
  el('menu-hud-label').textContent = t('对话状态栏');
  const privBtn = el('tray-privacy');
  privBtn.classList.toggle('active', isPrivacyMasked());
  privBtn.textContent = isPrivacyMasked() ? '🙈' : '👁';
  privBtn.title = t('隐私保护 (Ctrl+Shift+M)');
}

function normalizeTrayGroups(account) {
  if (Array.isArray(account?.quotaGroups) && account.quotaGroups.length) {
    return account.quotaGroups.map(g => ({
      name: g.displayName || g.summaryLabel || g.key || '',
      windows: (g.windows ?? []).map(w => ({
        period: w.period,
        // 投影层 windows[].remaining 已是 0–1 分数,勿再除以 100(与 app.js 同步修复)
        remainingFraction: w.remaining !== null && w.remaining !== undefined ? Number(w.remaining) : null,
        known: w.known !== false,
        resetCountdown: w.resetCountdown ?? '',
      })),
    }));
  }
  const groups = account?.quota?.quota_groups ?? [];
  return groups.map(g => ({
    name: g.display_name || g.family || '',
    windows: (g.buckets ?? []).map(b => ({
      period: b.window,
      remainingFraction: Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : null,
      known: b.remaining_fraction_known !== false,
      resetCountdown: b.reset_countdown ?? '',
    })),
  }));
}

function quotaRows(account) {
  const groups = normalizeTrayGroups(account);
  if (!groups.length) return `<div class="empty">${t('暂无配额数据')}</div>`;
  return groups.map(g => (g.windows ?? []).map(w => {
    const remaining = w.remainingFraction;
    const pct = Number.isFinite(remaining) ? Math.round(remaining * 100) : null;
    const periodLabel = w.period === '5h' ? '5h' : (trayLang === 'en' ? 'Weekly' : '周');
    return `
    <div class="tray-quota q-group">
      <div class="q-head"><span>${escapeHtml(g.name)} · ${periodLabel}</span><span>${pct === null ? '—' : fmtPct(remaining, w.known)}</span></div>
      <div class="bar"><div class="${barClass(remaining)}" style="width:${pct ?? 0}%"></div></div>
      ${w.resetCountdown ? `<div class="q-head"><span style="font-size:10px;color:var(--fg-faint)">${escapeHtml(w.resetCountdown)}${trayLang === 'en' ? ' to reset' : '后重置'}</span></div>` : ''}
    </div>`;
  }).join('')).join('');
}

function renderTraySwitchFlowBanner() {
  if (!switchFlow || !switchFlow.stage || switchFlow.stage === 'idle') return '';
  const cls = switchFlow.stage === 'aborted'
    ? 'aborted'
    : switchFlow.stage === 'failed'
      ? 'failed'
      : switchFlow.stage === 'completed'
        ? 'completed'
        : '';
  const pct = Math.max(0, Math.min(100, Math.round(Number(switchFlow.progressPct ?? 0))));
  const badge = switchFlow.stage === 'aborted'
    ? t('流程已中止（未强杀）')
    : switchFlow.stage === 'failed'
      ? t('切换未完成')
      : switchFlow.stage === 'completed'
        ? t('切换已完成')
        : t('一键切换进度');
  return `
    <div class="switch-flow-card ${cls}" style="padding:8px 10px;margin-bottom:8px;">
      <div class="switch-flow-head" style="margin-bottom:4px;">
        <span class="badge ${switchFlow.stage === 'aborted' ? 'warn' : switchFlow.stage === 'completed' ? 'pro' : ''}">${escapeHtml(badge)}</span>
        ${switchFlow.targetEmail ? `<span style="font-size:11px;font-weight:600;overflow:hidden;text-overflow:ellipsis">${escapeHtml(maskEmail(switchFlow.targetEmail))}</span>` : ''}
        <span style="margin-left:auto;font-size:11px;color:var(--fg-muted)">${pct}%</span>
      </div>
      <div class="bar"><div class="${switchFlow.stage === 'aborted' ? 'warn' : switchFlow.stage === 'failed' ? 'bad' : switchFlow.stage === 'completed' ? 'good' : ''}" style="width:${pct}%"></div></div>
      ${switchFlow.message ? `<div class="switch-flow-msg" style="font-size:11px;margin-top:4px;">${escapeHtml(switchFlow.message)}</div>` : ''}
    </div>`;
}

function renderTrayRecommendBanner() {
  if (!recommend?.enabled || !recommend?.shouldSwitch || !recommend?.bestCandidate) return '';
  const best = recommend.bestCandidate;
  const masked = maskEmail(best.email);
  const inFlight = switchFlow?.inFlight === true;
  const cd = best.cooldown;
  const hint = cd?.expectedReset
    ? t('预计已重置（冷却已过）')
    : (Number.isFinite(best.remaining) ? `${best.remaining}%` : '');
  return `
    <div class="tray-recommend-banner">
      <div class="tray-recommend-row">
        <span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(t('配额偏低 · 推荐切至'))} ${escapeHtml(masked)}${hint ? ` (${escapeHtml(hint)})` : ''}</span>
        <button class="btn small primary" data-switch-restart="${escapeHtml(best.id)}" data-email="${escapeHtml(masked)}" ${inFlight ? 'disabled' : ''}>${t('立即安全切换')}</button>
      </div>
      ${recommend.reason ? `<div style="font-size:11px;color:var(--fg-muted);line-height:1.4;">${escapeHtml(recommend.reason)}</div>` : ''}
    </div>`;
}

async function triggerTraySafeSwitchAndRestart(targetId, targetEmail) {
  if (switchFlow?.inFlight) return;
  const confirmMsg = `${t('将安全切换账号并重启 Antigravity。\n\n请先保存 Antigravity 中未保存的工作；确认后将温和发送关闭请求（绝不强杀），等待进程完全退出后执行四阶段事务切号，并带调试端口重新启动。')}${targetEmail ? `\n\n${targetEmail}` : ''}`;
  if (!window.confirm(confirmMsg)) return;
  switchFlow = {
    inFlight: true,
    targetAccountId: targetId,
    targetEmail: targetEmail || null,
    stage: 'graceful_quit',
    stageIndex: 1,
    totalStages: 5,
    progressPct: 8,
    message: t('安全切换进行中…'),
    warnings: [],
  };
  el('conn').textContent = t('安全切换进行中…');
  render();
  try {
    const res = await invoke('account_switch_and_restart', { id: targetId });
    if (res?.status) {
      switchFlow = res.status;
    } else {
      switchFlow = {
        ...switchFlow,
        inFlight: false,
        stage: res?.aborted ? 'aborted' : (res?.flowOk ? 'completed' : 'failed'),
        progressPct: res?.flowOk ? 100 : (switchFlow?.progressPct ?? 0),
        message: res?.message || res?.flowError || '',
        warnings: Array.isArray(res?.warnings) ? res.warnings : [],
      };
    }
    await refresh();
  } catch (e) {
    switchFlow = {
      ...(switchFlow ?? {}),
      inFlight: false,
      stage: 'failed',
      message: `${t('切换失败:')}${e.message}`,
      warnings: [],
    };
    el('conn').textContent = e.message;
  }
  render();
}

function bindTraySwitchRestartButtons() {
  for (const btn of el('content').querySelectorAll('[data-switch-restart]')) {
    btn.onclick = () => {
      void triggerTraySafeSwitchAndRestart(btn.dataset.switchRestart, btn.dataset.email || '');
    };
  }
}

function renderQuota() {
  const active = accounts?.accounts?.find(a => a.id === accounts.activeId) ?? accounts?.accounts?.[0];
  const notRunning = accounts?.identityState !== 'verified';
  const needsDebug = !notRunning && (hudStatus?.connectionState === 'debug_port_missing' || hudStatus?.mode === 'debug-port-missing');
  const actionBanner = notRunning
    ? `<div class="relaunch-banner" style="padding:8px 10px;margin-bottom:8px;font-size:12px;"><span>${t('Antigravity 未运行')}</span><button class="btn small primary" id="tray-launch-ag">${t('启动 Antigravity')}</button></div>`
    : (needsDebug
      ? `<div class="relaunch-banner" style="padding:8px 10px;margin-bottom:8px;font-size:12px;"><span>${t('未开调试端口')}</span><button class="btn small primary" id="tray-relaunch-hud">${t('HUD 模式重启')}</button></div>`
      : '');
  el('content').innerHTML = `
    ${actionBanner}
    ${renderTraySwitchFlowBanner()}
    ${renderTrayRecommendBanner()}
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
      <span style="font-weight:600;font-size:13px">${escapeHtml(active?.email ? maskEmail(active.email) : t('未登录'))}</span>
      ${tierBadge(active?.subscription_tier)}
      <button class="btn small" id="tray-refresh-quota" style="margin-left:auto">${t('刷新配额')}</button>
    </div>
    ${quotaRows(active)}`;
  bindTraySwitchRestartButtons();
  el('tray-refresh-quota').onclick = async () => {
    const btn = el('tray-refresh-quota');
    btn.disabled = true;
    try {
      await triggerTrayQuotaRefresh();
    } catch (e) {
      el('conn').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  };
  const launchBtn = document.getElementById('tray-launch-ag');
  if (launchBtn) {
    launchBtn.onclick = async () => {
      launchBtn.disabled = true;
      try {
        await triggerTrayLaunchAntigravity();
      } catch (e) {
        el('conn').textContent = e.message;
      } finally {
        launchBtn.disabled = false;
      }
    };
  }
  const relaunchBtn = document.getElementById('tray-relaunch-hud');
  if (relaunchBtn) {
    relaunchBtn.onclick = async () => {
      if (!window.confirm(t('将以 HUD 模式重启 Antigravity。\n\n请先保存 Antigravity 中未保存的工作;确认后将温和请求 Antigravity 退出,并带调试参数重新打开。'))) return;
      relaunchBtn.disabled = true;
      try {
        const result = await invoke('hud_safe_relaunch');
        if (result?.ok === false) el('conn').textContent = `${t('未能自动重启:')}${result.phase === 'quit-timeout' ? t('未能在时限内退出(未强制关闭)') : t('启动失败')}`;
        await refresh();
        render();
      } catch (e) {
        el('conn').textContent = e.message;
      } finally {
        relaunchBtn.disabled = false;
      }
    };
  }
}

async function triggerTrayQuotaRefresh() {
  const active = accounts?.accounts?.find(a => a.id === accounts.activeId) ?? accounts?.accounts?.[0];
  if (active?.id) await invoke('quota_refresh', { id: active.id });
  else await invoke('quota_refresh_all');
  await refresh();
  render();
}

async function triggerTrayLaunchAntigravity() {
  el('conn').textContent = t('正在启动 Antigravity…');
  await invoke('antigravity_launch');
  setTimeout(async () => {
    await refresh();
    render();
  }, 1500);
}

function trendBarsTray(trends) {
  const data = Array.isArray(trends) ? trends : [];
  if (!data.length) return `<div class="empty">${t('暂无数据')}</div>`;
  const key = trendMetric === 'tokens' ? 'total_tokens' : 'request_count';
  const max = Math.max(...data.map(d => Number(d?.[key] ?? 0)), 1);
  return `<div class="trend tray-trend">${data.map(d => {
    const v = Number(d?.[key] ?? 0);
    const day = d?.date ? String(d.date).slice(5) : '';
    return `<div class="tbar" style="height:${Math.max(2, Math.round(v / max * 64))}px" title="${day || ''} ${fmtTokens(v)}"></div>`;
  }).join('')}</div>`;
}

function getTrayPeriodMetrics(raw, key) {
  const p = raw?.periods?.[key] ?? raw?.[key] ?? raw?.selected ?? raw;
  if (!p) return null;
  const s = p.summary ?? p;
  const tt = s.totals ?? {};
  return {
    totalTokens: s.totalTokens ?? s.total_tokens ?? tt.total_tokens ?? 0,
    estimatedUsd: s.estimatedUsd ?? s.estimated_usd ?? p.estimatedUsd ?? 0,
    cacheSavingsUsd: s.cacheSavingsUsd ?? s.cache_savings_usd ?? p.cacheSavingsUsd ?? 0,
    requestCount: s.requestCount ?? s.request_count ?? tt.request_count ?? 0,
    cacheHitRate: s.cacheHitRate ?? p.cacheHitRate ?? 0,
    avgOutputTps: s.avgOutputTps ?? s.avg_output_tps ?? tt.avg_output_tps ?? null,
    dailyTrends: p.dailyTrends ?? s.dailyTrends ?? [],
    byModel: p.byModel ?? s.byModel ?? s.by_model ?? [],
  };
}

function renderUsage() {
  const today = getTrayPeriodMetrics(usage, 'today');
  const week = getTrayPeriodMetrics(usage, '7d');
  const byModel = (today?.byModel ?? []).slice(0, 5);
  el('content').innerHTML = `
    <div class="grid" style="grid-template-columns:1fr 1fr;gap:8px;">
      <div class="card metric" style="margin:0;padding:10px 12px;"><div class="label">${t('今日 Token')}</div><div class="value" style="font-size:18px">${fmtTokens(today?.totalTokens)}</div><div class="hint">${fmtTps(today?.avgOutputTps)}</div></div>
      <div class="card metric" style="margin:0;padding:10px 12px;"><div class="label">${t('今日费用')}</div><div class="value" style="font-size:18px">${fmtUsd(today?.estimatedUsd)}</div></div>
      <div class="card metric" style="margin:0;padding:10px 12px;"><div class="label">${t('今日请求')}</div><div class="value" style="font-size:18px">${fmtTokens(today?.requestCount)}</div></div>
      <div class="card metric" style="margin:0;padding:10px 12px;"><div class="label">${t('缓存命中')}</div><div class="value" style="font-size:18px">${today ? today.cacheHitRate + '%' : '—'}</div>${(today?.cacheSavingsUsd ?? 0) > 0 ? `<div class="hint">${t('已省')} ${fmtUsd(today.cacheSavingsUsd)}</div>` : ''}</div>
    </div>
    <div style="display:flex;align-items:center;gap:8px;margin-top:10px;">
      <span style="font-size:12px;color:var(--fg-muted)">${t('近 7 天')}</span>
      <div class="tabs" style="margin:0;">
        <button data-metric="tokens" class="${trendMetric === 'tokens' ? 'active' : ''}" style="padding:2px 10px;font-size:11px;">${t('Token')}</button>
        <button data-metric="requests" class="${trendMetric === 'requests' ? 'active' : ''}" style="padding:2px 10px;font-size:11px;">${t('请求')}</button>
      </div>
    </div>
    ${trendBarsTray(week?.dailyTrends)}
    <div style="font-size:12px;color:var(--fg-muted);margin:10px 0 4px;">${t('今日活跃模型')}</div>
    ${byModel.length ? `<table style="font-size:12px"><tbody>
      ${byModel.map(m => `<tr><td class="mono" style="padding:4px 6px">${escapeHtml(m.model)}</td><td style="padding:4px 6px">${fmtTokens(m.total_tokens ?? m.totalTokens)}</td><td style="padding:4px 6px">${fmtUsd(m.estimated_usd ?? m.estimatedUsd)}</td></tr>`).join('')}
    </tbody></table>` : `<div class="empty" style="padding:10px 0">${t('今日暂无调用')}</div>`}`;
  for (const btn of el('content').querySelectorAll('[data-metric]')) {
    btn.onclick = () => { trendMetric = btn.dataset.metric; renderUsage(); };
  }
}

function renderAccounts() {
  const list = accounts?.accounts ?? [];
  const inFlight = switchFlow?.inFlight === true;
  const syncAgyEnabled = agyCliSync?.syncAgyCliOnSwitch ?? (config?.syncAgyCliOnSwitch !== false);
  const toggleHtml = `
    <label class="tray-cli-toggle">
      <span>${escapeHtml(t('同步更新 agy CLI 凭据'))}</span>
      <input type="checkbox" id="tray-sync-agy-cli" ${syncAgyEnabled ? 'checked' : ''} />
    </label>`;
  if (!list.length) {
    el('content').innerHTML = `${renderTraySwitchFlowBanner()}${toggleHtml}<div class="empty">${t('暂无已保存账号')}</div>`;
  } else {
    el('content').innerHTML = `
      ${renderTraySwitchFlowBanner()}
      ${renderTrayRecommendBanner()}
      ${toggleHtml}
      ${list.map(a => {
        const isCurrent = a.id === accounts.activeId;
        const pct = Number.isFinite(a.fiveHourRemaining) ? Math.round(a.fiveHourRemaining) : null;
        const weekly = Number.isFinite(a.weeklyRemaining) ? Math.round(a.weeklyRemaining) : null;
        const cooldown = a.standbyCooldown;
        const hasExpectedReset = !isCurrent && (
          cooldown?.expectedReset === true
          || a.standbyRefreshStatus?.mode === 'snapshot_cooldown_elapsed'
          || (Array.isArray(a.staleGroups) && a.staleGroups.length > 0)
        );
        const cooldownText = !isCurrent && !hasExpectedReset && cooldown?.state === 'cooling' && cooldown?.cooldownCountdown
          ? cooldown.cooldownCountdown
          : '';
        const recommended = !isCurrent && recommend?.enabled && recommend?.bestCandidate?.id === a.id;
        return `
        <div class="card" style="margin-bottom:8px;padding:10px 12px;${isCurrent ? 'border-color:var(--accent)' : ''}">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-size:12px;font-weight:600;flex:1;min-width:110px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(maskEmail(a.email))}</span>
            ${isCurrent
              ? `<span class="badge">${t('当前')}</span>`
              : `<button class="btn small primary" data-switch-restart="${escapeHtml(a.id)}" data-email="${escapeHtml(maskEmail(a.email))}" ${inFlight ? 'disabled' : ''}>${t('安全切换并重启')}</button>`}
          </div>
          ${(hasExpectedReset || cooldownText || recommended) ? `
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:5px;">
            ${hasExpectedReset ? `<span class="badge warn">${escapeHtml(t(cooldown?.recoveredFromDepletion ? '预计已重置（冷却已过）' : '预计已重置'))}</span>` : ''}
            ${cooldownText ? `<span class="badge teal">${escapeHtml(t('冷却中 · 约'))} ${escapeHtml(cooldownText)}${escapeHtml(t('后重置'))}</span>` : ''}
            ${recommended ? `<span class="badge pro">${escapeHtml(t('推荐备用'))}</span>` : ''}
          </div>` : ''}
          <div class="bar" style="margin-top:6px"><div class="${barClass(a.fiveHourRemaining / 100)}" style="width:${pct ?? 0}%"></div></div>
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--fg-faint);margin-top:3px">
            <span>${t('5h 剩余')} ${pct === null ? '—' : pct + '%'}${weekly !== null ? ` · ${t('周剩余')} ${weekly}%` : ''}</span>
            ${isCurrent ? '' : `<button class="btn small" style="padding:1px 7px;font-size:10px;" data-switch="${escapeHtml(a.id)}" data-email="${escapeHtml(maskEmail(a.email))}" ${inFlight ? 'disabled' : ''}>${t('仅切号')}</button>`}
          </div>
        </div>`;
      }).join('')}`;
  }
  const agyCheck = el('tray-sync-agy-cli');
  if (agyCheck) {
    agyCheck.onchange = async () => {
      agyCheck.disabled = true;
      try {
        const res = await invoke('agy_cli_sync_set', { enabled: agyCheck.checked });
        agyCliSync = { ...(agyCliSync ?? {}), syncAgyCliOnSwitch: res.syncAgyCliOnSwitch === true };
        if (config) config.syncAgyCliOnSwitch = res.syncAgyCliOnSwitch === true;
      } catch (e) {
        el('conn').textContent = e.message;
        agyCheck.checked = !agyCheck.checked;
      } finally {
        agyCheck.disabled = false;
      }
    };
  }
  bindTraySwitchRestartButtons();
  for (const btn of el('content').querySelectorAll('[data-switch]')) {
    btn.onclick = async () => {
      if (switchFlow?.inFlight) return;
      const targetLabel = btn.dataset.email || btn.dataset.switch || '';
      if (!window.confirm(`${t('确认切换账号？请先退出 Antigravity 再继续。')}${targetLabel ? `\n${targetLabel}` : ''}`)) return;
      btn.disabled = true;
      try { await invoke('account_switch', { id: btn.dataset.switch }); await refresh(); render(); }
      catch (e) { el('conn').textContent = e.message; }
      finally { btn.disabled = false; }
    };
  }
}

function render() {
  if (mode === 'quota') renderQuota();
  else if (mode === 'usage') renderUsage();
  else renderAccounts();
}

async function refresh() {
  try {
    accounts = await invoke('account_list');
    el('conn').textContent = accounts.identityState === 'verified'
      ? `${t('已连接')} · ${accounts.accounts?.length ?? 0} ${t('个账号')}`
      : t('Antigravity 未运行');
  } catch (e) {
    el('conn').textContent = `${t('加载失败:')}${e.message}`;
  }
  try { usage = (await invoke('usage_summary')).summary; } catch {}
  try {
    config = await invoke('config_get');
    setPrivacyMasked(config?.privacyMaskEnabled === true);
    hudStatus = await invoke('hud_status').catch(() => hudStatus);
    recommend = await invoke('auto_switch_recommend').catch(() => recommend);
    agyCliSync = await invoke('agy_cli_sync_get').catch(() => agyCliSync);
    const flowRes = await invoke('account_switch_flow_status').catch(() => null);
    if (flowRes?.flow) switchFlow = flowRes.flow;
    applyLang();
  } catch {}
}

async function setMode(m) {
  mode = m;
  for (const [id, key] of [['tab-quota', 'quota'], ['tab-usage', 'usage'], ['tab-accounts', 'accounts']]) {
    el(id).classList.toggle('active', key === m);
  }
  render();
}

function toggleMenu(show) {
  el('tray-menu').hidden = show === undefined ? !el('tray-menu').hidden : !show;
}

el('tray-more').onclick = e => { e.stopPropagation(); toggleMenu(); };
el('tray-privacy').onclick = async () => {
  const next = !isPrivacyMasked();
  setPrivacyMasked(next);
  applyLang();
  render();
  await invoke('privacy_mask_set', { enabled: next }).catch(() => {});
};
window.agbox.onPrivacyMask?.(enabled => {
  setPrivacyMasked(enabled);
  applyLang();
  render();
});
window.agbox.onHudStatus?.(st => {
  hudStatus = st;
  applyLang();
});
window.agbox.onSwitchFlowStatus?.(flow => {
  switchFlow = flow;
  if (flow?.message) el('conn').textContent = flow.message;
  render();
});
document.addEventListener('click', e => {
  const menu = el('tray-menu');
  if (!menu.hidden && !menu.contains(e.target)) toggleMenu(false);
});

el('menu-open-main').onclick = async () => {
  toggleMenu(false);
  await window.agbox.openMainWindow();
};
el('menu-open-prompts').onclick = async () => {
  toggleMenu(false);
  await invoke('prompts_open_picker');
};
el('tray-prompts').onclick = async () => {
  toggleMenu(false);
  await invoke('prompts_open_picker');
};
el('menu-refresh-quota').onclick = async () => {
  toggleMenu(false);
  try { await triggerTrayQuotaRefresh(); }
  catch (e) { el('conn').textContent = e.message; }
};
el('menu-launch-ag').onclick = async () => {
  toggleMenu(false);
  try { await triggerTrayLaunchAntigravity(); }
  catch (e) { el('conn').textContent = e.message; }
};
el('open-main').onclick = async () => {
  await window.agbox.openMainWindow();
};
for (const btn of document.querySelectorAll('.menu-lang')) {
  btn.onclick = async () => {
    try {
      await invoke('language_set', { language: btn.dataset.lang });
      config = await invoke('config_get');
      applyLang();
      render();
    } catch (e) {
      el('conn').textContent = e.message;
    }
  };
}
el('menu-hud').onchange = async () => {
  try { await invoke('hud_set', { enabled: el('menu-hud').checked }); }
  finally { hudStatus = await invoke('hud_status').catch(() => hudStatus); applyLang(); }
};
el('menu-quit').onclick = async () => {
  await window.agbox.quitApp();
};

el('tab-quota').onclick = () => setMode('quota');
el('tab-usage').onclick = () => setMode('usage');
el('tab-accounts').onclick = () => setMode('accounts');

async function refreshIfVisible() {
  if (document.hidden || document.visibilityState !== 'visible') return;
  await refresh();
  render();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void refreshIfVisible();
  }
});

await refresh();
applyLang();
setMode('quota');
setInterval(() => { void refreshIfVisible(); }, 60_000);
