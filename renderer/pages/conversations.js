// AntigravityBox — Conversations 页面模块（会话库：只读全文检索 + 筛选高亮 + Markdown/JSON 单会话/批量导出 + 缓存效率诊断 + 上下文透视/智能交接）。
import { invoke, fmtTokens, fmtUsd, fmtTime, fmtBytes, escapeHtml } from '../common.js';
import { t } from '../i18n.js';
import { openHandoffDrawer } from './handoff-drawer.js';
import { openSessionRescueModal } from './work-summary.js';

const convDetail = { open: false, file: '', rows: [], loading: false };

function summarizeEvents(events) {
  let totalTokens = 0;
  let totalUsd = 0;
  let inputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  for (const e of events) {
    totalTokens += Number(e.total_tokens ?? 0);
    totalUsd += Number(e.estimated_usd ?? 0);
    inputTokens += Number(e.input_tokens ?? 0);
    cachedTokens += Number(e.cached_tokens ?? 0);
    cacheWriteTokens += Number(e.cache_write_tokens ?? 0);
  }
  const cacheBase = inputTokens + cachedTokens + cacheWriteTokens;
  const cacheHitRate = cacheBase > 0 ? Math.round((cachedTokens / cacheBase) * 1000) / 10 : null;
  return { totalTokens, totalUsd, cacheHitRate };
}

function sortConversations(list, sortKey) {
  const copy = [...list];
  if (sortKey === 'tokens') {
    copy.sort((a, b) => (Number(b.tokens ?? 0) - Number(a.tokens ?? 0)) || (Number(b.lastTs ?? b.mtimeMs ?? 0) - Number(a.lastTs ?? a.mtimeMs ?? 0)));
  } else if (sortKey === 'requests') {
    copy.sort((a, b) => (Number(b.requests ?? 0) - Number(a.requests ?? 0)) || (Number(b.tokens ?? 0) - Number(a.tokens ?? 0)));
  } else if (sortKey === 'size') {
    copy.sort((a, b) => (Number(b.sizeBytes ?? 0) - Number(a.sizeBytes ?? 0)) || (Number(b.tokens ?? 0) - Number(a.tokens ?? 0)));
  } else {
    copy.sort((a, b) => Number(b.lastTs ?? Math.floor((b.mtimeMs ?? 0) / 1000)) - Number(a.lastTs ?? Math.floor((a.mtimeMs ?? 0) / 1000)));
  }
  return copy;
}

function conversationBadges(c, langIsEn) {
  const tags = [];
  if (Number(c.tokens ?? 0) >= 500_000 || Number(c.sizeBytes ?? 0) >= 10 * 1024 * 1024) {
    tags.push(`<span class="badge free" title="${langIsEn() ? 'High context/volume session' : '高消耗/大体积会话'}">${t('重度会话')}</span>`);
  }
  if (Number(c.models ?? 0) >= 3) {
    tags.push(`<span class="badge pro" title="${langIsEn() ? 'Multiple models used' : '跨多模型对话'}">${t('多模型')}</span>`);
  }
  if (c.hasSubagents) {
    const label = c.subagentCount > 1 ? `${t('含子代理')} ×${c.subagentCount}` : t('含子代理');
    tags.push(`<span class="badge pro">${escapeHtml(label)}</span>`);
  }
  if (Number(c.matchCount ?? 0) > 0) {
    tags.push(`<span class="badge">${escapeHtml(`${c.matchCount} ${t('次命中')}`)}</span>`);
  }
  return tags.length ? ' ' + tags.join(' ') : '';
}

/** 仅允许服务端已转义片段中的 <mark>...</mark> 高亮标签，二次防御 XSS。 */
function renderSafeHighlightHtml(snippetHtml, fallbackText) {
  if (typeof snippetHtml !== 'string' || !snippetHtml) {
    return escapeHtml(fallbackText || '');
  }
  const parts = snippetHtml.split(/(<mark>|<\/mark>)/g);
  let open = false;
  let out = '';
  for (const part of parts) {
    if (part === '<mark>') {
      if (!open) {
        out += '<mark>';
        open = true;
      }
    } else if (part === '</mark>') {
      if (open) {
        out += '</mark>';
        open = false;
      }
    } else {
      // snippetHtml 文本片段已由后端 escapeHtml 转义；避免二次转义实体但拒绝任何裸 < / >
      out += part.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
  }
  if (open) out += '</mark>';
  return out;
}

function resolveSinceTs(rangeKey) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (rangeKey === '24h') return nowSec - 86400;
  if (rangeKey === '7d') return nowSec - 7 * 86400;
  if (rangeKey === '30d') return nowSec - 30 * 86400;
  if (rangeKey === '90d') return nowSec - 90 * 86400;
  return undefined;
}

export async function renderConversationsPage({ state, el, langIsEn, runWithSpinner, flashExport }) {
  const root = el('page-conversations');
  const sortKey = state.convSort || 'recent';
  const modelFilter = state.convModel || 'all';
  const timeFilter = state.convTime || 'all';
  const subagentFilter = state.convSubagent || 'all';
  if (!state.convExportOpts) {
    state.convExportOpts = {
      includeThinking: true,
      collapseToolOutput: true,
      includeSubagents: true,
      redactPrivacy: state.privacyMask === true,
    };
  }
  if (!(state.convSelected instanceof Set)) {
    state.convSelected = new Set();
  }
  const opts = state.convExportOpts;
  let healthReportCache = null;
  let anomalousByFile = new Map();

  root.innerHTML = `
    <h1>${t('会话库')}</h1>
    <p class="page-sub">${t('本地会话只读全文检索、子代理嵌套浏览与可读导出（Markdown / JSON）')}</p>
    <div id="conv-summary"></div>
    <div class="card">
      <div class="conv-toolbar">
        <input type="text" id="conv-query" placeholder="${t('全文搜索对话内容、思考、工具调用或会话 ID…')}" value="${escapeHtml(state.convQuery || '')}" style="width:280px" />
        <select id="conv-model-filter" aria-label="${t('模型筛选')}">
          <option value="all">${t('全部模型')}</option>
        </select>
        <select id="conv-time-filter" aria-label="${t('时间范围')}">
          <option value="all" ${timeFilter === 'all' ? 'selected' : ''}>${t('全部时间')}</option>
          <option value="24h" ${timeFilter === '24h' ? 'selected' : ''}>${t('最近 24 小时')}</option>
          <option value="7d" ${timeFilter === '7d' ? 'selected' : ''}>${t('最近 7 天')}</option>
          <option value="30d" ${timeFilter === '30d' ? 'selected' : ''}>${t('最近 30 天')}</option>
          <option value="90d" ${timeFilter === '90d' ? 'selected' : ''}>${t('最近 90 天')}</option>
        </select>
        <select id="conv-subagent-filter" aria-label="${t('子代理筛选')}">
          <option value="all" ${subagentFilter === 'all' ? 'selected' : ''}>${t('全部会话')}</option>
          <option value="only" ${subagentFilter === 'only' ? 'selected' : ''}>${t('仅含子代理')}</option>
          <option value="none" ${subagentFilter === 'none' ? 'selected' : ''}>${t('不含子代理')}</option>
        </select>
        <select id="conv-sort" aria-label="${t('排序方式')}">
          <option value="recent" ${sortKey === 'recent' ? 'selected' : ''}>${t('按最近活动')}</option>
          <option value="tokens" ${sortKey === 'tokens' ? 'selected' : ''}>${t('按 Token 最多')}</option>
          <option value="requests" ${sortKey === 'requests' ? 'selected' : ''}>${t('按请求数最多')}</option>
          <option value="size" ${sortKey === 'size' ? 'selected' : ''}>${t('按体积最大')}</option>
        </select>
        <button class="btn small" id="conv-search">${t('搜索')}</button>
        <div style="flex:1"></div>
        <button class="btn small" id="conv-health-scan">${t('异常会话体检')}</button>
        <span id="conv-health-badge" style="display:none;"></span>
        <button class="btn small" id="conv-reload">${t('重新加载')}</button>
      </div>
      <div class="conv-export-bar">
        <label class="conv-opt-label"><input type="checkbox" id="conv-opt-thinking" ${opts.includeThinking ? 'checked' : ''} /> ${t('包含思考摘要')}</label>
        <label class="conv-opt-label"><input type="checkbox" id="conv-opt-collapse" ${opts.collapseToolOutput ? 'checked' : ''} /> ${t('折叠工具输出')}</label>
        <label class="conv-opt-label"><input type="checkbox" id="conv-opt-subagents" ${opts.includeSubagents ? 'checked' : ''} /> ${t('展开子代理')}</label>
        <label class="conv-opt-label"><input type="checkbox" id="conv-opt-redact" ${opts.redactPrivacy ? 'checked' : ''} /> ${t('隐私脱敏')}</label>
        <div style="flex:1"></div>
        <span id="conv-toast" class="conv-toast"></span>
        <span id="conv-selected-count" style="color:var(--fg-muted);">${t('已选')} 0</span>
        <button class="btn small" id="conv-batch-copy" disabled>${t('复制所选 MD')}</button>
        <button class="btn small" id="conv-batch-md" disabled>${t('批量导出 MD')}</button>
        <button class="btn small" id="conv-batch-json" disabled>${t('批量导出 JSON')}</button>
      </div>
      <div id="conv-list" style="margin-top:12px;"></div>
    </div>`;

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const node = el('conv-toast');
    if (!node) return;
    node.textContent = msg;
    node.className = isError ? 'conv-toast err' : 'conv-toast';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (node.textContent === msg) node.textContent = '';
    }, 3000);
  }

  function currentExportOptions(format, mode) {
    return {
      format,
      mode,
      includeThinking: state.convExportOpts.includeThinking,
      collapseToolOutput: state.convExportOpts.collapseToolOutput,
      includeSubagents: state.convExportOpts.includeSubagents,
      redactPrivacy: state.convExportOpts.redactPrivacy,
    };
  }

  async function runExport(files, format, mode) {
    try {
      const res = await invoke('conversations_export', {
        files,
        ...currentExportOptions(format, mode),
      });
      if (mode === 'clipboard') {
        showToast(t('已复制到剪贴板'));
      } else if (res && res.saved && !res.canceled) {
        showToast(t('已保存导出文件'));
        flashExport?.();
      }
    } catch (error) {
      showToast(`${t('导出失败')}: ${error.message || ''}`, true);
    }
  }

  function syncSelectionUi() {
    const count = state.convSelected.size;
    const countEl = el('conv-selected-count');
    if (countEl) countEl.textContent = `${t('已选')} ${count}`;
    for (const id of ['conv-batch-copy', 'conv-batch-md', 'conv-batch-json']) {
      const btn = el(id);
      if (btn) btn.disabled = count === 0;
    }
  }

  function closeConvModal() {
    convDetail.open = false;
    el('conv-mask')?.remove();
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
            <button class="btn small" id="conv-modal-xray">${t('上下文透视')}</button>
            <button class="btn small" id="conv-modal-handoff">${t('智能交接')}</button>
            <button class="btn small" id="conv-modal-copy-md">${t('复制 MD')}</button>
            <button class="btn small" id="conv-export">${t('导出 Markdown')}</button>
            <button class="btn small" id="conv-modal-export-json">${t('导出 JSON')}</button>
            <button class="btn small" id="conv-close">${t('关闭')}</button>
          </div>
        </div>
        <div class="modal-body" id="conv-body"></div>
      </div>`;
    document.body.appendChild(mask);
    mask.addEventListener('click', e => { if (e.target === mask) closeConvModal(); });
    el('conv-close').onclick = () => closeConvModal();
    el('conv-modal-xray').onclick = () => {
      if (!convDetail.file) return;
      openHandoffDrawer({
        convId: convDetail.file.replace(/\.db$/i, ''),
        file: convDetail.file,
        tab: 'xray',
      });
    };
    el('conv-modal-handoff').onclick = () => {
      if (!convDetail.file) return;
      openHandoffDrawer({
        convId: convDetail.file.replace(/\.db$/i, ''),
        file: convDetail.file,
        tab: 'handoff',
      });
    };
    el('conv-modal-copy-md').onclick = () => runWithSpinner('conv-modal-copy-md', () => runExport([convDetail.file], 'markdown', 'clipboard'));
    el('conv-export').onclick = () => runWithSpinner('conv-export', () => runExport([convDetail.file], 'markdown', 'save'));
    el('conv-modal-export-json').onclick = () => runWithSpinner('conv-modal-export-json', () => runExport([convDetail.file], 'json', 'save'));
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
    const { totalTokens, totalUsd, cacheHitRate } = summarizeEvents(convDetail.rows);
    const lowCacheWarn = cacheHitRate !== null && cacheHitRate < 40 && convDetail.rows.length >= 3;
    el('conv-body').innerHTML = `
      <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;margin-bottom:12px;font-size:12px;color:var(--fg-muted);">
        <span>${t('请求数')}: <b>${fmtTokens(convDetail.rows.length)}</b></span>
        <span>${t('Token 合计')}: <b>${fmtTokens(totalTokens)}</b></span>
        <span>${t('费用估算')}: <b>${fmtUsd(totalUsd)}</b></span>
        <span>${t('缓存命中率')}: <b>${cacheHitRate !== null ? cacheHitRate + '%' : '—'}</b></span>
        ${lowCacheWarn ? `<span class="badge free">${t('缓存命中偏低，建议缩短上下文或开启新会话')}</span>` : ''}
      </div>
      <table><thead><tr><th>${t('时间')}</th><th>${t('模型')}</th><th>${t('输入')}</th><th>${t('缓存读取')}</th><th>${t('缓存写入')}</th><th>${t('输出')}</th><th>${t('总计')}</th><th>${t('费用')}</th></tr></thead><tbody>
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

  async function renderConversationList() {
    const queryText = (state.convQuery || '').trim();
    const activeModel = state.convModel || 'all';
    const activeTime = state.convTime || 'all';
    const activeSubagent = state.convSubagent || 'all';
    const sinceTs = resolveSinceTs(activeTime);

    const [overviewRes, searchRes] = await Promise.all([
      invoke('conversations_list'),
      invoke('conversations_search', {
        query: queryText,
        model: activeModel !== 'all' ? activeModel : undefined,
        sinceTs,
        hasSubagents: activeSubagent,
        limit: 200,
        offset: 0,
        sync: true,
      }).catch(() => ({ search: null })),
    ]);

    const overviewList = Array.isArray(overviewRes.conversations) ? overviewRes.conversations : [];
    const overviewByFile = new Map(overviewList.map(c => [c.file, c]));
    const search = searchRes?.search ?? null;

    // 填充模型筛选下拉列表
    const modelSel = el('conv-model-filter');
    if (modelSel && search && Array.isArray(search.models)) {
      const prevVal = state.convModel || 'all';
      modelSel.innerHTML = `<option value="all">${t('全部模型')}</option>` +
        search.models.map(m => `<option value="${escapeHtml(m)}" ${m === prevVal ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('');
    }

    const hasActiveFilter = Boolean(queryText || activeModel !== 'all' || activeTime !== 'all' || activeSubagent !== 'all');
    let merged = [];
    if (search && Array.isArray(search.hits) && (hasActiveFilter || search.hits.length > 0)) {
      merged = search.hits.map(hit => {
        const ov = overviewByFile.get(hit.dbFile);
        return {
          file: hit.dbFile,
          convId: hit.convId,
          title: hit.title || hit.convId,
          sizeBytes: ov?.sizeBytes ?? hit.sizeBytes ?? 0,
          mtimeMs: ov?.mtimeMs ?? hit.mtimeMs ?? 0,
          requests: ov?.requests ?? hit.turnCount ?? 0,
          tokens: ov?.tokens || hit.totalTokens || 0,
          lastTs: ov?.lastTs || hit.lastTs || 0,
          models: ov?.models ?? (hit.models?.length ?? 0),
          primaryModel: hit.primaryModel || '',
          hasSubagents: hit.hasSubagents === true,
          subagentCount: hit.subagentCount ?? 0,
          matchCount: hit.matchCount ?? 0,
          snippetText: hit.snippetText || '',
          snippetHtml: hit.snippetHtml || '',
        };
      });
    } else {
      const qLower = queryText.toLowerCase();
      merged = (qLower ? overviewList.filter(c => String(c.file).toLowerCase().includes(qLower)) : overviewList).map(c => ({
        ...c,
        convId: String(c.file).replace(/\.db$/i, ''),
        title: String(c.file).replace(/\.db$/i, ''),
        primaryModel: '',
        hasSubagents: false,
        subagentCount: 0,
        matchCount: 0,
        snippetText: '',
        snippetHtml: '',
      }));
    }

    const list = queryText ? merged : sortConversations(merged, state.convSort || 'recent');
    const visibleFiles = new Set(list.slice(0, 200).map(c => c.file));
    for (const f of [...state.convSelected]) {
      if (!visibleFiles.has(f)) state.convSelected.delete(f);
    }
    syncSelectionUi();

    const totalTokens = list.reduce((n, c) => n + Number(c.tokens ?? 0), 0);
    const totalRequests = list.reduce((n, c) => n + Number(c.requests ?? 0), 0);
    const totalBytes = list.reduce((n, c) => n + Number(c.sizeBytes ?? 0), 0);
    const totalIndexed = search?.indexedCount ?? overviewList.length;
    const summaryEl = el('conv-summary');
    if (summaryEl) {
      summaryEl.innerHTML = (overviewList.length || totalIndexed) ? `
        <div class="grid cols-4" style="margin-bottom:14px;">
          <div class="card metric"><div class="label">${t('会话总数')}</div><div class="value">${fmtTokens(list.length)}</div><div class="hint">${hasActiveFilter ? `${t('总计')} ${fmtTokens(totalIndexed)}` : t('全文索引已同步')}</div></div>
          <div class="card metric"><div class="label">${t('Token 合计')}</div><div class="value">${fmtTokens(totalTokens)}</div><div class="hint">${t('按当前筛选聚合')}</div></div>
          <div class="card metric"><div class="label">${t('请求数')}</div><div class="value">${fmtTokens(totalRequests)}</div><div class="hint">${t('累计调用次数')}</div></div>
          <div class="card metric"><div class="label">${t('磁盘占用')}</div><div class="value">${fmtBytes(totalBytes)}</div><div class="hint">${t('会话数据库总大小')}</div></div>
        </div>` : '';
    }

    const box = el('conv-list');
    if (!list.length) {
      box.innerHTML = `<div class="empty">${(overviewList.length || totalIndexed) ? t('没有匹配的会话') : t('未发现会话数据库 — Antigravity 首次对话后会生成')}</div>`;
      return;
    }

    const rows = list.slice(0, 200);
    const allChecked = rows.length > 0 && rows.every(c => state.convSelected.has(c.file));
    box.innerHTML = `<table><thead><tr>
      <th style="width:28px"><input type="checkbox" id="conv-select-all" aria-label="${t('全选')}" ${allChecked ? 'checked' : ''} /></th>
      <th>${t('会话')}</th>
      <th>${t('大小')}</th>
      <th>${t('请求数')}</th>
      <th>${t('Token')}</th>
      <th>${t('模型')}</th>
      <th>${t('最近活动')}</th>
      <th>${t('操作')}</th>
    </tr></thead><tbody>
      ${rows.map(c => {
        const checked = state.convSelected.has(c.file) ? 'checked' : '';
        const shortId = String(c.convId || c.file.replace(/\.db$/i, '')).slice(0, 13);
        const titleDisplay = c.title && c.title !== c.convId ? c.title : `${shortId}…`;
        const healthItem = anomalousByFile.get(c.file) || anomalousByFile.get(`${c.convId}.db`) || null;
        const healthBadgeHtml = healthItem
          ? ` <span class="badge ${healthItem.status === 'corrupted' ? 'culprit-bust' : 'warn'}" title="${escapeHtml(healthItem.issues?.[0]?.messageZh || t('检测到异常会话，建议只读抢救'))}">${healthItem.status === 'corrupted' ? t('损坏待抢救') : t('异常告警')}</span>`
          : '';
        const snippetBlock = (queryText || c.snippetText)
          ? `<div class="conv-snippet">${renderSafeHighlightHtml(c.snippetHtml, c.snippetText)}</div>`
          : '';
        return `<tr>
          <td><input type="checkbox" class="conv-row-check" data-file="${escapeHtml(c.file)}" ${checked} /></td>
          <td class="conv-title-cell">
            <div class="conv-title-line" title="${escapeHtml(c.file)}">${escapeHtml(titleDisplay)}${conversationBadges(c, langIsEn)}${healthBadgeHtml}</div>
            <div class="conv-meta-line">
              <span class="mono">${escapeHtml(shortId)}…</span>
              ${c.primaryModel ? `<span class="mono">${escapeHtml(c.primaryModel)}</span>` : ''}
            </div>
            ${snippetBlock}
          </td>
          <td>${fmtBytes(c.sizeBytes)}</td>
          <td>${fmtTokens(c.requests)}</td>
          <td>${fmtTokens(c.tokens)}</td>
          <td>${fmtTokens(c.models)}</td>
          <td>${c.lastTs ? fmtTime(c.lastTs) : (c.mtimeMs ? fmtTime(Math.floor(c.mtimeMs / 1000)) : '—')}</td>
          <td>
            <div class="conv-actions">
              <button class="btn small conv-xray" data-file="${escapeHtml(c.file)}" data-conv-id="${escapeHtml(c.convId)}" data-title="${escapeHtml(titleDisplay)}">${t('上下文透视')}</button>
              <button class="btn small conv-handoff" data-file="${escapeHtml(c.file)}" data-conv-id="${escapeHtml(c.convId)}" data-title="${escapeHtml(titleDisplay)}">${t('智能交接')}</button>
              <button class="btn small conv-rescue" data-file="${escapeHtml(c.file)}" data-conv-id="${escapeHtml(c.convId)}" data-title="${escapeHtml(titleDisplay)}">${t('只读抢救')}</button>
              <button class="btn small conv-copy-md" data-file="${escapeHtml(c.file)}">${t('复制 MD')}</button>
              <button class="btn small conv-export-md" data-file="${escapeHtml(c.file)}">MD</button>
              <button class="btn small conv-export-json" data-file="${escapeHtml(c.file)}">JSON</button>
              <button class="btn small conv-open" data-file="${escapeHtml(c.file)}">${t('明细…')}</button>
            </div>
          </td>
        </tr>`;
      }).join('')}
    </tbody></table>
    ${list.length > 200 ? `<div class="empty">${t('仅显示最近')} 200 ${t('个会话')}</div>` : ''}`;

    const selectAll = el('conv-select-all');
    if (selectAll) {
      selectAll.onchange = () => {
        for (const c of rows) {
          if (selectAll.checked) state.convSelected.add(c.file);
          else state.convSelected.delete(c.file);
        }
        for (const cb of box.querySelectorAll('.conv-row-check')) {
          cb.checked = selectAll.checked;
        }
        syncSelectionUi();
      };
    }

    for (const cb of box.querySelectorAll('.conv-row-check')) {
      cb.onchange = () => {
        const f = cb.dataset.file;
        if (cb.checked) state.convSelected.add(f);
        else state.convSelected.delete(f);
        if (selectAll) selectAll.checked = rows.length > 0 && rows.every(c => state.convSelected.has(c.file));
        syncSelectionUi();
      };
    }
    for (const btn of box.querySelectorAll('.conv-xray')) {
      btn.onclick = () => openHandoffDrawer({
        convId: btn.dataset.convId,
        file: btn.dataset.file,
        title: btn.dataset.title,
        tab: 'xray',
      });
    }
    for (const btn of box.querySelectorAll('.conv-handoff')) {
      btn.onclick = () => openHandoffDrawer({
        convId: btn.dataset.convId,
        file: btn.dataset.file,
        title: btn.dataset.title,
        tab: 'handoff',
      });
    }
    for (const btn of box.querySelectorAll('.conv-rescue')) {
      btn.onclick = () => openSessionRescueModal({
        convId: btn.dataset.convId,
        file: btn.dataset.file,
        title: btn.dataset.title,
        invokeFn: invoke,
      });
    }
    for (const btn of box.querySelectorAll('.conv-copy-md')) {
      btn.onclick = () => runWithSpinner(null, () => runExport([btn.dataset.file], 'markdown', 'clipboard'));
    }
    for (const btn of box.querySelectorAll('.conv-export-md')) {
      btn.onclick = () => runWithSpinner(null, () => runExport([btn.dataset.file], 'markdown', 'save'));
    }
    for (const btn of box.querySelectorAll('.conv-export-json')) {
      btn.onclick = () => runWithSpinner(null, () => runExport([btn.dataset.file], 'json', 'save'));
    }
    for (const btn of box.querySelectorAll('.conv-open')) {
      btn.onclick = () => runWithSpinner(null, () => openConversationDetail(btn.dataset.file));
    }
  }

  // 选项开关绑定
  el('conv-opt-thinking').onchange = () => { state.convExportOpts.includeThinking = el('conv-opt-thinking').checked; };
  el('conv-opt-collapse').onchange = () => { state.convExportOpts.collapseToolOutput = el('conv-opt-collapse').checked; };
  el('conv-opt-subagents').onchange = () => { state.convExportOpts.includeSubagents = el('conv-opt-subagents').checked; };
  el('conv-opt-redact').onchange = () => { state.convExportOpts.redactPrivacy = el('conv-opt-redact').checked; };

  // 批量导出按钮绑定
  el('conv-batch-copy').onclick = () => runWithSpinner('conv-batch-copy', () => runExport([...state.convSelected], 'markdown', 'clipboard'));
  el('conv-batch-md').onclick = () => runWithSpinner('conv-batch-md', () => runExport([...state.convSelected], 'markdown', 'save'));
  el('conv-batch-json').onclick = () => runWithSpinner('conv-batch-json', () => runExport([...state.convSelected], 'json', 'save'));

  // 搜索与筛选绑定
  el('conv-search').onclick = () => runWithSpinner('conv-search', async () => {
    state.convQuery = el('conv-query').value.trim();
    await renderConversationList();
  });
  el('conv-model-filter').onchange = () => runWithSpinner('conv-model-filter', async () => {
    state.convModel = el('conv-model-filter').value;
    await renderConversationList();
  });
  el('conv-time-filter').onchange = () => runWithSpinner('conv-time-filter', async () => {
    state.convTime = el('conv-time-filter').value;
    await renderConversationList();
  });
  el('conv-subagent-filter').onchange = () => runWithSpinner('conv-subagent-filter', async () => {
    state.convSubagent = el('conv-subagent-filter').value;
    await renderConversationList();
  });
  el('conv-sort').onchange = () => runWithSpinner('conv-sort', async () => {
    state.convSort = el('conv-sort').value;
    await renderConversationList();
  });
  el('conv-query').addEventListener('keydown', e => { if (e.key === 'Enter') el('conv-search').click(); });

  const renderHealthBadge = (report) => {
    const badgeEl = el('conv-health-badge');
    if (!badgeEl) return;
    if (!report) {
      badgeEl.style.display = 'none';
      badgeEl.innerHTML = '';
      return;
    }
    const anomalyCount = Number(report.corruptedCount ?? 0) + Number(report.warningCount ?? 0);
    if (anomalyCount > 0) {
      const cls = Number(report.corruptedCount ?? 0) > 0 ? 'badge culprit-bust' : 'badge warn';
      badgeEl.style.display = 'inline-flex';
      badgeEl.innerHTML = `<button type="button" class="${cls}" id="conv-health-alert-btn" style="cursor:pointer;border:none;">${escapeHtml(`${t('发现异常会话')} ${anomalyCount}`)}</button>`;
      const alertBtn = el('conv-health-alert-btn');
      if (alertBtn) {
        alertBtn.onclick = () => openSessionRescueModal({
          mode: 'scan',
          initialHealthReport: healthReportCache,
          invokeFn: invoke,
        });
      }
    } else {
      badgeEl.style.display = 'none';
      badgeEl.innerHTML = '';
    }
  };

  const refreshHealthScan = async ({ rerenderList = false } = {}) => {
    try {
      const res = await invoke('session_rescue_scan_health', {});
      const report = res?.health ?? null;
      healthReportCache = report;
      anomalousByFile = new Map();
      for (const item of report?.items ?? []) {
        if (item && item.status && item.status !== 'healthy') {
          if (item.dbFile) anomalousByFile.set(item.dbFile, item);
          if (item.convId) anomalousByFile.set(`${item.convId}.db`, item);
        }
      }
      renderHealthBadge(report);
      if (rerenderList && anomalousByFile.size > 0) {
        await renderConversationList();
      }
    } catch {
      // 健康体检失败不阻断会话库主列表展示
    }
  };

  el('conv-health-scan').onclick = () => openSessionRescueModal({
    mode: 'scan',
    initialHealthReport: healthReportCache,
    invokeFn: invoke,
  });

  el('conv-reload').onclick = () => runWithSpinner('conv-reload', async () => {
    await renderConversationList();
    void refreshHealthScan({ rerenderList: false });
  });

  await renderConversationList();
  void refreshHealthScan({ rerenderList: true });
}
