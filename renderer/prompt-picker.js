// AntigravityBox — 轻量快捷 Prompt 片段浮窗（P1-4：键盘优先模糊搜索 + 变量填空 + 安全填入/自动回退剪贴板，绝不自动发送）。
import { invoke, escapeHtml } from './common.js';
import { t, setLanguage } from './i18n.js';
import { extractVariablesClient, renderTemplateClient } from './pages/prompts.js';

const el = id => document.getElementById(id);

let templates = [];
let selectedIndex = 0;
let activeTemplate = null;
let activeValues = Object.create(null);
let openContext = {};
let toastTimer = null;
let searchTimer = null;

function applyStaticLabels() {
  document.title = `AntigravityBox ${t('Prompt 片段浮窗')}`;
  el('picker-search').placeholder = t('模糊搜索 Prompt 模板、标签或分类…');
  el('picker-hint').textContent = t('↑↓ 选择 · Enter 填入 · Shift+Enter 复制 · Esc 关闭');
  el('picker-safe-tag').textContent = t('绝不自动发送');
  el('picker-var-back').textContent = `← ${t('返回')}`;
  el('picker-var-preview-label').textContent = t('实时预览');
  el('picker-var-safe-note').textContent = t('仅填充纯文本，绝不自动发送');
  el('picker-var-copy').textContent = t('复制');
  el('picker-var-insert').textContent = t('填入 Antigravity');
}

function showToast(message, autoCloseMs = 0) {
  const box = el('picker-toast');
  if (!box) return;
  clearTimeout(toastTimer);
  box.textContent = message;
  box.hidden = false;
  if (autoCloseMs > 0) {
    toastTimer = setTimeout(() => {
      box.hidden = true;
      void invoke('prompts_close_picker');
    }, autoCloseMs);
  } else {
    toastTimer = setTimeout(() => { box.hidden = true; }, 2400);
  }
}

function renderList() {
  const listEl = el('picker-list');
  if (!listEl) return;
  if (!templates.length) {
    listEl.innerHTML = `<div class="empty" style="padding:32px 16px;">${t('未找到匹配的 Prompt 模板')}</div>`;
    return;
  }
  if (selectedIndex >= templates.length) selectedIndex = templates.length - 1;
  if (selectedIndex < 0) selectedIndex = 0;

  listEl.innerHTML = templates.map((tpl, idx) => {
    const vars = Array.isArray(tpl.variables) ? tpl.variables : extractVariablesClient(tpl.content);
    const firstLine = String(tpl.content || '').replace(/\s+/g, ' ').trim().slice(0, 110);
    return `
      <div class="picker-item ${idx === selectedIndex ? 'active' : ''}" role="option" aria-selected="${idx === selectedIndex ? 'true' : 'false'}" data-idx="${idx}">
        <div class="picker-item-top">
          ${tpl.pinned ? '<span class="picker-pin" aria-hidden="true">📌</span>' : ''}
          <span class="picker-item-title">${escapeHtml(tpl.title)}</span>
          <span class="badge">${escapeHtml(tpl.category)}</span>
          ${vars.length ? `<span class="prompt-var-chip small">${vars.length} ${t('个变量')}</span>` : ''}
        </div>
        <div class="picker-item-preview">${escapeHtml(firstLine)}</div>
      </div>
    `;
  }).join('');

  for (const row of listEl.querySelectorAll('.picker-item')) {
    row.addEventListener('mouseenter', () => {
      const idx = Number(row.dataset.idx);
      if (Number.isInteger(idx) && idx !== selectedIndex) {
        selectedIndex = idx;
        updateActiveRow();
      }
    });
    row.addEventListener('click', () => {
      const idx = Number(row.dataset.idx);
      if (Number.isInteger(idx)) {
        selectedIndex = idx;
        void chooseCurrent('auto');
      }
    });
  }
  scrollSelectedIntoView();
}

function updateActiveRow() {
  const rows = el('picker-list')?.querySelectorAll('.picker-item') || [];
  rows.forEach((row, idx) => {
    const isAct = idx === selectedIndex;
    row.classList.toggle('active', isAct);
    row.setAttribute('aria-selected', isAct ? 'true' : 'false');
  });
  scrollSelectedIntoView();
}

function scrollSelectedIntoView() {
  const active = el('picker-list')?.querySelector('.picker-item.active');
  active?.scrollIntoView?.({ block: 'nearest' });
}

function showListView() {
  activeTemplate = null;
  el('picker-var-view').hidden = true;
  el('picker-list-view').hidden = false;
  el('picker-search-bar').hidden = false;
  el('picker-search').focus();
}

function openVarView(tpl) {
  activeTemplate = tpl;
  activeValues = Object.create(null);
  const vars = extractVariablesClient(tpl.content);
  for (const v of vars) activeValues[v.name] = v.hasDefault ? v.defaultValue : '';

  el('picker-search-bar').hidden = true;
  el('picker-list-view').hidden = true;
  el('picker-var-view').hidden = false;
  el('picker-var-title').textContent = tpl.title;

  const fieldsEl = el('picker-var-fields');
  fieldsEl.innerHTML = vars.map((v, idx) => `
    <label class="prompt-field-label">
      <span>{{${escapeHtml(v.name)}}}${v.hasDefault ? ` <small style="color:var(--fg-muted)">(${t('默认')}: ${escapeHtml(v.defaultValue)})</small>` : ''}</span>
      <input type="text" class="prompt-var-input" data-var-idx="${idx}" value="${escapeHtml(v.hasDefault ? v.defaultValue : '')}" placeholder="${escapeHtml(v.hasDefault ? v.defaultValue : t('请输入变量值…'))}" />
    </label>
  `).join('');

  const updatePreview = () => {
    el('picker-var-preview').textContent = renderTemplateClient(tpl.content, activeValues);
  };
  updatePreview();

  const inputs = [...fieldsEl.querySelectorAll('.prompt-var-input')];
  inputs.forEach((inp, idx) => {
    const spec = vars[idx];
    inp.addEventListener('input', () => {
      activeValues[spec.name] = inp.value;
      updatePreview();
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        showListView();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || idx === inputs.length - 1)) {
        e.preventDefault();
        void deliverTemplate(tpl, { ...activeValues }, e.shiftKey ? 'clipboard' : 'auto');
      } else if (e.key === 'Enter' && inputs[idx + 1]) {
        e.preventDefault();
        inputs[idx + 1].focus();
      }
    });
  });
  if (inputs[0]) {
    inputs[0].focus();
    inputs[0].select?.();
  }
}

async function deliverTemplate(tpl, variables, mode) {
  try {
    const res = await invoke('prompts_insert', {
      id: tpl.id,
      variables: variables || undefined,
      mode,
      ...(openContext.targetId ? { targetId: openContext.targetId } : {}),
      ...(openContext.paneSlotId ? { paneSlotId: openContext.paneSlotId } : {}),
    });
    if (res.mode === 'inserted') {
      showToast(t('已安全填入 Antigravity 输入框（未自动发送）'), 650);
    } else {
      showToast(t('已复制到剪贴板，请按 Ctrl+V 粘贴'), 1150);
    }
  } catch (err) {
    showToast(`${t('操作失败:')}${err?.message || String(err)}`, 0);
  }
}

async function chooseCurrent(mode) {
  const tpl = templates[selectedIndex];
  if (!tpl) return;
  const vars = extractVariablesClient(tpl.content);
  if (vars.length > 0) {
    openVarView(tpl);
    return;
  }
  await deliverTemplate(tpl, null, mode);
}

async function loadTemplates(query = '') {
  try {
    const res = await invoke('prompts_list', { query: query.trim() || undefined });
    templates = Array.isArray(res.templates) ? res.templates : [];
    selectedIndex = 0;
    renderList();
  } catch (err) {
    showToast(`${t('操作失败:')}${err?.message || String(err)}`, 0);
  }
}

async function syncLanguageAndReload(ctx = {}) {
  openContext = ctx && typeof ctx === 'object' ? ctx : {};
  try {
    const cfg = await invoke('config_get');
    setLanguage(cfg?.language ?? 'system');
  } catch {}
  applyStaticLabels();
  el('picker-toast').hidden = true;
  el('picker-search').value = '';
  showListView();
  await loadTemplates('');
  el('picker-search').focus();
}

el('picker-close').onclick = () => { void invoke('prompts_close_picker'); };
el('picker-var-back').onclick = () => showListView();
el('picker-var-insert').onclick = () => {
  if (activeTemplate) void deliverTemplate(activeTemplate, { ...activeValues }, 'auto');
};
el('picker-var-copy').onclick = () => {
  if (activeTemplate) void deliverTemplate(activeTemplate, { ...activeValues }, 'clipboard');
};

el('picker-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void loadTemplates(el('picker-search').value); }, 90);
});

document.addEventListener('keydown', (e) => {
  if (activeTemplate) {
    if (e.key === 'Escape') {
      e.preventDefault();
      showListView();
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    void invoke('prompts_close_picker');
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (templates.length) {
      selectedIndex = (selectedIndex + 1) % templates.length;
      updateActiveRow();
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (templates.length) {
      selectedIndex = (selectedIndex - 1 + templates.length) % templates.length;
      updateActiveRow();
    }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    void chooseCurrent(e.shiftKey ? 'clipboard' : 'auto');
  }
});

window.agbox.onPromptPickerOpen?.((ctx) => {
  void syncLanguageAndReload(ctx);
});

await syncLanguageAndReload({});
