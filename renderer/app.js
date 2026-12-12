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

const state = {
  status: null,
  hudStatus: null,
  accounts: null,
  usage: null,
  usagePeriod: 'today',       // today | 7d | 30d | all | custom
  usageCustom: null,          // { startDate?, endDate?, startSec?, endExclusiveSec?, cycleWindow?, cycleFamily?, cycleResetTime?, label? }
  usageBreakdownMode: 'model', // model | effort
  usagePeriodPopover: false,
  config: null,
  recommend: null,
  quotaCollapsed: false,
  quotaHistoryRange: 24,
  convQuery: '',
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
    cacheSavingsUsd: s.cacheSavingsUsd ?? periodObj.cacheSavingsUsd ?? 0,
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
  const loc = hud?.localizationState;
  const hudSt = hud?.hudState;
  const verified = accounts?.identityState === 'verified';

  let label = t('未连接 / 需重启');
  let cls = 'muted';
  if (conn === 'connected') {
    if (loc === 'native_upstream') {
      label = t('已连接 · 官方中文');
      cls = 'teal';
    } else if (loc === 'active' || loc === 'adaptive') {
      label = hudSt === 'active' ? t('已连接 · 汉化 + HUD') : `${t('已连接')} · ${t('页面汉化')}`;
      cls = 'good';
    } else if (hudSt === 'active') {
      label = t('已连接 · 仅 HUD');
      cls = 'blue';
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
  const history = await invoke('quota_history', { hours: state.quotaHistoryRange }).catch(() => null);
  const remoteSessions = state.hudStatus?.remoteSessions ?? state.status?.remoteSessions ?? state.accounts?.remoteSessions ?? [];

  const needsRelaunch = hud?.connectionState === 'debug_port_missing' || hud?.mode === 'debug-port-missing';
  const hudClass = hud?.connectionState === 'connected'
    ? (hud?.localizationState === 'native_upstream' ? 'teal' : hud?.localizationState === 'paused' ? 'blue' : 'good')
    : needsRelaunch ? 'warn' : 'muted';
  const partialPricing = (today?.byModel ?? []).some(m => m.partiallyPriced || m.priced === false);

  root.innerHTML = `
    <h1>${t('总览')}</h1>
    <p class="page-sub">${t('当前账号、双周期配额与今日消耗一屏尽览')}</p>
    ${needsRelaunch ? `
    <div class="relaunch-banner">
      <span>${t('Antigravity 当前未开启调试端口，点击「一键安全重启」以激活汉化与 HUD')}</span>
      <button class="btn small primary" id="ov-safe-relaunch">${t('一键安全重启 Antigravity')}</button>
    </div>` : ''}
    ${hud ? `<div class="hud-strip"><span class="dot ${hudClass}"></span><span>${t('界面汉化 / HUD:')}${escapeHtml(hud?.localizationState === 'native_upstream' ? t('已连接 · 官方中文') : (hud?.message || hud?.mode || '—'))}</span><span class="hud-hint">${hud?.windows ? `${hud.windows} ${langIsEn() ? 'window(s)' : '个窗口'}` : ''}</span></div>` : ''}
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
    <div class="grid cols-4">
      <div class="card metric"><div class="label">${t('今日 Token')}</div><div class="value">${fmtTokens(today?.totalTokens)}</div><div class="hint">${t('历史累计')} ${fmtTokens(all?.totalTokens)} · ${fmtTps(today?.avgOutputTps)}</div></div>
      <div class="card metric"><div class="label">${t('今日费用估算')}${partialPricing ? ` <span class="badge free">${t('部分计价')}</span>` : ''}</div><div class="value">${fmtUsd(today?.estimatedUsd)}</div><div class="hint">${t('历史累计')} ${fmtUsd(all?.estimatedUsd)}</div></div>
      <div class="card metric"><div class="label">${t('今日请求数')}</div><div class="value">${fmtTokens(today?.requestCount)}</div><div class="hint">${t('历史累计')} ${fmtTokens(all?.requestCount)}</div></div>
      <div class="card metric"><div class="label">${t('今日缓存命中')}</div><div class="value">${today ? today.cacheHitRate + '%' : '—'}</div><div class="hint">${t('越高越省额度')}</div></div>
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

/* ---------------- Usage Page ---------------- */

function fmtDateIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function presetDateRange(key) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (key === 'this_week') {
    const day = (today.getDay() + 6) % 7;
    const start = new Date(today); start.setDate(today.getDate() - day);
    return { startDate: fmtDateIso(start), endDate: fmtDateIso(today), label: t('本周') };
  }
  if (key === 'last_week') {
    const day = (today.getDay() + 6) % 7;
    const start = new Date(today); start.setDate(today.getDate() - day - 7);
    const end = new Date(start); end.setDate(start.getDate() + 6);
    return { startDate: fmtDateIso(start), endDate: fmtDateIso(end), label: t('上周') };
  }
  if (key === 'this_month') {
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    return { startDate: fmtDateIso(start), endDate: fmtDateIso(today), label: t('本月') };
  }
  if (key === 'last_month') {
    const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const end = new Date(today.getFullYear(), today.getMonth(), 0);
    return { startDate: fmtDateIso(start), endDate: fmtDateIso(end), label: t('上月') };
  }
  const start = new Date(today.getFullYear(), 0, 1);
  return { startDate: fmtDateIso(start), endDate: fmtDateIso(today), label: t('今年') };
}

async function renderUsage() {
  const root = el('page-usage');
  const pRaw = normalizeUsagePeriodView(state.usage, state.usagePeriod);
  const p = extractSummaryMetrics(pRaw);
  const week = extractSummaryMetrics(normalizeUsagePeriodView(state.usage, '7d'));
  const avg = p?.requestCount > 0 ? Math.round(p.totalTokens / p.requestCount) : null;
  const monthlyCost = projectMonthlyCost(week?.estimatedUsd);
  const activeAcct = state.accounts?.accounts?.find(a => a.id === state.accounts?.activeId) ?? state.accounts?.accounts?.[0];

  // 拉取当前账号可用的 5h / 周 配额周期按钮（仅非阻塞渲染；若弹出自定义浮层时展示）
  let cycleButtons = [];
  if (state.usagePeriodPopover && activeAcct) {
    try {
      const eq = await invoke('quota_equivalence', { accountId: activeAcct.id, separateFamilies: false });
      cycleButtons = eq.options ?? [];
    } catch { cycleButtons = []; }
  }

  const customLabel = state.usagePeriod === 'custom' && state.usageCustom?.label
    ? state.usageCustom.label
    : (state.usagePeriod === 'custom' && state.usageCustom?.startDate ? `${state.usageCustom.startDate} ~ ${state.usageCustom.endDate}` : t('自定义 ▾'));

  const showEffort = state.usageBreakdownMode === 'effort' && p?.hasThinkingEffortVariants;
  const rows = showEffort ? p?.byModelEffort : p?.byModel;

  root.innerHTML = `
    <div class="page-head-row">
      <div>
        <h1>${t('用量')}</h1>
        <p class="page-sub">${t('来自本地会话数据库的只读扫描 · 共')} ${p?.databasesScanned ?? '—'} ${t('个会话库')}</p>
      </div>
      <button class="btn small" id="usage-equiv">${t('官方额度估算')}</button>
    </div>
    <div class="tabs">
      ${[['today', t('今日')], ['7d', t('近 7 天')], ['30d', t('近 30 天')], ['all', t('全部')]].map(([k, label]) =>
        `<button data-period="${k}" class="${state.usagePeriod === k ? 'active' : ''}">${label}</button>`).join('')}
      <div class="popover-wrap">
        <button id="usage-custom-btn" class="${state.usagePeriod === 'custom' ? 'active' : ''}">${escapeHtml(customLabel)}</button>
        ${state.usagePeriodPopover ? `
        <div class="period-popover" id="usage-popover">
          ${cycleButtons.length ? `
            <div class="period-section-title">${t('当前账号配额周期')}</div>
            ${cycleButtons.map((c, idx) => `
              <button class="period-cycle-btn" data-cycle-idx="${idx}" ${c.isAvailable ? '' : 'disabled'}>
                <strong>${escapeHtml(c.menuTitle)}</strong>
                <span style="color:var(--fg-muted)">${escapeHtml(c.rangeSummaryText || c.subtitle)}</span>
              </button>`).join('')}` : ''}
          <div class="period-section-title">${t('常用日期预设')}</div>
          <div class="period-presets">
            ${['this_week', 'last_week', 'this_month', 'last_month', 'this_year'].map(k =>
              `<button class="btn small" data-preset="${k}">${presetDateRange(k).label}</button>`).join('')}
          </div>
          <div class="period-section-title">${t('起止日期')}</div>
          <div style="display:flex;gap:6px;align-items:center;">
            <input type="date" id="custom-start" value="${escapeHtml(state.usageCustom?.startDate ?? fmtDateIso(new Date()))}" style="flex:1" />
            <span>—</span>
            <input type="date" id="custom-end" value="${escapeHtml(state.usageCustom?.endDate ?? fmtDateIso(new Date()))}" style="flex:1" />
            <button class="btn small primary" id="custom-apply">${t('应用')}</button>
          </div>
        </div>` : ''}
      </div>
    </div>
    ${p?.hasError ? `<div class="error-box">${t('部分数据库读取失败 — 报告可能不完整')}</div>` : ''}
    <div class="grid cols-4">
      <div class="card metric"><div class="label">${t('总 Token')}</div><div class="value">${fmtTokens(p?.totalTokens)}</div><div class="hint">${t('输出速度')}：${fmtTps(p?.avgOutputTps)}</div></div>
      <div class="card metric"><div class="label">${t('费用估算')}</div><div class="value">${fmtUsd(p?.estimatedUsd)}</div></div>
      <div class="card metric"><div class="label">${t('请求数')}</div><div class="value">${fmtTokens(p?.requestCount)}</div></div>
      <div class="card metric"><div class="label">${t('缓存命中')}</div><div class="value">${p ? p.cacheHitRate + '%' : '—'}</div></div>
    </div>
    <div class="card req-cache-row">
      <div class="req-stat"><span class="label">${t('请求数')}</span><span class="val">${fmtTokens(p?.requestCount)}</span></div>
      <div class="req-stat"><span class="label">${t('平均单次 Token')}</span><span class="val">${avg === null ? '—' : fmtTokens(avg)}</span></div>
      <div class="req-stat"><span class="label">${t('输出速度')}</span><span class="val">${fmtTps(p?.avgOutputTps)}</span></div>
      <div class="req-stat"><span class="label">${t('月费用预测')}</span><span class="val">${monthlyCost === null ? '—' : fmtUsd(monthlyCost)}</span></div>
      <div class="req-actions">
        <button class="btn small" id="usage-detail">${t('请求明细…')}</button>
        <button class="btn small" id="usage-export-summary">${t('导出汇总 JSON')}</button>
        <button class="btn small" id="usage-export-events">${t('导出请求明细 JSON')}</button>
        <button class="btn small" id="usage-export-csv">${t('导出明细 CSV')}</button>
      </div>
    </div>
    <div class="grid cols-2">
      <div class="card"><h2>${t('趋势')}</h2><div class="trend">${trendBars(p?.dailyTrends)}</div></div>
      <div class="card"><h2>${t('Token 明细')}</h2>${tokenBreakdownRows(p)}</div>
    </div>
    <div class="card">
      <div class="card-head-row">
        <h2>${t('费用环图')}</h2>
        ${p?.hasThinkingEffortVariants ? `
        <div class="seg-toggle">
          <button data-bmode="model" class="${!showEffort ? 'active' : ''}">${t('按模型')}</button>
          <button data-bmode="effort" class="${showEffort ? 'active' : ''}">${t('按思考档')}</button>
        </div>` : ''}
      </div>
      ${costDonut(rows, showEffort)}
    </div>
    <div class="card"><h2>${t(showEffort ? '按思考档' : '按模型')}</h2>${modelUsageTable(rows, { showEffort })}</div>
    <div style="font-size:12px;color:var(--fg-faint);text-align:right;margin-top:6px;">${t('数据来源：本地会话数据库只读账本（兼容 antigravity-cli 归因元数据）')}</div>`;

  el('usage-equiv').onclick = () => openEquivalenceModal(activeAcct?.id);
  for (const btn of root.querySelectorAll('[data-period]')) {
    btn.onclick = async () => {
      state.usagePeriod = btn.dataset.period;
      state.usagePeriodPopover = false;
      await refreshUsage();
      await renderUsage();
    };
  }
  el('usage-custom-btn').onclick = async () => {
    state.usagePeriodPopover = !state.usagePeriodPopover;
    await renderUsage();
  };
  if (state.usagePeriodPopover) {
    for (const btn of root.querySelectorAll('[data-cycle-idx]')) {
      btn.onclick = async () => {
        const c = cycleButtons[Number(btn.dataset.cycleIdx)];
        if (!c || !c.isAvailable) return;
        state.usagePeriod = 'custom';
        state.usageCustom = {
          startSec: c.startSec,
          endExclusiveSec: c.endExclusiveSec,
          cycleWindow: c.window,
          cycleFamily: c.familyKey,
          cycleResetTime: c.resetTimeIso,
          label: c.buttonShortTitle || c.menuTitle,
        };
        state.usagePeriodPopover = false;
        await refreshUsage();
        await renderUsage();
      };
    }
    for (const btn of root.querySelectorAll('[data-preset]')) {
      btn.onclick = async () => {
        state.usagePeriod = 'custom';
        state.usageCustom = presetDateRange(btn.dataset.preset);
        state.usagePeriodPopover = false;
        await refreshUsage();
        await renderUsage();
      };
    }
    el('custom-apply').onclick = async () => {
      const s = el('custom-start').value;
      const e = el('custom-end').value;
      state.usagePeriod = 'custom';
      state.usageCustom = { startDate: s, endDate: e, label: `${s} ~ ${e}` };
      state.usagePeriodPopover = false;
      await refreshUsage();
      await renderUsage();
    };
  }
  for (const btn of root.querySelectorAll('[data-bmode]')) {
    btn.onclick = async () => {
      state.usageBreakdownMode = btn.dataset.bmode;
      await renderUsage();
    };
  }
  el('usage-detail').onclick = () => openDetailModal();
  el('usage-export-summary').onclick = () => exportUsageJson('summary');
  el('usage-export-events').onclick = () => exportUsageJson('events');
  el('usage-export-csv').onclick = () => exportUsageJson('events_csv');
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

/* ---------------- Conversations (会话库, 只读) ---------------- */

const convDetail = { open: false, file: '', rows: [], loading: false };

async function renderConversations() {
  const root = el('page-conversations');
  root.innerHTML = `
    <h1>${t('会话库')}</h1>
    <p class="page-sub">${t('本地会话数据库只读浏览 · 指标脱敏,不含对话内容')}</p>
    <div class="card">
      <div style="display:flex;gap:10px;">
        <input type="text" id="conv-query" placeholder="${t('按会话 ID 搜索…')}" value="${escapeHtml(state.convQuery)}" style="width:280px" />
        <button class="btn small" id="conv-search">${t('搜索')}</button>
        <div style="flex:1"></div>
        <button class="btn small" id="conv-reload">${t('重新加载')}</button>
      </div>
      <div id="conv-list" style="margin-top:12px;"></div>
    </div>`;
  el('conv-search').onclick = () => runWithSpinner('conv-search', async () => {
    state.convQuery = el('conv-query').value.trim();
    await renderConversationList();
  });
  el('conv-query').addEventListener('keydown', e => { if (e.key === 'Enter') el('conv-search').click(); });
  el('conv-reload').onclick = () => runWithSpinner('conv-reload', renderConversationList);
  await renderConversationList();
}

async function renderConversationList() {
  const res = await invoke('conversations_list');
  const all = Array.isArray(res.conversations) ? res.conversations : [];
  const q = state.convQuery.toLowerCase();
  const list = q ? all.filter(c => String(c.file).toLowerCase().includes(q)) : all;
  const box = el('conv-list');
  if (!list.length) {
    box.innerHTML = `<div class="empty">${all.length ? t('没有匹配的会话') : t('未发现会话数据库 — Antigravity 首次对话后会生成')}</div>`;
    return;
  }
  box.innerHTML = `<table><thead><tr><th>${t('会话')}</th><th>${t('大小')}</th><th>${t('请求数')}</th><th>${t('Token')}</th><th>${t('模型')}</th><th>${t('最近活动')}</th><th></th></tr></thead><tbody>
    ${list.slice(0, 200).map(c => `<tr>
      <td class="mono" title="${escapeHtml(c.file)}">${escapeHtml(String(c.file).replace(/\.db$/, '').slice(0, 13))}…</td>
      <td>${fmtBytes(c.sizeBytes)}</td>
      <td>${fmtTokens(c.requests)}</td>
      <td>${fmtTokens(c.tokens)}</td>
      <td>${fmtTokens(c.models)}</td>
      <td>${c.lastTs ? fmtTime(c.lastTs) : (c.mtimeMs ? fmtTime(Math.floor(c.mtimeMs / 1000)) : '—')}</td>
      <td><button class="btn small conv-open" data-file="${escapeHtml(c.file)}">${t('明细…')}</button></td>
    </tr>`).join('')}
  </tbody></table>
  ${list.length > 200 ? `<div class="empty">${t('仅显示最近')} 200 ${t('个会话')}</div>` : ''}`;
  for (const btn of box.querySelectorAll('.conv-open')) {
    btn.onclick = () => runWithSpinner(null, () => openConversationDetail(btn.dataset.file));
  }
}

function conversationMarkdown(file, events) {
  const total = events.reduce((n, e) => n + (e.total_tokens ?? 0), 0);
  const cost = events.reduce((n, e) => n + (e.estimated_usd ?? 0), 0);
  const head = [
    `# ${t('会话')} ${file}`,
    '',
    `- ${t('导出时间')}:${new Date().toLocaleString()}`,
    `- ${t('请求数')}:${events.length}`,
    `- ${t('Token 合计')}:${total}`,
    `- ${t('费用估算')}:${'$' + cost.toFixed(4)}`,
    '',
    `| ${t('时间')} | ${t('模型')} | ${t('输入')} | ${t('缓存读取')} | ${t('缓存写入')} | ${t('输出')} | ${t('总计')} | ${t('费用USD')} |`,
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  const body = events.map(e => [
    e.timestamp_seconds ? new Date(e.timestamp_seconds * 1000).toLocaleString() : '—',
    String(e.model ?? ''),
    String(e.input_tokens ?? 0),
    String(e.cached_tokens ?? 0),
    String(e.cache_write_tokens ?? 0),
    String(e.output_tokens ?? 0),
    String(e.total_tokens ?? 0),
    (e.estimated_usd ?? 0).toFixed(4),
  ].map(cell => cell.replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | '));
  return head.join('\n') + '\n' + body.map(l => `| ${l} |`).join('\n') + '\n';
}

function ensureConvModal() {
  if (el('conv-mask')) return;
  const mask = document.createElement('div');
  mask.id = 'conv-mask';
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2 id="conv-title"></h2>
        <div class="modal-tools">
          <button class="btn small" id="conv-export">${t('导出 Markdown')}</button>
          <button class="btn small" id="conv-close">${t('关闭')}</button>
        </div>
      </div>
      <div class="modal-body" id="conv-body"></div>
    </div>`;
  document.body.appendChild(mask);
  mask.addEventListener('click', e => { if (e.target === mask) closeConvModal(); });
  el('conv-close').onclick = () => closeConvModal();
  el('conv-export').onclick = async () => {
    const r = await window.agbox.exportJson(
      `antigravitybox-conversation-${convDetail.file.replace(/\.db$/, '')}.md`,
      conversationMarkdown(convDetail.file, convDetail.rows),
      { name: 'Markdown', extensions: ['md'] },
    );
    if (r && r.ok && !r.canceled) flashExport();
  };
}

function closeConvModal() {
  convDetail.open = false;
  el('conv-mask')?.remove();
}

async function openConversationDetail(file) {
  ensureConvModal();
  convDetail.open = true;
  convDetail.file = file;
  convDetail.rows = [];
  el('conv-title').textContent = `${t('会话明细')} — ${file.replace(/\.db$/, '')}`;
  el('conv-body').innerHTML = `<div class="loading">…</div>`;
  try {
    const res = await invoke('conversations_events', { file });
    convDetail.rows = res.events ?? [];
  } catch (error) {
    el('conv-body').innerHTML = `<div class="error-box">${escapeHtml(error.message)}</div>`;
    return;
  }
  if (!convDetail.rows.length) {
    el('conv-body').innerHTML = `<div class="empty">${t('账本中暂无该会话的请求记录(账本不可用或会话早于账本建立)')}</div>`;
    return;
  }
  el('conv-body').innerHTML = `<table><thead><tr><th>${t('时间')}</th><th>${t('模型')}</th><th>${t('输入')}</th><th>${t('缓存读取')}</th><th>${t('缓存写入')}</th><th>${t('输出')}</th><th>${t('总计')}</th><th>${t('费用')}</th></tr></thead><tbody>
    ${convDetail.rows.map(r => `<tr>
      <td>${fmtTime(r.timestamp_seconds)}</td>
      <td class="mono">${escapeHtml(r.model)}</td>
      <td>${fmtTokens(r.input_tokens)}</td>
      <td>${fmtTokens(r.cached_tokens)}</td>
      <td>${fmtTokens(r.cache_write_tokens ?? 0)}</td>
      <td>${fmtTokens(r.output_tokens)}</td>
      <td>${fmtTokens(r.total_tokens)}</td>
      <td>${r.priced === false ? `<span class="badge free">${langIsEn() ? 'Unpriced' : '未计价'}</span>` : fmtUsd(r.estimated_usd)}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

/* ---------------- Accounts & 统一账号管理弹窗 ---------------- */

const MONITORED_OPTIONS = [
  ['all', t('主力共享池(Gemini + Claude/GPT)')],
  ['gemini_all', t('Gemini 全系(含独立高阶周配额)')],
  ['gemini', t('仅基础 Gemini 池')],
  ['claude', t('仅 Claude/GPT 池')],
];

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

async function renderAccounts() {
  const root = el('page-accounts');
  const data = state.accounts;
  const recovery = data?.recovery;
  if (!('quotaCollapsed' in state)) {
    try { state.quotaCollapsed = localStorage.getItem('agbox.quotaCollapsed') === '1'; } catch { state.quotaCollapsed = false; }
  }
  root.innerHTML = `
    <h1>${t('账号')}</h1>
    <p class="page-sub">${t('多账号保存与安全切换 · 绝不后台强杀 Antigravity')}</p>
    ${recovery?.pending ? `<div class="error-box">${t('上一次切换未正常完成（')}${escapeHtml(recovery.status)}${t('）— 请先在下方撤销恢复。')}</div>` : ''}
    <div class="card">
      <div style="display:flex;gap:10px;margin-bottom:8px;flex-wrap:wrap;">
        <button class="btn primary" id="ac-save-current">${t('保存当前账号…')}</button>
        <button class="btn" id="ac-manage">${t('管理账号…')}</button>
        <button class="btn" id="ac-refresh">${t('刷新配额(全部)')}</button>
        <div style="flex:1"></div>
        <button class="btn" id="ac-collapse">${t(state.quotaCollapsed ? '展开配额' : '收起配额')}</button>
        <button class="btn" id="ac-reload">${t('重新加载')}</button>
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
    await refreshAccounts();
    await refreshRecommend();
    await renderAccounts();
  });
  el('ac-collapse').onclick = async () => {
    state.quotaCollapsed = !state.quotaCollapsed;
    try { localStorage.setItem('agbox.quotaCollapsed', state.quotaCollapsed ? '1' : '0'); } catch {}
    await renderAccounts();
  };
  const rollbackBtn = el('ac-rollback');
  if (rollbackBtn) rollbackBtn.onclick = () => runWithSpinner('ac-rollback', async () => {
    await invoke('account_switch_rollback');
    await refreshAccounts();
    await renderAccounts();
  });
  for (const btn of root.querySelectorAll('[data-switch]')) {
    btn.onclick = () => runWithSpinner(null, async () => {
      await invoke('account_switch', { id: btn.dataset.switch });
      await refreshAccounts();
      await renderAccounts();
    });
  }
  for (const btn of root.querySelectorAll('[data-qrefresh]')) {
    btn.onclick = () => runWithSpinner(null, async () => {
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
  if (!accounts.length) return `<div class="empty">${t('还没有保存的账号 — 点击「保存当前账号」导入 Antigravity 正在使用的登录')}</div>`;
  return accounts.map(a => {
    const recommended = state.recommend?.bestCandidate?.id === a.id;
    const isCurrent = a.id === data.activeId;
    const groups = normalizeQuotaGroups(a);
    const hasExpectedReset = !isCurrent && (Array.isArray(a.staleGroups) && a.staleGroups.length > 0 || a.standbyRefreshStatus?.mode === 'expected_reset');
    return `
    <div class="card acct ${isCurrent ? 'active' : ''}">
      <div class="head">
        <span class="email">${escapeHtml(maskEmail(a.email))}</span>
        ${a.email ? `<button class="btn small" data-copy-email="${escapeHtml(a.email)}" title="${langIsEn() ? 'Copy raw email' : '复制完整邮箱'}">📋</button>` : ''}
        ${a.name ? `<span style="color:var(--fg-muted)">${escapeHtml(a.name)}</span>` : ''}
        ${tierBadge(a.subscription_tier)}
        ${isCurrent ? `<span class="badge">${t('当前')}</span>` : ''}
        ${hasExpectedReset ? `<span class="badge warn">${t('预计已重置')}</span>` : ''}
        ${recommended ? `<span class="badge pro">${t('推荐备用')}${Number.isFinite(state.recommend?.bestCandidate?.remaining) ? ` ${state.recommend.bestCandidate.remaining}%` : ''}</span>` : ''}
        <div class="actions">
          <button class="btn small" data-qrefresh="${escapeHtml(a.id)}">${langIsEn() ? 'Refresh' : '刷新'}</button>
          ${isCurrent ? '' : `<button class="btn small primary" data-switch="${escapeHtml(a.id)}">${t('切换')}</button>`}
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
  return `
    <div class="setting-row" style="border-bottom:none;">
      <div class="info">
        <div class="title">${t('智能切换')}</div>
        <div class="desc">${t('开启后额度偏低时标记推荐备用账号 — 所有切换均需手动确认,绝不自动强杀')}</div>
        ${recommend?.enabled && recommend.shouldSwitch && recommend.bestCandidate
          ? `<div class="success-box" style="margin-top:8px;">${t('推荐候选')}: ${escapeHtml(maskEmail(recommend.bestCandidate.email))}${Number.isFinite(recommend.bestCandidate.remaining) ? ` (${recommend.bestCandidate.remaining}%)` : ''} — ${escapeHtml(recommend.reason)}</div>`
          : recommend?.enabled ? `<div style="margin-top:8px;font-size:12px;color:var(--fg-muted)">${t('当前账号配额健康,暂无推荐')}</div>` : ''}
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
            ${MONITORED_OPTIONS.map(([v, label]) => `<option value="${v}" ${monitored === v ? 'selected' : ''}>${label}</option>`).join('')}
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

/* ---------------- Storage ---------------- */

async function renderStorage() {
  const root = el('page-storage');
  root.innerHTML = `
    <h1>${t('存储')}</h1>
    <p class="page-sub">${t('可撤回的无损清理 · 快照 + 回收仓,绝不直接抹除')}</p>
    <div class="card">
      <div style="display:flex;gap:10px;">
        <button class="btn primary" id="st-scan">${t('重新扫描')}</button>
        <button class="btn" id="st-history">${t('清理历史')}</button>
      </div>
      <div id="st-result" style="margin-top:14px;"></div>
    </div>`;
  el('st-scan').onclick = () => runWithSpinner('st-scan', renderStorageScan);
  el('st-history').onclick = () => runWithSpinner('st-history', renderStorageHistory);
  await renderStorageScan();
}

function stSnapshotBadge(s) {
  if (s.restoredAt) return `<span class="badge free">${t('已恢复')}</span>`;
  if (s.interrupted) return `<span class="badge free">${t('中断待处理')}</span>`;
  return s.restorable ? `<span class="badge pro">${t('可恢复')}</span>` : `<span class="badge free">${t('不可恢复')}</span>`;
}

function stSnapshotTable(snapshots) {
  if (!snapshots.length) return `<div class="empty">${t('暂无清理快照')}</div>`;
  return `<table><thead><tr><th>${t('快照')}</th><th>${t('时间')}</th><th>${t('大小')}</th><th>${t('文件')}</th><th>${t('状态')}</th><th></th></tr></thead><tbody>
    ${snapshots.map(s => `<tr>
      <td>${escapeHtml(s.id)}</td>
      <td>${fmtTime(s.at ?? s.timestamp)}</td>
      <td>${fmtBytes(s.totalBytes)}</td>
      <td>${fmtTokens(s.fileCount)}</td>
      <td>${stSnapshotBadge(s)}</td>
      <td>${s.restorable ? `<button class="btn small st-restore" data-id="${escapeHtml(s.id)}">${t('恢复')}</button>` : ''}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

async function renderStorageHistory() {
  const { history } = await invoke('maintenance_history');
  el('st-result').innerHTML = `<h2 style="margin-top:6px;">${t('清理快照')}</h2>${stSnapshotTable(Array.isArray(history) ? history : [])}`;
}

async function renderStorageScan() {
  const root = el('page-storage');
  const scan = await invoke('maintenance_scan');
  const entries = Array.isArray(scan.entries) ? scan.entries : [];
  const snapshots = Array.isArray(scan.snapshots) ? scan.snapshots : [];
  const rc = scan.buckets?.runtimeCache ?? {};
  const hl = scan.buckets?.historyLogs ?? {};
  const canPick = e => e.clearable !== false && e.bytes > 0;
  el('st-result').innerHTML = `
    ${scan.running ? `<div class="error-box">${t('Antigravity 正在运行 — 清理与恢复会被安全拒绝;请先退出 Antigravity 再操作。')}</div>` : ''}
    ${scan.runningUnknown ? `<div class="error-box">${langIsEn() ? 'Process check indeterminate — writes paused as a safety precaution.' : '无法确认 Antigravity 是否已完全退出，出于安全保护暂不允许清理。'}</div>` : ''}
    <div class="grid cols-2">
      <div class="card metric"><div class="label">${t('运行缓存(安全)')}</div><div class="value">${fmtBytes(rc.clearableBytes ?? 0)}</div><div class="hint">${fmtTokens(rc.fileCount ?? 0)} ${t('个文件 · 重启自动重建')}</div></div>
      <div class="card metric"><div class="label">${t('历史日志(可瘦身)')}</div><div class="value">${fmtBytes(hl.clearableBytes ?? 0)}</div><div class="hint">${fmtTokens(hl.fileCount ?? 0)} ${t('个文件 · 保留最近')} ${hl.retentionDays ?? '—'} ${t('天')}</div></div>
    </div>
    <table><thead><tr><th></th><th>${t('项目')}</th><th>${t('类别')}</th><th>${t('大小')}</th><th>${t('文件')}</th></tr></thead><tbody>
      ${entries.map(e => `<tr>
        <td><input type="checkbox" class="st-item" data-name="${escapeHtml(e.name)}" ${canPick(e) && e.defaultSelected !== false ? 'checked' : ''} ${canPick(e) ? '' : 'disabled'} /></td>
        <td>${escapeHtml(e.name)}</td>
        <td>${e.category === 'safe' ? t('安全缓存') : e.category === 'stateful' ? t('历史日志') : escapeHtml(e.category)}</td>
        <td>${fmtBytes(e.bytes)}</td>
        <td>${fmtTokens(e.fileCount)}</td>
      </tr>`).join('')}
    </tbody></table>
    <div style="display:flex;gap:12px;align-items:center;margin-top:12px;">
      <button class="btn primary" id="st-clear">${t('清理所选')}</button>
      <span style="font-size:12px;color:var(--fg-muted);">${t('回收仓:')}${escapeHtml(scan.trashDir ?? '')}${scan.usingFallbackTrash ? ' · ' + (langIsEn() ? 'fallback local' : '已回退本地') : ''}</span>
    </div>
    ${snapshots.length ? `<h2 style="margin-top:20px;">${t('清理快照')}</h2>${stSnapshotTable(snapshots)}` : ''}`;
  const clearBtn = el('st-clear');
  if (clearBtn) clearBtn.onclick = () => runWithSpinner('st-clear', async () => {
    const names = [...root.querySelectorAll('.st-item:checked')].map(c => c.dataset.name);
    if (!names.length) throw new Error(t('请至少勾选一个要清理的项目'));
    const totalBytes = entries.filter(e => names.includes(e.name)).reduce((n, e) => n + (e.bytes ?? 0), 0);
    if (!window.confirm(`${t('将把')}${names.length} ${t('个项目(共')}${fmtBytes(totalBytes)})${t(')移入回收仓快照,随时可恢复。\n请确认已退出 Antigravity。继续?')}`)) return;
    const result = await invoke('maintenance_clear', { token: scan.token, names });
    stFlash(`${langIsEn() ? 'Cleaned' : '已清理'} ${fmtBytes(result.clearedBytes)} · ${result.moved} ${langIsEn() ? 'item(s) · snapshot ' : '个项目 · 快照 '}${result.snapshotId || '—'}${langIsEn() ? ' (restorable below)' : '(可在下方恢复)'}`);
    await renderStorageScan();
  });
  for (const btn of root.querySelectorAll('.st-restore')) {
    btn.onclick = () => runWithSpinner(`st-restore-${btn.dataset.id}`, async () => {
      if (!window.confirm(t('将把该快照中的缓存原样放回 Antigravity 数据目录。\n请确认已退出 Antigravity。继续?'))) return;
      const r = await invoke('maintenance_restore', { snapshotId: btn.dataset.id });
      stFlash(r.message || `${langIsEn() ? 'Restored snapshot ' : '已恢复快照 '}${btn.dataset.id}`);
      await renderStorageScan();
    });
  }
}

function stFlash(text) {
  const box = document.createElement('div');
  box.className = 'success-box';
  box.textContent = text;
  el('page-storage').prepend(box);
  setTimeout(() => box.remove(), 15000);
}

/* ---------------- Settings (3 大分组) ---------------- */

async function renderSettings() {
  const root = el('page-settings');
  const cfg = state.config ?? {};
  let hud = { mode: 'off', message: '', windows: 0, hudEnabled: false, translationEnabled: true };
  let dictSync = null;
  let proxyInfo = cfg.proxy ?? { mode: 'off', manualUrl: '', effectiveUrl: null };
  try { hud = await invoke('hud_status'); } catch {}
  try { dictSync = (await invoke('dictionary_sync_status')).status; } catch {}
  try { proxyInfo = (await invoke('proxy_get')).proxy; } catch {}

  const isNativeUpstream = hud?.localizationState === 'native_upstream';
  const quotaInterval = Number(cfg.quotaRefreshIntervalMinutes ?? 0);

  root.innerHTML = `
    <h1>${t('设置')}</h1>
    <p class="page-sub">${t('AntigravityBox 偏好 · 立即生效')}</p>

    <div class="card">
      <h2>${t('通用')}</h2>
      <div class="setting-row">
        <div class="info"><div class="title">${t('显示语言')}</div><div class="desc">${t('AntigravityBox 自身界面语言')}</div></div>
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
      ${isNativeUpstream ? `<div class="info-box"><span>${t('Antigravity 已处于官方简体中文界面，自动避让本地词典注入')}</span></div>` : ''}
      <div class="setting-row">
        <div class="info"><div class="title">${t('Antigravity 界面汉化（独立开关）')}</div><div class="desc">${t('与悬浮 HUD 解耦；关闭时不再向 Antigravity 注入中文翻译词典')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-translation" ${hud.translationEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('悬浮状态栏 (HUD)')}</div><div class="desc">${t('在 Antigravity 对话面板显示实时模型/配额/速度浮层')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-hud" ${hud.hudEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('Antigravity 界面语言')}</div><div class="desc">${t('翻译引擎把英文界面按此目标语言汉化(英文 = 关闭翻译)')}</div></div>
        <select id="cfg-app-language">
          <option value="system">${t('跟随系统')}</option>
          <option value="zh-Hans">${t('简体中文')}</option>
          <option value="en">${t('关闭翻译(English)')}</option>
        </select>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('重新注入')}</div><div class="desc">${t('在 Antigravity 界面上重新应用翻译与 HUD 状态栏')}</div></div>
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
        <div class="info"><div class="title">${t('系统通知')}</div><div class="desc">${t('配额接近阈值换号提醒、新版本提醒;点击通知打开主界面')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-notify" ${cfg.notificationsEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('全局快捷键呼出面板')}</div><div class="desc">${t('Ctrl+Shift+B 随时呼出/隐藏快捷面板;Ctrl+, 打开主界面,Ctrl+Q 退出')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-hotkey" ${cfg.hotkeyEnabled !== false ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('自动同步价格基准')}</div><div class="desc">${t('每 24 小时从远端同步一次公开模型单价(默认关)')}</div></div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button class="btn small" id="cfg-pricing-now">${t('立即同步定价')}</button>
          <label class="switch"><input type="checkbox" id="cfg-pricing" ${cfg.autoRemotePricingSync ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
      </div>
      <div class="setting-row">
        <div class="info">
          <div class="title">${t('词典远程热更新（纯数据）')}</div>
          <div class="desc">${t('仅拉取官方公开仓库的 JSON 纯数据词条（默认关闭，绝不自动下载可执行代码）')}${dictSync ? ` · ${dictSync.entryCount ?? 0} ${t('条词条')}` : ''}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button class="btn small" id="cfg-dict-sync-now">${t('立即同步词典')}</button>
          <button class="btn small" id="cfg-dict-clear">${t('清除远端缓存')}</button>
          <label class="switch"><input type="checkbox" id="cfg-dict-auto" ${dictSync?.autoSyncEnabled ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head-row">
        <h2>${t('个人词典')}</h2>
        <span style="font-size:12px;color:var(--fg-muted)">${t('英文原文 → 中文译文;保存后 HUD 词典自动重载,必要时点「重新注入」立即应用')}</span>
      </div>
      <div style="display:flex;gap:8px;margin-bottom:10px;">
        <input type="text" id="pd-key" placeholder="${t('英文原文(界面上的英文文本)')}" style="flex:1" />
        <input type="text" id="pd-value" placeholder="${t('译文')}" style="flex:1" />
        <button class="btn primary small" id="pd-add">${t('添加')}</button>
      </div>
      <div style="display:flex;gap:8px;margin-bottom:10px;align-items:center;">
        <input type="text" id="pd-search" placeholder="${t('搜索词条…')}" style="width:240px" />
        <span id="pd-count" style="font-size:12px;color:var(--fg-muted)"></span>
      </div>
      <div id="pd-list"></div>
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

  el('cfg-translation').onchange = async () => {
    const sw = el('cfg-translation');
    sw.disabled = true;
    try {
      await invoke('translation_set', { enabled: sw.checked });
      await refreshHudStatus();
    } catch (e) { alert(`${t('切换失败:')}${e.message}`); sw.checked = !sw.checked; }
    sw.disabled = false;
  };
  el('cfg-hud').onchange = async () => {
    const sw = el('cfg-hud');
    sw.disabled = true;
    try {
      await invoke('hud_set', { enabled: sw.checked });
      await refreshHudStatus();
    } catch (e) { alert(`${t('切换失败:')}${e.message}`); sw.checked = !sw.checked; }
    sw.disabled = false;
  };
  el('cfg-app-language').value = hud.configuredLanguage ?? 'system';
  el('cfg-app-language').onchange = async () => {
    await runWithSpinner('cfg-app-language', async () => {
      await invoke('language_set', { language: el('cfg-app-language').value });
      await refreshHudStatus();
    });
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
  el('cfg-hotkey').onchange = async () => {
    await invoke('config_set', { patch: { hotkeyEnabled: el('cfg-hotkey').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-pricing').onchange = async () => {
    await invoke('config_set', { patch: { autoRemotePricingSync: el('cfg-pricing').checked } });
    state.config = await invoke('config_get');
  };
  el('cfg-pricing-now').onclick = () => runWithSpinner('cfg-pricing-now', async () => {
    await invoke('pricing_sync_now');
    await refreshUsage();
  });
  el('cfg-dict-auto').onchange = async () => {
    await invoke('dictionary_sync_set', { enabled: el('cfg-dict-auto').checked });
    await renderSettings();
  };
  el('cfg-dict-sync-now').onclick = () => runWithSpinner('cfg-dict-sync-now', async () => {
    await invoke('dictionary_sync_check');
    await renderSettings();
  });
  el('cfg-dict-clear').onclick = () => runWithSpinner('cfg-dict-clear', async () => {
    await invoke('dictionary_sync_clear');
    await renderSettings();
  });

  el('pd-add').onclick = () => runWithSpinner('pd-add', async () => {
    const key = el('pd-key').value.trim();
    const value = el('pd-value').value;
    if (!key || !value.trim()) throw new Error(t('请填写英文原文与译文'));
    const current = (await invoke('dict_personal_get')).entries ?? {};
    await invoke('dict_personal_save', { entries: { ...current, [key]: value } });
    el('pd-key').value = '';
    el('pd-value').value = '';
    await renderPersonalDict();
  });
  el('pd-search').addEventListener('input', () => renderPdList());
  await renderPersonalDict();
}

let pdEntries = {};

async function renderPersonalDict() {
  const res = await invoke('dict_personal_get');
  pdEntries = res.entries ?? {};
  el('pd-count').textContent = `${res.count} ${t('条词条')}`;
  renderPdList();
}

function renderPdList() {
  const box = el('pd-list');
  if (!box) return;
  const q = (el('pd-search')?.value ?? '').trim().toLowerCase();
  const keys = Object.keys(pdEntries)
    .filter(k => !q || k.toLowerCase().includes(q) || String(pdEntries[k]).toLowerCase().includes(q))
    .slice(0, 100);
  if (!keys.length) {
    box.innerHTML = `<div class="empty">${q ? t('没有匹配的词条') : t('暂无个人词条 — 上方添加后立即生效')}</div>`;
    return;
  }
  box.innerHTML = `<table><thead><tr><th>${t('英文原文')}</th><th>${t('译文')}</th><th style="width:70px"></th></tr></thead><tbody>
    ${keys.map(k => `<tr>
      <td class="mono" style="max-width:360px;overflow-wrap:anywhere">${escapeHtml(k)}</td>
      <td style="max-width:360px;overflow-wrap:anywhere">${escapeHtml(pdEntries[k])}</td>
      <td><button class="btn small pd-del" data-key="${escapeHtml(k)}">${t('删除')}</button></td>
    </tr>`).join('')}
  </tbody></table>
  ${Object.keys(pdEntries).length > 100 ? `<div class="empty">${t('仅显示前')} 100 ${t('条,请用搜索缩小范围')}</div>` : ''}`;
  for (const btn of box.querySelectorAll('.pd-del')) {
    btn.onclick = () => runWithSpinner(null, async () => {
      const next = { ...pdEntries };
      delete next[btn.dataset.key];
      await invoke('dict_personal_save', { entries: next });
      await renderPersonalDict();
    });
  }
}

/* ---------------- About ---------------- */

const updateState = { lastCheck: null, downloaded: null };

async function renderAbout() {
  const root = el('page-about');
  let boxVersion = '';
  try { boxVersion = (await invoke('box_version')).version ?? ''; } catch {}
  const cfg = state.config ?? {};
  const up = updateState.lastCheck;
  root.innerHTML = `
    <h1>${t('关于')}</h1>
    <p class="page-sub">AntigravityBox v${escapeHtml(boxVersion || '0.2.0')}</p>
    <div class="card">
      <table>
        <tr><td>${t('检测到的 Antigravity 版本')}</td><td>${escapeHtml(state.status?.appVersion ?? t('未知'))}</td></tr>
        <tr><td>${t('应用架构')}</td><td>${escapeHtml(state.status?.appArchitecture ?? '')}</td></tr>
        <tr><td>${t('Antigravity 安装目录')}</td><td>${escapeHtml(state.status?.appPath ?? '')}</td></tr>
        <tr><td>${t('Antigravity 数据目录')}</td><td>${escapeHtml(state.status?.profile ?? '')}</td></tr>
        <tr><td>${t('会话数据目录')}</td><td>${escapeHtml(state.status?.geminiDir ?? '')}</td></tr>
        <tr><td>${t('OAuth 客户端')}</td><td>${state.status?.oauthClientConfigured ? t('已配置(支持后台静默续期)') : t('未配置(不影响日常使用)')}</td></tr>
      </table>
    </div>
    <div class="card">
      <h2>${t('检查更新')}</h2>
      <div class="setting-row" style="border-bottom:none;">
        <div class="info">
          <div class="title" id="up-status">${up ? describeUpdateStatus(up) : (cfg.updateRepo ? t('尚未检查') : t('更新源(GitHub 仓库)') + ': —')}</div>
          <div class="desc" id="up-notes">${up?.notes ? escapeHtml(up.notes) : escapeHtml(t('自动检查更新') + ': ' + (cfg.updateAutoCheck ? (langIsEn() ? 'on' : '开') : (langIsEn() ? 'off' : '关')))}</div>
          ${Array.isArray(up?.noteLines) && up.noteLines.length ? `<ul class="release-notes">${up.noteLines.map(l => `<li>${escapeHtml(l.text)}</li>`).join('')}</ul>` : ''}
        </div>
        <div class="actions" style="display:flex;gap:8px;">
          ${updateState.downloaded?.ok ? `<button class="btn primary" id="up-install">${t('安装更新')}</button>` : ''}
          ${up?.status === 'available' && !updateState.downloaded?.ok ? `<button class="btn primary" id="up-download">${t('下载并校验…')}</button>` : ''}
          <button class="btn" id="up-check">${t('检查更新')}</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('自动检查更新')}</div><div class="desc">${t('每 24 小时静默检查一次新版本(默认关,保持零打扰)')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-upd-auto" ${cfg.updateAutoCheck ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('更新源(GitHub 仓库)')}</div><div class="desc">${t('例如 owner/repo;发布 AntigravityBox-Setup-*-x64.exe 与 .sha256 的仓库')}</div></div>
        <input type="text" id="cfg-upd-repo" value="${escapeHtml(cfg.updateRepo ?? '')}" placeholder="owner/repo" style="width:220px" />
      </div>
    </div>
    <div class="card">
      <h2>${t('致谢')}</h2>
      <div style="font-size:13px;color:var(--fg-muted);line-height:1.8;">
        ${langIsEn()
          ? 'This project is a port of <a href="#" data-link="https://github.com/Enzoo404/gravitybox">Enzoo404/gravitybox</a> (MIT License), reimplemented for the Windows platform. Not affiliated with Google / Antigravity.'
          : '本项目基于 <a href="#" data-link="https://github.com/Enzoo404/gravitybox">Enzoo404/gravitybox</a>(MIT License)的架构与核心逻辑移植,针对 Windows 平台重新实现桌面壳与平台适配层。与 Google / Antigravity 官方无任何从属关系。'}
      </div>
    </div>`;

  for (const a of root.querySelectorAll('[data-link]')) {
    a.onclick = e => { e.preventDefault(); window.agbox.openExternal(a.dataset.link); };
  }
  el('up-check').onclick = () => runWithSpinner('up-check', async () => {
    updateState.lastCheck = await invoke('update_check', { force: true });
    await renderAbout();
  });
  const dl = el('up-download');
  if (dl) dl.onclick = () => runWithSpinner('up-download', async () => {
    updateState.downloaded = await invoke('update_download');
    if (!updateState.downloaded.ok) throw new Error(updateState.downloaded.error ?? 'download failed');
    await renderAbout();
  });
  const inst = el('up-install');
  if (inst) inst.onclick = () => runWithSpinner('up-install', async () => {
    const r = await invoke('update_install');
    if (!r.ok) throw new Error(r.error ?? 'install failed');
  });
  el('cfg-upd-auto').onchange = async () => {
    await invoke('config_set', { patch: { updateAutoCheck: el('cfg-upd-auto').checked } });
    state.config = await invoke('config_get');
  };
  let repoTimer = null;
  el('cfg-upd-repo').oninput = () => {
    clearTimeout(repoTimer);
    repoTimer = setTimeout(async () => {
      await invoke('config_set', { patch: { updateRepo: el('cfg-upd-repo').value.trim() } });
      state.config = await invoke('config_get');
    }, 600);
  };
}

function describeUpdateStatus(up) {
  if (up.status === 'available') return `${t('发现新版本')}: v${up.latestVersion ?? ''}`;
  if (up.status === 'up-to-date') return t('当前已是最新版本');
  if (up.status === 'no-repo') return langIsEn() ? 'Update source not configured' : '未配置更新源';
  if (up.status === 'no-asset') return langIsEn() ? 'No Windows installer in latest release' : '最新 Release 无 Windows 安装包';
  return langIsEn() ? 'Update check failed' : '检查更新失败';
}

/* ---------------- 公共刷新与引导 ---------------- */

async function runWithSpinner(_btnId, fn) {
  try {
    await fn();
  } catch (error) {
    const box = document.createElement('div');
    box.className = 'error-box';
    box.textContent = `${t('操作失败:')}${error.message}`;
    document.querySelector('.page.active')?.prepend(box);
    setTimeout(() => box.remove(), 6000);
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
  const navMap = { overview: '总览', accounts: '账号', usage: '用量', conversations: '会话库', storage: '存储', settings: '设置', about: '关于' };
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
    renderPrivacyButton();
    renderConnBadge(state.hudStatus, state.accounts);
    await renderActive();
    await invoke('privacy_mask_set', { enabled: next }).catch(() => {});
  };

  window.agbox.onPrivacyMask?.(enabled => {
    setPrivacyMasked(enabled);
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
    await Promise.all([refreshAccounts(), refreshUsage(), refreshRecommend()]);
  } catch {}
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
  else if (page === 'conversations') await renderConversations();
  else if (page === 'storage') await renderStorage();
  else if (page === 'settings') await renderSettings();
  else if (page === 'about') await renderAbout();
}

boot();
