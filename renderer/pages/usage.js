// AntigravityBox — Usage 页面模块（用量总览 + 按请求/按会话切换 + 三类高耗元凶体检与异常轮次下钻）。
import {
  invoke,
  fmtTokens,
  fmtUsd,
  fmtTps,
  fmtTime,
  escapeHtml,
  thinkingEffortBadge,
  isPrivacyMasked,
  maskEmail,
} from '../common.js';
import { t } from '../i18n.js';

const diagView = {
  mode: 'sessions',       // 'sessions' | 'requests'
  tagFilter: 'all',       // 'all' | 'any_culprit' | 'cache_bust' | 'high_watermark' | 'extra_high_effort'
  sortBy: 'cost',         // 'cost' | 'uncached_input' | 'share' | 'cache_bust' | 'peak_context' | 'recent'
  query: '',
  loading: false,
  error: '',
  report: null,
  reqOffset: 0,
  reqLimit: 25,
  reqRows: [],
  reqTotal: 0,
  reqLoading: false,
  reqError: '',
  cacheKey: '',
};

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

function culpritBadgeHtml(tag) {
  if (tag === 'cache_bust') {
    return `<span class="badge culprit-bust">${escapeHtml(t('缓存击穿'))}</span>`;
  }
  if (tag === 'high_watermark') {
    return `<span class="badge culprit-watermark">${escapeHtml(t('超长高水位'))}</span>`;
  }
  if (tag === 'extra_high_effort') {
    return `<span class="badge culprit-xhigh">${escapeHtml(t('Extra High 高耗'))}</span>`;
  }
  return `<span class="badge">${escapeHtml(tag)}</span>`;
}

function anomalyKindBadgeHtml(kind) {
  if (kind === 'cache_bust') return `<span class="badge culprit-bust">${escapeHtml(t('缓存击穿'))}</span>`;
  if (kind === 'compaction') return `<span class="badge culprit-compaction">${escapeHtml(t('上下文压缩'))}</span>`;
  if (kind === 'high_watermark') return `<span class="badge culprit-watermark">${escapeHtml(t('超长高水位'))}</span>`;
  if (kind === 'extra_high_effort') return `<span class="badge culprit-xhigh">${escapeHtml(t('Extra High 高耗'))}</span>`;
  return `<span class="badge">${escapeHtml(kind)}</span>`;
}

function formatSessionDisplayName(session, index) {
  if (isPrivacyMasked()) {
    return `${t('会话')} #${index + 1}`;
  }
  return session.session_label || session.session_id || '—';
}

function formatGapSeconds(gap) {
  if (gap === null || gap === undefined || !Number.isFinite(gap)) return '—';
  const sec = Math.max(0, Math.round(gap));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function buildSessionAdvice(session) {
  const tags = Array.isArray(session?.culprit_tags) ? session.culprit_tags : [];
  if (tags.includes('cache_bust')) {
    return t('检测到同模型在缓存有效期内的连续未命中，建议新开会话或精简前置上下文与工具输出以止损。');
  }
  if (tags.includes('high_watermark')) {
    return t('该会话上下文水位已达高位，继续追问会成倍放大输入消耗，建议总结后新开会话。');
  }
  if (tags.includes('extra_high_effort')) {
    return t('该会话大量使用 Extra High 思考档，常规编码或查询任务可切回 Medium / High 档位节省配额。');
  }
  if ((session?.compaction_count ?? 0) >= 2) {
    return t('该会话已发生多次上下文压缩，建议适时分拆任务以减少重复试错。');
  }
  return '';
}

function formatEffortSummary(dist) {
  if (!Array.isArray(dist) || dist.length === 0) return '—';
  return dist
    .slice(0, 3)
    .map((item) => {
      const label = item.effort === 'default' ? t('默认') : item.effort;
      return `<span class="effort-chip">${escapeHtml(label)} ${escapeHtml(String(item.turns))}</span>`;
    })
    .join(' ');
}

export async function renderUsagePage({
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
}) {
  const root = el('page-usage');
  const pRaw = normalizeUsagePeriodView(state.usage, state.usagePeriod);
  const p = extractSummaryMetrics(pRaw);
  const week = extractSummaryMetrics(normalizeUsagePeriodView(state.usage, '7d'));
  const avg = p?.requestCount > 0 ? Math.round(p.totalTokens / p.requestCount) : null;
  const monthlyCost = projectMonthlyCost(week?.estimatedUsd);
  const activeAcct = state.accounts?.accounts?.find(a => a.id === state.accounts?.activeId) ?? state.accounts?.accounts?.[0];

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
        <p class="page-sub">${t('来自本地会话数据库的只读扫描 · 共')} ${escapeHtml(String(p?.databasesScanned ?? '—'))} ${t('个会话库')}</p>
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
      <div class="card metric"><div class="label">${t('缓存命中')}</div><div class="value">${p ? escapeHtml(String(p.cacheHitRate)) + '%' : '—'}</div><div class="hint">${(p?.cacheSavingsUsd ?? 0) > 0 ? `${t('已省')} ${fmtUsd(p.cacheSavingsUsd)}` : t('越高越省额度')}</div></div>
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
    <div class="card" id="usage-diagnostics-card">
      <div class="card-head-row">
        <div>
          <h2>${t('高耗会话体检与明细')}</h2>
          <div style="font-size:12px;color:var(--fg-muted);margin-top:2px;">${t('自动识别缓存击穿、超长高水位与 Extra High 思考档高耗会话，点击可下钻异常轮次')}</div>
        </div>
        <div class="seg-toggle">
          <button data-diag-mode="sessions" class="${diagView.mode === 'sessions' ? 'active' : ''}">${t('按会话')}</button>
          <button data-diag-mode="requests" class="${diagView.mode === 'requests' ? 'active' : ''}">${t('按请求')}</button>
        </div>
      </div>
      <div id="usage-diag-overview"></div>
      <div class="diag-toolbar">
        <div class="diag-filter-chips" id="usage-diag-tags"></div>
        <div class="diag-controls">
          <input type="text" id="usage-diag-query" placeholder="${escapeHtml(diagView.mode === 'sessions' ? t('按会话 ID / 模型搜索…') : t('按模型名搜索…'))}" value="${escapeHtml(diagView.query)}" style="width:210px" />
          ${diagView.mode === 'sessions' ? `
          <select id="usage-diag-sort" aria-label="${t('排序方式')}">
            <option value="cost" ${diagView.sortBy === 'cost' ? 'selected' : ''}>${t('按成本排序')}</option>
            <option value="uncached_input" ${diagView.sortBy === 'uncached_input' ? 'selected' : ''}>${t('按未缓存输入排序')}</option>
            <option value="share" ${diagView.sortBy === 'share' ? 'selected' : ''}>${t('按周期占比排序')}</option>
            <option value="cache_bust" ${diagView.sortBy === 'cache_bust' ? 'selected' : ''}>${t('按缓存击穿损失排序')}</option>
            <option value="peak_context" ${diagView.sortBy === 'peak_context' ? 'selected' : ''}>${t('按峰值上下文排序')}</option>
            <option value="recent" ${diagView.sortBy === 'recent' ? 'selected' : ''}>${t('按最近活动')}</option>
          </select>` : ''}
          <button class="btn small" id="usage-diag-search">${t('搜索')}</button>
          <button class="btn small" id="usage-diag-reload">${t('重新加载')}</button>
        </div>
      </div>
      <div id="usage-diag-body" style="margin-top:10px;"></div>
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

  function closeDrillModal() {
    el('diag-drill-mask')?.remove();
  }

  function openSessionDrillModal(session, idx) {
    closeDrillModal();
    const mask = document.createElement('div');
    mask.id = 'diag-drill-mask';
    mask.className = 'modal-mask';
    const titleName = formatSessionDisplayName(session, idx);
    const advice = buildSessionAdvice(session);
    const anomalies = Array.isArray(session.anomaly_turns) ? session.anomaly_turns : [];
    const compLastText = session.last_compaction_at ? fmtTime(session.last_compaction_at) : '—';
    const acctText = session.account_email ? maskEmail(session.account_email) : '—';
    mask.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>${t('会话高耗诊断下钻')} · <span class="mono">${escapeHtml(titleName)}</span></h2>
          <div class="modal-tools">
            <button class="btn small" id="diag-drill-close">${t('关闭')}</button>
          </div>
        </div>
        <div class="modal-body" id="diag-drill-body">
          <div class="diag-drill-meta">
            <div><span class="label">${t('高耗标签')}</span><span>${session.culprit_tags?.length ? session.culprit_tags.map(culpritBadgeHtml).join(' ') : `<span class="badge">${t('正常')}</span>`}</span></div>
            <div><span class="label">${t('估算费用 / 占比')}</span><span>${fmtUsd(session.estimated_usd)} (${escapeHtml(String(session.cost_share_pct ?? 0))}%)</span></div>
            <div><span class="label">${t('未缓存输入')}</span><span>${fmtTokens(session.uncached_input_tokens)}</span></div>
            <div><span class="label">${t('缓存命中率')}</span><span>${escapeHtml(String(session.cache_hit_rate_pct ?? 0))}%</span></div>
            <div><span class="label">${t('峰值上下文')}</span><span>${fmtTokens(session.peak_context_tokens)}${session.peak_context_ratio ? ` (${Math.round(session.peak_context_ratio * 100)}%)` : ''}</span></div>
            <div><span class="label">${t('压缩次数 / 最近')}</span><span>${escapeHtml(String(session.compaction_count ?? 0))} · ${escapeHtml(compLastText)}</span></div>
            <div><span class="label">${t('缓存击穿损失')}</span><span>${session.cache_bust_loss_usd > 0 ? fmtUsd(session.cache_bust_loss_usd) : '$0.00'}</span></div>
            <div><span class="label">${t('思考档分布')}</span><span>${formatEffortSummary(session.effort_distribution)}</span></div>
            <div><span class="label">${t('账号')}</span><span>${escapeHtml(acctText)}</span></div>
          </div>
          ${advice ? `<div class="diag-advice-banner">${escapeHtml(advice)}</div>` : ''}
          <h3 style="margin:12px 0 8px;font-size:13px;">${t('异常轮次明细')} (${escapeHtml(String(anomalies.length))})</h3>
          ${anomalies.length === 0
            ? `<div class="empty">${t('该会话未检出异常轮次')}</div>`
            : `<table><thead><tr>
                <th>${t('类型')}</th>
                <th>${t('轮次')}</th>
                <th>${t('时间')}</th>
                <th>${t('模型')}</th>
                <th>${t('未缓存输入')}</th>
                <th>${t('上下文水位')}</th>
                <th>${t('缓存命中')}</th>
                <th>${t('间隔')}</th>
                <th>${t('估算损失 / 费用')}</th>
              </tr></thead><tbody>
                ${anomalies.map((a) => `<tr>
                  <td>${anomalyKindBadgeHtml(a.kind)}</td>
                  <td class="mono">#${escapeHtml(String(a.turn_index))}</td>
                  <td>${escapeHtml(fmtTime(a.timestamp_seconds))}</td>
                  <td class="mono">${escapeHtml(a.model)}${a.thinking_effort ? ' ' + thinkingEffortBadge(a.thinking_effort) : ''}</td>
                  <td>${a.uncached_input_tokens > 0 ? fmtTokens(a.uncached_input_tokens) : '—'}</td>
                  <td>${fmtTokens(a.prompt_tokens)}</td>
                  <td>${a.kind === 'compaction' ? escapeHtml(a.detail || '—') : `${escapeHtml(String(a.cache_hit_rate_pct ?? 0))}%`}</td>
                  <td>${escapeHtml(formatGapSeconds(a.gap_seconds))}</td>
                  <td>${a.estimated_loss_usd > 0 ? `<span class="text-danger">-${fmtUsd(a.estimated_loss_usd)}</span>` : (a.estimated_usd !== null && a.estimated_usd !== undefined ? fmtUsd(a.estimated_usd) : '—')}</td>
                </tr>`).join('')}
              </tbody></table>`}
        </div>
      </div>`;
    document.body.appendChild(mask);
    mask.addEventListener('click', (e) => { if (e.target === mask) closeDrillModal(); });
    el('diag-drill-close').onclick = () => closeDrillModal();
  }

  function renderDiagnosticsOverviewAndTags() {
    const ovBox = el('usage-diag-overview');
    const tagsBox = el('usage-diag-tags');
    const ov = diagView.report?.overview;
    if (ovBox) {
      if (diagView.mode === 'sessions' && ov) {
        ovBox.innerHTML = `
          <div class="diag-kpi-strip">
            <div class="diag-kpi"><span class="label">${t('会话总数')}</span><span class="val">${escapeHtml(String(ov.total_sessions))}</span></div>
            <div class="diag-kpi ${ov.culprit_sessions > 0 ? 'is-warn' : ''}"><span class="label">${t('高耗异常会话')}</span><span class="val">${escapeHtml(String(ov.culprit_sessions))}</span></div>
            <div class="diag-kpi ${ov.total_cache_bust_loss_usd > 0 ? 'is-danger' : ''}"><span class="label">${t('击穿估算损失')}</span><span class="val">${fmtUsd(ov.total_cache_bust_loss_usd)}</span></div>
            <div class="diag-kpi"><span class="label">${t('累计压缩次数')}</span><span class="val">${escapeHtml(String(ov.total_compactions))}</span></div>
            <div class="diag-kpi"><span class="label">${t('正常过期(已排除)')}</span><span class="val">${escapeHtml(String(ov.total_normal_expiries))}</span></div>
          </div>`;
      } else {
        ovBox.innerHTML = '';
      }
    }
    if (tagsBox) {
      if (diagView.mode !== 'sessions') {
        tagsBox.innerHTML = '';
        return;
      }
      const counts = {
        all: ov?.total_sessions ?? 0,
        any_culprit: ov?.culprit_sessions ?? 0,
        cache_bust: ov?.cache_bust_sessions ?? 0,
        high_watermark: ov?.high_watermark_sessions ?? 0,
        extra_high_effort: ov?.extra_high_effort_sessions ?? 0,
      };
      const items = [
        ['all', t('全部')],
        ['any_culprit', t('全部高耗元凶')],
        ['cache_bust', t('缓存击穿')],
        ['high_watermark', t('超长高水位')],
        ['extra_high_effort', t('Extra High 高耗')],
      ];
      tagsBox.innerHTML = items.map(([key, label]) =>
        `<button type="button" class="diag-chip ${diagView.tagFilter === key ? 'active' : ''}" data-diag-tag="${key}">${escapeHtml(label)} <span class="chip-count">${escapeHtml(String(counts[key]))}</span></button>`
      ).join('');
      for (const btn of tagsBox.querySelectorAll('[data-diag-tag]')) {
        btn.onclick = async () => {
          diagView.tagFilter = btn.dataset.diagTag;
          await loadSessionsDiagnostics(true);
        };
      }
    }
  }

  function renderDiagnosticsBody() {
    renderDiagnosticsOverviewAndTags();
    const body = el('usage-diag-body');
    if (!body) return;

    if (diagView.mode === 'requests') {
      if (diagView.reqError) {
        body.innerHTML = `<div class="error-box">${escapeHtml(diagView.reqError)}</div>`;
        return;
      }
      if (diagView.reqLoading) {
        body.innerHTML = `<div class="loading">…</div>`;
        return;
      }
      if (!diagView.reqRows.length) {
        body.innerHTML = `<div class="empty">${t('暂无匹配的请求记录')}</div>`;
        return;
      }
      const curPage = diagView.reqTotal ? Math.floor(diagView.reqOffset / diagView.reqLimit) + 1 : 0;
      const totalPages = Math.max(1, Math.ceil(diagView.reqTotal / diagView.reqLimit));
      body.innerHTML = `
        <table><thead><tr>
          <th>${t('时间')}</th>
          <th>${t('模型')}</th>
          <th>${t('输入')}</th>
          <th>${t('缓存读取')}</th>
          <th>${t('输出')}</th>
          <th>${t('输出速度')}</th>
          <th>${t('总计')}</th>
          <th>${t('费用')}</th>
        </tr></thead><tbody>
          ${diagView.reqRows.map((r) => `<tr>
            <td>${escapeHtml(fmtTime(r.timestamp_seconds))}</td>
            <td class="mono">${escapeHtml(r.model)}${r.thinking_effort ? ' ' + thinkingEffortBadge(r.thinking_effort) : ''}</td>
            <td>${fmtTokens(r.input_tokens)}</td>
            <td>${fmtTokens(r.cached_tokens)}</td>
            <td>${fmtTokens(r.output_tokens)}</td>
            <td>${fmtTps(r.output_tps ?? r.tok_per_sec)}</td>
            <td>${fmtTokens(r.total_tokens)}</td>
            <td>${r.priced === false ? `<span class="badge free">${langIsEn() ? 'Unpriced' : '未计价'}</span>` : fmtUsd(r.estimated_usd)}</td>
          </tr>`).join('')}
        </tbody></table>
        <div class="diag-pager">
          <button class="btn small" id="usage-req-prev" ${diagView.reqOffset <= 0 ? 'disabled' : ''}>${t('上一页')}</button>
          <span style="font-size:12px;color:var(--fg-muted)">${t('第')} ${escapeHtml(String(curPage))} / ${escapeHtml(String(totalPages))} · ${escapeHtml(String(diagView.reqTotal))} ${t('请求')}</span>
          <button class="btn small" id="usage-req-next" ${diagView.reqOffset + diagView.reqLimit >= diagView.reqTotal ? 'disabled' : ''}>${t('下一页')}</button>
        </div>`;
      const prevBtn = el('usage-req-prev');
      const nextBtn = el('usage-req-next');
      if (prevBtn) prevBtn.onclick = async () => {
        if (diagView.reqOffset > 0) {
          diagView.reqOffset = Math.max(0, diagView.reqOffset - diagView.reqLimit);
          await loadInlineRequests();
        }
      };
      if (nextBtn) nextBtn.onclick = async () => {
        if (diagView.reqOffset + diagView.reqLimit < diagView.reqTotal) {
          diagView.reqOffset += diagView.reqLimit;
          await loadInlineRequests();
        }
      };
      return;
    }

    // 按会话视图
    if (diagView.error) {
      body.innerHTML = `<div class="error-box">${escapeHtml(diagView.error)}</div>`;
      return;
    }
    if (diagView.loading) {
      body.innerHTML = `<div class="loading">…</div>`;
      return;
    }
    const sessions = diagView.report?.sessions ?? [];
    if (!sessions.length) {
      body.innerHTML = `<div class="empty">${t('当前筛选下暂无会话记录')}</div>`;
      return;
    }
    body.innerHTML = `
      <table><thead><tr>
        <th>${t('会话')}</th>
        <th>${t('高耗元凶标签')}</th>
        <th>${t('主模型 / 思考档')}</th>
        <th>${t('轮次 / 压缩')}</th>
        <th>${t('峰值上下文')}</th>
        <th>${t('未缓存输入 / 命中率')}</th>
        <th>${t('费用 / 周期占比')}</th>
        <th></th>
      </tr></thead><tbody>
        ${sessions.map((s, idx) => {
          const sharePct = Math.max(0, Math.min(100, Number(s.cost_share_pct ?? 0)));
          const tagsHtml = s.culprit_tags?.length
            ? s.culprit_tags.map(culpritBadgeHtml).join(' ')
            : `<span class="badge">${t('正常')}</span>`;
          const bustHint = s.cache_bust_count > 0
            ? `<div class="sub-hint text-danger">${escapeHtml(String(s.cache_bust_count))} ${t('轮击穿')}${s.cache_bust_loss_usd > 0 ? ` · -${fmtUsd(s.cache_bust_loss_usd)}` : ''}</div>`
            : '';
          const compText = s.compaction_count > 0
            ? `<span class="badge culprit-compaction">${escapeHtml(String(s.compaction_count))} ${t('次压缩')}</span>`
            : `<span style="color:var(--fg-faint)">0</span>`;
          return `<tr class="diag-session-row" data-session-idx="${idx}">
            <td>
              <div class="mono">${escapeHtml(formatSessionDisplayName(s, idx))}</div>
              <div class="sub-hint">${escapeHtml(fmtTime(s.last_timestamp))}</div>
            </td>
            <td>${tagsHtml}${bustHint}</td>
            <td>
              <div class="mono">${escapeHtml(s.primary_model)}</div>
              <div class="sub-hint">${formatEffortSummary(s.effort_distribution)}</div>
            </td>
            <td>${escapeHtml(String(s.turn_count))} ${t('轮')} · ${compText}</td>
            <td>
              <div>${fmtTokens(s.peak_context_tokens)}</div>
              ${s.peak_context_ratio ? `<div class="sub-hint">${Math.round(s.peak_context_ratio * 100)}%</div>` : ''}
            </td>
            <td>
              <div>${fmtTokens(s.uncached_input_tokens)}</div>
              <div class="sub-hint">${t('缓存命中')} ${escapeHtml(String(s.cache_hit_rate_pct ?? 0))}%</div>
            </td>
            <td>
              <div>${fmtUsd(s.estimated_usd)}</div>
              <div class="share-cell"><div class="bar tiny"><div style="width:${Math.max(2, Math.round(sharePct))}%"></div></div><span>${escapeHtml(String(s.cost_share_pct ?? 0))}%</span></div>
            </td>
            <td><button class="btn small" data-drill-idx="${idx}">${t('下钻明细')}</button></td>
          </tr>`;
        }).join('')}
      </tbody></table>`;

    for (const btn of body.querySelectorAll('[data-drill-idx]')) {
      btn.onclick = (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.drillIdx);
        const target = sessions[idx];
        if (target) openSessionDrillModal(target, idx);
      };
    }
    for (const tr of body.querySelectorAll('[data-session-idx]')) {
      tr.onclick = () => {
        const idx = Number(tr.dataset.sessionIdx);
        const target = sessions[idx];
        if (target) openSessionDrillModal(target, idx);
      };
    }
  }

  async function loadSessionsDiagnostics(forceFetch = false) {
    const reqParams = usageRequestParams();
    const key = JSON.stringify({
      ...reqParams,
      tagFilter: diagView.tagFilter,
      sortBy: diagView.sortBy,
      query: diagView.query,
    });
    if (!forceFetch && diagView.report && diagView.cacheKey === key) {
      renderDiagnosticsBody();
      return;
    }
    diagView.loading = true;
    diagView.error = '';
    renderDiagnosticsBody();
    try {
      const res = await invoke('usage_session_diagnostics', {
        ...reqParams,
        tagFilter: diagView.tagFilter,
        sortBy: diagView.sortBy,
        query: diagView.query,
        limit: 200,
      });
      diagView.report = res.diagnostics ?? res;
      diagView.cacheKey = key;
    } catch (error) {
      diagView.error = error.message;
      diagView.report = null;
    }
    diagView.loading = false;
    renderDiagnosticsBody();
  }

  async function loadInlineRequests() {
    diagView.reqLoading = true;
    diagView.reqError = '';
    renderDiagnosticsBody();
    try {
      const res = await invoke('usage_events', {
        ...usageRequestParams(),
        query: diagView.query,
        offset: diagView.reqOffset,
        limit: diagView.reqLimit,
      });
      const ev = res.events ?? res;
      diagView.reqRows = ev.rows ?? [];
      diagView.reqTotal = ev.total ?? 0;
    } catch (error) {
      diagView.reqRows = [];
      diagView.reqTotal = 0;
      diagView.reqError = error.message;
    }
    diagView.reqLoading = false;
    renderDiagnosticsBody();
  }

  async function refreshCurrentDiagView(forceFetch = false) {
    if (diagView.mode === 'sessions') {
      await loadSessionsDiagnostics(forceFetch);
    } else {
      await loadInlineRequests();
    }
  }

  // 事件绑定
  el('usage-equiv').onclick = () => openEquivalenceModal(activeAcct?.id);
  for (const btn of root.querySelectorAll('[data-period]')) {
    btn.onclick = async () => {
      state.usagePeriod = btn.dataset.period;
      state.usagePeriodPopover = false;
      diagView.reqOffset = 0;
      diagView.cacheKey = '';
      await refreshUsage();
      await renderUsagePage({
        state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
        extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
        costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
      });
    };
  }
  el('usage-custom-btn').onclick = async () => {
    state.usagePeriodPopover = !state.usagePeriodPopover;
    await renderUsagePage({
      state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
      extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
      costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
    });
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
        diagView.reqOffset = 0;
        diagView.cacheKey = '';
        await refreshUsage();
        await renderUsagePage({
          state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
          extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
          costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
        });
      };
    }
    for (const btn of root.querySelectorAll('[data-preset]')) {
      btn.onclick = async () => {
        state.usagePeriod = 'custom';
        state.usageCustom = presetDateRange(btn.dataset.preset);
        state.usagePeriodPopover = false;
        diagView.reqOffset = 0;
        diagView.cacheKey = '';
        await refreshUsage();
        await renderUsagePage({
          state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
          extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
          costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
        });
      };
    }
    el('custom-apply').onclick = async () => {
      const s = el('custom-start').value;
      const e = el('custom-end').value;
      state.usagePeriod = 'custom';
      state.usageCustom = { startDate: s, endDate: e, label: `${s} ~ ${e}` };
      state.usagePeriodPopover = false;
      diagView.reqOffset = 0;
      diagView.cacheKey = '';
      await refreshUsage();
      await renderUsagePage({
        state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
        extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
        costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
      });
    };
  }
  for (const btn of root.querySelectorAll('[data-bmode]')) {
    btn.onclick = async () => {
      state.usageBreakdownMode = btn.dataset.bmode;
      await renderUsagePage({
        state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
        extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
        costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
      });
    };
  }
  for (const btn of root.querySelectorAll('[data-diag-mode]')) {
    btn.onclick = async () => {
      const next = btn.dataset.diagMode;
      if (next === diagView.mode) return;
      diagView.mode = next;
      diagView.reqOffset = 0;
      await renderUsagePage({
        state, el, langIsEn, usageRequestParams, normalizeUsagePeriodView,
        extractSummaryMetrics, projectMonthlyCost, trendBars, tokenBreakdownRows,
        costDonut, modelUsageTable, refreshUsage, openEquivalenceModal, openDetailModal, exportUsageJson,
      });
    };
  }
  const sortEl = el('usage-diag-sort');
  if (sortEl) {
    sortEl.onchange = async () => {
      diagView.sortBy = sortEl.value;
      await loadSessionsDiagnostics(true);
    };
  }
  el('usage-diag-search').onclick = async () => {
    diagView.query = el('usage-diag-query').value.trim();
    diagView.reqOffset = 0;
    await refreshCurrentDiagView(true);
  };
  el('usage-diag-query').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('usage-diag-search').click();
  });
  el('usage-diag-reload').onclick = async () => {
    diagView.cacheKey = '';
    await refreshCurrentDiagView(true);
  };
  el('usage-detail').onclick = () => openDetailModal();
  el('usage-export-summary').onclick = () => exportUsageJson('summary');
  el('usage-export-events').onclick = () => exportUsageJson('events');
  el('usage-export-csv').onclick = () => exportUsageJson('events_csv');

  await refreshCurrentDiagView(false);
}
