// AntigravityBox — 提示词库管理页（P1-4：分类/标签筛选、实时搜索、置顶、变量芯片实时预览、安全填入/剪贴板、JSON 导入导出）。
import { invoke, escapeHtml } from '../common.js';
import { t } from '../i18n.js';

const VAR_TOKEN_RE = /\{\{([^{}\r\n]+?)\}\}/g;

const PRESET_CATEGORIES = [
  { key: 'review', labelKey: '代码审查' },
  { key: 'refactor', labelKey: '安全重构' },
  { key: 'test', labelKey: '单元测试' },
  { key: 'debug', labelKey: '根因排查' },
  { key: 'handoff', labelKey: '会话交接' },
  { key: 'custom', labelKey: '自定义' },
];

export function extractVariablesClient(content) {
  if (typeof content !== 'string' || !content) return [];
  const seen = new Map();
  const ordered = [];
  VAR_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = VAR_TOKEN_RE.exec(content)) !== null) {
    const raw = match[1];
    const colonIdx = raw.indexOf(':');
    const name = (colonIdx >= 0 ? raw.slice(0, colonIdx) : raw).trim();
    if (!name || name.length > 64) continue;
    const hasDefault = colonIdx >= 0;
    const defaultValue = hasDefault ? raw.slice(colonIdx + 1).trim() : '';
    const existing = seen.get(name);
    if (!existing) {
      const spec = { name, defaultValue, hasDefault };
      seen.set(name, spec);
      ordered.push(spec);
    } else if (!existing.hasDefault && hasDefault) {
      existing.hasDefault = true;
      existing.defaultValue = defaultValue;
    }
  }
  return ordered;
}

export function renderTemplateClient(content, values) {
  const source = typeof content === 'string' ? content : '';
  const specs = extractVariablesClient(source);
  const specMap = new Map(specs.map(s => [s.name, s]));
  return source.replace(VAR_TOKEN_RE, (full, raw) => {
    const colonIdx = raw.indexOf(':');
    const name = (colonIdx >= 0 ? raw.slice(0, colonIdx) : raw).trim();
    if (!name) return full;
    const hasOwn = values && typeof values === 'object' && Object.prototype.hasOwnProperty.call(values, name);
    const provided = hasOwn && values[name] !== undefined && values[name] !== null ? String(values[name]) : '';
    if (provided.length > 0) return provided;
    if (colonIdx >= 0) return raw.slice(colonIdx + 1).trim();
    const spec = specMap.get(name);
    if (spec?.hasDefault) return spec.defaultValue;
    return full;
  });
}

function categoryDisplayLabel(cat) {
  const preset = PRESET_CATEGORIES.find(p => p.key === cat);
  return preset ? t(preset.labelKey) : cat;
}

function renderVariableChipsHtml(vars) {
  if (!vars || !vars.length) {
    return `<span class="prompt-var-empty">${t('未识别到变量占位符（支持 {{变量名}} 或 {{变量名:默认值}}）')}</span>`;
  }
  return vars.map(v => {
    const suffix = v.hasDefault ? `:${v.defaultValue}` : '';
    return `<span class="prompt-var-chip">{{${escapeHtml(v.name)}${suffix ? `<span class="prompt-var-def">${escapeHtml(suffix)}</span>` : ''}}}</span>`;
  }).join('');
}

export async function renderPromptsPage(ctx) {
  const { state, el, runWithSpinner } = ctx;
  const page = el('page-prompts');
  if (!page) return;

  if (!state.promptsFilter) {
    state.promptsFilter = { query: '', category: 'all', tag: '', pinnedOnly: false };
  }

  let listData = { templates: [], categories: [], tags: [], totalCount: 0 };
  let loadError = null;
  try {
    listData = await invoke('prompts_list', {
      query: state.promptsFilter.query || undefined,
      category: state.promptsFilter.category !== 'all' ? state.promptsFilter.category : undefined,
      tag: state.promptsFilter.tag || undefined,
      pinnedOnly: state.promptsFilter.pinnedOnly === true,
    });
  } catch (err) {
    loadError = err?.message || String(err);
  }

  const templates = Array.isArray(listData.templates) ? listData.templates : [];
  const categories = Array.isArray(listData.categories) ? listData.categories : PRESET_CATEGORIES.map(c => c.key);
  const tags = Array.isArray(listData.tags) ? listData.tags : [];
  const totalCount = Number(listData.totalCount ?? templates.length);
  const banner = state.promptsBanner || null;

  page.innerHTML = `
    <div class="page-head" style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
      <div>
        <h1>${t('提示词库')}</h1>
        <div class="sub">${t('纯本地 Prompt 模板库与变量片段；支持一键安全填入 Antigravity 输入框或自动回退剪贴板，绝不自动发送')}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn primary small" id="prompts-new-btn">+ ${t('新建模板')}</button>
        <button class="btn small" id="prompts-open-picker-btn">${t('唤起浮窗')}</button>
        <button class="btn small" id="prompts-import-btn">${t('导入 JSON…')}</button>
        <button class="btn small" id="prompts-export-btn">${t('导出 JSON…')}</button>
        <button class="btn small" id="prompts-restore-btn">${t('恢复默认模板')}</button>
      </div>
    </div>

    ${banner ? `<div class="${banner.type === 'error' ? 'error-box' : 'success-box'}" id="prompts-banner" style="margin-bottom:12px;">${escapeHtml(banner.message)}</div>` : ''}
    ${loadError ? `<div class="error-box" style="margin-bottom:12px;">${escapeHtml(loadError)}</div>` : ''}

    <div class="card" style="padding:14px 16px;">
      <div class="prompts-toolbar">
        <input type="text" id="prompts-search-input" class="prompts-search" value="${escapeHtml(state.promptsFilter.query)}" placeholder="${t('模糊搜索标题、标签、分类或内容…')}" />
        <select id="prompts-tag-filter" style="min-width:130px;">
          <option value="">${t('全部标签')}</option>
          ${tags.map(tag => `<option value="${escapeHtml(tag)}" ${state.promptsFilter.tag === tag ? 'selected' : ''}>#${escapeHtml(tag)}</option>`).join('')}
        </select>
        <label class="prompts-pin-filter">
          <input type="checkbox" id="prompts-pinned-only" ${state.promptsFilter.pinnedOnly ? 'checked' : ''} />
          <span>${t('仅看置顶')}</span>
        </label>
        <span style="font-size:12px;color:var(--fg-muted);margin-left:auto;">${t('共')} ${totalCount} ${t('条模板')}</span>
      </div>
      <div class="prompts-cat-bar" id="prompts-cat-bar">
        <button type="button" class="diag-chip ${state.promptsFilter.category === 'all' ? 'active' : ''}" data-cat="all">${t('全部')}</button>
        ${categories.map(cat => `
          <button type="button" class="diag-chip ${state.promptsFilter.category === cat ? 'active' : ''}" data-cat="${escapeHtml(cat)}">${escapeHtml(categoryDisplayLabel(cat))}</button>
        `).join('')}
      </div>
    </div>

    <div class="prompts-grid" id="prompts-list">
      ${templates.length === 0
        ? `<div class="card"><div class="empty">${t('暂无匹配的 Prompt 模板 — 可尝试清空筛选条件或点击「新建模板」')}</div></div>`
        : templates.map(tpl => {
            const vars = Array.isArray(tpl.variables) ? tpl.variables : extractVariablesClient(tpl.content);
            const previewText = String(tpl.content || '').slice(0, 260) + (String(tpl.content || '').length > 260 ? '…' : '');
            return `
              <div class="card prompt-card ${tpl.pinned ? 'is-pinned' : ''}" data-tpl-id="${escapeHtml(tpl.id)}">
                <div class="prompt-card-head">
                  <button type="button" class="icon-btn prompt-pin-btn ${tpl.pinned ? 'active' : ''}" data-pin-id="${escapeHtml(tpl.id)}" title="${tpl.pinned ? t('取消置顶') : t('置顶模板')}">${tpl.pinned ? '📌' : '📍'}</button>
                  <div class="prompt-card-title">${escapeHtml(tpl.title)}</div>
                  <span class="badge">${escapeHtml(categoryDisplayLabel(tpl.category))}</span>
                  <span class="prompt-use-count">${t('使用')} ${Number(tpl.useCount || 0)} ${t('次')}</span>
                </div>
                <div class="prompt-card-meta">
                  ${(tpl.tags || []).map(tag => `<span class="effort-chip">#${escapeHtml(tag)}</span>`).join('')}
                  ${vars.map(v => `<span class="prompt-var-chip small">{{${escapeHtml(v.name)}}}</span>`).join('')}
                </div>
                <pre class="prompt-card-preview">${escapeHtml(previewText)}</pre>
                <div class="prompt-card-actions">
                  <button type="button" class="btn small primary" data-use-id="${escapeHtml(tpl.id)}">${vars.length ? t('填空并填入') : t('填入 Antigravity')}</button>
                  <button type="button" class="btn small" data-copy-id="${escapeHtml(tpl.id)}">${t('复制')}</button>
                  <button type="button" class="btn small" data-edit-id="${escapeHtml(tpl.id)}">${t('编辑')}</button>
                  <button type="button" class="btn small danger" data-delete-id="${escapeHtml(tpl.id)}">${t('删除')}</button>
                </div>
              </div>
            `;
          }).join('')}
    </div>
  `;

  const setBanner = (type, message) => {
    state.promptsBanner = { type, message };
    clearTimeout(state._promptsBannerTimer);
    state._promptsBannerTimer = setTimeout(() => {
      state.promptsBanner = null;
      el('prompts-banner')?.remove();
    }, 5000);
  };

  const tplById = new Map(templates.map(item => [item.id, item]));

  async function executeInsert(tpl, variables, mode) {
    const res = await invoke('prompts_insert', {
      id: tpl.id,
      variables: variables || undefined,
      mode,
    });
    if (res.mode === 'inserted') {
      setBanner('success', `${t('已安全填入 Antigravity 输入框（未自动发送）')} · ${tpl.title}`);
    } else if (mode === 'clipboard') {
      setBanner('success', `${t('已复制到剪贴板，请按 Ctrl+V 粘贴')} · ${tpl.title}`);
    } else {
      setBanner('success', `${t('未检测到可写入的活动聊天框，已自动复制到剪贴板，请按 Ctrl+V 粘贴')} · ${tpl.title}`);
    }
    await renderPromptsPage(ctx);
  }

  function openVariableFillModal(tpl, defaultMode) {
    el('prompt-fill-mask')?.remove();
    const vars = extractVariablesClient(tpl.content);
    const values = Object.create(null);
    for (const v of vars) values[v.name] = v.hasDefault ? v.defaultValue : '';

    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.id = 'prompt-fill-mask';
    mask.innerHTML = `
      <div class="modal" style="max-width:640px;">
        <div class="modal-head">
          <h2>${escapeHtml(tpl.title)}</h2>
          <button type="button" class="btn small" id="prompt-fill-close">${t('关闭')}</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
          <div class="prompt-fill-fields">
            ${vars.map((v, idx) => `
              <label class="prompt-field-label">
                <span>{{${escapeHtml(v.name)}}}${v.hasDefault ? ` <small style="color:var(--fg-muted)">(${t('默认')}: ${escapeHtml(v.defaultValue)})</small>` : ''}</span>
                <input type="text" class="prompt-var-input" data-var-index="${idx}" value="${escapeHtml(v.hasDefault ? v.defaultValue : '')}" placeholder="${escapeHtml(v.hasDefault ? v.defaultValue : t('请输入变量值…'))}" />
              </label>
            `).join('')}
          </div>
          <div>
            <div style="font-size:12px;color:var(--fg-muted);margin-bottom:4px;">${t('实时渲染预览（纯字面替换，绝不自动发送）')}</div>
            <pre class="prompt-live-preview" id="prompt-fill-preview"></pre>
          </div>
        </div>
        <div class="modal-foot" style="justify-content:space-between;">
          <span style="font-size:11px;color:var(--fg-muted);">${t('仅填充文本到输入框，发送确认权完全归您')}</span>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn small" id="prompt-fill-copy">${t('复制到剪贴板')}</button>
            <button type="button" class="btn small primary" id="prompt-fill-insert">${t('填入 Antigravity')}</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(mask);

    const previewEl = el('prompt-fill-preview');
    const updatePreview = () => {
      if (previewEl) previewEl.textContent = renderTemplateClient(tpl.content, values);
    };
    updatePreview();

    const inputs = [...mask.querySelectorAll('.prompt-var-input')];
    inputs.forEach((inp, idx) => {
      const spec = vars[idx];
      inp.addEventListener('input', () => {
        values[spec.name] = inp.value;
        updatePreview();
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          el(defaultMode === 'clipboard' ? 'prompt-fill-copy' : 'prompt-fill-insert')?.click();
        } else if (e.key === 'Escape') {
          mask.remove();
        }
      });
    });
    if (inputs[0]) {
      inputs[0].focus();
      inputs[0].select?.();
    }

    mask.addEventListener('click', (e) => { if (e.target === mask) mask.remove(); });
    el('prompt-fill-close').onclick = () => mask.remove();
    el('prompt-fill-insert').onclick = async () => {
      mask.remove();
      try {
        await executeInsert(tpl, { ...values }, 'auto');
      } catch (err) {
        setBanner('error', `${t('操作失败:')}${err.message}`);
        await renderPromptsPage(ctx);
      }
    };
    el('prompt-fill-copy').onclick = async () => {
      mask.remove();
      try {
        await executeInsert(tpl, { ...values }, 'clipboard');
      } catch (err) {
        setBanner('error', `${t('操作失败:')}${err.message}`);
        await renderPromptsPage(ctx);
      }
    };
  }

  function openEditorModal(existingTpl) {
    el('prompt-editor-mask')?.remove();
    const isEdit = Boolean(existingTpl);
    const initialTitle = existingTpl?.title || '';
    const initialCategory = existingTpl?.category || 'review';
    const initialTags = Array.isArray(existingTpl?.tags) ? existingTpl.tags.join(', ') : '';
    const initialContent = existingTpl?.content || '';
    const initialPinned = existingTpl?.pinned === true;

    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.id = 'prompt-editor-mask';
    mask.innerHTML = `
      <div class="modal" style="max-width:680px;">
        <div class="modal-head">
          <h2>${isEdit ? t('编辑 Prompt 模板') : t('新建 Prompt 模板')}</h2>
          <button type="button" class="btn small" id="prompt-ed-close">${t('关闭')}</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
          <div class="prompt-ed-row">
            <label class="prompt-field-label" style="flex:2;">
              <span>${t('模板标题')}</span>
              <input type="text" id="prompt-ed-title" maxlength="120" value="${escapeHtml(initialTitle)}" placeholder="${t('例如：PR 安全审查清单')}" />
            </label>
            <label class="prompt-field-label" style="flex:1;">
              <span>${t('分类')}</span>
              <input type="text" id="prompt-ed-category" list="prompt-cat-presets" maxlength="48" value="${escapeHtml(initialCategory)}" placeholder="review / refactor / custom" />
              <datalist id="prompt-cat-presets">
                ${PRESET_CATEGORIES.map(c => `<option value="${escapeHtml(c.key)}">${escapeHtml(t(c.labelKey))}</option>`).join('')}
              </datalist>
            </label>
          </div>
          <div class="prompt-ed-row" style="align-items:flex-end;">
            <label class="prompt-field-label" style="flex:1;">
              <span>${t('标签（逗号分隔）')}</span>
              <input type="text" id="prompt-ed-tags" value="${escapeHtml(initialTags)}" placeholder="${t('例如：PR, 安全, 质量')}" />
            </label>
            <label class="prompts-pin-filter" style="padding-bottom:6px;">
              <input type="checkbox" id="prompt-ed-pinned" ${initialPinned ? 'checked' : ''} />
              <span>${t('置顶显示')}</span>
            </label>
          </div>
          <label class="prompt-field-label">
            <span>${t('模板内容（支持 {{变量名}} 或 {{变量名:默认值}}）')}</span>
            <textarea id="prompt-ed-content" rows="9" placeholder="${t('输入 Prompt 正文，可使用 {{目标模块}} 或 {{框架:node:test}} 定义变量占位符…')}">${escapeHtml(initialContent)}</textarea>
          </label>
          <div class="prompt-vars-box">
            <div style="font-size:11px;color:var(--fg-muted);margin-bottom:6px;">${t('实时识别到的变量占位符：')}</div>
            <div id="prompt-ed-vars-preview" class="prompt-vars-list">${renderVariableChipsHtml(extractVariablesClient(initialContent))}</div>
          </div>
          <div id="prompt-ed-error" class="error-box" hidden></div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn small" id="prompt-ed-cancel">${t('取消')}</button>
          <button type="button" class="btn small primary" id="prompt-ed-save">${t('保存模板')}</button>
        </div>
      </div>
    `;
    document.body.appendChild(mask);

    const contentInput = el('prompt-ed-content');
    const varsPreview = el('prompt-ed-vars-preview');
    contentInput.addEventListener('input', () => {
      varsPreview.innerHTML = renderVariableChipsHtml(extractVariablesClient(contentInput.value));
    });

    mask.addEventListener('click', (e) => { if (e.target === mask) mask.remove(); });
    el('prompt-ed-close').onclick = () => mask.remove();
    el('prompt-ed-cancel').onclick = () => mask.remove();
    el('prompt-ed-save').onclick = async () => {
      const errBox = el('prompt-ed-error');
      errBox.hidden = true;
      const payload = {
        ...(isEdit ? { id: existingTpl.id } : {}),
        title: el('prompt-ed-title').value.trim(),
        category: el('prompt-ed-category').value.trim() || 'custom',
        tags: el('prompt-ed-tags').value,
        content: contentInput.value,
        pinned: el('prompt-ed-pinned').checked,
      };
      try {
        await invoke('prompts_save', payload);
        mask.remove();
        setBanner('success', isEdit ? t('模板已更新') : t('模板已创建'));
        await renderPromptsPage(ctx);
      } catch (err) {
        errBox.textContent = err?.message || String(err);
        errBox.hidden = false;
      }
    };
    el('prompt-ed-title').focus();
  }

  // 搜索与筛选事件
  let searchTimer = null;
  const searchEl = el('prompts-search-input');
  searchEl.addEventListener('input', () => {
    state.promptsFilter.query = searchEl.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void renderPromptsPage(ctx); }, 140);
  });
  if (state.promptsFilter.query && document.activeElement !== searchEl) {
    // 保持输入体验连贯
  }
  el('prompts-tag-filter').onchange = () => {
    state.promptsFilter.tag = el('prompts-tag-filter').value;
    void renderPromptsPage(ctx);
  };
  el('prompts-pinned-only').onchange = () => {
    state.promptsFilter.pinnedOnly = el('prompts-pinned-only').checked;
    void renderPromptsPage(ctx);
  };
  for (const btn of page.querySelectorAll('#prompts-cat-bar .diag-chip')) {
    btn.onclick = () => {
      state.promptsFilter.category = btn.dataset.cat || 'all';
      void renderPromptsPage(ctx);
    };
  }

  // 顶部动作按钮
  el('prompts-new-btn').onclick = () => openEditorModal(null);
  el('prompts-open-picker-btn').onclick = () => {
    void invoke('prompts_open_picker');
  };
  el('prompts-export-btn').onclick = () => runWithSpinner('prompts-export-btn', async () => {
    const res = await invoke('prompts_export');
    if (!res.canceled) {
      setBanner('success', `${t('已导出模板库')} (${res.count} ${t('条模板')}) · ${res.fileName || ''}`);
      await renderPromptsPage(ctx);
    }
  });
  el('prompts-import-btn').onclick = () => runWithSpinner('prompts-import-btn', async () => {
    const res = await invoke('prompts_import', { mode: 'merge' });
    if (!res.canceled) {
      setBanner(
        'success',
        `${t('导入完成：新增')} ${res.imported ?? 0} · ${t('更新')} ${res.updated ?? 0} · ${t('跳过重复')} ${res.skipped ?? 0}`,
      );
      await renderPromptsPage(ctx);
    }
  });
  el('prompts-restore-btn').onclick = () => runWithSpinner('prompts-restore-btn', async () => {
    const res = await invoke('prompts_restore_defaults');
    setBanner(
      'success',
      res.restored > 0
        ? `${t('已恢复')} ${res.restored} ${t('条缺失的默认模板')}`
        : t('内置默认模板均已存在，无需恢复'),
    );
    await renderPromptsPage(ctx);
  });

  // 卡片操作事件
  for (const btn of page.querySelectorAll('[data-pin-id]')) {
    btn.onclick = async () => {
      const tpl = tplById.get(btn.dataset.pinId);
      if (!tpl) return;
      await invoke('prompts_save', {
        id: tpl.id,
        title: tpl.title,
        category: tpl.category,
        tags: tpl.tags,
        content: tpl.content,
        pinned: !tpl.pinned,
      });
      await renderPromptsPage(ctx);
    };
  }
  for (const btn of page.querySelectorAll('[data-use-id]')) {
    btn.onclick = async () => {
      const tpl = tplById.get(btn.dataset.useId);
      if (!tpl) return;
      const vars = extractVariablesClient(tpl.content);
      if (vars.length > 0) {
        openVariableFillModal(tpl, 'auto');
      } else {
        await executeInsert(tpl, null, 'auto');
      }
    };
  }
  for (const btn of page.querySelectorAll('[data-copy-id]')) {
    btn.onclick = async () => {
      const tpl = tplById.get(btn.dataset.copyId);
      if (!tpl) return;
      const vars = extractVariablesClient(tpl.content);
      if (vars.length > 0) {
        openVariableFillModal(tpl, 'clipboard');
      } else {
        await executeInsert(tpl, null, 'clipboard');
      }
    };
  }
  for (const btn of page.querySelectorAll('[data-edit-id]')) {
    btn.onclick = () => {
      const tpl = tplById.get(btn.dataset.editId);
      if (tpl) openEditorModal(tpl);
    };
  }
  for (const btn of page.querySelectorAll('[data-delete-id]')) {
    btn.onclick = async () => {
      const tpl = tplById.get(btn.dataset.deleteId);
      if (!tpl) return;
      if (!window.confirm(`${t('确认删除模板')}「${tpl.title}」？`)) return;
      await invoke('prompts_delete', { id: tpl.id });
      setBanner('success', `${t('已删除模板')} · ${tpl.title}`);
      await renderPromptsPage(ctx);
    };
  }
}
