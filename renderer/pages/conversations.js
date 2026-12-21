// AntigravityBox — Conversations 页面模块（会话库，只读浏览 + 排序 + 缓存效率诊断）。
import { invoke, fmtTokens, fmtUsd, fmtTime, fmtBytes, escapeHtml } from '../common.js';
import { t } from '../i18n.js';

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
  return tags.length ? ' ' + tags.join(' ') : '';
}

function conversationMarkdown(file, events) {
  const { totalTokens, totalUsd, cacheHitRate } = summarizeEvents(events);
  const head = [
    `# ${t('会话')} ${file}`,
    '',
    `- ${t('导出时间')}:${new Date().toLocaleString()}`,
    `- ${t('请求数')}:${events.length}`,
    `- ${t('Token 合计')}:${totalTokens}`,
    `- ${t('费用估算')}:${'$' + totalUsd.toFixed(4)}`,
    ...(cacheHitRate !== null ? [`- ${t('缓存命中率')}:${cacheHitRate}%`] : []),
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

export async function renderConversationsPage({ state, el, langIsEn, runWithSpinner, flashExport }) {
  const root = el('page-conversations');
  const sortKey = state.convSort || 'recent';
  root.innerHTML = `
    <h1>${t('会话库')}</h1>
    <p class="page-sub">${t('本地会话数据库只读浏览 · 指标脱敏,不含对话内容')}</p>
    <div id="conv-summary"></div>
    <div class="card">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        <input type="text" id="conv-query" placeholder="${t('按会话 ID 搜索…')}" value="${escapeHtml(state.convQuery || '')}" style="width:260px" />
        <select id="conv-sort" aria-label="${t('排序方式')}">
          <option value="recent" ${sortKey === 'recent' ? 'selected' : ''}>${t('按最近活动')}</option>
          <option value="tokens" ${sortKey === 'tokens' ? 'selected' : ''}>${t('按 Token 最多')}</option>
          <option value="requests" ${sortKey === 'requests' ? 'selected' : ''}>${t('按请求数最多')}</option>
          <option value="size" ${sortKey === 'size' ? 'selected' : ''}>${t('按体积最大')}</option>
        </select>
        <button class="btn small" id="conv-search">${t('搜索')}</button>
        <div style="flex:1"></div>
        <button class="btn small" id="conv-reload">${t('重新加载')}</button>
      </div>
      <div id="conv-list" style="margin-top:12px;"></div>
    </div>`;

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
    const res = await invoke('conversations_list');
    const all = Array.isArray(res.conversations) ? res.conversations : [];
    const q = (state.convQuery || '').toLowerCase();
    const filtered = q ? all.filter(c => String(c.file).toLowerCase().includes(q)) : all;
    const list = sortConversations(filtered, state.convSort || 'recent');

    const totalTokens = list.reduce((n, c) => n + Number(c.tokens ?? 0), 0);
    const totalRequests = list.reduce((n, c) => n + Number(c.requests ?? 0), 0);
    const totalBytes = list.reduce((n, c) => n + Number(c.sizeBytes ?? 0), 0);
    const summaryEl = el('conv-summary');
    if (summaryEl) {
      summaryEl.innerHTML = all.length ? `
        <div class="grid cols-4" style="margin-bottom:14px;">
          <div class="card metric"><div class="label">${t('会话总数')}</div><div class="value">${fmtTokens(list.length)}</div><div class="hint">${q ? `${t('总计')} ${fmtTokens(all.length)}` : t('本地只读索引')}</div></div>
          <div class="card metric"><div class="label">${t('Token 合计')}</div><div class="value">${fmtTokens(totalTokens)}</div><div class="hint">${t('按当前筛选聚合')}</div></div>
          <div class="card metric"><div class="label">${t('请求数')}</div><div class="value">${fmtTokens(totalRequests)}</div><div class="hint">${t('累计调用次数')}</div></div>
          <div class="card metric"><div class="label">${t('磁盘占用')}</div><div class="value">${fmtBytes(totalBytes)}</div><div class="hint">${t('会话数据库总大小')}</div></div>
        </div>` : '';
    }

    const box = el('conv-list');
    if (!list.length) {
      box.innerHTML = `<div class="empty">${all.length ? t('没有匹配的会话') : t('未发现会话数据库 — Antigravity 首次对话后会生成')}</div>`;
      return;
    }
    box.innerHTML = `<table><thead><tr><th>${t('会话')}</th><th>${t('大小')}</th><th>${t('请求数')}</th><th>${t('Token')}</th><th>${t('模型')}</th><th>${t('最近活动')}</th><th></th></tr></thead><tbody>
      ${list.slice(0, 200).map(c => `<tr>
        <td class="mono" title="${escapeHtml(c.file)}">${escapeHtml(String(c.file).replace(/\.db$/, '').slice(0, 13))}…${conversationBadges(c, langIsEn)}</td>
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

  el('conv-search').onclick = () => runWithSpinner('conv-search', async () => {
    state.convQuery = el('conv-query').value.trim();
    await renderConversationList();
  });
  el('conv-sort').onchange = () => runWithSpinner('conv-sort', async () => {
    state.convSort = el('conv-sort').value;
    await renderConversationList();
  });
  el('conv-query').addEventListener('keydown', e => { if (e.key === 'Enter') el('conv-search').click(); });
  el('conv-reload').onclick = () => runWithSpinner('conv-reload', renderConversationList);
  await renderConversationList();
}
