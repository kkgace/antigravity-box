// AntigravityBox — P1-3 本地零 LLM 工作日报/周报子标签页与异常会话只读抢救弹窗。
// 零第三方依赖；复用全局 CSS 变量与双语 t() 风格（内置中英文回退，不修改全局 assets/i18n/*）。
import {
  invoke,
  fmtTokens,
  fmtUsd,
  fmtBytes,
  escapeHtml,
  isPrivacyMasked,
} from '../common.js';
import { t, getLanguage } from '../i18n.js';

const WORK_SUMMARY_STYLE_ID = 'agbox-work-summary-styles';

function isEnLocale(overrideLang) {
  if (overrideLang === 'en') return true;
  if (overrideLang === 'zh-Hans') return false;
  return getLanguage() === 'en';
}

/** 双语文案回退：优先查全局 t()，英文下未收录时平滑回退到内联英文默认文案。 */
export function wst(zhKey, enFallback, vars, overrideLang) {
  const en = isEnLocale(overrideLang);
  let template;
  if (!en) {
    template = zhKey;
  } else {
    const fromGlobal = getLanguage() === 'en' ? t(zhKey) : zhKey;
    template = fromGlobal !== zhKey ? fromGlobal : (enFallback || zhKey);
  }
  let out = template;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{${k}}`).join(String(v));
    }
  }
  return out;
}

function formatClockHm(tsSec) {
  if (!tsSec || !Number.isFinite(tsSec) || tsSec <= 0) return '—';
  const d = new Date(tsSec * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function shiftDateKey(dateKey, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!m) return dateKey;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays, 12, 0, 0, 0);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

function healthStatusBadgeHtml(status, lang) {
  if (status === 'corrupted') {
    return `<span class="badge bad">${escapeHtml(wst('已损坏', 'Corrupted', null, lang))}</span>`;
  }
  if (status === 'warning') {
    return `<span class="badge warn">${escapeHtml(wst('存在异常帧', 'Warning', null, lang))}</span>`;
  }
  return `<span class="badge teal">${escapeHtml(wst('健康', 'Healthy', null, lang))}</span>`;
}

function ensureWorkSummaryStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(WORK_SUMMARY_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = WORK_SUMMARY_STYLE_ID;
  style.textContent = `
.agws-root { display: flex; flex-direction: column; gap: 14px; color: var(--fg); }
.agws-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 12px 14px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg-card);
}
.agws-toolbar-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.agws-seg { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--bg-card-2); }
.agws-seg button {
  border: none; background: transparent; color: var(--fg-muted); padding: 6px 12px;
  font: inherit; font-size: 12.5px; cursor: pointer;
}
.agws-seg button.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.agws-field { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--fg-muted); }
.agws-input, .agws-select {
  border: 1px solid var(--border); border-radius: 7px; padding: 5px 8px;
  background: var(--bg-card-2); color: var(--fg); font: inherit; font-size: 12.5px;
}
.agws-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--fg); cursor: pointer; }
.agws-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 10px; }
.agws-kpi {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px;
  display: flex; flex-direction: column; gap: 3px;
}
.agws-kpi .k-label { font-size: 11.5px; color: var(--fg-muted); }
.agws-kpi .k-val { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; }
.agws-kpi .k-sub { font-size: 11px; color: var(--fg-muted); }
.agws-grid { display: grid; grid-template-columns: 1.25fr 1fr; gap: 14px; }
@media (max-width: 960px) { .agws-grid { grid-template-columns: 1fr; } }
.agws-card {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px;
  padding: 14px 16px; display: flex; flex-direction: column; gap: 10px;
}
.agws-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.agws-card-head h3 { margin: 0; font-size: 14.5px; font-weight: 600; }
.agws-proj-list { display: flex; flex-direction: column; gap: 10px; }
.agws-proj-item {
  border: 1px solid var(--border); border-radius: 8px; background: var(--bg-card-2);
  padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;
}
.agws-proj-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.agws-proj-name { font-weight: 600; font-size: 13.5px; }
.agws-proj-meta { font-size: 12px; color: var(--fg-muted); font-variant-numeric: tabular-nums; }
.agws-sess-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; }
.agws-sess-row {
  display: flex; flex-direction: column; gap: 2px; padding: 6px 8px;
  border-radius: 6px; background: var(--bg-card); border: 1px solid var(--border); font-size: 12px;
}
.agws-sess-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.agws-sess-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agws-sess-goal { color: var(--fg-muted); font-size: 11.5px; word-break: break-word; }
.agws-day-block { display: flex; flex-direction: column; gap: 6px; }
.agws-day-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 12.5px; font-weight: 600; padding-bottom: 4px; border-bottom: 1px dashed var(--border);
}
.agws-note-box, .agws-md-box {
  width: 100%; min-height: 120px; resize: vertical; padding: 9px 11px;
  border-radius: 8px; border: 1px solid var(--border); background: var(--bg-card-2); color: var(--fg);
  font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: 12px; line-height: 1.5;
}
.agws-md-box { min-height: 220px; }
.agws-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.agws-toast { font-size: 12px; color: var(--good); }
.agws-toast.err { color: var(--bad); }
.agws-empty {
  padding: 18px; text-align: center; color: var(--fg-muted); font-size: 12.5px;
  border-radius: 8px; border: 1px dashed var(--border); background: var(--bg-card-2);
}

/* Session Rescue Modal */
.agsr-modal-mask {
  position: fixed; inset: 0; background: rgba(12, 16, 24, 0.5); z-index: 1300;
  display: flex; align-items: center; justify-content: center; padding: 18px;
}
.agsr-modal {
  width: min(820px, 95vw); max-height: 90vh; background: var(--bg-card); color: var(--fg);
  border: 1px solid var(--border); border-radius: 12px; box-shadow: var(--shadow);
  display: flex; flex-direction: column; overflow: hidden;
}
.agsr-modal-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 14px 18px; border-bottom: 1px solid var(--border); background: var(--bg-card-2);
}
.agsr-modal-head h2 { margin: 0; font-size: 16px; }
.agsr-modal-sub { font-size: 12px; color: var(--fg-muted); margin-top: 2px; }
.agsr-modal-body { flex: 1; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
.agsr-readonly-banner {
  padding: 9px 12px; border-radius: 8px; font-size: 12.5px;
  border: 1px solid var(--good); background: var(--good-soft); color: var(--fg);
}
.agsr-tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); }
.agsr-tab {
  border: none; background: transparent; padding: 8px 12px; cursor: pointer;
  color: var(--fg-muted); font-size: 13px; border-bottom: 2px solid transparent;
}
.agsr-tab.active { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.agsr-health-list { display: flex; flex-direction: column; gap: 8px; }
.agsr-health-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-card-2);
}
.agsr-health-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.agsr-health-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; font-weight: 600; }
.agsr-health-issues { font-size: 11.5px; color: var(--fg-muted); }
`;
  document.head.appendChild(style);
}

/** 纯函数：渲染按项目分组与时间线明细 HTML（全量 escapeHtml 防 XSS，便于单测）。 */
export function renderWorkSummaryTimelineHtml(report, lang) {
  if (!report) {
    return `<div class="agws-empty">${escapeHtml(wst('暂无工作汇总数据', 'No work summary loaded yet', null, lang))}</div>`;
  }
  const projects = Array.isArray(report.projects) ? report.projects : [];
  const timeline = Array.isArray(report.timeline) ? report.timeline : [];

  const projHtml = projects.length === 0
    ? `<div class="agws-empty">${escapeHtml(wst('该逻辑周期内暂无本地用量记录', 'No local usage recorded in this period', null, lang))}</div>`
    : `<div class="agws-proj-list">${projects.map((p) => {
        const hostText = p.environmentKind === 'local' && p.hostLabel === 'local'
          ? wst('本机', 'Local', null, lang)
          : p.hostLabel;
        const sessionsHtml = (p.sessions || []).map((s) => `
          <li class="agws-sess-row">
            <div class="agws-sess-top">
              <span class="agws-sess-title">${escapeHtml(s.title || s.convId)}</span>
              <span class="agws-proj-meta">${escapeHtml(`${formatClockHm(s.firstTs)}–${formatClockHm(s.lastTs)} · ${s.turnCount}${wst('轮', 't', null, lang)} · ${fmtTokens(s.totalTokens)}`)}</span>
            </div>
            ${s.firstGoal && s.firstGoal !== s.title ? `<div class="agws-sess-goal">${escapeHtml(s.firstGoal)}</div>` : ''}
          </li>`).join('');
        return `
          <div class="agws-proj-item" data-project-id="${escapeHtml(p.projectId)}">
            <div class="agws-proj-head">
              <span class="agws-proj-name">${escapeHtml(p.projectName)} <span class="badge free">${escapeHtml(hostText)}</span></span>
              <span class="agws-proj-meta">${escapeHtml(`${p.sessionCount} ${wst('会话', 'sessions', null, lang)} · ${p.turnCount} ${wst('轮', 'turns', null, lang)} · ${fmtTokens(p.totalTokens)} · ${fmtUsd(p.estimatedUsd)}`)}</span>
            </div>
            <ul class="agws-sess-list">${sessionsHtml}</ul>
          </div>`;
      }).join('')}</div>`;

  const nonEmptyDays = timeline.filter((d) => (d.entries && d.entries.length > 0) || d.note);
  const daysHtml = nonEmptyDays.length === 0
    ? `<div class="agws-empty">${escapeHtml(wst('暂无时间线条目', 'No timeline entries', null, lang))}</div>`
    : nonEmptyDays.map((d) => `
        <div class="agws-day-block" data-logical-date="${escapeHtml(d.logicalDate)}">
          <div class="agws-day-head">
            <span>${escapeHtml(d.logicalDate)}</span>
            <span class="agws-proj-meta">${escapeHtml(`${d.sessionCount} ${wst('会话', 'sessions', null, lang)} · ${d.turnCount} ${wst('轮', 'turns', null, lang)} · ${fmtUsd(d.estimatedUsd)}`)}</span>
          </div>
          ${d.note ? `<div class="agws-sess-goal">${escapeHtml(wst('备注：', 'Note: ', null, lang))}${escapeHtml(d.note)}</div>` : ''}
          <ul class="agws-sess-list">
            ${(d.entries || []).map((e) => `
              <li class="agws-sess-row">
                <div class="agws-sess-top">
                  <span class="agws-sess-title">[${escapeHtml(e.projectName)}] ${escapeHtml(e.title || e.convId)}</span>
                  <span class="agws-proj-meta">${escapeHtml(`${formatClockHm(e.firstTs)} · ${e.turnCount}${wst('轮', 't', null, lang)}`)}</span>
                </div>
              </li>`).join('')}
          </ul>
        </div>`).join('');

  return `
    <div class="agws-grid">
      <div class="agws-card">
        <div class="agws-card-head">
          <h3>${escapeHtml(wst('按项目 / 工作区汇总', 'By Project / Workspace', null, lang))}</h3>
          <span class="badge free">${escapeHtml(`${projects.length} ${wst('个项目', 'projects', null, lang)}`)}</span>
        </div>
        ${projHtml}
      </div>
      <div class="agws-card">
        <div class="agws-card-head">
          <h3>${escapeHtml(wst('逻辑时间线明细', 'Logical Timeline', null, lang))}</h3>
          <span class="badge free">${escapeHtml(`${report.rangeStartDate}${report.rangeEndDate !== report.rangeStartDate ? ` ~ ${report.rangeEndDate}` : ''}`)}</span>
        </div>
        ${daysHtml}
      </div>
    </div>`;
}

/** 纯函数：渲染 Zero-PII Markdown 预览区 HTML。 */
export function renderWorkSummaryMarkdownPreviewHtml(markdown, report, lang) {
  const masked = report?.privacyMasked === true;
  return `
    <div class="agws-card">
      <div class="agws-card-head">
        <h3>${escapeHtml(wst('Zero-PII Markdown 预览与导出', 'Zero-PII Markdown Preview & Export', null, lang))}</h3>
        <span class="badge ${masked ? 'pro' : 'teal'}">${escapeHtml(masked ? wst('项目名已掩码 + 密钥已脱敏', 'Projects Masked + Secrets Redacted', null, lang) : wst('密钥/邮箱/路径已脱敏', 'Secrets/Emails/Paths Redacted', null, lang))}</span>
      </div>
      <textarea id="agws-markdown-preview" class="agws-md-box" readonly spellcheck="false">${escapeHtml(markdown || '')}</textarea>
      <div class="agws-actions">
        <button class="btn small primary" id="agws-copy-md">${escapeHtml(wst('一键复制 Markdown', 'Copy Markdown', null, lang))}</button>
        <button class="btn small" id="agws-export-md">${escapeHtml(wst('导出 Markdown 文件', 'Export Markdown File', null, lang))}</button>
        <span id="agws-toast" class="agws-toast"></span>
      </div>
    </div>`;
}

/** 纯函数：渲染异常会话只读抢救弹窗正文 HTML。 */
export function renderSessionRescueModalBodyHtml({ mode, healthReport, rescue, activeTab = 'markdown', loading = false, error = '' }, lang) {
  if (loading) {
    return `<div class="agws-empty">${escapeHtml(wst('正在以纯只读模式扫描与抢救会话…', 'Scanning & rescuing conversation (read-only)…', null, lang))}</div>`;
  }
  if (error) {
    return `<div class="error-box">${escapeHtml(error)}</div>`;
  }
  const banner = `<div class="agsr-readonly-banner">${escapeHtml(wst('纯只读安全保障：全程以 readOnly 模式打开或仅扫描原始字节流，原会话 .db 文件零字节写入。', 'Read-only guarantee: opened with readOnly mode or raw byte stream only — original .db files are never modified.', null, lang))}</div>`;

  if (mode === 'scan') {
    const items = Array.isArray(healthReport?.items) ? healthReport.items : [];
    const summary = healthReport
      ? `${wst('总计', 'Total', null, lang)} ${healthReport.totalCount} · ${wst('损坏', 'Corrupted', null, lang)} ${healthReport.corruptedCount} · ${wst('异常帧警告', 'Warning', null, lang)} ${healthReport.warningCount} · ${wst('健康', 'Healthy', null, lang)} ${healthReport.healthyCount}`
      : '';
    const rows = items.length === 0
      ? `<div class="agws-empty">${escapeHtml(wst('未发现会话数据库文件', 'No conversation databases found', null, lang))}</div>`
      : `<div class="agsr-health-list">${items.map((it) => {
          const issuesText = (it.issues || [])
            .map((iss) => (isEnLocale(lang) ? iss.messageEn : iss.messageZh))
            .join('；');
          return `
            <div class="agsr-health-row" data-conv-id="${escapeHtml(it.convId)}">
              <div class="agsr-health-info">
                <div class="agsr-health-title">
                  ${healthStatusBadgeHtml(it.status, lang)}
                  <span class="mono">${escapeHtml(it.dbFile)}</span>
                  <span class="agws-proj-meta">${escapeHtml(`${fmtBytes(it.sizeBytes)} · ${it.stepCount} steps${it.corruptedFrameCount > 0 ? ` · ${it.corruptedFrameCount} bad frames` : ''}`)}</span>
                </div>
                ${issuesText ? `<div class="agsr-health-issues">${escapeHtml(issuesText)}</div>` : ''}
              </div>
              <button class="btn small ${it.status !== 'healthy' ? 'primary' : ''}" data-rescue-file="${escapeHtml(it.dbFile)}">${escapeHtml(wst('只读抢救', 'Rescue Read-Only', null, lang))}</button>
            </div>`;
        }).join('')}</div>`;
    return `${banner}<div class="agws-proj-meta">${escapeHtml(summary)}</div>${rows}`;
  }

  if (!rescue) {
    return `${banner}<div class="agws-empty">${escapeHtml(wst('请选择一个会话执行只读抢救', 'Select a conversation to rescue read-only', null, lang))}</div>`;
  }

  const st = rescue.stats || {};
  const redCount = Number(rescue.redaction?.totalRedactions ?? 0);
  const contentText = activeTab === 'handoff' ? (rescue.handoff?.markdown || '') : (rescue.markdown || '');

  return `
    ${banner}
    <div class="agws-kpis">
      <div class="agws-kpi">
        <span class="k-label">${escapeHtml(wst('健康状态 / 模式', 'Health / Mode', null, lang))}</span>
        <span class="k-val">${healthStatusBadgeHtml(rescue.health?.status, lang)}</span>
        <span class="k-sub">${escapeHtml(rescue.mode || '—')}</span>
      </div>
      <div class="agws-kpi">
        <span class="k-label">${escapeHtml(wst('已抢救轮次', 'Salvaged Turns', null, lang))}</span>
        <span class="k-val">${Number(st.userPrompts ?? 0)} / ${Number(st.assistantReplies ?? 0)}</span>
        <span class="k-sub">${escapeHtml(wst('用户提问 / 助手回复', 'User / Assistant', null, lang))}</span>
      </div>
      <div class="agws-kpi">
        <span class="k-label">${escapeHtml(wst('工具 / 报错片段', 'Tools / Errors', null, lang))}</span>
        <span class="k-val">${Number(st.toolSummaries ?? 0)} / ${Number(st.errorSnippets ?? 0)}</span>
        <span class="k-sub">${escapeHtml(wst('跳过坏帧', 'Skipped bad frames', null, lang))}: ${Number(st.corruptedFramesSkipped ?? 0)}</span>
      </div>
      <div class="agws-kpi">
        <span class="k-label">${escapeHtml(wst('安全脱敏', 'Redactions', null, lang))}</span>
        <span class="k-val">${redCount}</span>
        <span class="k-sub">${escapeHtml(wst('密钥/邮箱/路径已脱敏', 'Secrets/emails/paths', null, lang))}</span>
      </div>
    </div>

    <div class="agsr-tabs">
      <button type="button" class="agsr-tab ${activeTab === 'markdown' ? 'active' : ''}" data-rescue-tab="markdown">${escapeHtml(wst('完整抢救 Markdown', 'Full Rescued Markdown', null, lang))}</button>
      <button type="button" class="agsr-tab ${activeTab === 'handoff' ? 'active' : ''}" data-rescue-tab="handoff">${escapeHtml(wst('Smart Handoff 交接摘要', 'Smart Handoff Summary', null, lang))}</button>
    </div>

    <textarea id="agsr-rescue-output" class="agws-md-box" readonly spellcheck="false">${escapeHtml(contentText)}</textarea>

    <div class="agws-actions">
      <span id="agsr-modal-toast" class="agws-toast"></span>
      <div style="flex:1"></div>
      <button type="button" class="btn small primary" id="agsr-copy-current">${escapeHtml(activeTab === 'handoff' ? wst('复制交接摘要（粘贴开新会话）', 'Copy Handoff for New Session', null, lang) : wst('复制完整抢救 Markdown', 'Copy Rescued Markdown', null, lang))}</button>
      <button type="button" class="btn small" id="agsr-save-md">${escapeHtml(wst('导出抢救 Markdown', 'Export Rescued Markdown', null, lang))}</button>
    </div>`;
}

/**
 * 独立的「工作日报 / 周报」子标签挂载函数，供 Wave 2 集成挂入 `insights.js` 子标签栏。
 *
 * @param {HTMLElement} container
 * @param {{ state?: Record<string, any>, invokeFn?: Function, onExport?: Function }} [ctx]
 * @returns {() => void} cleanup function
 */
export function mountWorkSummarySubtab(container, ctx = {}) {
  if (!container || typeof container !== 'object') {
    throw new TypeError('mountWorkSummarySubtab requires a valid container element');
  }
  ensureWorkSummaryStyles();
  const invokeFn = typeof ctx.invokeFn === 'function' ? ctx.invokeFn : invoke;
  const sharedState = ctx.state && typeof ctx.state === 'object' ? ctx.state : {};

  const localState = {
    period: sharedState.workSummaryPeriod === 'week' ? 'week' : 'day',
    date: typeof sharedState.workSummaryDate === 'string' ? sharedState.workSummaryDate : '',
    cutoffHour:
      typeof sharedState.workSummaryCutoffHour === 'number' && Number.isFinite(sharedState.workSummaryCutoffHour)
        ? Math.max(0, Math.min(6, Math.floor(sharedState.workSummaryCutoffHour)))
        : 4,
    privacyMasked:
      typeof sharedState.workSummaryPrivacyMasked === 'boolean'
        ? sharedState.workSummaryPrivacyMasked
        : Boolean(sharedState.privacyMask ?? isPrivacyMasked()),
    loading: false,
    savingNote: false,
    error: '',
    report: null,
    markdown: '',
    noteDraft: '',
    showMarkdown: true,
    destroyed: false,
    reqSeq: 0,
  };

  let toastTimer = null;

  function setToast(msg, isErr = false) {
    if (localState.destroyed) return;
    const node = container.querySelector('#agws-toast');
    if (!node) return;
    node.textContent = msg;
    node.className = isErr ? 'agws-toast err' : 'agws-toast';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (node.textContent === msg) node.textContent = '';
    }, 3600);
  }

  async function loadSummary() {
    if (localState.destroyed) return;
    const seq = ++localState.reqSeq;
    localState.loading = true;
    localState.error = '';
    render();
    try {
      const lang = getLanguage() === 'en' ? 'en' : 'zh-Hans';
      const res = await invokeFn('work_summary_report', {
        period: localState.period,
        ...(localState.date ? { date: localState.date } : {}),
        cutoffHour: localState.cutoffHour,
        privacyMasked: localState.privacyMasked,
        language: lang,
      });
      if (localState.destroyed || seq !== localState.reqSeq) return;
      localState.report = res?.report ?? null;
      localState.markdown = res?.markdown ?? '';
      if (localState.report?.anchorDate) {
        localState.date = localState.report.anchorDate;
        sharedState.workSummaryDate = localState.date;
      }
      localState.noteDraft = localState.report?.note?.text ?? '';
    } catch (err) {
      if (localState.destroyed || seq !== localState.reqSeq) return;
      localState.error = err?.message || String(err);
    } finally {
      if (!localState.destroyed && seq === localState.reqSeq) {
        localState.loading = false;
        render();
      }
    }
  }

  async function saveCurrentNote() {
    if (localState.destroyed || !localState.report) return;
    localState.savingNote = true;
    render();
    try {
      const noteInput = container.querySelector('#agws-note-input');
      if (noteInput) localState.noteDraft = noteInput.value;
      await invokeFn('work_summary_note_save', {
        key: localState.report.noteKey,
        period: localState.period,
        text: localState.noteDraft,
      });
      await loadSummary();
      setToast(wst('工作备注已本地原子保存', 'Work note saved locally'));
    } catch (err) {
      setToast(err?.message || wst('保存备注失败', 'Failed to save note'), true);
    } finally {
      if (!localState.destroyed) {
        localState.savingNote = false;
        render();
      }
    }
  }

  function bindEvents() {
    for (const btn of container.querySelectorAll('[data-ws-period]')) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.wsPeriod === 'week' ? 'week' : 'day';
        if (next === localState.period) return;
        localState.period = next;
        sharedState.workSummaryPeriod = next;
        void loadSummary();
      });
    }

    container.querySelector('#agws-prev-period')?.addEventListener('click', () => {
      const base = localState.date || localState.report?.anchorDate;
      if (!base) return;
      localState.date = shiftDateKey(base, localState.period === 'week' ? -7 : -1);
      sharedState.workSummaryDate = localState.date;
      void loadSummary();
    });

    container.querySelector('#agws-next-period')?.addEventListener('click', () => {
      const base = localState.date || localState.report?.anchorDate;
      if (!base) return;
      localState.date = shiftDateKey(base, localState.period === 'week' ? 7 : 1);
      sharedState.workSummaryDate = localState.date;
      void loadSummary();
    });

    container.querySelector('#agws-date-input')?.addEventListener('change', (ev) => {
      const val = ev.target?.value;
      if (val && /^\d{4}-\d{2}-\d{2}$/.test(val)) {
        localState.date = val;
        sharedState.workSummaryDate = val;
        void loadSummary();
      }
    });

    container.querySelector('#agws-cutoff-select')?.addEventListener('change', (ev) => {
      const n = Number(ev.target?.value);
      if (Number.isFinite(n) && n >= 0 && n <= 6) {
        localState.cutoffHour = Math.floor(n);
        sharedState.workSummaryCutoffHour = localState.cutoffHour;
        void loadSummary();
      }
    });

    container.querySelector('#agws-privacy-toggle')?.addEventListener('change', (ev) => {
      localState.privacyMasked = Boolean(ev.target?.checked);
      sharedState.workSummaryPrivacyMasked = localState.privacyMasked;
      void loadSummary();
    });

    container.querySelector('#agws-refresh')?.addEventListener('click', () => {
      void loadSummary();
    });

    container.querySelector('#agws-note-input')?.addEventListener('input', (ev) => {
      localState.noteDraft = ev.target?.value ?? '';
    });

    container.querySelector('#agws-save-note')?.addEventListener('click', () => {
      void saveCurrentNote();
    });

    container.querySelector('#agws-copy-md')?.addEventListener('click', async () => {
      try {
        const lang = getLanguage() === 'en' ? 'en' : 'zh-Hans';
        const res = await invokeFn('work_summary_export_markdown', {
          period: localState.period,
          ...(localState.date ? { date: localState.date } : {}),
          cutoffHour: localState.cutoffHour,
          privacyMasked: localState.privacyMasked,
          language: lang,
          mode: 'clipboard',
        });
        if (res?.copiedToClipboard) {
          setToast(wst('已复制 Zero-PII 工作汇总 Markdown 到剪贴板', 'Copied Zero-PII Markdown to clipboard'));
          ctx.onExport?.({ mode: 'clipboard', markdown: res.markdown });
          return;
        }
      } catch {
        // Fallback to browser clipboard if main host didn't wire writeClipboard
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && localState.markdown) {
        try {
          await navigator.clipboard.writeText(localState.markdown);
          setToast(wst('已复制 Zero-PII 工作汇总 Markdown 到剪贴板', 'Copied Zero-PII Markdown to clipboard'));
          ctx.onExport?.({ mode: 'clipboard', markdown: localState.markdown });
        } catch (err) {
          setToast(err?.message || wst('复制失败', 'Copy failed'), true);
        }
      }
    });

    container.querySelector('#agws-export-md')?.addEventListener('click', async () => {
      try {
        const lang = getLanguage() === 'en' ? 'en' : 'zh-Hans';
        const res = await invokeFn('work_summary_export_markdown', {
          period: localState.period,
          ...(localState.date ? { date: localState.date } : {}),
          cutoffHour: localState.cutoffHour,
          privacyMasked: localState.privacyMasked,
          language: lang,
          mode: 'save',
        });
        if (res?.saved) {
          setToast(wst('已导出 Zero-PII 工作汇总 Markdown 文件', 'Exported Zero-PII Markdown file'));
          ctx.onExport?.({ mode: 'save', markdown: res.markdown });
        }
      } catch (err) {
        setToast(err?.message || wst('导出失败', 'Export failed'), true);
      }
    });
  }

  function render() {
    if (localState.destroyed) return;
    const r = localState.report;
    const tot = r?.totals;
    const cutHint = localState.cutoffHour > 0
      ? wst(`00:00–0${localState.cutoffHour - 1}:59 归入前一日`, `00:00–0${localState.cutoffHour - 1}:59 counts toward previous day`)
      : wst('按自然日 00:00 切分', 'Standard midnight cutoff');

    container.innerHTML = `
      <div class="agws-root">
        <div class="agws-toolbar">
          <div class="agws-toolbar-group">
            <div class="agws-seg" role="group" aria-label="${escapeHtml(wst('周期切换', 'Period switch'))}">
              <button type="button" data-ws-period="day" class="${localState.period === 'day' ? 'active' : ''}">${escapeHtml(wst('工作日报', 'Daily'))}</button>
              <button type="button" data-ws-period="week" class="${localState.period === 'week' ? 'active' : ''}">${escapeHtml(wst('工作周报', 'Weekly'))}</button>
            </div>
            <button type="button" class="btn small" id="agws-prev-period" ${localState.loading ? 'disabled' : ''}>←</button>
            <input type="date" id="agws-date-input" class="agws-input" value="${escapeHtml(localState.date || '')}" />
            <button type="button" class="btn small" id="agws-next-period" ${localState.loading ? 'disabled' : ''}>→</button>
          </div>

          <div class="agws-toolbar-group">
            <label class="agws-field" title="${escapeHtml(cutHint)}">
              <span>${escapeHtml(wst('逻辑切日', 'Day cutoff'))}</span>
              <select id="agws-cutoff-select" class="agws-select">
                ${[0, 1, 2, 3, 4, 5, 6]
                  .map((h) => `<option value="${h}" ${h === localState.cutoffHour ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`)
                  .join('')}
              </select>
            </label>
            <label class="agws-check">
              <input type="checkbox" id="agws-privacy-toggle" ${localState.privacyMasked ? 'checked' : ''} />
              <span>${escapeHtml(wst('项目隐私脱敏 (Project #N)', 'Privacy Mask (Project #N)'))}</span>
            </label>
            <button type="button" class="btn small" id="agws-refresh" ${localState.loading ? 'disabled' : ''}>${escapeHtml(wst('刷新', 'Refresh'))}</button>
          </div>
        </div>

        ${localState.error ? `<div class="error-box">${escapeHtml(localState.error)}</div>` : ''}
        ${localState.loading && !r ? `<div class="agws-empty">${escapeHtml(wst('正在纯本地零 LLM 聚合工作时间线…', 'Aggregating local 0-LLM work timeline…'))}</div>` : ''}

        ${r ? `
          <div class="agws-kpis">
            <div class="agws-kpi">
              <span class="k-label">${escapeHtml(wst('涉及项目 / 会话', 'Projects / Sessions'))}</span>
              <span class="k-val">${tot.projectCount} / ${tot.sessionCount}</span>
              <span class="k-sub">${escapeHtml(cutHint)}</span>
            </div>
            <div class="agws-kpi">
              <span class="k-label">${escapeHtml(wst('对话轮次', 'Turns'))}</span>
              <span class="k-val">${fmtTokens(tot.turnCount)}</span>
              <span class="k-sub">${escapeHtml(`${tot.activeDays} ${wst('活跃日', 'active day(s)')}`)}</span>
            </div>
            <div class="agws-kpi">
              <span class="k-label">${escapeHtml(wst('总 Token 消耗', 'Total Tokens'))}</span>
              <span class="k-val">${fmtTokens(tot.totalTokens)}</span>
              <span class="k-sub">${escapeHtml(`${wst('缓存命中', 'Cache hit')} ${tot.cacheHitRatePct}%`)}</span>
            </div>
            <div class="agws-kpi">
              <span class="k-label">${escapeHtml(wst('估算等效费用', 'Est. API Cost'))}</span>
              <span class="k-val">${fmtUsd(tot.estimatedUsd)}</span>
              <span class="k-sub">${escapeHtml(wst('纯本地零 LLM', 'Local 0-LLM'))}</span>
            </div>
            <div class="agws-kpi">
              <span class="k-label">${escapeHtml(wst('活跃时段', 'Active Window'))}</span>
              <span class="k-val">${escapeHtml(tot.activeWindowLabel || '—')}</span>
              <span class="k-sub">${escapeHtml(r.noteKey)}</span>
            </div>
          </div>

          ${renderWorkSummaryTimelineHtml(r)}

          <div class="agws-card">
            <div class="agws-card-head">
              <h3>${escapeHtml(wst('本地工作备注（纳入备份清单）', 'Local Work Notes (Backup-Ready)'))} · <code>${escapeHtml(r.noteKey)}</code></h3>
              <button type="button" class="btn small primary" id="agws-save-note" ${localState.savingNote ? 'disabled' : ''}>${escapeHtml(localState.savingNote ? wst('保存中…', 'Saving…') : wst('保存备注', 'Save Note'))}</button>
            </div>
            <textarea id="agws-note-input" class="agws-note-box" placeholder="${escapeHtml(wst('补充今日/本周关键产出、阻塞点或明日计划（导出 Markdown 时会自动脱敏敏感凭据）…', 'Add key deliverables, blockers, or next-day plan (automatically redacted on Markdown export)…'))}">${escapeHtml(localState.noteDraft)}</textarea>
          </div>

          ${renderWorkSummaryMarkdownPreviewHtml(localState.markdown, r)}
        ` : ''}
      </div>`;

    bindEvents();
  }

  void loadSummary();

  return function cleanupWorkSummarySubtab() {
    localState.destroyed = true;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    container.innerHTML = '';
  };
}

let activeRescueModalClose = null;

/**
 * 供 `conversations.js` 复用的异常会话只读健康扫描与抢救弹窗 helper。
 *
 * 两种打开方式：
 * 1. 指定单个会话抢救：`openSessionRescueModal({ convId: 'abc-123', title: '...', invokeFn })`
 * 2. 批量健康扫描入口：`openSessionRescueModal({ mode: 'scan', invokeFn })`
 */
export function openSessionRescueModal(params = {}) {
  if (typeof activeRescueModalClose === 'function') {
    activeRescueModalClose();
    activeRescueModalClose = null;
  }
  const container = params.container || (typeof document !== 'undefined' ? document.body : null);
  if (!container || typeof document === 'undefined') {
    return { close: () => {} };
  }
  ensureWorkSummaryStyles();
  const invokeFn = typeof params.invokeFn === 'function' ? params.invokeFn : invoke;

  const modalState = {
    mode: params.convId || params.file ? 'rescue' : 'scan',
    convId: String(params.convId || '').trim(),
    file: String(params.file || '').trim(),
    title: String(params.title || '').trim(),
    activeTab: params.initialTab === 'handoff' ? 'handoff' : 'markdown',
    loading: false,
    error: '',
    healthReport: params.initialHealthReport ?? null,
    rescue: params.initialRescue ?? null,
    closed: false,
  };

  let maskEl = document.createElement('div');
  maskEl.className = 'agsr-modal-mask';
  container.appendChild(maskEl);
  let toastTimer = null;

  function setModalToast(msg, isErr = false) {
    if (modalState.closed || !maskEl) return;
    const node = maskEl.querySelector('#agsr-modal-toast');
    if (!node) return;
    node.textContent = msg;
    node.className = isErr ? 'agws-toast err' : 'agws-toast';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (node.textContent === msg) node.textContent = '';
    }, 3400);
  }

  function handleKeydown(ev) {
    if (ev.key === 'Escape') close();
  }

  async function runScan() {
    modalState.mode = 'scan';
    modalState.loading = true;
    modalState.error = '';
    renderModal();
    try {
      const res = await invokeFn('session_rescue_scan_health', {});
      if (modalState.closed) return;
      modalState.healthReport = res?.health ?? null;
    } catch (err) {
      if (modalState.closed) return;
      modalState.error = err?.message || String(err);
    } finally {
      if (!modalState.closed) {
        modalState.loading = false;
        renderModal();
      }
    }
  }

  async function runRescue(fileOrId, deliveryMode = 'return') {
    const targetRef = fileOrId || modalState.file || modalState.convId;
    if (!targetRef) return null;
    modalState.mode = 'rescue';
    modalState.file = targetRef.endsWith('.db') ? targetRef : `${targetRef}.db`;
    modalState.convId = modalState.file.replace(/\.db$/i, '');
    if (deliveryMode === 'return') {
      modalState.loading = true;
      modalState.error = '';
      renderModal();
    }
    try {
      const lang = getLanguage() === 'en' ? 'en' : 'zh-Hans';
      const res = await invokeFn('session_rescue_extract', {
        file: modalState.file,
        language: lang,
        deliveryMode,
      });
      if (modalState.closed) return null;
      if (res?.rescue) {
        modalState.rescue = res.rescue;
        if (!modalState.title && res.rescue.title) {
          modalState.title = res.rescue.title;
        }
      }
      return res;
    } catch (err) {
      if (deliveryMode === 'return') {
        modalState.error = err?.message || String(err);
      } else {
        setModalToast(err?.message || String(err), true);
      }
      return null;
    } finally {
      if (!modalState.closed && deliveryMode === 'return') {
        modalState.loading = false;
        renderModal();
      }
    }
  }

  function bindModalEvents() {
    if (!maskEl) return;
    maskEl.querySelector('#agsr-close')?.addEventListener('click', close);
    maskEl.querySelector('#agsr-back-scan')?.addEventListener('click', () => {
      modalState.rescue = null;
      void runScan();
    });
    maskEl.addEventListener('click', (ev) => {
      if (ev.target === maskEl) close();
    });

    for (const btn of maskEl.querySelectorAll('[data-rescue-file]')) {
      btn.addEventListener('click', () => {
        const f = btn.getAttribute('data-rescue-file');
        if (f) {
          modalState.title = '';
          void runRescue(f, 'return');
        }
      });
    }

    for (const tabBtn of maskEl.querySelectorAll('[data-rescue-tab]')) {
      tabBtn.addEventListener('click', () => {
        const nextTab = tabBtn.getAttribute('data-rescue-tab');
        if (nextTab === 'markdown' || nextTab === 'handoff') {
          modalState.activeTab = nextTab;
          renderModal();
        }
      });
    }

    maskEl.querySelector('#agsr-copy-current')?.addEventListener('click', async () => {
      const delivery = modalState.activeTab === 'handoff' ? 'clipboard_handoff' : 'clipboard_markdown';
      const fallbackText =
        modalState.activeTab === 'handoff'
          ? (modalState.rescue?.handoff?.markdown || '')
          : (modalState.rescue?.markdown || '');
      const res = await runRescue(modalState.file, delivery);
      if (res?.copiedToClipboard) {
        setModalToast(
          modalState.activeTab === 'handoff'
            ? wst('已复制紧凑交接摘要，可直接粘贴开新会话', 'Copied compact handoff summary for new session')
            : wst('已复制完整抢救 Markdown 到剪贴板', 'Copied full rescued Markdown to clipboard'),
        );
        params.onCopy?.({ kind: modalState.activeTab, text: fallbackText, rescue: modalState.rescue });
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && fallbackText) {
        try {
          await navigator.clipboard.writeText(fallbackText);
          setModalToast(wst('已复制到剪贴板', 'Copied to clipboard'));
          params.onCopy?.({ kind: modalState.activeTab, text: fallbackText, rescue: modalState.rescue });
        } catch (err) {
          setModalToast(err?.message || wst('复制失败', 'Copy failed'), true);
        }
      }
    });

    maskEl.querySelector('#agsr-save-md')?.addEventListener('click', async () => {
      const res = await runRescue(modalState.file, 'save_markdown');
      if (res?.saved) {
        setModalToast(wst('已导出抢救 Markdown 文件', 'Exported rescued Markdown file'));
      }
    });
  }

  function renderModal() {
    if (modalState.closed || !maskEl) return;
    const heading = modalState.mode === 'scan'
      ? wst('会话库纯只读健康检查', 'Read-Only Conversations Health Check')
      : wst('异常会话纯只读抢救提取', 'Read-Only Session Rescue');
    const sub = modalState.mode === 'rescue'
      ? (modalState.title || modalState.file || modalState.convId)
      : wst('批量检测 PRAGMA quick_check、截断头、缺失表与损坏 Protobuf 帧', 'Batch checks PRAGMA quick_check, truncated headers, missing tables & broken Protobuf frames');

    maskEl.innerHTML = `
      <div class="agsr-modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(heading)}">
        <div class="agsr-modal-head">
          <div>
            <h2>${escapeHtml(heading)}</h2>
            <div class="agsr-modal-sub">${escapeHtml(sub)}</div>
          </div>
          <div class="agws-actions">
            ${modalState.mode === 'rescue' ? `<button type="button" class="btn small" id="agsr-back-scan">${escapeHtml(wst('返回健康扫描', 'All Health Checks'))}</button>` : ''}
            <button type="button" class="btn small" id="agsr-close">${escapeHtml(wst('关闭', 'Close'))}</button>
          </div>
        </div>
        <div class="agsr-modal-body">
          ${renderSessionRescueModalBodyHtml({
            mode: modalState.mode,
            healthReport: modalState.healthReport,
            rescue: modalState.rescue,
            activeTab: modalState.activeTab,
            loading: modalState.loading,
            error: modalState.error,
          })}
        </div>
      </div>`;

    bindModalEvents();
  }

  function close() {
    if (modalState.closed) return;
    modalState.closed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleKeydown);
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (maskEl) {
      maskEl.remove();
      maskEl = null;
    }
    if (activeRescueModalClose === close) {
      activeRescueModalClose = null;
    }
    params.onClose?.();
  }

  activeRescueModalClose = close;
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handleKeydown);
  }

  renderModal();
  if (modalState.mode === 'rescue' && !modalState.rescue) {
    void runRescue(modalState.file || modalState.convId, 'return');
  } else if (modalState.mode === 'scan' && !modalState.healthReport) {
    void runScan();
  }

  return {
    close,
    isOpen: () => !modalState.closed,
    refreshScan: () => runScan(),
    rescueFile: (fileOrId) => runRescue(fileOrId, 'return'),
  };
}
