// AntigravityBox — P0-1 独立抽屉组件：10 维上下文透视（Context X-Ray）+ 0-LLM 脱敏智能交接（Smart Handoff）。
// 零第三方依赖；复用全局 CSS 变量与双语 t() 风格（内置清晰英文回退，不修改全局 i18n 文件）。
import { invoke, fmtTokens, escapeHtml } from '../common.js';
import { t, getLanguage } from '../i18n.js';

const DRAWER_STYLE_ID = 'agbox-handoff-drawer-styles';

function isEnLocale(overrideLang) {
  if (overrideLang === 'en') return true;
  if (overrideLang === 'zh-Hans') return false;
  return getLanguage() === 'en';
}

/** 双语文案回退：优先查全局 t()，英文下若全局表未收录则平滑回退到内联英文默认文案。 */
export function ht(zhKey, enFallback, vars, overrideLang) {
  const en = isEnLocale(overrideLang);
  let template;
  if (!en) {
    template = zhKey;
  } else {
    const rawFromGlobal = getLanguage() === 'en' ? t(zhKey) : zhKey;
    template = rawFromGlobal !== zhKey ? rawFromGlobal : (enFallback || zhKey);
  }
  let out = template;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{${k}}`).join(String(v));
    }
  }
  return out;
}

function clampPct(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 100) return 100;
  return Math.round(n * 10) / 10;
}

function fmtCompactK(tokens) {
  const n = Number(tokens ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(Math.round(n));
}

function watermarkToneClass(level) {
  if (level === 'danger' || level === 'critical' || level === 'exceeded') return 'bad';
  if (level === 'warn' || level === 'approaching') return 'warn';
  return 'good';
}

/**
 * 原生 SVG 10 维堆叠分布条 + 双水位标尺（200K 阶梯线 + 模型 Compaction 水位线）。
 * 纯函数，无 DOM 依赖，可直接单测。
 */
export function renderContextStackedBarSvg(xray, lang) {
  const en = isEnLocale(lang);
  const dims = Array.isArray(xray?.dimensions) ? xray.dimensions : [];
  const wm = xray?.watermarks ?? {};
  const scaleMax = Math.max(1, Number(wm.scaleMaxTokens ?? xray?.effectiveContextTokens ?? 200_000));
  const usedTokens = Math.max(0, Number(xray?.effectiveContextTokens ?? 0));
  const tierTokens = Number(wm.tier200k?.thresholdTokens ?? 200_000);
  const compTokens = Number(wm.compaction?.thresholdTokens ?? 170_000);
  const capTokens = Number(wm.capacityTokens ?? 200_000);

  const svgW = 600;
  const padX = 12;
  const barW = svgW - padX * 2;
  const barY = 30;
  const barH = 22;
  const svgH = 78;

  const toX = (tokens) => padX + Math.min(1, Math.max(0, tokens / scaleMax)) * barW;

  let curX = padX;
  const segments = [];
  for (const dim of dims) {
    const tok = Math.max(0, Number(dim.estimatedTokens ?? 0));
    if (tok <= 0) continue;
    const rawW = (tok / scaleMax) * barW;
    const segW = Math.max(1.5, Math.min(padX + barW - curX, rawW));
    if (segW <= 0) continue;
    const label = en ? (dim.labelEn || dim.key) : (dim.labelZh || dim.key);
    const title = `${label}: ${fmtTokens(tok)} (${dim.sharePct ?? 0}%)`;
    segments.push(
      `<rect x="${curX.toFixed(1)}" y="${barY}" width="${segW.toFixed(1)}" height="${barH}" fill="${escapeHtml(dim.color || '#4285f4')}" data-dim="${escapeHtml(dim.key)}"><title>${escapeHtml(title)}</title></rect>`,
    );
    curX += segW;
  }

  const tierX = toX(tierTokens);
  const compX = toX(compTokens);
  const capX = toX(capTokens);

  // 避免 200K 标签与 Compaction 标签横向重叠
  const labelsClose = Math.abs(tierX - compX) < 76;
  const compLabelY = labelsClose ? 11 : 18;
  const tierLabelY = labelsClose ? 23 : 18;
  const compAnchor = compX > svgW - 70 ? 'end' : compX < 70 ? 'start' : 'middle';
  const tierAnchor = tierX > svgW - 60 ? 'end' : tierX < 60 ? 'start' : 'middle';

  const compLabel = `${ht('压缩线', 'Compaction', null, lang)} ${fmtCompactK(compTokens)}`;
  const tierLabel = `${fmtCompactK(tierTokens)} ${ht('阶梯线', 'Tier', null, lang)}`;
  const capLabel = `${ht('上限', 'Cap', null, lang)} ${escapeHtml(wm.capacityCompact || fmtCompactK(capTokens))}`;
  const usedLabel = `${ht('已用', 'Used', null, lang)} ${fmtTokens(usedTokens)}`;

  return `
<svg class="agx-xray-svg" viewBox="0 0 ${svgW} ${svgH}" width="100%" height="${svgH}" role="img" aria-label="${escapeHtml(ht('10 维上下文分布与双水位标尺', '10-dimension context breakdown and dual watermark ruler', null, lang))}">
  <defs>
    <clipPath id="agx-bar-clip">
      <rect x="${padX}" y="${barY}" width="${barW}" height="${barH}" rx="6" ry="6"></rect>
    </clipPath>
  </defs>
  <rect x="${padX}" y="${barY}" width="${barW}" height="${barH}" rx="6" ry="6" fill="var(--bg-hover)"></rect>
  <g clip-path="url(#agx-bar-clip)">
    ${segments.join('\n    ')}
  </g>
  <rect x="${padX}" y="${barY}" width="${barW}" height="${barH}" rx="6" ry="6" fill="none" stroke="var(--border)" stroke-width="1"></rect>

  <!-- Compaction Watermark -->
  <line x1="${compX.toFixed(1)}" y1="${barY - 6}" x2="${compX.toFixed(1)}" y2="${barY + barH + 6}" stroke="var(--bad)" stroke-width="1.6" stroke-dasharray="3 2" data-watermark="compaction"></line>
  <text x="${compX.toFixed(1)}" y="${compLabelY}" text-anchor="${compAnchor}" font-size="10.5" font-weight="600" fill="var(--bad)">${escapeHtml(compLabel)}</text>

  <!-- 200K Tier Watermark -->
  <line x1="${tierX.toFixed(1)}" y1="${barY - 6}" x2="${tierX.toFixed(1)}" y2="${barY + barH + 6}" stroke="var(--warn)" stroke-width="1.6" stroke-dasharray="4 2" data-watermark="tier200k"></line>
  <text x="${tierX.toFixed(1)}" y="${tierLabelY}" text-anchor="${tierAnchor}" font-size="10.5" font-weight="600" fill="var(--warn)">${escapeHtml(tierLabel)}</text>

  <!-- Bottom Ruler Labels -->
  <text x="${padX}" y="${barY + barH + 20}" text-anchor="start" font-size="10.5" fill="var(--fg-muted)">0 · ${escapeHtml(usedLabel)}</text>
  <text x="${Math.min(svgW - padX, Math.max(padX + 120, capX)).toFixed(1)}" y="${barY + barH + 20}" text-anchor="end" font-size="10.5" fill="var(--fg-muted)">${capLabel}</text>
</svg>`.trim();
}

/** 渲染 10 维图例与明细网格。 */
export function renderContextDimensionsGridHtml(xray, lang) {
  const en = isEnLocale(lang);
  const dims = Array.isArray(xray?.dimensions) ? xray.dimensions : [];
  if (dims.length === 0) {
    return `<div class="agx-empty">${escapeHtml(ht('暂无上下文维度数据', 'No context dimension data available', null, lang))}</div>`;
  }
  const rows = dims.map((d) => {
    const label = en ? (d.labelEn || d.key) : (d.labelZh || d.key);
    const muted = Number(d.estimatedTokens ?? 0) === 0 ? ' is-zero' : '';
    return `
      <div class="agx-dim-item${muted}" data-dim="${escapeHtml(d.key)}">
        <span class="agx-dim-dot" style="background:${escapeHtml(d.color || '#4285f4')}"></span>
        <span class="agx-dim-name">${escapeHtml(label)}</span>
        <span class="agx-dim-val">${escapeHtml(fmtTokens(d.estimatedTokens ?? 0))}</span>
        <span class="agx-dim-pct">${escapeHtml(`${clampPct(d.sharePct ?? 0)}%`)}</span>
      </div>`;
  });
  return `<div class="agx-dim-grid">${rows.join('')}</div>`;
}

/** 渲染 Top 8 Context Hogs 列表（预览全部转义防 XSS，含脱敏文本与优化建议）。 */
export function renderContextHogsListHtml(xray, lang) {
  const en = isEnLocale(lang);
  const hogs = Array.isArray(xray?.topHogs) ? xray.topHogs : [];
  if (hogs.length === 0) {
    return `<div class="agx-empty">${escapeHtml(ht('当前会话为空或暂无显著上下文占用大户', 'Session is empty or has no notable context hogs', null, lang))}</div>`;
  }
  const dimColorMap = new Map(
    (Array.isArray(xray?.dimensions) ? xray.dimensions : []).map((d) => [d.key, d.color]),
  );

  const items = hogs.map((hog) => {
    const color = dimColorMap.get(hog.dimension) || '#4285f4';
    const advice = en ? (hog.adviceEn || hog.adviceZh || '') : (hog.adviceZh || hog.adviceEn || '');
    const preview = hog.redactedPreview || '';
    return `
      <div class="agx-hog-card" data-rank="${Number(hog.rank ?? 0)}">
        <div class="agx-hog-head">
          <span class="agx-hog-rank">#${Number(hog.rank ?? 0)}</span>
          <span class="agx-dim-dot" style="background:${escapeHtml(color)}"></span>
          <span class="agx-hog-label">${escapeHtml(hog.label || '')}</span>
          <span class="agx-hog-metrics">${escapeHtml(fmtTokens(hog.estimatedTokens ?? 0))} · ${escapeHtml(`${clampPct(hog.sharePct ?? 0)}%`)}</span>
        </div>
        ${preview ? `<div class="agx-hog-preview">${escapeHtml(preview)}</div>` : ''}
        ${advice ? `<div class="agx-hog-advice">${escapeHtml(advice)}</div>` : ''}
      </div>`;
  });
  return `<div class="agx-hog-list">${items.join('')}</div>`;
}

/** 渲染 0-LLM Smart Handoff 预览面板（字数、脱敏提示、裁剪提示、回合筛选与操作按钮）。 */
export function renderSmartHandoffPreviewHtml(handoff, lang) {
  const chars = Number(handoff?.truncation?.finalChars ?? handoff?.markdown?.length ?? 0);
  const maxChars = Number(handoff?.truncation?.maxChars ?? 6000);
  const estTok = Number(handoff?.estimatedTokens ?? 0);
  const redCount = Number(handoff?.redaction?.totalRedactions ?? 0);
  const truncated = handoff?.truncation?.truncated === true;
  const omitted = Number(handoff?.truncation?.omittedChars ?? 0);
  const totalTurns = Number(handoff?.turnRange?.totalTurns ?? 0);
  const fromTurn = Number(handoff?.turnRange?.from ?? (totalTurns > 0 ? 1 : 0));
  const toTurn = Number(handoff?.turnRange?.to ?? totalTurns);

  const redactionBadge = redCount > 0
    ? `<span class="badge pro agx-redaction-pill">${escapeHtml(ht('已自动脱敏 {n} 处敏感信息', 'Redacted {n} sensitive item(s)', { n: redCount }, lang))}</span>`
    : `<span class="badge teal agx-redaction-pill">${escapeHtml(ht('0-LLM 已过脱敏管道（未发现明文密钥）', '0-LLM redaction passed (no secrets detected)', null, lang))}</span>`;

  const truncBadge = truncated
    ? `<span class="badge warn">${escapeHtml(ht('已按上限精简（省略 {n} 字符）', 'Trimmed to cap ({n} chars omitted)', { n: omitted }, lang))}</span>`
    : '';

  return `
    <div class="agx-handoff-controls">
      <label class="agx-ctrl-field">
        <span>${escapeHtml(ht('起始回合', 'From turn', null, lang))}</span>
        <input type="number" class="agx-input-sm" id="agx-from-turn" min="1" max="${Math.max(1, totalTurns)}" value="${fromTurn || ''}" ${totalTurns === 0 ? 'disabled' : ''} />
      </label>
      <label class="agx-ctrl-field">
        <span>${escapeHtml(ht('结束回合', 'To turn', null, lang))}</span>
        <input type="number" class="agx-input-sm" id="agx-to-turn" min="1" max="${Math.max(1, totalTurns)}" value="${toTurn || ''}" ${totalTurns === 0 ? 'disabled' : ''} />
      </label>
      <label class="agx-ctrl-field">
        <span>${escapeHtml(ht('字符上限', 'Max chars', null, lang))}</span>
        <select class="agx-select-sm" id="agx-max-chars">
          ${[3000, 6000, 10000, 16000, 24000]
            .map((v) => `<option value="${v}" ${v === maxChars ? 'selected' : ''}>${v.toLocaleString('en-US')}</option>`)
            .join('')}
        </select>
      </label>
      <button class="btn small" id="agx-regenerate">${escapeHtml(ht('重新生成', 'Regenerate', null, lang))}</button>
    </div>

    <div class="agx-handoff-meta">
      <span class="agx-char-stat">${escapeHtml(`${chars.toLocaleString('en-US')} / ${maxChars.toLocaleString('en-US')} ${ht('字符', 'chars', null, lang)} · ~${fmtTokens(estTok)} tokens`)}</span>
      ${redactionBadge}
      ${truncBadge}
    </div>

    <textarea id="agx-handoff-markdown" class="agx-markdown-box" readonly spellcheck="false">${escapeHtml(handoff?.markdown || '')}</textarea>

    <div class="agx-handoff-actions">
      <span id="agx-drawer-toast" class="agx-toast"></span>
      <div style="flex:1"></div>
      <button class="btn small primary" id="agx-copy-handoff">${escapeHtml(ht('一键复制交接包', 'Copy Handoff', null, lang))}</button>
      <button class="btn small" id="agx-insert-handoff" title="${escapeHtml(ht('仅填充纯文本，绝不自动发送', 'Fills plain text only — never auto-submits', null, lang))}">${escapeHtml(ht('填入新会话输入框', 'Insert into Chat', null, lang))}</button>
    </div>`;
}

function ensureDrawerStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(DRAWER_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = DRAWER_STYLE_ID;
  style.textContent = `
.agx-drawer-mask {
  position: fixed; inset: 0; background: rgba(12, 16, 24, 0.45);
  z-index: 1200; display: flex; justify-content: flex-end;
}
.agx-drawer {
  width: min(720px, 94vw); height: 100%; background: var(--bg-card);
  border-left: 1px solid var(--border); box-shadow: var(--shadow);
  display: flex; flex-direction: column; color: var(--fg);
}
.agx-drawer-head {
  display: flex; align-items: center; gap: 10px; padding: 14px 18px;
  border-bottom: 1px solid var(--border); background: var(--bg-card-2);
}
.agx-drawer-title { flex: 1; min-width: 0; }
.agx-drawer-title h2 { margin: 0; font-size: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agx-drawer-sub { font-size: 12px; color: var(--fg-muted); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agx-tabs {
  display: flex; gap: 6px; padding: 10px 18px 0; border-bottom: 1px solid var(--border);
  background: var(--bg-card-2);
}
.agx-tab {
  border: none; background: transparent; padding: 8px 12px; cursor: pointer;
  color: var(--fg-muted); font-size: 13px; border-bottom: 2px solid transparent;
}
.agx-tab.active { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.agx-drawer-body { flex: 1; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; }
.agx-banner {
  padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border);
  background: var(--bg-card-2); display: flex; flex-direction: column; gap: 6px;
}
.agx-banner.good { border-color: var(--good); background: var(--good-soft); }
.agx-banner.warn { border-color: var(--warn); background: rgba(226, 163, 54, 0.12); }
.agx-banner.bad { border-color: var(--bad); background: rgba(217, 48, 37, 0.12); }
.agx-banner-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.agx-kpi-strip { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.agx-kpi { background: var(--bg-card-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; }
.agx-kpi .k-label { font-size: 11px; color: var(--fg-muted); }
.agx-kpi .k-val { font-size: 16px; font-weight: 700; margin-top: 2px; }
.agx-xray-svg { display: block; width: 100%; }
.agx-dim-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px 12px; }
.agx-dim-item { display: flex; align-items: center; gap: 7px; font-size: 12px; padding: 4px 6px; border-radius: 6px; background: var(--bg-card-2); }
.agx-dim-item.is-zero { opacity: 0.5; }
.agx-dim-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
.agx-dim-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agx-dim-val { font-variant-numeric: tabular-nums; font-weight: 600; }
.agx-dim-pct { font-variant-numeric: tabular-nums; color: var(--fg-muted); width: 42px; text-align: right; }
.agx-sec-title { font-size: 13px; font-weight: 600; margin: 4px 0 2px; color: var(--fg); }
.agx-hog-list { display: flex; flex-direction: column; gap: 8px; }
.agx-hog-card {
  border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px;
  background: var(--bg-card-2); display: flex; flex-direction: column; gap: 5px;
}
.agx-hog-head { display: flex; align-items: center; gap: 7px; font-size: 12px; }
.agx-hog-rank { font-weight: 700; color: var(--accent); min-width: 22px; }
.agx-hog-label { font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agx-hog-metrics { font-variant-numeric: tabular-nums; color: var(--fg-muted); flex-shrink: 0; }
.agx-hog-preview {
  font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: 11px;
  color: var(--fg-muted); background: var(--bg-card); border: 1px solid var(--border);
  border-radius: 6px; padding: 5px 7px; word-break: break-word;
}
.agx-hog-advice { font-size: 11.5px; color: var(--fg); }
.agx-handoff-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.agx-ctrl-field { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--fg-muted); }
.agx-input-sm, .agx-select-sm {
  border: 1px solid var(--border); background: var(--bg-card-2); color: var(--fg);
  border-radius: 6px; padding: 4px 7px; font-size: 12px;
}
.agx-input-sm { width: 64px; }
.agx-handoff-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; }
.agx-char-stat { color: var(--fg-muted); font-variant-numeric: tabular-nums; }
.agx-markdown-box {
  width: 100%; min-height: 320px; flex: 1; resize: vertical;
  font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: 12px; line-height: 1.5;
  background: var(--bg-card-2); color: var(--fg); border: 1px solid var(--border);
  border-radius: 8px; padding: 10px 12px;
}
.agx-handoff-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.agx-toast { font-size: 12px; color: var(--good); }
.agx-toast.err { color: var(--bad); }
.agx-empty { color: var(--fg-muted); font-size: 12.5px; padding: 16px; text-align: center; background: var(--bg-card-2); border-radius: 8px; border: 1px dashed var(--border); }
`;
  document.head.appendChild(style);
}

/**
 * 创建可复用的 Context X-Ray & Smart Handoff 抽屉控制器。
 *
 * 挂载接口示例（供 Wave 1 收口集成在 conversations.js / usage.js 中调用）：
 * ```js
 * const drawer = createHandoffDrawer({
 *   onCopy: ({ markdown, convId }) => ...,
 *   onInsert: ({ markdown, convId, delivered }) => ...,
 * });
 * drawer.open({ convId: 'abc-123', title: 'Session title', tab: 'xray' });
 * ```
 */
export function createHandoffDrawer(options = {}) {
  const invokeFn = typeof options.invokeFn === 'function' ? options.invokeFn : invoke;
  const container = options.container || (typeof document !== 'undefined' ? document.body : null);

  const state = {
    open: false,
    convId: '',
    file: '',
    title: '',
    workspaceId: null,
    tab: 'xray',
    loadingXRay: false,
    loadingHandoff: false,
    error: '',
    xray: null,
    handoff: null,
    fromTurn: undefined,
    toTurn: undefined,
    maxChars: 6000,
  };

  let maskEl = null;
  let toastTimer = null;

  function setToast(msg, isError = false) {
    if (!maskEl) return;
    const node = maskEl.querySelector('#agx-drawer-toast');
    if (!node) return;
    node.textContent = msg;
    node.className = isError ? 'agx-toast err' : 'agx-toast';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (node.textContent === msg) node.textContent = '';
    }, 3200);
  }

  function handleKeyDown(ev) {
    if (ev.key === 'Escape' && state.open) {
      close();
    }
  }

  async function loadXRay() {
    if (!state.convId && !state.file) return;
    state.loadingXRay = true;
    state.error = '';
    render();
    try {
      const res = await invokeFn('context_xray_get', {
        ...(state.convId ? { convId: state.convId } : {}),
        ...(state.file ? { file: state.file } : {}),
        ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
        includeStaticContext: true,
        includeSubagents: true,
        redactPrivacy: true,
      });
      state.xray = res?.xray ?? res ?? null;
      if (state.xray?.title && !state.title) {
        state.title = state.xray.title;
      }
    } catch (err) {
      state.error = err?.message || String(err);
    } finally {
      state.loadingXRay = false;
      render();
    }
  }

  async function loadHandoff(deliveryMode = 'return') {
    if (!state.convId && !state.file) return null;
    if (deliveryMode === 'return') {
      state.loadingHandoff = true;
      state.error = '';
      render();
    }
    try {
      const lang = getLanguage() === 'en' ? 'en' : 'zh-Hans';
      const res = await invokeFn('smart_handoff_build', {
        ...(state.convId ? { convId: state.convId } : {}),
        ...(state.file ? { file: state.file } : {}),
        ...(state.fromTurn ? { fromTurn: state.fromTurn } : {}),
        ...(state.toTurn ? { toTurn: state.toTurn } : {}),
        maxChars: state.maxChars,
        language: lang,
        mode: deliveryMode,
      });
      if (res?.handoff) {
        state.handoff = res.handoff;
      }
      return res;
    } catch (err) {
      if (deliveryMode === 'return') {
        state.error = err?.message || String(err);
      } else {
        setToast(err?.message || String(err), true);
      }
      return null;
    } finally {
      if (deliveryMode === 'return') {
        state.loadingHandoff = false;
        render();
      }
    }
  }

  function renderXRayBody() {
    if (state.loadingXRay) {
      return `<div class="agx-empty">${escapeHtml(ht('正在只读解析会话上下文构成…', 'Analyzing session context (read-only)…'))}</div>`;
    }
    if (state.error && !state.xray) {
      return `<div class="agx-banner bad">${escapeHtml(state.error)}</div>`;
    }
    if (!state.xray) {
      return `<div class="agx-empty">${escapeHtml(ht('暂无透视数据', 'No X-Ray data loaded'))}</div>`;
    }
    const xr = state.xray;
    const wm = xr.watermarks || {};
    const tone = watermarkToneClass(wm.overallLevel);
    const en = isEnLocale();
    const headline = en ? (wm.headlineEn || wm.headlineZh || '') : (wm.headlineZh || wm.headlineEn || '');

    return `
      <div class="agx-banner ${tone}">
        <div class="agx-banner-row">
          <strong>${escapeHtml(headline)}</strong>
          <button class="btn small primary" id="agx-jump-handoff">${escapeHtml(ht('生成 0-LLM 交接包 →', 'Build 0-LLM Handoff →'))}</button>
        </div>
      </div>

      <div class="agx-kpi-strip">
        <div class="agx-kpi">
          <div class="k-label">${escapeHtml(ht('当前上下文估算', 'Effective Context'))}</div>
          <div class="k-val">${escapeHtml(fmtTokens(xr.effectiveContextTokens ?? 0))}</div>
        </div>
        <div class="agx-kpi">
          <div class="k-label">${escapeHtml(ht('200K 阶梯占比', '200K Tier Ratio'))}</div>
          <div class="k-val">${escapeHtml(`${clampPct(wm.tier200k?.ratioPct ?? 0)}%`)}</div>
        </div>
        <div class="agx-kpi">
          <div class="k-label">${escapeHtml(ht('模型上限 / 压缩次数', 'Model Cap / Compactions'))}</div>
          <div class="k-val">${escapeHtml(`${wm.capacityCompact || '—'} · ${Number(wm.compaction?.compactionCount ?? 0)}`)}</div>
        </div>
      </div>

      <div>
        <div class="agx-sec-title">${escapeHtml(ht('10 维上下文构成与双水位标尺', '10-Dimension Breakdown & Dual Watermark Ruler'))}</div>
        ${renderContextStackedBarSvg(xr)}
      </div>

      ${renderContextDimensionsGridHtml(xr)}

      <div>
        <div class="agx-sec-title">${escapeHtml(ht('Top 8 上下文占用大户（Context Hogs）', 'Top 8 Context Hogs'))}</div>
        ${renderContextHogsListHtml(xr)}
      </div>`;
  }

  function renderHandoffBody() {
    if (state.loadingHandoff) {
      return `<div class="agx-empty">${escapeHtml(ht('正在生成 0-LLM 脱敏交接包…', 'Building 0-LLM redacted handoff…'))}</div>`;
    }
    if (state.error && !state.handoff) {
      return `<div class="agx-banner bad">${escapeHtml(state.error)}</div>`;
    }
    if (!state.handoff) {
      return `<div class="agx-empty">${escapeHtml(ht('尚未生成交接包', 'No handoff packet generated yet'))}</div>`;
    }
    return renderSmartHandoffPreviewHtml(state.handoff);
  }

  function bindEvents() {
    if (!maskEl) return;
    maskEl.querySelector('#agx-close')?.addEventListener('click', () => close());
    maskEl.addEventListener('click', (ev) => {
      if (ev.target === maskEl) close();
    });

    for (const btn of maskEl.querySelectorAll('.agx-tab')) {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.tab;
        if (!nextTab || nextTab === state.tab) return;
        state.tab = nextTab;
        options.onTabChange?.(nextTab);
        render();
        if (nextTab === 'xray' && !state.xray && !state.loadingXRay) {
          void loadXRay();
        } else if (nextTab === 'handoff' && !state.handoff && !state.loadingHandoff) {
          void loadHandoff('return');
        }
      });
    }

    maskEl.querySelector('#agx-jump-handoff')?.addEventListener('click', () => {
      state.tab = 'handoff';
      options.onTabChange?.('handoff');
      render();
      if (!state.handoff && !state.loadingHandoff) {
        void loadHandoff('return');
      }
    });

    maskEl.querySelector('#agx-regenerate')?.addEventListener('click', () => {
      const fromVal = Number(maskEl.querySelector('#agx-from-turn')?.value || 0);
      const toVal = Number(maskEl.querySelector('#agx-to-turn')?.value || 0);
      const maxVal = Number(maskEl.querySelector('#agx-max-chars')?.value || 6000);
      state.fromTurn = Number.isInteger(fromVal) && fromVal >= 1 ? fromVal : undefined;
      state.toTurn = Number.isInteger(toVal) && toVal >= 1 ? toVal : undefined;
      state.maxChars = Number.isFinite(maxVal) && maxVal >= 500 ? maxVal : 6000;
      void loadHandoff('return');
    });

    maskEl.querySelector('#agx-copy-handoff')?.addEventListener('click', async () => {
      const md = state.handoff?.markdown || '';
      if (!md) return;
      const res = await loadHandoff('clipboard');
      if (res?.delivered?.copiedToClipboard) {
        setToast(ht('已复制 0-LLM 脱敏交接包到剪贴板', 'Copied 0-LLM redacted handoff to clipboard'));
        options.onCopy?.({ convId: state.convId, markdown: res.handoff?.markdown || md, handoff: res.handoff });
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(md);
          setToast(ht('已复制 0-LLM 脱敏交接包到剪贴板', 'Copied 0-LLM redacted handoff to clipboard'));
          options.onCopy?.({ convId: state.convId, markdown: md, handoff: state.handoff });
        } catch (err) {
          setToast(err?.message || ht('复制失败', 'Copy failed'), true);
        }
      }
    });

    maskEl.querySelector('#agx-insert-handoff')?.addEventListener('click', async () => {
      const res = await loadHandoff('insert');
      if (!res) return;
      if (res.delivered?.inserted) {
        setToast(ht('已安全填入 Antigravity 输入框（未自动发送）', 'Inserted into Antigravity input (not auto-submitted)'));
      } else if (res.delivered?.copiedToClipboard) {
        setToast(ht('未检测到活动聊天框，已自动复制到剪贴板', 'No active chat input — copied to clipboard instead'));
      }
      options.onInsert?.({
        convId: state.convId,
        markdown: res.handoff?.markdown || '',
        handoff: res.handoff,
        delivered: res.delivered,
      });
    });
  }

  function render() {
    if (!container || typeof document === 'undefined') return;
    if (!state.open) {
      if (maskEl) {
        maskEl.remove();
        maskEl = null;
      }
      return;
    }
    ensureDrawerStyles();
    if (!maskEl) {
      maskEl = document.createElement('div');
      maskEl.className = 'agx-drawer-mask';
      container.appendChild(maskEl);
    }

    const subtitle = [
      state.convId || state.file,
      state.xray?.primaryModel || state.handoff?.primaryModel || '',
    ].filter(Boolean).join(' · ');

    maskEl.innerHTML = `
      <aside class="agx-drawer" role="dialog" aria-modal="true" aria-label="${escapeHtml(ht('上下文透视与智能交接', 'Context X-Ray & Smart Handoff'))}">
        <div class="agx-drawer-head">
          <div class="agx-drawer-title">
            <h2>${escapeHtml(state.title || state.convId || ht('上下文透视与智能交接', 'Context X-Ray & Smart Handoff'))}</h2>
            <div class="agx-drawer-sub">${escapeHtml(subtitle)}</div>
          </div>
          <button class="btn small" id="agx-close">${escapeHtml(ht('关闭', 'Close'))}</button>
        </div>
        <div class="agx-tabs">
          <button class="agx-tab ${state.tab === 'xray' ? 'active' : ''}" data-tab="xray">${escapeHtml(ht('10 维上下文透视', 'Context X-Ray'))}</button>
          <button class="agx-tab ${state.tab === 'handoff' ? 'active' : ''}" data-tab="handoff">${escapeHtml(ht('0-LLM 智能交接包', '0-LLM Smart Handoff'))}</button>
        </div>
        <div class="agx-drawer-body">
          ${state.tab === 'xray' ? renderXRayBody() : renderHandoffBody()}
        </div>
      </aside>`;

    bindEvents();
  }

  async function open(params = {}) {
    state.convId = String(params.convId || '').trim();
    state.file = String(params.file || '').trim();
    state.title = String(params.title || '').trim();
    state.workspaceId = params.workspaceId ?? null;
    state.tab = params.tab === 'handoff' ? 'handoff' : 'xray';
    state.xray = params.initialXRay ?? null;
    state.handoff = params.initialHandoff ?? null;
    state.fromTurn = params.fromTurn;
    state.toTurn = params.toTurn;
    state.maxChars = params.maxChars || 6000;
    state.error = '';
    state.open = true;

    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleKeyDown);
      window.addEventListener('keydown', handleKeyDown);
    }

    render();
    if (state.tab === 'xray' && !state.xray) {
      await loadXRay();
    } else if (state.tab === 'handoff' && !state.handoff) {
      await loadHandoff('return');
    }
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleKeyDown);
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    render();
    options.onClose?.();
  }

  function destroy() {
    close();
  }

  return {
    open,
    close,
    destroy,
    isOpen: () => state.open,
    getState: () => ({ ...state }),
  };
}

let sharedDrawer = null;

/** 便捷单例入口：直接从会话库或用量诊断行打开 Context X-Ray / Smart Handoff 抽屉。 */
export function openHandoffDrawer(params = {}) {
  if (sharedDrawer) {
    sharedDrawer.destroy();
  }
  sharedDrawer = createHandoffDrawer({
    container: params.container,
    invokeFn: params.invokeFn,
    onCopy: params.onCopy,
    onInsert: params.onInsert,
    onClose: params.onClose,
    onTabChange: params.onTabChange,
  });
  void sharedDrawer.open(params);
  return sharedDrawer;
}
