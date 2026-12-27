// AntigravityBox — 主控制台（7 个原生中文视图）。纯原生 ES Module，零框架依赖。
import {
  invoke,
  fmtTokens,
  fmtUsd,
  fmtTps,
  fmtPct,
  fmtTime,
  fmtBytes,
  barClass,
  tierBadge,
  thinkingEffortBadge,
  escapeHtml,
  maskEmail,
  isPrivacyMasked,
  setPrivacyMasked,
  showPage,
} from './common.js';
import { usageEventsCsv, projectMonthlyCost } from '../core/csv.js';
import { t, setLanguage } from './i18n.js';
import { renderConversationsPage } from './pages/conversations.js';
import { renderCustomizationsPage } from './pages/customizations.js';
import { renderPromptsPage } from './pages/prompts.js';
import { renderStoragePage } from './pages/storage.js';
import { renderDoctorPage } from './pages/doctor.js';
import { renderAboutPage } from './pages/about.js';
import { renderUsagePage, setUsageDiagMode } from './pages/usage.js';
import { renderInsightsPage } from './pages/insights.js';

const state = {
  status: null,
  hudStatus: null,
  accounts: null,
  usage: null,
  usagePeriod: 'today',       // today | 7d | 30d | all | custom
  usageCustom: null,          // { startDate?, endDate?, startSec?, endExclusiveSec?, cycleWindow?, cycleFamily?, cycleResetTime?, label? }
  usageBreakdownMode: 'model', // model | effort
  usagePeriodPopover: false,
  insightsPeriod: 'month',     // week | month | 90d | year
  insightsSubscriptionUsd: null,
  config: null,
  recommend: null,
  switchFlow: null,
  agyCliSync: null,
  quotaCollapsed: null,
  quotaHistoryRange: 24,
  convQuery: '',
  convSort: 'recent',
};

const el = id => document.getElementById(id);
function langIsEn() { return document.documentElement.lang === 'en'; }

/* ---------------- 通用数据归一化辅助 ---------------- */

function normalizeQuotaGroups(account) {
  // 优先读取新版投射 quotaGroups（带动态 3P 池名称：Claude / GPT / Claude/GPT），回退 legacy quota.quota_groups
  if (Array.isArray(account?.quotaGroups) && account.quotaGroups.length) {
    return account.quotaGroups.map(g => ({
      key: g.key,
      displayName: g.displayName || g.summaryLabel || g.key || '',
      isStandalone: Boolean(g.isStandalone),
      windows: (g.windows ?? []).map(w => ({
        period: w.period,
        // 投影层 windows[].remaining 已是 0–1 分数(0.32 = 32%),不能再除以 100 —— 否则所有百分比缩小百倍
        remainingFraction: w.remaining !== null && w.remaining !== undefined ? Number(w.remaining) : null,
        known: w.known !== false,
        stale: w.stale === true,
        resetCountdown: w.resetCountdown ?? '',
      })),
    }));
  }
  const groups = account?.quota?.quota_groups;
  if (Array.isArray(groups) && groups.length) {
    return groups.map(g => ({
      key: g.family || g.display_name || '',
      displayName: g.display_name || g.family || '',
      isStandalone: false,
      windows: (g.buckets ?? []).map(b => ({
        period: b.window,
        remainingFraction: Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : null,
        known: b.remaining_fraction_known !== false,
        stale: b.stale === true,
        resetCountdown: b.reset_countdown ?? '',
      })),
    }));
  }
  const models = account?.quota?.models ?? [];
  const byKey = new Map();
  for (const m of models) {
    for (const k of ['family_5h', 'family_weekly']) {
      const w = m[k];
      if (!w || !w.family) continue;
      const period = k === 'family_5h' ? '5h' : 'weekly';
      const gkey = `${w.family}:${period}`;
      if (!byKey.has(gkey)) {
        byKey.set(gkey, {
          key: w.family,
          displayName: w.family,
          isStandalone: false,
          windows: [{
            period,
            // legacy models 的 remaining_percentage 是 0–100 整数,remaining_fraction 是 0–1;>1 一律按百分数归一
            remainingFraction: (() => { const raw = w.remaining_percentage ?? w.remaining_fraction; return Number.isFinite(raw) ? (raw > 1 ? raw / 100 : raw) : null; })(),
            known: true,
            stale: false,
            resetCountdown: w.reset_countdown ?? '',
          }],
        });
      }
    }
  }
  return [...byKey.values()];
}

function renderQuotaRows(groups) {
  if (!groups.length) return `<div class="empty">${t('暂无配额数据 — 刷新配额或确认已登录 Antigravity')}</div>`;
  const blocks = [];
  for (const g of groups) {
    for (const w of g.windows ?? []) {
      const remaining = w.remainingFraction;
      const known = w.known !== false;
      const pct = Number.isFinite(remaining) ? Math.round(remaining * 100) : null;
      const periodText = w.period === '5h' ? (langIsEn() ? '5h' : '5 小时') : w.period === 'weekly' ? (langIsEn() ? 'Weekly' : '每周') : escapeHtml(w.period);
      const countdown = w.resetCountdown ? ` · ${escapeHtml(w.resetCountdown)}${t('后重置')}` : '';
      const expectedReset = w.stale ? ` <span class="badge warn">${t('预计已重置')}</span>` : '';
      blocks.push(`
      <div class="quota-row">
        <div class="q-head">
          <span class="name">${escapeHtml(g.displayName)} · ${periodText}${expectedReset}</span>
          <span class="pct">${pct === null ? '—' : fmtPct(remaining, known)}</span>
        </div>
        <div class="bar"><div class="${barClass(remaining)}" style="width:${pct === null ? 0 : pct}%"></div></div>
        ${countdown ? `<div class="q-head"><span class="pct" style="font-size:11px">${countdown}</span></div>` : ''}
      </div>`);
    }
  }
  return blocks.join('') || `<div class="empty">${t('暂无配额数据 — 刷新配额或确认已登录 Antigravity')}</div>`;
}

function normalizeUsagePeriodView(usage, periodKey) {
  if (!usage) return null;
  if (periodKey === 'custom') return usage.selected ?? usage;
  return usage.periods?.[periodKey] ?? usage[periodKey] ?? usage.selected ?? usage;
}

function extractSummaryMetrics(periodObj) {
  if (!periodObj) return null;
  const s = periodObj.summary ?? periodObj;
  const tt = s.totals ?? {};
  const inputTokens = s.promptTokens ?? tt.input_tokens ?? 0;
  const cachedTokens = s.cachedTokens ?? tt.cached_tokens ?? 0;
  const cacheWriteTokens = s.cacheWriteTokens ?? tt.cache_write_tokens ?? 0;
  const outputTokens = s.candidatesTokens ?? tt.output_tokens ?? 0;
  const totalTokens = s.totalTokens ?? s.total_tokens ?? tt.total_tokens ?? 0;
  const requestCount = s.requestCount ?? s.request_count ?? tt.request_count ?? 0;
  const estimatedUsd = s.estimatedUsd ?? s.estimated_usd ?? periodObj.estimatedUsd ?? 0;
  const avgOutputTps = s.avgOutputTps ?? s.avg_output_tps ?? tt.avg_output_tps ?? null;
  const cacheHitRate = s.cacheHitRate ?? periodObj.cacheHitRate ?? (() => {
    const denom = inputTokens + cachedTokens + cacheWriteTokens;
    return denom > 0 ? Math.round((cachedTokens / denom) * 1000) / 10 : 0;
  })();
  return {
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
    requestCount,
    estimatedUsd,
    cacheSavingsUsd: s.cacheSavingsUsd ?? s.cache_savings_usd ?? periodObj.cacheSavingsUsd ?? 0,
    cacheHitRate,
    avgOutputTps,
    byModel: periodObj.byModel ?? s.byModel ?? s.by_model ?? [],
    byModelEffort: periodObj.byModelEffort ?? s.byModelEffort ?? s.by_model_effort ?? [],
    hasThinkingEffortVariants: Boolean(periodObj.hasThinkingEffortVariants ?? s.hasThinkingEffortVariants),
    dailyTrends: periodObj.dailyTrends ?? s.dailyTrends ?? [],
    todayHourly: periodObj.todayHourly ?? s.todayHourly ?? [],
    databasesScanned: s.databasesScanned ?? usageScannedFallback(periodObj),
    hasError: Boolean(s.hasError ?? periodObj.hasError),
  };
}

function usageScannedFallback(obj) {
  return obj?.databases_scanned ?? obj?.databasesScanned ?? '—';
}

function renderConnBadge(hud, accounts) {
  const pill = el('conn-badge');
  const info = el('conn-info');
  if (!pill || !info) return;
  const conn = hud?.connectionState;
  const hudSt = hud?.hudState;
  const verified = accounts?.identityState === 'verified';

  let label = t('未连接 / 需重启');
  let cls = 'muted';
  if (conn === 'connected') {
    if (hudSt === 'active') {
      label = t('已连接 · HUD');
      cls = 'good';
    } else {
      label = t('已连接');
      cls = 'good';
    }
  } else if (conn === 'debug_port_missing') {
    label = t('未连接 / 需重启');
    cls = 'warn';
  } else if (verified) {
    label = t('已连接');
    cls = 'good';
  }
  pill.className = `conn-state-pill ${cls}`;
  pill.textContent = label;

  const activeAcct = accounts?.accounts?.find(a => a.id === accounts.activeId);
  info.textContent = activeAcct?.email
    ? maskEmail(activeAcct.email)
    : verified
      ? `${t('已连接')} · ${accounts?.accounts?.length ?? 0} ${t('个账号')}`
      : t('Antigravity 未运行或未登录');
}

function renderPrivacyButton() {
  const btn = el('privacy-toggle');
  if (!btn) return;
  const masked = isPrivacyMasked();
  btn.classList.toggle('active', masked);
  btn.textContent = masked ? '🙈' : '👁';
  btn.title = t('隐私保护 (Ctrl+Shift+M)');
}

/* ---------------- Overview ---------------- */

function tokenBreakdownRows(metrics) {
  if (!metrics) return '';
  const rows = [
    [t('未缓存输入'), metrics.inputTokens, 'seg-in'],
    [t('缓存读取'), metrics.cachedTokens, 'seg-cached'],
    [t('缓存写入'), metrics.cacheWriteTokens, 'seg-write'],
    [t('输出'), metrics.outputTokens, 'seg-out'],
  ];
  const total = rows.reduce((n, r) => n + r[1], 0) || 1;
  return `
    <div class="breakdown-bar">
      ${rows.filter(r => r[1] > 0).map(r => `<div class="bd ${r[2]}" style="width:${Math.max(1, Math.round(r[1] / total * 100))}%"></div>`).join('')}
    </div>
    <div class="breakdown-grid">
      ${rows.map(r => `<div class="breakdown-item"><span class="legend-dot ${r[2]}"></span><span class="bd-label">${r[0]}</span><span class="bd-val">${fmtTokens(r[1])}</span></div>`).join('')}
      ${metrics.cacheSavingsUsd > 0 ? `<div class="breakdown-item"><span class="bd-label">${t('缓存节省')}</span><span class="bd-val">${fmtUsd(metrics.cacheSavingsUsd)}</span></div>` : ''}
    </div>`;
}

function pricingBadge(m) {
  if (m.partiallyPriced) return `<span class="badge free">${t('部分计价')}</span>`;
  if (m.priced === false) return `<span class="badge free">${langIsEn() ? 'Unpriced' : '未计价'}</span>`;
  return `<span class="badge pro">${t('已计价')}</span>`;
}

function modelUsageTable(rows, { compact = false, showEffort = false } = {}) {
  const models = (rows ?? []).slice(0, compact ? 8 : 30);
  if (!models.length) return `<div class="empty">${t(compact ? '今日暂无调用' : '暂无数据')}</div>`;
  const totalCost = models.reduce((n, m) => n + (m.estimated_usd ?? m.estimatedUsd ?? 0), 0) || 1;
  return `<table><thead><tr><th>${t('模型')}</th><th>${t('请求')}</th><th>${t('Token')}</th><th>${t('输出速度')}</th><th>${t('缓存命中')}</th>${compact ? '' : `<th>${t('输入')}</th><th>${t('输出')}</th>`}<th>${t('费用')}</th><th>${t('费用占比')}</th><th>${t('计价')}</th></tr></thead><tbody>
    ${models.map(m => {
      const inp = m.input_tokens ?? m.promptTokens ?? 0;
      const cac = m.cached_tokens ?? m.cachedTokens ?? 0;
      const wr = m.cache_write_tokens ?? m.cacheWriteTokens ?? 0;
      const out = m.output_tokens ?? m.candidatesTokens ?? 0;
      const tot = m.total_tokens ?? m.totalTokens ?? 0;
      const req = m.request_count ?? m.requestCount ?? 0;
      const usd = m.estimated_usd ?? m.estimatedUsd ?? 0;
      const tps = m.avgOutputTps ?? m.avg_output_tps ?? null;
      const effort = showEffort ? (m.thinkingEffort ?? m.thinking_effort ?? '') : '';
      const denom = inp + cac + wr;
      const hit = denom > 0 ? Math.round(cac / denom * 1000) / 10 : null;
      const share = totalCost > 0 ? usd / totalCost : 0;
      return `<tr>
      <td class="mono">${escapeHtml(m.model || m.name)}${effort ? thinkingEffortBadge(effort) : ''}</td>
      <td>${fmtTokens(req)}</td>
      <td>${fmtTokens(tot)}</td>
      <td>${fmtTps(tps)}</td>
      <td>${hit === null ? '—' : hit + '%'}</td>
      ${compact ? '' : `<td>${fmtTokens(inp)}</td><td>${fmtTokens(out)}</td>`}
      <td>${fmtUsd(usd)}</td>
      <td><div class="share-cell"><div class="bar tiny"><div style="width:${Math.max(2, Math.round(share * 100))}%"></div></div><span>${Math.round(share * 100)}%</span></div></td>
      <td>${pricingBadge(m)}</td>
    </tr>`;
    }).join('')}
  </tbody></table>`;
}

async function renderOverview() {
  const root = el('page-overview');
  const acct = state.accounts?.accounts?.find(a => a.id === state.accounts?.activeId) ?? state.accounts?.accounts?.[0];
  const todayRaw = normalizeUsagePeriodView(state.usage, 'today');
  const today = extractSummaryMetrics(todayRaw);
  const all = extractSummaryMetrics(normalizeUsagePeriodView(state.usage, 'all'));
  const tier = acct?.subscription_tier ?? state.status?.activeSubscriptionTier ?? '';
  const email = acct?.email ?? state.status?.activeAccountEmail ?? state.status?.liveAccountEmail;
  const hud = state.hudStatus ?? (await invoke('hud_status').catch(() => null));
  const [history, projAttrRes] = await Promise.all([
    invoke('quota_history', { hours: state.quotaHistoryRange }).catch(() => null),
    invoke('usage_project_attribution', {
      period: 'week',
      mergeWorktrees: true,
      privacyMasked: isPrivacyMasked(),
    }).catch(() => null),
  ]);
  const runway = projAttrRes?.report?.runway ?? null;
  const hasValidRunway = Boolean(runway && runway.status && runway.status !== 'insufficient_data');
  const runwaySummaryHtml = (() => {
    if (!hasValidRunway) return '';
    const st = runway.status;
    const stLabel = st === 'safe' ? t('续航安全') : st === 'tight' ? t('续航偏紧') : t('触顶高危');
    const detail = runway.hoursBeforeReset !== null && runway.hoursBeforeReset > 0
      ? `${t('预计早于重置')} ${escapeHtml(String(runway.hoursBeforeReset))}h ${t('触顶')}`
      : (runway.projectedRemainingAtResetPct !== null && runway.projectedRemainingAtResetPct !== undefined
          ? `${t('预计重置前余量')} ${escapeHtml(String(runway.projectedRemainingAtResetPct))}%`
          : '');
    const burnRate = runway.dailyBurnPct !== null && runway.dailyBurnPct !== undefined
      ? `${t('日均')} ${escapeHtml(String(runway.dailyBurnPct))}%/${t('天')}${runway.dailyBurnUsd ? ` · ${fmtUsd(runway.dailyBurnUsd)}/${t('天')}` : ''}`
      : '';
    return `
    <div class="ov-runway-strip status-${escapeHtml(st)}">
      <div class="ov-runway-left">
        <span class="runway-badge ${escapeHtml(st)}">${escapeHtml(stLabel)}</span>
        <span>${t('周配额续航')}：${[detail, burnRate].filter(Boolean).join(' · ')}</span>
      </div>
      <button class="btn small" id="ov-open-project-runway">${t('查看项目归因')}</button>
    </div>`;
  })();
  const remoteSessions = state.hudStatus?.remoteSessions ?? state.status?.remoteSessions ?? state.accounts?.remoteSessions ?? [];

  const needsRelaunch = hud?.connectionState === 'debug_port_missing' || hud?.mode === 'debug-port-missing';
  const hudClass = hud?.connectionState === 'connected'
    ? (hud?.hudState === 'active' ? 'good' : 'blue')
    : needsRelaunch ? 'warn' : 'muted';
  const partialPricing = (today?.byModel ?? []).some(m => m.partiallyPriced || m.priced === false);
  const burn = email ? history?.burnRates?.[email] : null;
  const burnBadges = [];
  if (burn?.fiveHour && burn.fiveHour.pctPerHour > 0) {
    const eta = burn.fiveHour.hoursToExhaust !== null ? ` · ${t('预计')} ${burn.fiveHour.hoursToExhaust}h ${t('耗尽')}` : '';
    const cls = burn.fiveHour.status === 'critical' || burn.fiveHour.status === 'fast' ? 'free' : 'pro';
    burnBadges.push(`<span class="badge ${cls}">5h ${t('消耗速率')} ${burn.fiveHour.pctPerHour}%/h${eta}</span>`);
  }
  if (burn?.weekly && burn.weekly.pctPerHour > 0) {
    const eta = burn.weekly.hoursToExhaust !== null ? ` · ${t('预计')} ${burn.weekly.hoursToExhaust}h ${t('耗尽')}` : '';
    burnBadges.push(`<span class="badge pro">${t('周')} ${t('消耗速率')} ${burn.weekly.pctPerHour}%/h${eta}</span>`);
  }

  root.innerHTML = `
    <h1>${t('总览')}</h1>
    <p class="page-sub">${t('当前账号、双周期配额与今日消耗一屏尽览')}</p>
    ${needsRelaunch ? `
    <div class="relaunch-banner">
      <span>${t('Antigravity 当前未开启调试端口，点击「一键安全重启」以激活 HUD 与界面增强')}</span>
      <button class="btn small primary" id="ov-safe-relaunch">${t('一键安全重启 Antigravity')}</button>
    </div>` : ''}
    ${hud ? `<div class="hud-strip"><span class="dot ${hudClass}"></span><span>${t('对话 HUD:')}${escapeHtml(hud?.message || hud?.mode || '—')}</span><span class="hud-hint">${hud?.windows ? `${hud.windows} ${langIsEn() ? 'window(s)' : '个窗口'}` : ''}</span></div>` : ''}
    <div class="card">
      <div class="acct">
        <div class="head">
          <span class="email">${escapeHtml(email ? maskEmail(email) : t('未检测到登录账号'))}</span>
          ${email ? `<button class="btn small" id="ov-copy-email" title="${langIsEn() ? 'Copy raw email' : '复制完整邮箱'}">📋</button>` : ''}
          ${tierBadge(tier)}
          <div class="actions">
            <button class="btn small" id="ov-equiv">${t('官方额度估算')}</button>
            <button class="btn small" id="ov-refresh-quota">${t('刷新配额')}</button>
            <button class="btn small" id="ov-open-accounts">${t('管理账号')}</button>
          </div>
        </div>
        <div>${renderQuotaRows(normalizeQuotaGroups(acct))}</div>
      </div>
    </div>
    ${runwaySummaryHtml}
    <div class="grid cols-4">
      <div class="card metric"><div class="label">${t('今日 Token')}</div><div class="value">${fmtTokens(today?.totalTokens)}</div><div class="hint">${t('历史累计')} ${fmtTokens(all?.totalTokens)} · ${fmtTps(today?.avgOutputTps)}</div></div>
      <div class="card metric"><div class="label">${t('今日费用估算')}${partialPricing ? ` <span class="badge free">${t('部分计价')}</span>` : ''}</div><div class="value">${fmtUsd(today?.estimatedUsd)}</div><div class="hint">${t('历史累计')} ${fmtUsd(all?.estimatedUsd)}</div></div>
      <div class="card metric"><div class="label">${t('今日请求数')}</div><div class="value">${fmtTokens(today?.requestCount)}</div><div class="hint">${t('历史累计')} ${fmtTokens(all?.requestCount)}</div></div>
      <div class="card metric"><div class="label">${t('今日缓存命中')}</div><div class="value">${today ? today.cacheHitRate + '%' : '—'}</div><div class="hint">${((today?.cacheSavingsUsd ?? 0) > 0 || (all?.cacheSavingsUsd ?? 0) > 0) ? `${t('已省')} ${fmtUsd(today?.cacheSavingsUsd ?? 0)} · ${t('历史省')} ${fmtUsd(all?.cacheSavingsUsd ?? 0)}` : t('越高越省额度')}</div></div>
    </div>
    <div class="grid cols-2">
      <div class="card"><h2>${t('今日 Token 明细')}</h2>${tokenBreakdownRows(today)}</div>
      <div class="card"><h2>${t('今日时段消耗')}</h2><div class="trend" id="ov-hourly">${hourlyBars(today?.todayHourly)}</div></div>
    </div>
    <div class="card">
      <div class="card-head-row">
        <h2>${t('配额历史')}</h2>
        <div class="tabs" style="margin:0;">
          <button data-qh="24" class="${state.quotaHistoryRange === 24 ? 'active' : ''}">${t('24 小时')}</button>
          <button data-qh="168" class="${state.quotaHistoryRange === 168 ? 'active' : ''}">${t('7 天')}</button>
        </div>
      </div>
      ${burnBadges.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">${burnBadges.join('')}</div>` : ''}
      <div id="ov-quota-history">${quotaHistoryChart(history, email)}</div>
    </div>
    ${remoteSessions.length ? `
    <div class="card">
      <h2>${t('远端 SSH 工作区（只读）')}</h2>
      <table><thead><tr><th>SSH</th><th>${t('账号')}</th><th>${t('状态')}</th><th>5h / Weekly</th></tr></thead><tbody>
        ${remoteSessions.map(rs => `<tr>
          <td>${escapeHtml(rs.hostLabel || rs.environmentId)}</td>
          <td>${escapeHtml(rs.email ? maskEmail(rs.email) : '—')}</td>
          <td><span class="badge ${rs.state === 'connected' ? 'pro' : 'free'}">${escapeHtml(rs.state)}</span></td>
          <td>${rs.quotaOverview?.fiveHourRemaining ?? '—'}% / ${rs.quotaOverview?.weeklyRemaining ?? '—'}%</td>
        </tr>`).join('')}
      </tbody></table>
    </div>` : ''}
    <div class="card"><h2>${t('今日活跃模型')}</h2>${modelUsageTable(today?.byModel, { compact: true })}</div>`;

  const relaunchBtn = el('ov-safe-relaunch');
  if (relaunchBtn) {
    relaunchBtn.onclick = () => runWithSpinner('ov-safe-relaunch', async () => {
      if (!window.confirm(t('将以 HUD 模式重启 Antigravity。\n\n请先保存 Antigravity 中未保存的工作;确认后将温和请求 Antigravity 退出,并带调试参数重新打开。'))) return;
      const result = await invoke('hud_safe_relaunch');
      if (result?.ok === false) {
        alert(`${t('未能自动重启:')}${result.phase === 'quit-timeout' ? t('未能在时限内退出(未强制关闭)') : t('启动失败')}`);
      } else {
        await refreshHudStatus();
        await renderOverview();
      }
    });
  }
  const copyBtn = el('ov-copy-email');
  if (copyBtn && email) {
    copyBtn.onclick = async () => {
      await navigator.clipboard?.writeText(email).catch(() => {});
      copyBtn.textContent = '✓';
      setTimeout(() => { copyBtn.textContent = '📋'; }, 1200);
    };
  }
  el('ov-equiv').onclick = () => openEquivalenceModal(acct?.id);
  el('ov-refresh-quota').onclick = () => runWithSpinner('ov-refresh-quota', async () => {
    if (acct?.id) await invoke('quota_refresh', { id: acct.id });
    else await invoke('quota_refresh_all');
    await refreshAccounts();
    await renderOverview();
  });
  el('ov-open-accounts').onclick = () => showPage('accounts');
  const openRunwayBtn = el('ov-open-project-runway');
  if (openRunwayBtn) {
    openRunwayBtn.onclick = async () => {
      setUsageDiagMode('projects');
      showPage('usage');
      await renderActive();
    };
  }
  for (const btn of root.querySelectorAll('[data-qh]')) {
    btn.onclick = async () => {
      state.quotaHistoryRange = Number(btn.dataset.qh);
      await renderOverview();
    };
  }
}

function hourlyBars(hourly) {
  const data = Array.isArray(hourly) && hourly.length ? hourly : Array.from({ length: 24 }, () => 0);
  const max = Math.max(...data.map(d => Number(d?.total_tokens ?? d ?? 0)), 1);
  return data.map(d => {
    const v = Number(d?.total_tokens ?? d ?? 0);
    return `<div class="tbar" style="height:${Math.max(2, Math.round(v / max * 84))}px" title="${fmtTokens(v)}"></div>`;
  }).join('');
}

function quotaHistoryChart(history, email) {
  const points = Array.isArray(history?.points) ? history.points : [];
  const series = points
    .map(p => ({
      ts: Number(p.ts),
      five: p.accounts?.find(a => a.email === email)?.fiveHour ?? null,
      weekly: p.accounts?.find(a => a.email === email)?.weekly ?? null,
    }))
    .filter(p => p.five !== null || p.weekly !== null);
  if (series.length < 2) {
    return `<div class="empty">${t('暂无足够的历史数据 — 配额刷新(手动或自动)后会自动积累')}</div>`;
  }
  const w = 620, h = 150, pad = 8;
  const t0 = series[0].ts;
  const t1 = series[series.length - 1].ts || t0 + 1;
  const x = ts => t1 > t0 ? pad + (ts - t0) / (t1 - t0) * (w - pad * 2) : pad;
  const y = v => h - pad - (Math.max(0, Math.min(100, v)) / 100) * (h - pad * 2);
  const path = key => series.filter(p => p[key] !== null).map((p, i) => `${i ? 'L' : 'M'}${x(p.ts).toFixed(1)},${y(p[key]).toFixed(1)}`).join(' ');
  const fivePath = path('five');
  const weeklyPath = path('weekly');
  const hasWeekly = series.some(p => p.weekly !== null);
  const fmtClock = ts => {
    const d = new Date(ts * 1000);
    return state.quotaHistoryRange === 24
      ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00`;
  };
  return `
    <svg class="qhistory" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img">
      <line x1="${pad}" y1="${y(25)}" x2="${w - pad}" y2="${y(25)}" class="qh-grid" />
      <line x1="${pad}" y1="${y(50)}" x2="${w - pad}" y2="${y(50)}" class="qh-grid" />
      <line x1="${pad}" y1="${y(75)}" x2="${w - pad}" y2="${y(75)}" class="qh-grid" />
      ${weeklyPath ? `<path d="${weeklyPath}" class="qh-line qh-weekly" />` : ''}
      ${fivePath ? `<path d="${fivePath}" class="qh-line qh-five" />` : ''}
    </svg>
    <div class="qh-legend">
      <span><span class="legend-dot qh-five"></span>${langIsEn() ? 'Shared pool 5h' : '共享池 5 小时'}</span>
      ${hasWeekly ? `<span><span class="legend-dot qh-weekly"></span>${langIsEn() ? 'Weekly' : '每周'}</span>` : ''}
      <span class="qh-range">${fmtClock(series[0].ts)} → ${fmtClock(series[series.length - 1].ts)} · ${series.length} ${t('个采样点')}</span>
    </div>`;
}

/* ---------------- 官方额度估算弹窗 ---------------- */

async function openEquivalenceModal(accountId) {
  el('equiv-mask')?.remove();
  const mask = document.createElement('div');
  mask.id = 'equiv-mask';
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal compact" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${t('官方额度估算')}</h2>
        <button class="btn small" id="equiv-close">${t('关闭')}</button>
      </div>
      <div style="font-size:12px;color:var(--fg-muted);margin-bottom:10px;">${t('按模型池估算本轮 5h / 每周满额等效消耗（基于官方剩余百分比 ÷ 本轮账本实际消耗反推）')}</div>
      <div class="modal-body" id="equiv-body"><div class="loading">…</div></div>
    </div>`;
  document.body.appendChild(mask);
  mask.addEventListener('click', e => { if (e.target === mask) mask.remove(); });
  el('equiv-close').onclick = () => mask.remove();
  try {
    const res = await invoke('quota_equivalence', { accountId });
    const list = (res.estimates ?? []).filter(est => est.option?.isAvailable);
    const body = el('equiv-body');
    if (!body) return;
    if (!list.length) {
      body.innerHTML = `<div class="empty">${t('未观测到可用的配额周期数据，请先在总览或账号页刷新一次实时配额。')}</div>`;
      return;
    }
    body.innerHTML = `<div class="equiv-grid">${list.map(est => {
      const opt = est.option;
      const warnText = est.status === 'no_ledger'
        ? t('该周期暂无本地账本消耗')
        : est.isUnpriced
          ? t('池内模型未定价')
          : est.isPartialPricing
            ? t('部分模型未定价，金额偏低')
            : est.isRough
              ? t('已用比例过低 (<15%)，估算偏差较大')
              : '';
      return `
      <div class="equiv-card">
        <div class="ec-title">${escapeHtml(opt.menuTitle)}</div>
        <div class="ec-sub">${escapeHtml(opt.rangeSummaryText || opt.subtitle)}</div>
        <div class="ec-val">${est.impliedFullUsd !== null ? fmtUsd(est.impliedFullUsd) : '—'}</div>
        <div class="ec-sub">
          ${t('满额等效 Token')}：${est.impliedFullTokens !== null ? fmtTokens(est.impliedFullTokens) : '—'}<br/>
          ${t('本轮已用')}：${est.usedPct !== null ? Math.round(est.usedPct) + '%' : '—'}（${fmtUsd(est.poolUsd)} · ${fmtTokens(est.poolTokens)}）<br/>
          ${t('池内缓存命中')}：${est.cacheRatePct !== null ? est.cacheRatePct + '%' : '—'}
          ${warnText ? `<br/><span class="badge warn" style="margin-top:4px">${escapeHtml(warnText)}</span>` : ''}
        </div>
      </div>`;
    }).join('')}</div>`;
  } catch (error) {
    const body = el('equiv-body');
    if (body) body.innerHTML = `<div class="error-box">${escapeHtml(error.message)}</div>`;
  }
}

/* ---------------- Cost Donut ---------------- */

const DONUT_COLORS = ['#4285f4', '#1a9a5c', '#e2a336', '#9b72f2', '#e26a8d', '#26a6b8', '#7cb342', '#f26a3d', '#5f6673'];

function costDonut(rows, showEffort = false) {
  const getUsd = m => m.estimated_usd ?? m.estimatedUsd ?? 0;
  const models = (rows ?? []).filter(m => getUsd(m) > 0).slice(0, 8);
  if (!models.length) return `<div class="empty">${t('暂无数据')}</div>`;
  const total = models.reduce((n, m) => n + getUsd(m), 0);
  const rest = (rows ?? []).slice(8).reduce((n, m) => n + getUsd(m), 0);
  const items = models.map((m, i) => {
    const ef = showEffort && (m.thinkingEffort || m.thinking_effort) ? ` (${m.thinkingEffort || m.thinking_effort})` : '';
    return { label: `${m.model}${ef}`, value: getUsd(m), color: DONUT_COLORS[i % DONUT_COLORS.length] };
  });
  if (rest > 0) items.push({ label: t('其他'), value: rest, color: DONUT_COLORS[DONUT_COLORS.length - 1] });
  let acc = 0;
  const stops = items.map(it => {
    const from = acc / total * 360; acc += it.value; const to = acc / total * 360;
    return `${it.color} ${from.toFixed(1)}deg ${to.toFixed(1)}deg`;
  }).join(',');
  return `
    <div class="donut-wrap">
      <div class="donut" style="background:conic-gradient(${stops})">
        <div class="donut-hole"><div class="donut-total">${fmtUsd(total)}</div><div class="donut-label">${t('费用估算')}</div></div>
      </div>
      <div class="donut-legend">
        ${items.map(it => `<div class="legend-item"><span class="legend-dot" style="background:${it.color}"></span><span class="legend-label mono">${escapeHtml(it.label)}</span><span class="legend-val">${fmtUsd(it.value)} · ${Math.round(it.value / total * 100)}%</span></div>`).join('')}
      </div>
    </div>`;
}

/* ---------------- 请求明细弹窗 & 导出 ---------------- */

const detail = { open: false, query: '', offset: 0, limit: 25, rows: [], total: 0, loading: false };

function usageRequestParams() {
  const p = { period: state.usagePeriod };
  if (state.usagePeriod === 'custom' && state.usageCustom) {
    if (state.usageCustom.startSec) {
      p.startSec = state.usageCustom.startSec;
      p.endExclusiveSec = state.usageCustom.endExclusiveSec;
      p.cycleWindow = state.usageCustom.cycleWindow;
      p.cycleFamily = state.usageCustom.cycleFamily;
      p.cycleResetTime = state.usageCustom.cycleResetTime;
    } else if (state.usageCustom.startDate && state.usageCustom.endDate) {
      p.startDate = state.usageCustom.startDate;
      p.endDate = state.usageCustom.endDate;
    }
  }
  return p;
}

function ensureDetailModal() {
  if (el('detail-mask')) return;
  const mask = document.createElement('div');
  mask.id = 'detail-mask';
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${t('请求明细')}</h2>
        <div class="modal-tools">
          <input type="text" id="detail-query" placeholder="${t('按模型名搜索…')}" />
          <button class="btn small" id="detail-search">${t('搜索')}</button>
          <button class="btn small" id="detail-export">${t('导出 JSON')}</button>
          <button class="btn small" id="detail-export-csv">${t('导出 CSV')}</button>
          <button class="btn small" id="detail-close">${t('关闭')}</button>
        </div>
      </div>
      <div class="modal-body" id="detail-body"></div>
      <div class="modal-foot">
        <button class="btn small" id="detail-prev">${t('上一页')}</button>
        <span id="detail-page" style="font-size:12px;color:var(--fg-muted)"></span>
        <button class="btn small" id="detail-next">${t('下一页')}</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  mask.addEventListener('click', e => { if (e.target === mask) closeDetailModal(); });
  el('detail-close').onclick = () => closeDetailModal();
  el('detail-search').onclick = async () => {
    detail.query = el('detail-query').value.trim();
    detail.offset = 0;
    await loadDetailRows();
  };
  el('detail-query').addEventListener('keydown', e => { if (e.key === 'Enter') el('detail-search').click(); });
  el('detail-prev').onclick = async () => {
    if (detail.offset > 0) { detail.offset = Math.max(0, detail.offset - detail.limit); await loadDetailRows(); }
  };
  el('detail-next').onclick = async () => {
    if (detail.offset + detail.limit < detail.total) { detail.offset += detail.limit; await loadDetailRows(); }
  };
  el('detail-export').onclick = () => exportUsageJson('events');
  el('detail-export-csv').onclick = () => exportUsageJson('events_csv');
}

function closeDetailModal() {
  detail.open = false;
  el('detail-mask')?.remove();
}

async function loadDetailRows() {
  detail.loading = true;
  renderDetailTable();
  try {
    const res = await invoke('usage_events', {
      ...usageRequestParams(),
      query: detail.query,
      offset: detail.offset,
      limit: detail.limit,
    });
    const ev = res.events ?? res;
    detail.rows = ev.rows ?? [];
    detail.total = ev.total ?? 0;
  } catch (error) {
    detail.rows = [];
    detail.total = 0;
    renderDetailTable(error.message);
    detail.loading = false;
    return;
  }
  detail.loading = false;
  renderDetailTable();
}

function renderDetailTable(errorMessage) {
  const body = el('detail-body');
  if (!body) return;
  if (errorMessage) { body.innerHTML = `<div class="error-box">${escapeHtml(errorMessage)}</div>`; return; }
  if (detail.loading) { body.innerHTML = `<div class="loading">…</div>`; return; }
  if (!detail.rows.length) { body.innerHTML = `<div class="empty">${t('暂无匹配的请求记录')}</div>`; }
  else {
    body.innerHTML = `<table><thead><tr><th>${t('时间')}</th><th>${t('模型')}</th><th>${t('输入')}</th><th>${t('缓存读取')}</th><th>${t('输出')}</th><th>${t('输出速度')}</th><th>${t('总计')}</th><th>${t('费用')}</th></tr></thead><tbody>
      ${detail.rows.map(r => `<tr>
        <td>${fmtTime(r.timestamp_seconds)}</td>
        <td class="mono">${escapeHtml(r.model)}${r.thinking_effort ? thinkingEffortBadge(r.thinking_effort) : ''}</td>
        <td>${fmtTokens(r.input_tokens)}</td>
        <td>${fmtTokens(r.cached_tokens)}</td>
        <td>${fmtTokens(r.output_tokens)}</td>
        <td>${fmtTps(r.output_tps ?? r.tok_per_sec)}</td>
        <td>${fmtTokens(r.total_tokens)}</td>
        <td>${r.priced === false ? `<span class="badge free">${langIsEn() ? 'Unpriced' : '未计价'}</span>` : fmtUsd(r.estimated_usd)}</td>
      </tr>`).join('')}
    </tbody></table>`;
  }
  const page = el('detail-page');
  if (page) page.textContent = `${t('第')}${detail.total ? Math.floor(detail.offset / detail.limit) + 1 : 0}${t(' / ')}${Math.max(1, Math.ceil(detail.total / detail.limit))}${t(' · ')}${detail.total} ${t('请求')}`;
}

async function openDetailModal() {
  ensureDetailModal();
  detail.open = true;
  detail.query = '';
  detail.offset = 0;
  el('detail-query').value = '';
  await loadDetailRows();
}

async function fetchAllEvents(query) {
  const rows = [];
  let offset = 0;
  const limit = 500;
  for (;;) {
    const res = await invoke('usage_events', { ...usageRequestParams(), query, offset, limit });
    const ev = res.events ?? res;
    rows.push(...(ev.rows ?? []));
    offset += limit;
    if (!ev.rows?.length || rows.length >= 5000 || offset >= (ev.total ?? 0)) break;
  }
  return rows;
}

function maskExportRows(rows) {
  if (!isPrivacyMasked()) return rows;
  return rows.map(r => ({
    ...r,
    account_email: r.account_email ? maskEmail(r.account_email) : r.account_email,
  }));
}

async function exportUsageJson(kind) {
  if (kind === 'summary') {
    const payload = { exported_at: new Date().toISOString(), period: state.usagePeriod, customRange: state.usageCustom, summary: state.usage };
    const r = await window.agbox.exportJson(`antigravitybox-usage-${state.usagePeriod}.json`, JSON.stringify(payload, null, 2));
    if (r && r.ok && !r.canceled) flashExport();
    return;
  }
  const rows = maskExportRows(await fetchAllEvents(detail.open ? detail.query : ''));
  if (kind === 'events_csv') {
    const r = await window.agbox.exportJson(
      `antigravitybox-events-${state.usagePeriod}.csv`,
      usageEventsCsv(rows),
      { name: 'CSV', extensions: ['csv'] },
    );
    if (r && r.ok && !r.canceled) flashExport();
    return;
  }
  const payload = { exported_at: new Date().toISOString(), period: state.usagePeriod, total: rows.length, events: rows };
  const r = await window.agbox.exportJson(`antigravitybox-events-${state.usagePeriod}.json`, JSON.stringify(payload, null, 2));
  if (r && r.ok && !r.canceled) flashExport();
}

function flashExport() {
  const box = document.createElement('div');
  box.className = 'success-box';
  box.textContent = langIsEn() ? 'Export complete' : '导出完成';
  document.querySelector('.page.active')?.prepend(box);
  setTimeout(() => box.remove(), 5000);
}

/* ---------------- Usage Page (模块化至 pages/usage.js) ---------------- */

function renderUsage() {
  return renderUsagePage({
    state,
    el,
    langIsEn,
    usageRequestParams,
    normalizeUsagePeriodView,
    extractSummaryMetrics,
    projectMonthlyCost,
    trendBars,
    tokenBreakdownRows,
    costDonut,
    modelUsageTable,
    refreshUsage,
    openEquivalenceModal,
    openDetailModal,
    exportUsageJson,
  });
}

function trendBars(trends) {
  const data = Array.isArray(trends) ? trends : [];
  if (!data.length) return `<div class="empty">${t('暂无数据')}</div>`;
  const max = Math.max(...data.map(d => Number(d?.total_tokens ?? d ?? 0)), 1);
  return data.map(d => {
    const v = Number(d?.total_tokens ?? d ?? 0);
    const day = d?.date ? String(d.date).slice(5) : '';
    return `<div class="tbar" style="height:${Math.max(2, Math.round(v / max * 84))}px" title="${day || ''} ${fmtTokens(v)}"></div>`;
  }).join('');
}

/* ---------------- Conversations (会话库, 模块化至 pages/conversations.js) ---------------- */

function renderConversations() {
  return renderConversationsPage({ state, el, langIsEn, runWithSpinner, flashExport });
}

/* ---------------- Customizations (规则与 MCP, 模块化至 pages/customizations.js) ---------------- */

function renderCustomizations() {
  return renderCustomizationsPage({ el, langIsEn, runWithSpinner });
}

/* ---------------- Prompts (提示词库, 模块化至 pages/prompts.js) ---------------- */

function renderPrompts() {
  return renderPromptsPage({ state, el, langIsEn, runWithSpinner });
}

/* ---------------- Accounts & 统一账号管理弹窗 ---------------- */

function getMonitoredOptions() {
  return [
    ['all', t('主力共享池(Gemini + Claude/GPT)')],
    ['gemini_all', t('Gemini 全系(含独立高阶周配额)')],
    ['gemini', t('仅基础 Gemini 池')],
    ['claude', t('仅 Claude/GPT 池')],
  ];
}

function openManageAccountsModal() {
  el('ac-manage-mask')?.remove();
  const accounts = state.accounts?.accounts ?? [];
  const mask = document.createElement('div');
  mask.id = 'ac-manage-mask';
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal compact" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${t('管理账号…')}</h2>
        <button class="btn small" id="ac-manage-close">${t('关闭')}</button>
      </div>
      <div class="modal-body" id="ac-manage-body">
        <div class="setting-row">
          <div class="info"><div class="title">${t('保存当前账号…')}</div><div class="desc">${langIsEn() ? 'Snapshot the signed-in Antigravity login into local vault' : '保存当前 Antigravity 正在登录的账号凭证'}</div></div>
          <button class="btn primary small" id="ac-m-save">${t('保存当前账号…')}</button>
        </div>
        <div class="setting-row">
          <div class="info"><div class="title">${t('导入 JSON 文件…')}</div><div class="desc">${langIsEn() ? 'Import from exported GravityBox/AntigravityBox JSON backups' : '从导出的 JSON 备份文件中导入账号并自动去重'}</div></div>
          <button class="btn small" id="ac-m-import">${t('导入 JSON 文件…')}</button>
        </div>
        <div class="setting-row">
          <div class="info"><div class="title">${t('扫描导入第三方账号')}</div><div class="desc" id="ac-scan-status">${langIsEn() ? 'Auto-detect third-party tool account files on this machine' : '扫描本机常见第三方客户端中的可用账号文件'}</div></div>
          <button class="btn small" id="ac-m-scan">${t('扫描导入第三方账号')}</button>
        </div>
        <div id="ac-scan-preview"></div>
        <div style="margin-top:14px;border-top:1px solid var(--border);padding-top:12px;">
          <div style="font-weight:600;margin-bottom:4px;">${t('选择性导出账号备份')}</div>
          <div style="font-size:12px;color:var(--fg-muted);margin-bottom:8px;">${t('备份文件包含明文登录凭据（Refresh Token），仅保存在您选择的路径。请勾选要导出的账号：')}</div>
          ${accounts.length ? `
          <div style="max-height:150px;overflow-y:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;margin-bottom:8px;">
            ${accounts.map(a => `
              <label style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px;">
                <input type="checkbox" class="ac-exp-item" value="${escapeHtml(a.id)}" checked />
                <span style="flex:1">${escapeHtml(maskEmail(a.email))}</span>
                ${tierBadge(a.subscription_tier)}
              </label>`).join('')}
          </div>
          <button class="btn small" id="ac-m-export">${t('确认导出所选账号')}</button>` : `<div class="empty" style="padding:12px 0">${t('暂无已保存账号')}</div>`}
        </div>
      </div>
    </div>`;
  document.body.appendChild(mask);
  mask.addEventListener('click', e => { if (e.target === mask) mask.remove(); });
  el('ac-manage-close').onclick = () => mask.remove();

  el('ac-m-save').onclick = () => runWithSpinner('ac-m-save', async () => {
    await invoke('account_save_current');
    await refreshAccounts();
    mask.remove();
    await renderAccounts();
  });

  el('ac-m-import').onclick = () => runWithSpinner('ac-m-import', async () => {
    const res = await invoke('account_import_json');
    if (res.canceled) return;
    await refreshAccounts();
    el('ac-scan-preview').innerHTML = `<div class="success-box" style="margin-top:8px;">+${res.imported ?? 0} ${langIsEn() ? 'imported' : '新增'}, ${res.updated ?? 0} ${langIsEn() ? 'updated' : '更新'}</div>`;
    await renderAccounts();
  });

  el('ac-m-scan').onclick = () => runWithSpinner('ac-m-scan', async () => {
    const scan = await invoke('account_scan_local');
    const preview = el('ac-scan-preview');
    if (!scan.found || !scan.displayPaths?.length) {
      preview.innerHTML = `<div class="error-box" style="margin-top:8px;">${langIsEn() ? 'No third-party account backup files found.' : '未在常见第三方目录发现可导入的账号文件。'}</div>`;
      return;
    }
    preview.innerHTML = `
      <div class="info-box" style="margin-top:8px;flex-direction:column;align-items:stretch;">
        <div><strong>${t('扫描结果预览')}</strong>：${scan.displayPaths.map(escapeHtml).join(', ')}</div>
        <button class="btn primary small" id="ac-m-scan-go" style="align-self:flex-start">${t('导入扫描到的账号')}</button>
      </div>`;
    el('ac-m-scan-go').onclick = () => runWithSpinner('ac-m-scan-go', async () => {
      const imp = await invoke('account_import_local_scan');
      await refreshAccounts();
      preview.innerHTML = `<div class="success-box" style="margin-top:8px;">+${imp.imported ?? 0} ${langIsEn() ? 'imported' : '新增'}, ${imp.updated ?? 0} ${langIsEn() ? 'updated' : '更新'}</div>`;
      await renderAccounts();
    });
  });

  const expBtn = el('ac-m-export');
  if (expBtn) {
    expBtn.onclick = () => runWithSpinner('ac-m-export', async () => {
      const selectedIds = [...mask.querySelectorAll('.ac-exp-item:checked')].map(c => c.value);
      if (!selectedIds.length) throw new Error(langIsEn() ? 'Select at least one account to export' : '请至少勾选一个要导出的账号');
      const res = await invoke('account_export_backup', { accountIds: selectedIds, confirmed: true });
      if (res.canceled) return;
      mask.remove();
      flashExport();
    });
  }
}

function renderSwitchFlowBannerHtml(flow) {
  if (!flow || !flow.stage || flow.stage === 'idle') return '';
  const stageClass = flow.stage === 'aborted'
    ? 'aborted'
    : flow.stage === 'failed'
      ? 'failed'
      : flow.stage === 'completed'
        ? 'completed'
        : '';
  const badgeText = flow.stage === 'aborted'
    ? t('流程已中止（未强杀）')
    : flow.stage === 'failed'
      ? t('切换未完成')
      : flow.stage === 'completed'
        ? t('切换已完成')
        : t('一键切换进度');
  const badgeStyle = flow.stage === 'aborted'
    ? 'warn'
    : flow.stage === 'completed'
      ? 'pro'
      : '';
  const steps = [
    [1, t('优雅退出')],
    [2, t('等待进程清退')],
    [3, t('事务切号')],
    [4, t('同步 agy CLI')],
    [5, t('重启连接')],
  ];
  const curIdx = Number(flow.stageIndex ?? 0);
  const pct = Math.max(0, Math.min(100, Math.round(Number(flow.progressPct ?? 0))));
  const warns = Array.isArray(flow.warnings) ? flow.warnings : [];
  return `
    <div class="switch-flow-card ${stageClass}">
      <div class="switch-flow-head">
        <span class="badge ${badgeStyle}">${escapeHtml(badgeText)}</span>
        ${flow.targetEmail ? `<span style="font-weight:600">${escapeHtml(maskEmail(flow.targetEmail))}</span>` : ''}
        <span style="margin-left:auto;color:var(--fg-muted)">${pct}%</span>
      </div>
      <div class="switch-flow-steps">
        ${steps.map(([idx, label]) => {
          const cls = flow.stage === 'completed' || idx < curIdx
            ? 'done'
            : (idx === curIdx && flow.inFlight ? 'active' : '');
          return `<span class="switch-flow-step ${cls}">${idx}. ${escapeHtml(label)}</span>`;
        }).join('')}
      </div>
      <div class="bar"><div class="${flow.stage === 'aborted' ? 'warn' : flow.stage === 'failed' ? 'bad' : flow.stage === 'completed' ? 'good' : ''}" style="width:${pct}%"></div></div>
      ${flow.message ? `<div class="switch-flow-msg">${escapeHtml(flow.message)}</div>` : ''}
      ${warns.length ? `<ul class="switch-flow-warns">${warns.map(w => `<li>${t('非致命提示：')}${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
    </div>`;
}

function updateSwitchFlowBannerInPlace() {
  const host = el('ac-switch-flow');
  if (host) {
    host.innerHTML = renderSwitchFlowBannerHtml(state.switchFlow);
  }
  const inFlight = state.switchFlow?.inFlight === true;
  const page = el('page-accounts');
  if (page) {
    for (const btn of page.querySelectorAll('[data-switch-restart], [data-switch]')) {
      btn.disabled = inFlight;
    }
  }
}

async function triggerSafeSwitchAndRestart(targetId, targetEmail) {
  if (state.switchFlow?.inFlight) return;
  const confirmBody = `${t('将安全切换账号并重启 Antigravity。\n\n请先保存 Antigravity 中未保存的工作；确认后将温和发送关闭请求（绝不强杀），等待进程完全退出后执行四阶段事务切号，并带调试端口重新启动。')}${targetEmail ? `\n\n${targetEmail}` : ''}`;
  if (!window.confirm(confirmBody)) return;
  state.switchFlow = {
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
  updateSwitchFlowBannerInPlace();
  try {
    const res = await invoke('account_switch_and_restart', { id: targetId });
    if (res?.status) {
      state.switchFlow = res.status;
    } else {
      state.switchFlow = {
        ...state.switchFlow,
        inFlight: false,
        stage: res?.aborted ? 'aborted' : (res?.flowOk ? 'completed' : 'failed'),
        progressPct: res?.flowOk ? 100 : (state.switchFlow?.progressPct ?? 0),
        message: res?.message || res?.flowError || '',
        warnings: Array.isArray(res?.warnings) ? res.warnings : [],
      };
    }
    await Promise.all([
      refreshAccounts().catch(() => {}),
      refreshRecommend().catch(() => {}),
      refreshAgyCliSync().catch(() => {}),
    ]);
  } catch (error) {
    state.switchFlow = {
      ...(state.switchFlow ?? {}),
      inFlight: false,
      stage: 'failed',
      message: `${t('切换失败:')}${error.message}`,
      warnings: [],
    };
  }
  await renderAccounts();
}

async function refreshAgyCliSync() {
  state.agyCliSync = await invoke('agy_cli_sync_get').catch(() => state.agyCliSync);
}

async function renderAccounts() {
  const root = el('page-accounts');
  const data = state.accounts;
  const recovery = data?.recovery;
  const syncAgyEnabled = state.agyCliSync?.syncAgyCliOnSwitch ?? (state.config?.syncAgyCliOnSwitch !== false);
  const cliDetected = state.agyCliSync?.detected === true;
  if (state.quotaCollapsed === null) {
    try { state.quotaCollapsed = localStorage.getItem('agbox.quotaCollapsed') === '1'; } catch { state.quotaCollapsed = false; }
  }
  root.innerHTML = `
    <h1>${t('账号')}</h1>
    <p class="page-sub">${t('多账号保存与安全切换 · 绝不后台强杀 Antigravity')}</p>
    ${recovery?.pending ? `<div class="error-box">${t('上一次切换未正常完成（')}${escapeHtml(recovery.status)}${t('）— 请先在下方撤销恢复。')}</div>` : ''}
    <div id="ac-switch-flow">${renderSwitchFlowBannerHtml(state.switchFlow)}</div>
    <div class="card">
      <div style="display:flex;gap:10px;margin-bottom:8px;flex-wrap:wrap;">
        <button class="btn primary" id="ac-save-current">${t('保存当前账号…')}</button>
        <button class="btn" id="ac-manage">${t('管理账号…')}</button>
        <button class="btn" id="ac-refresh">${t('刷新配额(全部)')}</button>
        <div style="flex:1"></div>
        <button class="btn" id="ac-collapse">${t(state.quotaCollapsed ? '展开配额' : '收起配额')}</button>
        <button class="btn" id="ac-reload">${t('重新加载')}</button>
      </div>
      <div class="setting-row" style="padding:8px 0 10px;margin-bottom:10px;border-bottom:1px solid var(--border);">
        <div class="info">
          <div class="title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;">
            <span>${t('同步更新 agy CLI 凭据')}</span>
            <span class="badge ${cliDetected ? 'pro' : 'free'}">${escapeHtml(cliDetected ? t('已检测到 agy CLI 凭据') : t('未检测到 agy CLI（将自动跳过）'))}</span>
          </div>
          <div class="desc">${t('切号时自动联动同步本机已存在的 agy CLI 凭据文件（未安装 CLI 时自动跳过，不影响桌面切号）')}</div>
        </div>
        <label class="switch"><input type="checkbox" id="ac-sync-agy-cli" ${syncAgyEnabled ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div id="ac-list">${accountCards(data)}</div>
      <div style="font-size:12px;color:var(--fg-faint);margin-top:10px;">${t('同步提示：可使用 agy accounts sync 命令同步 CLI 账号状态')}</div>
    </div>
    ${recovery?.available ? `
    <div class="card">
      <h2>${t('恢复点')}</h2>
      <div>${t('状态:')}${escapeHtml(recovery.status)} · ${t('创建于')} ${fmtTime(recovery.createdAt)}</div>
      <div style="margin-top:10px;display:flex;gap:10px;">
        <button class="btn primary" id="ac-rollback">${t('撤销并恢复原账号')}</button>
      </div>
    </div>` : ''}
    <div class="card">
      <h2>${t('智能切换')}</h2>
      <div id="ac-autoswitch">${renderAutoSwitch(state.config?.autoSwitch, state.recommend)}</div>
    </div>`;

  el('ac-save-current').onclick = () => runWithSpinner('ac-save-current', async () => {
    await invoke('account_save_current');
    await refreshAccounts();
    await renderAccounts();
  });
  el('ac-manage').onclick = () => openManageAccountsModal();
  el('ac-refresh').onclick = () => runWithSpinner('ac-refresh', async () => {
    await invoke('quota_refresh_all');
    await refreshAccounts();
    await refreshRecommend();
    await renderAccounts();
  });
  el('ac-reload').onclick = () => runWithSpinner('ac-reload', async () => {
    await Promise.all([refreshAccounts(), refreshRecommend(), refreshAgyCliSync()]);
    await renderAccounts();
  });
  el('ac-collapse').onclick = async () => {
    state.quotaCollapsed = !state.quotaCollapsed;
    try { localStorage.setItem('agbox.quotaCollapsed', state.quotaCollapsed ? '1' : '0'); } catch {}
    await renderAccounts();
  };
  const agyToggle = el('ac-sync-agy-cli');
  if (agyToggle) {
    agyToggle.onchange = async () => {
      agyToggle.disabled = true;
      try {
        const res = await invoke('agy_cli_sync_set', { enabled: agyToggle.checked });
        state.agyCliSync = { ...(state.agyCliSync ?? {}), syncAgyCliOnSwitch: res.syncAgyCliOnSwitch === true };
        if (state.config) state.config.syncAgyCliOnSwitch = res.syncAgyCliOnSwitch === true;
      } catch (error) {
        alert(`${t('操作失败:')}${error.message}`);
        agyToggle.checked = !agyToggle.checked;
      } finally {
        agyToggle.disabled = false;
      }
    };
  }
  const rollbackBtn = el('ac-rollback');
  if (rollbackBtn) rollbackBtn.onclick = () => runWithSpinner('ac-rollback', async () => {
    await invoke('account_switch_rollback');
    await refreshAccounts();
    await renderAccounts();
  });
  for (const btn of root.querySelectorAll('[data-switch-restart]')) {
    btn.onclick = () => {
      void triggerSafeSwitchAndRestart(btn.dataset.switchRestart, btn.dataset.email || '');
    };
  }
  for (const btn of root.querySelectorAll('[data-switch]')) {
    btn.onclick = () => runWithSpinner(btn, async () => {
      await invoke('account_switch', { id: btn.dataset.switch });
      await refreshAccounts();
      await renderAccounts();
    });
  }
  for (const btn of root.querySelectorAll('[data-qrefresh]')) {
    btn.onclick = () => runWithSpinner(btn, async () => {
      await invoke('quota_refresh', { id: btn.dataset.qrefresh });
      await refreshAccounts();
      await renderAccounts();
    });
  }
  for (const btn of root.querySelectorAll('[data-copy-email]')) {
    btn.onclick = async () => {
      await navigator.clipboard?.writeText(btn.dataset.copyEmail).catch(() => {});
      btn.textContent = '✓';
      setTimeout(() => { btn.textContent = '📋'; }, 1200);
    };
  }
  bindAutoSwitchControls(root);
}

function accountCompactSummary(a) {
  const groups = normalizeQuotaGroups(a);
  const parts = [];
  for (const g of groups) {
    for (const w of g.windows ?? []) {
      if (!Number.isFinite(w.remainingFraction)) continue;
      const pct = Math.round(w.remainingFraction * 100);
      parts.push(`${escapeHtml(g.displayName)} ${pct}%`);
    }
  }
  if (!parts.length && Number.isFinite(a.fiveHourRemaining)) {
    parts.push(`${langIsEn() ? '5h' : '共享池'} ${Math.round(a.fiveHourRemaining)}%`);
  }
  return parts.join(' · ') || '—';
}

function accountCards(data) {
  const accounts = data?.accounts ?? [];
  const flowInFlight = state.switchFlow?.inFlight === true;
  if (!accounts.length) return `<div class="empty">${t('还没有保存的账号 — 点击「保存当前账号」导入 Antigravity 正在使用的登录')}</div>`;
  return accounts.map(a => {
    const recommended = state.recommend?.bestCandidate?.id === a.id;
    const isCurrent = a.id === data.activeId;
    const groups = normalizeQuotaGroups(a);
    const cooldown = a.standbyCooldown;
    const hasExpectedReset = !isCurrent && (
      cooldown?.expectedReset === true
      || a.standbyRefreshStatus?.mode === 'snapshot_cooldown_elapsed'
      || a.standbyRefreshStatus?.mode === 'expected_reset'
      || (Array.isArray(a.staleGroups) && a.staleGroups.length > 0)
    );
    const cooldownText = !isCurrent && !hasExpectedReset && cooldown?.state === 'cooling' && cooldown?.cooldownCountdown
      ? cooldown.cooldownCountdown
      : '';
    return `
    <div class="card acct ${isCurrent ? 'active' : ''}">
      <div class="head">
        <span class="email">${escapeHtml(maskEmail(a.email))}</span>
        ${a.email ? `<button class="btn small" data-copy-email="${escapeHtml(a.email)}" title="${langIsEn() ? 'Copy raw email' : '复制完整邮箱'}">📋</button>` : ''}
        ${a.name ? `<span style="color:var(--fg-muted)">${escapeHtml(a.name)}</span>` : ''}
        ${tierBadge(a.subscription_tier)}
        ${isCurrent ? `<span class="badge">${t('当前')}</span>` : ''}
        ${hasExpectedReset ? `<span class="badge warn">${escapeHtml(t(cooldown?.recoveredFromDepletion ? '预计已重置（冷却已过）' : '预计已重置'))}</span>` : ''}
        ${cooldownText ? `<span class="badge teal">${escapeHtml(t('冷却中 · 约'))} ${escapeHtml(cooldownText)}${escapeHtml(t('后重置'))}</span>` : ''}
        ${recommended ? `<span class="badge pro">${t('推荐备用')}${Number.isFinite(state.recommend?.bestCandidate?.remaining) ? ` ${state.recommend.bestCandidate.remaining}%` : ''}</span>` : ''}
        <div class="actions">
          <button class="btn small" data-qrefresh="${escapeHtml(a.id)}">${langIsEn() ? 'Refresh' : '刷新'}</button>
          ${isCurrent ? '' : `<button class="btn small" data-switch="${escapeHtml(a.id)}" ${flowInFlight ? 'disabled' : ''}>${t('仅切号')}</button>`}
          ${isCurrent ? '' : `<button class="btn small primary" data-switch-restart="${escapeHtml(a.id)}" data-email="${escapeHtml(maskEmail(a.email))}" ${flowInFlight ? 'disabled' : ''}>${t('安全切换并重启')}</button>`}
        </div>
      </div>
      ${state.quotaCollapsed
        ? `<div class="quota-compact">${accountCompactSummary(a)}</div>`
        : renderQuotaRows(groups)}
    </div>`;
  }).join('');
}

function renderAutoSwitch(cfg, recommend) {
  const enabled = cfg?.enabled === true;
  const strategy = cfg?.strategy === 'round_robin' ? 'round_robin' : 'priority';
  const monitored = cfg?.monitored_model ?? 'all';
  const reserve = cfg?.reserve_percentage ?? 10;
  const candidateMin = cfg?.candidate_min_percentage ?? 30;
  const flowInFlight = state.switchFlow?.inFlight === true;
  return `
    <div class="setting-row" style="border-bottom:none;">
      <div class="info">
        <div class="title">${t('智能切换')}</div>
        <div class="desc">${t('开启后额度偏低时标记推荐备用账号 — 所有切换均需手动确认,绝不自动强杀')}</div>
        ${recommend?.enabled && recommend.shouldSwitch && recommend.bestCandidate
          ? `<div class="success-box" style="margin-top:8px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <span style="flex:1;">${t('推荐候选')}: ${escapeHtml(maskEmail(recommend.bestCandidate.email))}${Number.isFinite(recommend.bestCandidate.remaining) ? ` (${recommend.bestCandidate.remaining}%)` : ''} — ${escapeHtml(recommend.reason)}</span>
              <button class="btn small primary" data-switch-restart="${escapeHtml(recommend.bestCandidate.id)}" data-email="${escapeHtml(maskEmail(recommend.bestCandidate.email))}" ${flowInFlight ? 'disabled' : ''}>${t('安全切换并重启')}</button>
            </div>`
          : recommend?.enabled ? `<div style="margin-top:8px;font-size:12px;color:var(--fg-muted)">${escapeHtml(recommend.reason || t('当前账号配额健康,暂无推荐'))}</div>` : ''}
      </div>
      <label class="switch"><input type="checkbox" id="as-enabled" ${enabled ? 'checked' : ''} /><span class="slider"></span></label>
    </div>
    <div id="as-config" class="as-config" ${enabled ? '' : 'hidden'}>
      <div class="as-grid">
        <label>${t('推荐排序方式')}
          <select id="as-strategy">
            <option value="priority" ${strategy === 'priority' ? 'selected' : ''}>${t('配额充裕优先')}</option>
            <option value="round_robin" ${strategy === 'round_robin' ? 'selected' : ''}>${t('按顺序轮询')}</option>
          </select>
        </label>
        <label>${t('监测模型范围')}
          <select id="as-monitored">
            ${getMonitoredOptions().map(([v, label]) => `<option value="${v}" ${monitored === v ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}
          </select>
        </label>
        <label>${t('触发切换阈值')} <span class="pct">%</span>
          <input type="text" id="as-reserve" value="${reserve}" inputmode="numeric" />
        </label>
        <label>${t('候选准入下限')} <span class="pct">%</span>
          <input type="text" id="as-candidate-min" value="${candidateMin}" inputmode="numeric" />
        </label>
      </div>
      <div style="display:flex;gap:10px;margin-top:10px;">
        <button class="btn primary small" id="as-save">${t('保存规则')}</button>
      </div>
    </div>`;
}

function bindAutoSwitchControls(root) {
  const enabledToggle = root.querySelector('#as-enabled');
  enabledToggle?.addEventListener('change', async () => {
    enabledToggle.disabled = true;
    try {
      await invoke('auto_switch_set', { config: { enabled: enabledToggle.checked } });
      state.config = await invoke('config_get');
    } catch (error) {
      alert(`${t('操作失败:')}${error.message}`);
      enabledToggle.checked = !enabledToggle.checked;
    }
    enabledToggle.disabled = false;
    await renderAccounts();
  });
  const save = root.querySelector('#as-save');
  save?.addEventListener('click', async () => {
    const reserve = Number(root.querySelector('#as-reserve').value);
    const candidateMin = Number(root.querySelector('#as-candidate-min').value);
    if (!Number.isFinite(reserve) || reserve < 1 || reserve > 98) {
      alert(langIsEn() ? 'Trigger threshold must be 1-98' : '触发切换阈值须在 1-98 之间');
      return;
    }
    if (!Number.isFinite(candidateMin) || candidateMin < 2 || candidateMin > 100) {
      alert(langIsEn() ? 'Candidate minimum must be 2-100' : '候选准入下限须在 2-100 之间');
      return;
    }
    if (reserve >= candidateMin) {
      alert(langIsEn() ? 'Candidate minimum must be greater than the trigger threshold' : '候选准入下限必须大于触发切换阈值');
      return;
    }
    await runWithSpinner('as-save', async () => {
      await invoke('auto_switch_set', {
        config: {
          strategy: root.querySelector('#as-strategy').value,
          monitored_model: root.querySelector('#as-monitored').value,
          reserve_percentage: reserve,
          candidate_min_percentage: candidateMin,
        },
      });
      state.config = await invoke('config_get');
      await refreshRecommend();
    });
    await renderAccounts();
  });
}

async function refreshRecommend() {
  state.recommend = await invoke('auto_switch_recommend').catch(() => null);
}

/* ---------------- Storage (模块化至 pages/storage.js) ---------------- */

function renderStorage() {
  return renderStoragePage({ el, langIsEn, runWithSpinner });
}

/* ---------------- Doctor (环境诊断, 模块化至 pages/doctor.js) ---------------- */

function renderDoctor() {
  return renderDoctorPage({ el, runWithSpinner });
}

/* ---------------- Settings (3 大分组) ---------------- */

async function renderSettings() {
  const root = el('page-settings');
  const cfg = state.config ?? {};
  let hud = { mode: 'off', message: '', windows: 0, hudEnabled: false };
  let proxyInfo = cfg.proxy ?? { mode: 'off', manualUrl: '', effectiveUrl: null };
  let skinInfo = { installed: false, pluginDirName: 'agbox-google-theme', installPath: '', version: null, skinEnhance: Boolean(cfg.skinEnhance), bootSplash: cfg.bootSplash !== false };
  let mcpInfo = {
    enabled: cfg.localMcpEnabled === true,
    running: false,
    host: '127.0.0.1',
    port: Number(cfg.localMcpPort ?? 17891),
    endpoint: `http://127.0.0.1:${Number(cfg.localMcpPort ?? 17891)}/mcp`,
    tokenConfigured: false,
    tokenMasked: '',
    globalInstalled: false,
    globalConfigDisplayPath: '~/.gemini/config/mcp_config.json',
    tools: ['search_conversations', 'get_conversation_excerpt', 'get_quota_and_usage_summary'],
    lastError: null,
  };
  let statuslineInfo = {
    installed: false,
    managedByAntigravityBox: false,
    hasCustomStatusline: false,
    theme: 'minimal',
    displayPath: '~/.gemini/antigravity-cli/settings.json',
    settingsExists: false,
    snapshotStatus: 'missing',
    snapshotUpdatedAtMs: null,
    snapshotAgeMs: null,
    cliScriptExists: true,
    backupCount: 0,
    latestBackupId: null,
    warnings: [],
  };
  let statuslinePreview = null;
  try { hud = await invoke('hud_status'); } catch {}
  try { proxyInfo = (await invoke('proxy_get')).proxy; } catch {}
  try { skinInfo = await invoke('skin_status'); } catch {}
  try {
    const mcpRes = await invoke('local_mcp_status');
    if (mcpRes?.mcp) mcpInfo = mcpRes.mcp;
  } catch {}
  try {
    const slRes = await invoke('agy_statusline_status');
    if (slRes?.status) statuslineInfo = slRes.status;
  } catch {}
  const activeStatuslineTheme = statuslineInfo.theme || 'minimal';
  try {
    const prevRes = await invoke('agy_statusline_preview', { theme: activeStatuslineTheme });
    if (prevRes?.preview) statuslinePreview = prevRes.preview;
  } catch {}

  const quotaInterval = Number(cfg.quotaRefreshIntervalMinutes ?? 0);

  root.innerHTML = `
    <h1>${t('设置')}</h1>
    <p class="page-sub">${t('AntigravityBox 偏好 · 立即生效')}</p>

    <div class="card">
      <h2>${t('通用')}</h2>
      <div class="setting-row">
        <div class="info"><div class="title">${t('显示语言')}</div><div class="desc">${t('AntigravityBox 控制台与对话 HUD 显示语言')}</div></div>
        <select id="cfg-language">
          <option value="system">${t('跟随系统')}</option>
          <option value="zh-Hans">${t('简体中文')}</option>
          <option value="en">${t('English')}</option>
        </select>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('显示主题')}</div><div class="desc">${t('跟随系统浅色/深色,或固定一种;托盘面板同步')}</div></div>
        <select id="cfg-theme">
          <option value="system">${t('跟随系统')}</option>
          <option value="light">${t('浅色')}</option>
          <option value="dark">${t('深色')}</option>
        </select>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('隐私模式（脱敏邮箱）')}</div><div class="desc">${t('隐藏账号邮箱等敏感标识（快捷键 Ctrl+Shift+M，复制功能仍保留原文）')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-privacy" ${cfg.privacyMaskEnabled ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('登录时启动')}</div><div class="desc">${t('开机后在系统托盘静默待命')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-autostart" /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('数据目录')}</div><div class="desc">${escapeHtml(state.status?.stateDir ?? '')}</div></div>
        <button class="btn small" id="cfg-reveal">${t('打开')}</button>
      </div>
    </div>

    <div class="card">
      <h2>${t('Antigravity 增强')}</h2>
      <div class="setting-row">
        <div class="info"><div class="title">${t('悬浮状态栏 (HUD)')}</div><div class="desc">${t('在 Antigravity 对话面板显示实时模型/配额/速度浮层')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-hud" ${hud.hudEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('重新注入')}</div><div class="desc">${t('在 Antigravity 界面上重新应用 HUD 状态栏与界面增强')}</div></div>
        <button class="btn small" id="cfg-reapply">${t('执行')}</button>
      </div>
      ${hud.mode === 'debug-port-missing' || hud.connectionState === 'debug_port_missing' ? `
      <div class="setting-row">
        <div class="info"><div class="title">${t('以 HUD 模式重启 Antigravity')}</div><div class="desc">${t('温和请求退出 Antigravity,并带调试参数重新打开(请先保存未保存的工作)')}</div></div>
        <button class="btn small primary" id="cfg-relaunch">${t('重启…')}</button>
      </div>` : ''}
      <div class="setting-row">
        <div class="info"><div class="title">${t('随本软件自动启动 Antigravity')}</div><div class="desc">${t('启动 AntigravityBox 时若 Antigravity 未运行，自动以调试模式拉起')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-autolaunch" ${cfg.autoLaunchAntigravity ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('跟随 Antigravity 启停')}</div><div class="desc">${t('Antigravity 退出后自动退出本应用,不留下多余后台图标')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-follow" ${cfg.followAntigravity ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row" style="align-items:flex-start;">
        <div class="info">
          <div class="title">${t('网络代理')}</div>
          <div class="desc">${t('同时作用于 AntigravityBox 更新/定价拉取与重启 Antigravity 时的代理环境变量')}</div>
          <div class="proxy-inline" style="margin-top:8px;">
            <select id="cfg-proxy-mode">
              <option value="off" ${proxyInfo.mode === 'off' ? 'selected' : ''}>${t('关闭代理')}</option>
              <option value="system" ${proxyInfo.mode === 'system' ? 'selected' : ''}>${t('跟随系统代理')}</option>
              <option value="manual" ${proxyInfo.mode === 'manual' ? 'selected' : ''}>${t('手动指定 URL')}</option>
            </select>
            <input type="text" id="cfg-proxy-url" value="${escapeHtml(proxyInfo.manualUrl ?? '')}" placeholder="http://127.0.0.1:7890" style="width:220px;" ${proxyInfo.mode === 'manual' ? '' : 'hidden'} />
            <button class="btn small primary" id="cfg-proxy-save">${t('保存代理')}</button>
            <button class="btn small" id="cfg-proxy-inspect">${t('检查运行中进程')}</button>
          </div>
          <div id="cfg-proxy-status" style="font-size:12px;color:var(--fg-muted);margin-top:6px;">
            ${proxyInfo.effectiveUrl ? `${langIsEn() ? 'Effective' : '当前生效'}：${escapeHtml(proxyInfo.effectiveUrl)}` : t('关闭代理')}
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>${t('Google 色系皮肤')}</h2>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('Google 主题插件（深浅自适应 + 极光首页壁纸）')} · <span style="font-size:12px;color:${skinInfo.installed ? 'var(--ok, #188038)' : 'var(--fg-muted)'}">${skinInfo.installed ? `${t('已安装')}${skinInfo.version ? ` v${escapeHtml(skinInfo.version)}` : ''}` : t('未安装')}</span></div>
          <div class="desc">${t('安装到 ~/.gemini/config/plugins/agbox-google-theme；安装后在 Antigravity「设置 › Appearance › Preset」选择 Google（深浅自动切换，不修改官方安装包）')}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
          <button class="btn small" id="cfg-skin-reveal" ${skinInfo.installed ? '' : 'hidden'}>${t('打开目录')}</button>
          <button class="btn small" id="cfg-skin-uninstall" ${skinInfo.installed ? '' : 'hidden'}>${t('卸载')}</button>
          <button class="btn small primary" id="cfg-skin-install">${skinInfo.installed ? t('重新安装') : t('安装主题插件')}</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('Google 界面增强层')}</div>
          <div class="desc">${t('注入 Google Sans / Noto Sans SC 字体栈、24px 圆角输入框、底部四色焦点渐变细线与细滚动条（不覆写主题底色，关闭立即还原）')}</div>
        </div>
        <label class="switch"><input type="checkbox" id="cfg-skin-enhance" ${skinInfo.skinEnhance ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('Google 开机动画')}</div>
          <div class="desc">${t('通过本软件启动或安全重启 Antigravity 时播放 Google 四色汇聚开机动画（透明穿透不抢焦点，页面就绪自动淡出）')}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
          <button class="btn small" id="cfg-splash-preview">${t('预览动画')}</button>
          <button class="btn small" id="cfg-splash-launch">${t('启动 Antigravity')}</button>
          <label class="switch"><input type="checkbox" id="cfg-boot-splash" ${(skinInfo.bootSplash ?? (cfg.bootSplash !== false)) ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>${t('刷新与同步')}</h2>
      <div class="setting-row">
        <div class="info"><div class="title">${t('配额刷新间隔')}</div><div class="desc">${t('后台定时刷新已保存账号的配额;单账号保持手动即可')}</div></div>
        <select id="cfg-quota-interval">
          <option value="0" ${quotaInterval === 0 ? 'selected' : ''}>${t('手动刷新')}</option>
          <option value="5" ${quotaInterval === 5 ? 'selected' : ''}>${t('每 5 分钟')}</option>
          <option value="10" ${quotaInterval === 10 ? 'selected' : ''}>${t('每 10 分钟')}</option>
          <option value="15" ${quotaInterval === 15 ? 'selected' : ''}>${t('每 15 分钟')}</option>
          <option value="30" ${quotaInterval === 30 ? 'selected' : ''}>${t('每 30 分钟')}</option>
          <option value="60" ${quotaInterval === 60 ? 'selected' : ''}>${t('每 60 分钟')}</option>
        </select>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('全局快捷键呼出面板')}</div><div class="desc">${t('Ctrl+Shift+B 随时呼出/隐藏快捷面板;Ctrl+, 打开主界面,Ctrl+Q 退出')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-hotkey" ${cfg.hotkeyEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('Prompt 片段浮窗全局快捷键')}</div>
          <div class="desc">${t('随时唤起迷你模糊搜索浮窗（默认 CommandOrControl+Shift+P，留空关闭；冲突时自动降级不报错）')}</div>
          <div id="cfg-prompt-shortcut-status" style="font-size:11px;color:var(--fg-muted);margin-top:4px;"></div>
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
          <input type="text" id="cfg-prompt-shortcut" value="${escapeHtml(cfg.promptPickerShortcut ?? 'CommandOrControl+Shift+P')}" placeholder="CommandOrControl+Shift+P" style="width:190px" />
          <button class="btn small" id="cfg-prompt-shortcut-save">${t('保存')}</button>
          <button class="btn small" id="cfg-prompt-shortcut-clear">${t('关闭')}</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('自动同步价格基准')}</div><div class="desc">${t('每 24 小时从远端同步一次公开模型单价(默认关)')}</div></div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button class="btn small" id="cfg-pricing-now">${t('立即同步定价')}</button>
          <label class="switch"><input type="checkbox" id="cfg-pricing" ${cfg.autoRemotePricingSync ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>${t('通知设置')}</h2>
      <div class="setting-row">
        <div class="info"><div class="title">${t('系统通知')}</div><div class="desc">${t('配额接近阈值换号提醒、新版本提醒;点击通知打开主界面')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-notify" ${cfg.notificationsEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('Antigravity 在前台聚焦时静默提醒')}</div><div class="desc">${t('检测到 Antigravity 窗口正在前台聚焦时自动静默桌面通知，避免弹窗遮挡 Submit 按钮')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-notify-silent-focused" ${cfg.notifySilentWhenFocused !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('配额重置恢复提醒')}</div><div class="desc">${t('当低水位或已耗尽的 5 小时 / 每周配额完成重置恢复时推送桌面通知')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-notify-reset" ${cfg.quotaResetNotifyEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('每日费用预警上限 (USD)')}</div><div class="desc">${t('当日估算消费达到该金额时发送一次系统通知，填 0 关闭')}</div></div>
        <input type="number" id="cfg-daily-budget" min="0" step="0.5" value="${Number(cfg.dailyBudgetUsd ?? 0)}" style="width:110px" />
      </div>

      <h3 class="settings-subhead">${t('Agent 任务状态提醒')}</h3>
      <div class="setting-row">
        <div class="info"><div class="title">${t('启用 Agent 任务提醒')}</div><div class="desc">${t('观测长任务完成、权限审批阻塞与异常中断状态，失焦时提醒并按冷却去重')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-agent-notify" ${cfg.agentNotifyEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('长任务完成提醒')}</div><div class="desc">${t('单轮生成或执行达到设定时长后恢复空闲时发出提醒')}</div></div>
        <div class="notify-inline-ctrl">
          <span class="muted">${t('最低耗时 (秒)')}</span>
          <input type="number" id="cfg-agent-long-min-sec" min="5" max="3600" step="5" value="${Number(cfg.agentNotifyLongTaskMinSec ?? 30)}" style="width:82px" />
          <label class="switch"><input type="checkbox" id="cfg-agent-long-task" ${cfg.agentNotifyLongTaskEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('审批阻塞提醒')}</div><div class="desc">${t('Agent 等待权限审批或确认超过设定秒数时提醒处理')}</div></div>
        <div class="notify-inline-ctrl">
          <span class="muted">${t('等待超过 (秒)')}</span>
          <input type="number" id="cfg-agent-approval-wait-sec" min="3" max="600" step="5" value="${Number(cfg.agentNotifyApprovalWaitSec ?? 15)}" style="width:82px" />
          <label class="switch"><input type="checkbox" id="cfg-agent-approval" ${cfg.agentNotifyApprovalEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('运行异常中断提醒')}</div><div class="desc">${t('检测到会话报错或生成异常中断时发送提醒')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-agent-error" ${cfg.agentNotifyErrorEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('本地轻柔提示音')}</div><div class="desc">${t('触发 Agent 提醒时播放内置轻柔双音提示（零外部音频文件）')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-agent-sound" ${cfg.agentNotifySoundEnabled === true ? 'checked' : ''} /><span class="slider"></span></label>
      </div>

      <h3 class="settings-subhead">${t('可选 Webhook 推送')}</h3>
      <div class="setting-row">
        <div class="info"><div class="title">${t('启用 Webhook 推送')}</div><div class="desc">${t('默认严格关闭（零外联）；开启后仅发送脱敏元信息，绝不包含聊天正文、代码片段、绝对路径或邮箱')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-webhook-enabled" ${cfg.webhookEnabled === true ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('Webhook 模板预设')}</div><div class="desc">${t('选择常用群机器人格式或使用自定义 JSON 模板')}</div></div>
        <select id="cfg-webhook-preset">
          <option value="custom" ${(cfg.webhookPreset ?? 'custom') === 'custom' ? 'selected' : ''}>${t('自定义 JSON')}</option>
          <option value="feishu" ${cfg.webhookPreset === 'feishu' ? 'selected' : ''}>${t('飞书')}</option>
          <option value="wecom" ${cfg.webhookPreset === 'wecom' ? 'selected' : ''}>${t('企业微信')}</option>
          <option value="dingtalk" ${cfg.webhookPreset === 'dingtalk' ? 'selected' : ''}>${t('钉钉')}</option>
          <option value="telegram" ${cfg.webhookPreset === 'telegram' ? 'selected' : ''}>Telegram</option>
          <option value="bark" ${cfg.webhookPreset === 'bark' ? 'selected' : ''}>Bark</option>
        </select>
      </div>
      <div class="setting-row setting-row-stack">
        <div class="info">
          <div class="title">${t('Webhook 目标地址')}</div>
          <div class="desc">${t('仅允许合法 HTTPS 或本机回环地址（127.0.0.1 / localhost），URL 凭据落盘加密保护并脱敏展示')}</div>
        </div>
        <div class="webhook-url-wrap">
          <input type="text" id="cfg-webhook-url" value="${escapeHtml(cfg.webhookUrl || '')}" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." style="flex:1;min-width:240px;" />
          <span class="webhook-host-pill" id="cfg-webhook-host-badge">${cfg.webhookHost ? `${t('目标域名：')}${escapeHtml(cfg.webhookHost)}` : t('未配置目标域名')}</span>
        </div>
      </div>
      <div class="setting-row setting-row-stack">
        <div class="info">
          <div class="title">${t('自定义 JSON 模板（可选）')}</div>
          <div class="desc">${t('留空则按所选预设构造；支持占位符 {{event}}、{{project}}、{{durationSec}}、{{tokens}}、{{timestamp}}')}</div>
        </div>
        <textarea id="cfg-webhook-template" class="webhook-template-input" rows="3" placeholder='{"event":"{{event}}","project":"{{project}}","durationSec":{{durationSec}},"tokens":{{tokens}},"timestamp":"{{timestamp}}"}'>${escapeHtml(cfg.webhookTemplate || '')}</textarea>
      </div>
      <div class="webhook-actions-row">
        <button class="btn small primary" id="cfg-webhook-save">${t('保存 Webhook 配置')}</button>
        <button class="btn small" id="cfg-webhook-test">${t('测试推送（仅发送脱敏样例）')}</button>
        <span class="muted webhook-status-msg" id="cfg-webhook-status"></span>
      </div>
    </div>

    <div class="card">
      <div class="local-mcp-card-head">
        <h2>${t('本地只读 MCP 服务')}</h2>
        <span class="local-mcp-pill ${mcpInfo.running ? 'is-running' : 'is-stopped'}" id="cfg-local-mcp-badge">${mcpInfo.running ? t('运行中') : t('已关闭')}</span>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('启用本地只读 MCP Server')}</div>
          <div class="desc">${t('默认严格关闭；仅绑定 127.0.0.1 回环地址并强制随机 Bearer Token 鉴权，仅开放 3 个只读记忆与配额洞察工具（自动脱敏且限长 8K 字符）')}</div>
        </div>
        <label class="switch"><input type="checkbox" id="cfg-local-mcp-enabled" ${mcpInfo.enabled === true ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('监听地址与端口')}</div>
          <div class="desc">
            <code class="local-mcp-code" id="cfg-local-mcp-endpoint">${escapeHtml(mcpInfo.endpoint || `http://127.0.0.1:${mcpInfo.port || 17891}/mcp`)}</code>
            <span class="muted" style="margin-left:8px;">${t('可用范围 1024-65535，仅本机可访问')}</span>
          </div>
        </div>
        <div class="local-mcp-inline-ctrl">
          <input type="number" id="cfg-local-mcp-port" min="1024" max="65535" step="1" value="${escapeHtml(String(mcpInfo.port || 17891))}" style="width:104px" />
          <button class="btn small" id="cfg-local-mcp-port-save">${t('应用端口')}</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('Bearer Token（DPAPI 加密保护）')}</div>
          <div class="desc">
            <code class="local-mcp-code" id="cfg-local-mcp-token">${escapeHtml(mcpInfo.tokenMasked || t('首次启用或复制配置时自动生成'))}</code>
          </div>
        </div>
        <button class="btn small" id="cfg-local-mcp-rotate">${t('轮换 Token')}</button>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('省额只读 MCP 工具集（默认关闭）')}</div>
          <div class="desc">${t('向本地 MCP Server 额外暴露 3 个纯只读省额工具（batch_search_workspace / read_file_slices / sieve_log_fts5）：仅限下方白名单目录、强制拦截 .env 与密钥敏感文件、单次响应严格 <=8KB 脱敏截断')}</div>
        </div>
        <label class="switch"><input type="checkbox" id="cfg-local-mcp-cs-enabled" ${mcpInfo.contextSaverEnabled === true ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row setting-row-stack">
        <div class="info">
          <div class="title">${t('受控工作区白名单')}</div>
          <div class="desc">${t('仅允许通过系统目录选择器添加本地绝对目录（拒绝手填 UNC、相对路径、符号链接或不存在目录）；未配置白名单时 3 个省额工具会自动拒绝执行')}</div>
        </div>
        <div id="cfg-local-mcp-ws-list" class="cust-scope-strip" style="margin:4px 0 6px;"></div>
        <div class="webhook-actions-row">
          <button class="btn small" id="cfg-local-mcp-ws-add">${t('添加白名单目录…')}</button>
        </div>
      </div>
      <div class="setting-row setting-row-stack">
        <div class="info">
          <div class="title">${t('客户端接入与全局 mcp_config.json')} · <span class="local-mcp-global-badge" id="cfg-local-mcp-global-badge">${mcpInfo.globalInstalled ? t('已写入全局配置') : t('未写入全局配置')}</span></div>
          <div class="desc">${t('仅稀疏增删 mcpServers["antigravity-box-readonly"] 条目，完整保留其他 MCP 服务与未知字段，写入前自动生成可撤回备份')}（<code class="local-mcp-code">${escapeHtml(mcpInfo.globalConfigDisplayPath || '~/.gemini/config/mcp_config.json')}</code>）</div>
        </div>
        <div class="webhook-actions-row">
          <button class="btn small primary" id="cfg-local-mcp-copy">${t('复制配置片段')}</button>
          <button class="btn small" id="cfg-local-mcp-install">${t('一键写入全局 mcp_config.json')}</button>
          <button class="btn small" id="cfg-local-mcp-remove" ${mcpInfo.globalInstalled ? '' : 'disabled'}>${t('一键移除')}</button>
          <span class="muted webhook-status-msg" id="cfg-local-mcp-status">${mcpInfo.lastError ? `<span style="color:var(--bad)">${escapeHtml(mcpInfo.lastError)}</span>` : ''}</span>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="local-mcp-card-head">
        <h2>${t('agy CLI 零依赖状态栏')}</h2>
        <span class="local-mcp-pill ${statuslineInfo.installed ? 'is-running' : 'is-stopped'}" id="cfg-statusline-badge">${statuslineInfo.installed ? t('已安装') : (statuslineInfo.hasCustomStatusline ? t('自定义配置') : t('未安装'))}</span>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('终端实时状态栏主题')}</div>
          <div class="desc">${t('在 agy CLI 底部零依赖展示 5h/7d 配额、上下文水位、缓存 TTL 与今日费用，仅读取本机脱敏快照（零邮箱/零凭据）')}</div>
        </div>
        <select id="cfg-statusline-theme">
          <option value="minimal" ${activeStatuslineTheme === 'minimal' ? 'selected' : ''}>${t('极简 (Minimal)')}</option>
          <option value="compact" ${activeStatuslineTheme === 'compact' ? 'selected' : ''}>${t('紧凑 (Compact)')}</option>
          <option value="powerline" ${activeStatuslineTheme === 'powerline' ? 'selected' : ''}>Powerline</option>
          <option value="plain" ${activeStatuslineTheme === 'plain' ? 'selected' : ''}>${t('纯文本 (Plain / NO_COLOR)')}</option>
        </select>
      </div>
      <div class="setting-row setting-row-stack">
        <div class="info">
          <div class="title">${t('状态栏实时预览')} · <span class="muted" id="cfg-statusline-snap-hint">${statuslinePreview?.usingSampleData ? t('示例预览（尚无本机快照）') : (statuslineInfo.snapshotStatus === 'fresh' ? t('实时快照') : (statuslineInfo.snapshotStatus === 'stale' ? t('快照待刷新') : t('尚无快照')))}</span></div>
          <div class="desc">${t('目标配置：')}<code class="local-mcp-code" id="cfg-statusline-path">${escapeHtml(statuslineInfo.displayPath || '~/.gemini/antigravity-cli/settings.json')}</code> · <span id="cfg-statusline-backup-hint">${t('可撤回备份：')}${escapeHtml(String(statuslineInfo.backupCount ?? 0))}</span></div>
        </div>
        <pre class="statusline-preview-box" id="cfg-statusline-preview">${escapeHtml(statuslinePreview?.plain || '—')}</pre>
        <div class="webhook-actions-row">
          <button class="btn small primary" id="cfg-statusline-install">${statuslineInfo.installed ? t('更新状态栏主题') : t('一键安装状态栏')}</button>
          <button class="btn small" id="cfg-statusline-uninstall" ${statuslineInfo.installed ? '' : 'disabled'}>${t('一键卸载')}</button>
          <button class="btn small" id="cfg-statusline-rollback" ${(statuslineInfo.backupCount ?? 0) > 0 ? '' : 'disabled'}>${t('撤回备份')}</button>
          <span class="muted webhook-status-msg" id="cfg-statusline-msg"></span>
        </div>
      </div>
    </div>`;

  el('cfg-language').value = cfg.language ?? 'system';
  el('cfg-language').onchange = async () => {
    await invoke('config_set', { patch: { language: el('cfg-language').value } });
    state.config = await invoke('config_get');
    setLanguage(state.config.language);
    translateShell();
    await renderActive();
  };
  el('cfg-theme').value = cfg.themeMode ?? 'system';
  el('cfg-theme').onchange = async () => {
    await invoke('config_set', { patch: { themeMode: el('cfg-theme').value } });
    state.config = await invoke('config_get');
  };
  el('cfg-privacy').onchange = async () => {
    await invoke('privacy_mask_set', { enabled: el('cfg-privacy').checked });
    setPrivacyMasked(el('cfg-privacy').checked);
    renderPrivacyButton();
    renderConnBadge(state.hudStatus, state.accounts);
  };
  const autostart = el('cfg-autostart');
  autostart.checked = Boolean(await window.agbox.getAutostart());
  autostart.onchange = async () => { await window.agbox.setAutostart(autostart.checked); };
  el('cfg-reveal').onclick = () => window.agbox.revealPath(state.status?.stateDir ?? '');

  el('cfg-hud').onchange = async () => {
    const sw = el('cfg-hud');
    sw.disabled = true;
    try {
      await invoke('hud_set', { enabled: sw.checked });
      await refreshHudStatus();
    } catch (e) { alert(`${t('切换失败:')}${e.message}`); sw.checked = !sw.checked; }
    sw.disabled = false;
  };
  el('cfg-skin-install').onclick = () => runWithSpinner('cfg-skin-install', async () => {
    try {
      await invoke('skin_plugin_install');
      alert(t('主题插件已安装，请在 Antigravity「设置 › Appearance › Preset」选择 Google 启用。'));
    } catch (e) { alert(`${t('操作失败:')}${e.message}`); }
    await renderSettings();
  });
  el('cfg-skin-uninstall').onclick = async () => {
    if (!window.confirm(t('确认卸载 Google 主题插件？这只会删除 agbox-google-theme 目录，不会修改其他插件或配置。'))) return;
    await runWithSpinner('cfg-skin-uninstall', async () => {
      try {
        await invoke('skin_plugin_uninstall');
      } catch (e) { alert(`${t('操作失败:')}${e.message}`); }
      await renderSettings();
    });
  };
  el('cfg-skin-reveal').onclick = () => {
    if (skinInfo.installPath) window.agbox.revealPath(skinInfo.installPath);
  };
  el('cfg-skin-enhance').onchange = async () => {
    const sw = el('cfg-skin-enhance');
    sw.disabled = true;
    try {
      await invoke('skin_enhance_set', { enabled: sw.checked });
      await refreshHudStatus();
    } catch (e) { alert(`${t('切换失败:')}${e.message}`); sw.checked = !sw.checked; }
    sw.disabled = false;
  };
  el('cfg-splash-preview').onclick = () => {
    void invoke('skin_splash_preview');
  };
  el('cfg-splash-launch').onclick = () => runWithSpinner('cfg-splash-launch', async () => {
    try {
      const res = await invoke('antigravity_launch');
      if (res?.alreadyRunning) {
        alert(t('Antigravity 已在运行中；如需立即查看动画效果可点击「预览动画」。'));
      }
    } catch (e) { alert(`${t('操作失败:')}${e.message}`); }
  });
  el('cfg-boot-splash').onchange = async () => {
    const sw = el('cfg-boot-splash');
    sw.disabled = true;
    try {
      await invoke('config_set', { patch: { bootSplash: sw.checked } });
      state.config = await invoke('config_get');
    } catch (e) { alert(`${t('切换失败:')}${e.message}`); sw.checked = !sw.checked; }
    sw.disabled = false;
  };
  el('cfg-reapply').onclick = () => runWithSpinner('cfg-reapply', async () => {
    await invoke('reapply');
    await renderSettings();
  });
  const relaunch = el('cfg-relaunch');
  if (relaunch) relaunch.onclick = () => {
    if (!window.confirm(t('将以 HUD 模式重启 Antigravity。\n\n请先保存 Antigravity 中未保存的工作;确认后将温和请求 Antigravity 退出,并带调试参数重新打开。'))) return;
    void (async () => {
      try {
        const result = await invoke('hud_safe_relaunch');
        if (result?.ok === false) alert(`${t('未能自动重启:')}${result.phase === 'quit-timeout' ? t('未能在时限内退出(未强制关闭)') : t('启动失败')}`);
      } catch (e) { alert(`${t('重启失败:')}${e.message}`); }
      await renderSettings();
    })();
  };
  el('cfg-autolaunch').onchange = async () => {
    await invoke('config_set', { patch: { autoLaunchAntigravity: el('cfg-autolaunch').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-follow').onchange = async () => {
    await invoke('config_set', { patch: { followAntigravity: el('cfg-follow').checked } });
    state.config = await invoke('config_get');
  };

  const proxyMode = el('cfg-proxy-mode');
  const proxyUrl = el('cfg-proxy-url');
  proxyMode.onchange = () => { proxyUrl.hidden = proxyMode.value !== 'manual'; };
  el('cfg-proxy-save').onclick = () => runWithSpinner('cfg-proxy-save', async () => {
    const res = await invoke('proxy_set', { mode: proxyMode.value, manualUrl: proxyUrl.value.trim() });
    const inspect = res.inspect;
    el('cfg-proxy-status').innerHTML = `${res.proxy?.effectiveUrl ? escapeHtml(res.proxy.effectiveUrl) : t('关闭代理')}${inspect?.needsRelaunch ? ` · <span style="color:var(--warn)">${t('当前运行进程代理与配置不一致，建议重启 Antigravity 使其生效')}</span>` : ''}`;
  });
  el('cfg-proxy-inspect').onclick = () => runWithSpinner('cfg-proxy-inspect', async () => {
    const res = await invoke('proxy_inspect');
    const ins = res.inspect;
    const msg = ins?.needsRelaunch ? t('当前运行进程代理与配置不一致，建议重启 Antigravity 使其生效') : t('当前运行进程代理已与配置一致');
    el('cfg-proxy-status').innerHTML = `${t('进程代理检查结果：')}${ins?.processes?.length ?? 0} ${langIsEn() ? 'proc(s)' : '个进程'} · ${escapeHtml(msg)}`;
  });

  el('cfg-quota-interval').onchange = async () => {
    await invoke('config_set', { patch: { quotaRefreshIntervalMinutes: Number(el('cfg-quota-interval').value) } });
    state.config = await invoke('config_get');
  };
  el('cfg-notify').onchange = async () => {
    await invoke('config_set', { patch: { notificationsEnabled: el('cfg-notify').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-notify-silent-focused').onchange = async () => {
    await invoke('config_set', { patch: { notifySilentWhenFocused: el('cfg-notify-silent-focused').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-notify-reset').onchange = async () => {
    await invoke('config_set', { patch: { quotaResetNotifyEnabled: el('cfg-notify-reset').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-daily-budget').onchange = async () => {
    const val = Math.max(0, Number(el('cfg-daily-budget').value) || 0);
    el('cfg-daily-budget').value = String(Math.round(val * 100) / 100);
    await invoke('config_set', { patch: { dailyBudgetUsd: val } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-notify').onchange = async () => {
    await invoke('config_set', { patch: { agentNotifyEnabled: el('cfg-agent-notify').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-long-task').onchange = async () => {
    await invoke('config_set', { patch: { agentNotifyLongTaskEnabled: el('cfg-agent-long-task').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-long-min-sec').onchange = async () => {
    const sec = Math.max(5, Math.min(3600, Math.round(Number(el('cfg-agent-long-min-sec').value) || 30)));
    el('cfg-agent-long-min-sec').value = String(sec);
    await invoke('config_set', { patch: { agentNotifyLongTaskMinSec: sec } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-approval').onchange = async () => {
    await invoke('config_set', { patch: { agentNotifyApprovalEnabled: el('cfg-agent-approval').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-approval-wait-sec').onchange = async () => {
    const sec = Math.max(3, Math.min(600, Math.round(Number(el('cfg-agent-approval-wait-sec').value) || 15)));
    el('cfg-agent-approval-wait-sec').value = String(sec);
    await invoke('config_set', { patch: { agentNotifyApprovalWaitSec: sec } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-error').onchange = async () => {
    await invoke('config_set', { patch: { agentNotifyErrorEnabled: el('cfg-agent-error').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-agent-sound').onchange = async () => {
    await invoke('config_set', { patch: { agentNotifySoundEnabled: el('cfg-agent-sound').checked } });
    state.config = await invoke('config_get');
  };
  const updateWebhookHostPreview = (rawUrl) => {
    const badge = el('cfg-webhook-host-badge');
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
      badge.textContent = t('未配置目标域名');
      return;
    }
    try {
      const parsed = new URL(trimmed);
      badge.textContent = `${t('目标域名：')}${parsed.host}`;
    } catch {
      badge.textContent = t('目标地址格式无效');
    }
  };
  el('cfg-webhook-url').oninput = () => updateWebhookHostPreview(el('cfg-webhook-url').value);
  const saveWebhookConfig = async () => {
    const statusEl = el('cfg-webhook-status');
    try {
      const nextCfg = await invoke('config_set', {
        patch: {
          webhookEnabled: el('cfg-webhook-enabled').checked,
          webhookPreset: el('cfg-webhook-preset').value,
          webhookUrl: el('cfg-webhook-url').value.trim(),
          webhookTemplate: el('cfg-webhook-template').value,
        },
      });
      state.config = nextCfg;
      el('cfg-webhook-enabled').checked = nextCfg.webhookEnabled === true;
      el('cfg-webhook-url').value = nextCfg.webhookUrl || '';
      el('cfg-webhook-host-badge').textContent = nextCfg.webhookHost
        ? `${t('目标域名：')}${nextCfg.webhookHost}`
        : t('未配置目标域名');
      statusEl.innerHTML = `<span style="color:var(--ok)">${escapeHtml(t('Webhook 配置已保存'))}</span>`;
    } catch (e) {
      el('cfg-webhook-enabled').checked = Boolean(state.config?.webhookEnabled);
      statusEl.innerHTML = `<span style="color:var(--bad)">${escapeHtml(e.message || t('保存失败'))}</span>`;
    }
  };
  el('cfg-webhook-enabled').onchange = () => void saveWebhookConfig();
  el('cfg-webhook-save').onclick = () => runWithSpinner('cfg-webhook-save', saveWebhookConfig);
  el('cfg-webhook-test').onclick = () => runWithSpinner('cfg-webhook-test', async () => {
    const statusEl = el('cfg-webhook-status');
    try {
      const res = await invoke('webhook_test_push', {
        url: el('cfg-webhook-url').value.trim(),
        preset: el('cfg-webhook-preset').value,
        template: el('cfg-webhook-template').value,
      });
      if (res?.delivered) {
        statusEl.innerHTML = `<span style="color:var(--ok)">${escapeHtml(t('测试推送成功'))} · ${escapeHtml(res.host || '')} (HTTP ${escapeHtml(String(res.statusCode ?? ''))}, ${escapeHtml(String(res.durationMs ?? 0))}ms)</span>`;
      } else {
        statusEl.innerHTML = `<span style="color:var(--bad)">${escapeHtml(t('测试推送失败'))}${res?.error ? ` · ${escapeHtml(res.error)}` : ''}</span>`;
      }
    } catch (e) {
      statusEl.innerHTML = `<span style="color:var(--bad)">${escapeHtml(t('测试推送失败'))} · ${escapeHtml(e.message || '')}</span>`;
    }
  });
  el('cfg-hotkey').onchange = async () => {
    await invoke('config_set', { patch: { hotkeyEnabled: el('cfg-hotkey').checked } });
    state.config = await invoke('config_get');
  };
  const renderPromptShortcutStatus = async () => {
    const box = el('cfg-prompt-shortcut-status');
    if (!box) return;
    try {
      const res = await invoke('prompts_shortcut_status');
      const st = res?.status;
      if (!st || !st.enabled || !st.shortcut) {
        box.textContent = t('状态：已关闭全局快捷键（仍可通过 HUD「片段」按钮或托盘唤起）');
      } else if (st.registered) {
        box.textContent = `${t('状态：已生效')} (${st.shortcut})`;
      } else {
        box.textContent = `${t('状态：快捷键被占用或注册失败，已优雅降级')} (${st.shortcut})`;
      }
    } catch {
      box.textContent = '';
    }
  };
  void renderPromptShortcutStatus();
  el('cfg-prompt-shortcut-save').onclick = () => runWithSpinner('cfg-prompt-shortcut-save', async () => {
    const raw = el('cfg-prompt-shortcut').value.trim();
    await invoke('config_set', { patch: { promptPickerShortcut: raw } });
    state.config = await invoke('config_get');
    el('cfg-prompt-shortcut').value = state.config?.promptPickerShortcut ?? '';
    await renderPromptShortcutStatus();
  });
  el('cfg-prompt-shortcut-clear').onclick = () => runWithSpinner('cfg-prompt-shortcut-clear', async () => {
    await invoke('config_set', { patch: { promptPickerShortcut: '' } });
    state.config = await invoke('config_get');
    el('cfg-prompt-shortcut').value = '';
    await renderPromptShortcutStatus();
  });
  el('cfg-pricing').onchange = async () => {
    await invoke('config_set', { patch: { autoRemotePricingSync: el('cfg-pricing').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-pricing-now').onclick = () => runWithSpinner('cfg-pricing-now', async () => {
    await invoke('pricing_sync_now');
    await refreshUsage();
  });

  const renderLocalMcpWorkspaces = (list) => {
    const box = el('cfg-local-mcp-ws-list');
    if (!box) return;
    const items = Array.isArray(list) ? list : [];
    if (items.length === 0) {
      box.innerHTML = `<span class="muted" style="font-size:12px;">${t('尚未添加受控工作区白名单目录')}</span>`;
      return;
    }
    box.innerHTML = items.map(ws => `
      <span class="cust-ws-chip">
        <span style="padding:3px 8px;font-size:12px;">
          ${escapeHtml(ws.label || ws.id)}
          ${ws.exists === false ? `<span class="badge warn" style="margin-left:4px;">${t('缺失')}</span>` : ''}
        </span>
        <button type="button" class="cust-ws-remove" data-mcp-ws-remove="${escapeHtml(ws.id)}" title="${t('移除白名单目录')}" aria-label="${t('移除白名单目录')}">×</button>
      </span>`).join('');
    for (const btn of box.querySelectorAll('[data-mcp-ws-remove]')) {
      btn.onclick = () => runWithSpinner(btn, async () => {
        try {
          const res = await invoke('local_mcp_workspace_remove', { workspaceId: btn.dataset.mcpWsRemove });
          if (res?.mcp) applyLocalMcpView(res.mcp);
          state.config = await invoke('config_get');
          setLocalMcpStatusMsg(t('已移除受控工作区白名单目录'), 'muted');
        } catch (e) {
          setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
        }
      });
    }
  };

  const applyLocalMcpView = (nextMcp) => {
    if (!nextMcp) return;
    mcpInfo = nextMcp;
    const badge = el('cfg-local-mcp-badge');
    badge.textContent = nextMcp.running ? t('运行中') : t('已关闭');
    badge.className = `local-mcp-pill ${nextMcp.running ? 'is-running' : 'is-stopped'}`;
    el('cfg-local-mcp-enabled').checked = nextMcp.enabled === true;
    el('cfg-local-mcp-port').value = String(nextMcp.port || 17891);
    el('cfg-local-mcp-endpoint').textContent = nextMcp.endpoint || `http://127.0.0.1:${nextMcp.port || 17891}/mcp`;
    el('cfg-local-mcp-token').textContent = nextMcp.tokenMasked || t('首次启用或复制配置时自动生成');
    el('cfg-local-mcp-global-badge').textContent = nextMcp.globalInstalled ? t('已写入全局配置') : t('未写入全局配置');
    el('cfg-local-mcp-remove').disabled = !nextMcp.globalInstalled;
    const csSwitch = el('cfg-local-mcp-cs-enabled');
    if (csSwitch) csSwitch.checked = nextMcp.contextSaverEnabled === true;
    renderLocalMcpWorkspaces(nextMcp.contextSaverAllowedWorkspaces);
  };
  renderLocalMcpWorkspaces(mcpInfo.contextSaverAllowedWorkspaces);

  el('cfg-local-mcp-cs-enabled').onchange = async () => {
    const sw = el('cfg-local-mcp-cs-enabled');
    sw.disabled = true;
    try {
      const res = await invoke('local_mcp_context_saver_set', { enabled: sw.checked });
      if (res?.mcp) applyLocalMcpView(res.mcp);
      state.config = await invoke('config_get');
      setLocalMcpStatusMsg(
        sw.checked ? t('已开启省额只读 MCP 工具集（需配合下方工作区白名单生效）') : t('已关闭省额只读 MCP 工具集'),
        sw.checked ? 'ok' : 'muted',
      );
    } catch (e) {
      sw.checked = Boolean(mcpInfo.contextSaverEnabled);
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    } finally {
      sw.disabled = false;
    }
  };

  el('cfg-local-mcp-ws-add').onclick = () => runWithSpinner('cfg-local-mcp-ws-add', async () => {
    try {
      const res = await invoke('local_mcp_workspace_add');
      if (res?.canceled) return;
      if (res?.mcp) applyLocalMcpView(res.mcp);
      state.config = await invoke('config_get');
      setLocalMcpStatusMsg(
        res?.added ? t('已添加受控工作区白名单目录') : t('该目录已在受控工作区白名单中'),
        'ok',
      );
    } catch (e) {
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  const setLocalMcpStatusMsg = (text, kind = 'muted') => {
    const box = el('cfg-local-mcp-status');
    if (!box) return;
    const color = kind === 'ok' ? 'var(--ok)' : kind === 'bad' ? 'var(--bad)' : 'var(--fg-muted)';
    box.innerHTML = text ? `<span style="color:${color}">${escapeHtml(text)}</span>` : '';
  };

  el('cfg-local-mcp-enabled').onchange = async () => {
    const sw = el('cfg-local-mcp-enabled');
    const portVal = Number(el('cfg-local-mcp-port').value);
    sw.disabled = true;
    try {
      const res = await invoke('local_mcp_set_enabled', { enabled: sw.checked, port: portVal });
      applyLocalMcpView(res.mcp);
      state.config = await invoke('config_get');
      setLocalMcpStatusMsg(
        res.mcp?.running ? `${t('本地只读 MCP 服务已启动')} (${res.mcp.endpoint})` : t('本地只读 MCP 服务已关闭'),
        res.mcp?.running ? 'ok' : 'muted',
      );
    } catch (e) {
      sw.checked = Boolean(mcpInfo.enabled);
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    } finally {
      sw.disabled = false;
    }
  };

  el('cfg-local-mcp-port-save').onclick = () => runWithSpinner('cfg-local-mcp-port-save', async () => {
    const portVal = Number(el('cfg-local-mcp-port').value);
    try {
      const res = await invoke('local_mcp_set_enabled', {
        enabled: el('cfg-local-mcp-enabled').checked,
        port: portVal,
      });
      applyLocalMcpView(res.mcp);
      state.config = await invoke('config_get');
      setLocalMcpStatusMsg(`${t('端口已更新为')} ${res.mcp?.port ?? portVal}`, 'ok');
    } catch (e) {
      setLocalMcpStatusMsg(e.message || t('保存失败'), 'bad');
    }
  });

  el('cfg-local-mcp-rotate').onclick = () => runWithSpinner('cfg-local-mcp-rotate', async () => {
    try {
      const res = await invoke('local_mcp_rotate_token');
      applyLocalMcpView(res.mcp);
      setLocalMcpStatusMsg(t('Bearer Token 已轮换生效（如已写入外部客户端配置请重新复制或一键更新）'), 'ok');
    } catch (e) {
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  el('cfg-local-mcp-copy').onclick = () => runWithSpinner('cfg-local-mcp-copy', async () => {
    try {
      const res = await invoke('local_mcp_copy_snippet');
      const updated = await invoke('local_mcp_status').catch(() => null);
      if (updated?.mcp) applyLocalMcpView(updated.mcp);
      setLocalMcpStatusMsg(`${t('MCP 配置片段已复制到剪贴板')} (${res.endpoint || ''})`, 'ok');
    } catch (e) {
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  el('cfg-local-mcp-install').onclick = () => runWithSpinner('cfg-local-mcp-install', async () => {
    try {
      const res = await invoke('local_mcp_install_global');
      applyLocalMcpView(res.mcp);
      setLocalMcpStatusMsg(`${t('已安全写入全局配置并创建可撤回备份')} (${res.displayPath || ''})`, 'ok');
    } catch (e) {
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  el('cfg-local-mcp-remove').onclick = () => runWithSpinner('cfg-local-mcp-remove', async () => {
    try {
      const res = await invoke('local_mcp_remove_global');
      applyLocalMcpView(res.mcp);
      setLocalMcpStatusMsg(
        res.removed ? `${t('已从全局配置安全移除')} (${res.displayPath || ''})` : t('全局配置中未发现该条目'),
        res.removed ? 'ok' : 'muted',
      );
    } catch (e) {
      setLocalMcpStatusMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  const applyStatuslineView = (nextStatus, nextPreview) => {
    if (nextStatus) {
      statuslineInfo = nextStatus;
      const badge = el('cfg-statusline-badge');
      badge.textContent = nextStatus.installed
        ? t('已安装')
        : (nextStatus.hasCustomStatusline ? t('自定义配置') : t('未安装'));
      badge.className = `local-mcp-pill ${nextStatus.installed ? 'is-running' : 'is-stopped'}`;
      el('cfg-statusline-path').textContent = nextStatus.displayPath || '~/.gemini/antigravity-cli/settings.json';
      el('cfg-statusline-backup-hint').textContent = `${t('可撤回备份：')}${String(nextStatus.backupCount ?? 0)}`;
      el('cfg-statusline-install').textContent = nextStatus.installed ? t('更新状态栏主题') : t('一键安装状态栏');
      el('cfg-statusline-uninstall').disabled = !nextStatus.installed;
      el('cfg-statusline-rollback').disabled = !(Number(nextStatus.backupCount ?? 0) > 0);
    }
    if (nextPreview) {
      statuslinePreview = nextPreview;
      const selectedTheme = el('cfg-statusline-theme').value || 'minimal';
      const line = nextPreview.themes?.[selectedTheme]?.plain ?? nextPreview.plain ?? '—';
      el('cfg-statusline-preview').textContent = line;
      el('cfg-statusline-snap-hint').textContent = nextPreview.usingSampleData
        ? t('示例预览（尚无本机快照）')
        : (statuslineInfo.snapshotStatus === 'fresh'
            ? t('实时快照')
            : (statuslineInfo.snapshotStatus === 'stale' ? t('快照待刷新') : t('尚无快照')));
    }
  };

  const setStatuslineMsg = (text, kind = 'muted') => {
    const box = el('cfg-statusline-msg');
    if (!box) return;
    const color = kind === 'ok' ? 'var(--ok)' : kind === 'bad' ? 'var(--bad)' : 'var(--fg-muted)';
    box.innerHTML = text ? `<span style="color:${color}">${escapeHtml(text)}</span>` : '';
  };

  el('cfg-statusline-theme').onchange = async () => {
    const theme = el('cfg-statusline-theme').value || 'minimal';
    if (statuslinePreview?.themes?.[theme]?.plain) {
      el('cfg-statusline-preview').textContent = statuslinePreview.themes[theme].plain;
    }
    try {
      const res = await invoke('agy_statusline_preview', { theme });
      if (res?.preview) applyStatuslineView(null, res.preview);
    } catch (e) {
      setStatuslineMsg(e.message || t('预览生成失败'), 'bad');
    }
  };

  el('cfg-statusline-install').onclick = () => runWithSpinner('cfg-statusline-install', async () => {
    const theme = el('cfg-statusline-theme').value || 'minimal';
    try {
      let res = await invoke('agy_statusline_install', { theme, overwriteCustom: false });
      if (res?.installStatus === 'conflict_custom_exists') {
        const confirmed = window.confirm(t('检测到用户自定义 statusLine 配置。确认替换？（原配置将自动创建可撤回备份）'));
        if (!confirmed) {
          setStatuslineMsg(t('已取消覆盖自定义 statusLine'), 'muted');
          return;
        }
        res = await invoke('agy_statusline_install', { theme, overwriteCustom: true });
      }
      applyStatuslineView(res?.status, null);
      setStatuslineMsg(res?.message || t('已安装 agy CLI 状态栏'), res?.installed ? 'ok' : 'muted');
    } catch (e) {
      setStatuslineMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  el('cfg-statusline-uninstall').onclick = () => runWithSpinner('cfg-statusline-uninstall', async () => {
    try {
      const res = await invoke('agy_statusline_uninstall');
      applyStatuslineView(res?.status, null);
      setStatuslineMsg(res?.message || t('已卸载 agy CLI 状态栏'), res?.uninstalled ? 'ok' : 'muted');
    } catch (e) {
      setStatuslineMsg(e.message || t('操作失败:'), 'bad');
    }
  });

  el('cfg-statusline-rollback').onclick = () => runWithSpinner('cfg-statusline-rollback', async () => {
    try {
      const res = await invoke('agy_statusline_rollback');
      applyStatuslineView(res?.status, null);
      const prevRes = await invoke('agy_statusline_preview', { theme: el('cfg-statusline-theme').value || 'minimal' }).catch(() => null);
      if (prevRes?.preview) applyStatuslineView(null, prevRes.preview);
      setStatuslineMsg(res?.message || t('已从备份快照恢复'), res?.restored ? 'ok' : 'muted');
    } catch (e) {
      setStatuslineMsg(e.message || t('操作失败:'), 'bad');
    }
  });
}

/* ---------------- Insights (模块化至 pages/insights.js) ---------------- */

function renderInsights() {
  return renderInsightsPage({ state, el, langIsEn });
}

/* ---------------- About (模块化至 pages/about.js) ---------------- */

function renderAbout() {
  return renderAboutPage({ state, el, langIsEn, runWithSpinner });
}

/* ---------------- 公共刷新与引导 ---------------- */

const activeSpinnerLocks = new Set();

async function runWithSpinner(btnId, fn) {
  const btn = typeof btnId === 'string'
    ? el(btnId)
    : (btnId && typeof btnId === 'object' ? btnId : null);
  const lockKey = typeof btnId === 'string' ? btnId : btn;
  if (lockKey && activeSpinnerLocks.has(lockKey)) return;
  if (lockKey) activeSpinnerLocks.add(lockKey);
  const hasDisabledProp = Boolean(btn && 'disabled' in btn);
  const wasDisabled = hasDisabledProp ? Boolean(btn.disabled) : false;
  if (hasDisabledProp) {
    btn.disabled = true;
    btn.setAttribute?.('aria-busy', 'true');
  }
  try {
    await fn();
  } catch (error) {
    const box = document.createElement('div');
    box.className = 'error-box';
    box.textContent = `${t('操作失败:')}${error.message}`;
    document.querySelector('.page.active')?.prepend(box);
    setTimeout(() => box.remove(), 6000);
  } finally {
    if (lockKey) activeSpinnerLocks.delete(lockKey);
    if (hasDisabledProp) {
      btn.disabled = wasDisabled;
      btn.removeAttribute?.('aria-busy');
    }
  }
}

async function refreshHudStatus() {
  state.hudStatus = await invoke('hud_status').catch(() => state.hudStatus);
  renderConnBadge(state.hudStatus, state.accounts);
}

async function refreshAccounts() {
  state.accounts = await invoke('account_list');
  renderConnBadge(state.hudStatus, state.accounts);
}

async function refreshUsage() {
  const res = await invoke('usage_summary', usageRequestParams());
  state.usage = res.summary ?? res;
}

function translateShell() {
  document.title = 'AntigravityBox';
  const navMap = { overview: '总览', accounts: '账号', usage: '用量', insights: '洞察', conversations: '会话库', customizations: '规则与 MCP', prompts: '提示词库', storage: '存储', doctor: '环境诊断', settings: '设置', about: '关于' };
  for (const btn of document.querySelectorAll('.nav-item')) {
    const span = btn.querySelector('span');
    if (span) span.textContent = t(navMap[btn.dataset.target] ?? btn.dataset.target);
  }
}

async function boot() {
  try {
    state.status = (await invoke('status')).status;
    state.config = await invoke('config_get');
    setPrivacyMasked(state.config?.privacyMaskEnabled === true);
  } catch (error) {
    el('conn-info').textContent = `${t('后端错误:')}${error.message}`;
  }
  setLanguage(state.config?.language ?? 'system');
  translateShell();
  renderPrivacyButton();

  el('privacy-toggle').onclick = async () => {
    const next = !isPrivacyMasked();
    setPrivacyMasked(next);
    if (state.config) state.config.privacyMaskEnabled = next;
    renderPrivacyButton();
    renderConnBadge(state.hudStatus, state.accounts);
    await invoke('privacy_mask_set', { enabled: next }).catch(() => {});
    await renderActive();
  };

  window.agbox.onPrivacyMask?.(enabled => {
    setPrivacyMasked(enabled);
    if (state.config) state.config.privacyMaskEnabled = enabled;
    renderPrivacyButton();
    renderConnBadge(state.hudStatus, state.accounts);
    void renderActive();
  });

  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.onclick = async () => {
      showPage(btn.dataset.target);
      await renderActive();
    };
  }
  try {
    await Promise.all([refreshAccounts(), refreshUsage(), refreshRecommend(), refreshAgyCliSync()]);
    const flowRes = await invoke('account_switch_flow_status').catch(() => null);
    if (flowRes?.flow) state.switchFlow = flowRes.flow;
  } catch {}
  window.agbox.onSwitchFlowStatus?.(flow => {
    state.switchFlow = flow;
    if (document.body.dataset.currentPage === 'accounts') {
      updateSwitchFlowBannerInPlace();
    }
  });
  try {
    state.hudStatus = await invoke('hud_status');
    renderConnBadge(state.hudStatus, state.accounts);
    window.agbox.onHudStatus?.(status => {
      state.hudStatus = status;
      renderConnBadge(state.hudStatus, state.accounts);
      if (document.body.dataset.currentPage === 'overview') void renderOverview();
    });
  } catch {}

  showPage('overview');
  await renderOverview();

  setInterval(async () => {
    try {
      await refreshAccounts();
      if (document.body.dataset.currentPage === 'overview') await renderOverview();
    } catch {}
  }, 30_000);
}

async function renderActive() {
  const page = document.body.dataset.currentPage;
  if (page === 'overview') await renderOverview();
  else if (page === 'accounts') await renderAccounts();
  else if (page === 'usage') await renderUsage();
  else if (page === 'insights') await renderInsights();
  else if (page === 'conversations') await renderConversations();
  else if (page === 'customizations') await renderCustomizations();
  else if (page === 'prompts') await renderPrompts();
  else if (page === 'storage') await renderStorage();
  else if (page === 'doctor') await renderDoctor();
  else if (page === 'settings') await renderSettings();
  else if (page === 'about') await renderAbout();
}

boot();
