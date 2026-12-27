// AntigravityBox — 通用无依赖渲染层子标签框架（原生 ES Module）。
// 复用于「规则与 MCP」「洞察」「会话库」等二级视图，不新增一级侧栏菜单。
// 支持 WAI-ARIA role="tablist"/role="tab"/aria-selected、左右键与 Home/End 切换、
// storageKey 持久化选中态、按需延迟渲染 panel 与自动清理（避免重复 DOM / 事件泄漏）。

const STYLE_ELEMENT_ID = 'agbox-subtabs-style';
const SUBTABS_CSS = `
.agbox-subtabs {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.agbox-subtabs-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border, #e3e6ec);
}
.agbox-subtab-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border-radius: 8px;
  border: 1px solid var(--border, #e3e6ec);
  background: var(--bg-card, #ffffff);
  color: var(--fg-muted, #5f6673);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.agbox-subtab-btn:hover:not(:disabled) {
  background: var(--bg-hover, #eef1f6);
  color: var(--fg, #1b1f27);
}
.agbox-subtab-btn:focus-visible {
  outline: 2px solid var(--accent, #4285f4);
  outline-offset: 2px;
}
.agbox-subtab-btn.active,
.agbox-subtab-btn[aria-selected="true"] {
  background: var(--accent-soft, rgba(66, 133, 244, 0.12));
  border-color: var(--accent, #4285f4);
  color: var(--accent, #4285f4);
  font-weight: 600;
}
.agbox-subtab-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.agbox-subtab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--bg-card-2, #f7f8fb);
  color: var(--fg-muted, #5f6673);
}
.agbox-subtab-btn[aria-selected="true"] .agbox-subtab-badge {
  background: var(--accent, #4285f4);
  color: #ffffff;
}
.agbox-subtab-panel[hidden] {
  display: none;
}
`;

const activeInstances = new WeakMap();
let instanceCounter = 0;

/**
 * 校验并归一化子标签定义列表。
 * @param {Array<{ id: string, label: string, badge?: string | number | null, disabled?: boolean, render?: Function, onShow?: Function, onHide?: Function }>} tabs
 */
export function normalizeSubtabs(tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) {
    throw new Error('subtabs requires a non-empty tabs array');
  }
  const seen = new Set();
  return tabs.map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw new TypeError(`subtabs[${index}] must be an object`);
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) {
      throw new Error(`subtabs[${index}].id must be a non-empty string`);
    }
    if (seen.has(id)) {
      throw new Error(`duplicate subtab id: "${id}"`);
    }
    seen.add(id);
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label : id;
    return {
      id,
      label,
      badge: raw.badge !== undefined && raw.badge !== null && String(raw.badge) !== '' ? String(raw.badge) : '',
      disabled: raw.disabled === true,
      render: typeof raw.render === 'function' ? raw.render : null,
      onShow: typeof raw.onShow === 'function' ? raw.onShow : null,
      onHide: typeof raw.onHide === 'function' ? raw.onHide : null,
    };
  });
}

function resolveStorage(explicitStorage) {
  if (explicitStorage !== undefined) return explicitStorage;
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** 安全读取持久化子标签 ID。 */
export function readPersistedTab(storageKey, storage) {
  if (typeof storageKey !== 'string' || !storageKey.trim()) return null;
  const store = resolveStorage(storage);
  if (!store || typeof store.getItem !== 'function') return null;
  try {
    const val = store.getItem(storageKey);
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

/** 安全写入持久化子标签 ID。 */
export function writePersistedTab(storageKey, tabId, storage) {
  if (typeof storageKey !== 'string' || !storageKey.trim()) return false;
  if (typeof tabId !== 'string' || !tabId.trim()) return false;
  const store = resolveStorage(storage);
  if (!store || typeof store.setItem !== 'function') return false;
  try {
    store.setItem(storageKey, tabId);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析初始激活标签：storageKey 持久化值 > defaultTab > 首个非禁用项 > 首项。
 */
export function resolveInitialTab({ tabs, defaultTab, storageKey, storage }) {
  const normalized = normalizeSubtabs(tabs);
  const byId = new Map(normalized.map(item => [item.id, item]));

  const persisted = readPersistedTab(storageKey, storage);
  if (persisted) {
    const match = byId.get(persisted);
    if (match && !match.disabled) return match.id;
  }

  if (typeof defaultTab === 'string' && defaultTab.trim()) {
    const match = byId.get(defaultTab.trim());
    if (match && !match.disabled) return match.id;
  }

  const firstEnabled = normalized.find(item => !item.disabled);
  return firstEnabled ? firstEnabled.id : normalized[0].id;
}

/**
 * 计算 WAI-ARIA 键盘导航的下一个目标标签 ID（支持 ArrowRight / ArrowLeft / Home / End，自动跳过 disabled）。
 */
export function getNextTabId(tabs, currentId, key) {
  const normalized = normalizeSubtabs(tabs);
  const enabled = normalized.filter(item => !item.disabled);
  if (enabled.length === 0) return null;

  if (key === 'Home') return enabled[0].id;
  if (key === 'End') return enabled[enabled.length - 1].id;
  if (key !== 'ArrowRight' && key !== 'ArrowLeft') return null;

  const currentIdx = enabled.findIndex(item => item.id === currentId);
  if (currentIdx === -1) return enabled[0].id;
  const delta = key === 'ArrowRight' ? 1 : -1;
  const nextIdx = (currentIdx + delta + enabled.length) % enabled.length;
  return enabled[nextIdx].id;
}

/**
 * 创建纯逻辑子标签状态机（无 DOM 依赖，便于单测与复用于任意渲染宿主）。
 */
export function createSubtabState({ tabs, defaultTab, storageKey, storage, onChange } = {}) {
  const normalized = normalizeSubtabs(tabs);
  const byId = new Map(normalized.map(item => [item.id, item]));
  const rendered = new Set();
  let activeTab = resolveInitialTab({ tabs: normalized, defaultTab, storageKey, storage });

  function select(tabId) {
    const target = typeof tabId === 'string' ? byId.get(tabId) : undefined;
    if (!target || target.disabled) {
      return { changed: false, activeTab, previousTab: null };
    }
    if (target.id === activeTab) {
      return { changed: false, activeTab, previousTab: activeTab };
    }
    const previousTab = activeTab;
    activeTab = target.id;
    writePersistedTab(storageKey, activeTab, storage);
    if (typeof onChange === 'function') {
      onChange(activeTab, previousTab);
    }
    return { changed: true, activeTab, previousTab };
  }

  function navigateByKey(key) {
    const nextId = getNextTabId(normalized, activeTab, key);
    if (!nextId) {
      return { handled: false, changed: false, activeTab, previousTab: null };
    }
    const res = select(nextId);
    return { handled: true, ...res };
  }

  return {
    getActiveTab: () => activeTab,
    getTabs: () => normalized.slice(),
    getTab: (tabId) => byId.get(tabId) ?? null,
    isRendered: (tabId) => rendered.has(tabId),
    getRenderedTabs: () => Array.from(rendered),
    markRendered: (tabId) => {
      if (!byId.has(tabId) || rendered.has(tabId)) return false;
      rendered.add(tabId);
      return true;
    },
    unmarkRendered: (tabId) => {
      rendered.delete(tabId);
    },
    select,
    navigateByKey,
  };
}

function sanitizeDomToken(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function ensureSubtabsStyle(doc) {
  if (!doc || typeof doc.createElement !== 'function') return;
  if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ELEMENT_ID)) return;
  const head = doc.head || doc.documentElement;
  if (!head || typeof head.appendChild !== 'function') return;
  const style = doc.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = SUBTABS_CSS;
  head.appendChild(style);
}

function clearElement(el) {
  if (!el) return;
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function invokeCleanupSafe(fn) {
  if (typeof fn !== 'function') return;
  try {
    fn();
  } catch {
    // 清理异常不阻断标签销毁流程
  }
}

/**
 * 在指定容器挂载可访问、支持持久化与按需延迟渲染的子标签组件。
 * 若同一容器重复挂载，会自动销毁旧实例以防止 DOM 与事件监听泄漏。
 */
export function mountSubtabs({
  container,
  storageKey,
  tabs,
  defaultTab,
  onChange,
  storage,
  ariaLabel,
  idPrefix,
} = {}) {
  if (!container || typeof container !== 'object') {
    throw new TypeError('mountSubtabs requires a valid container element');
  }

  const prevInstance = activeInstances.get(container);
  if (prevInstance) {
    prevInstance.destroy();
  }

  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('mountSubtabs requires a DOM document');
  }

  ensureSubtabsStyle(doc);

  const state = createSubtabState({
    tabs,
    defaultTab,
    storageKey,
    storage,
    onChange,
  });
  const tabDefs = state.getTabs();
  instanceCounter += 1;
  const prefix = typeof idPrefix === 'string' && idPrefix.trim()
    ? sanitizeDomToken(idPrefix.trim())
    : `agbox-subtabs-${instanceCounter}`;

  const cleanups = new Map();
  const renderTokens = new Map();
  const buttons = new Map();
  const badges = new Map();
  const panels = new Map();
  let destroyed = false;

  clearElement(container);

  const rootEl = doc.createElement('div');
  rootEl.className = 'agbox-subtabs';

  const tablistEl = doc.createElement('div');
  tablistEl.className = 'agbox-subtabs-bar';
  tablistEl.setAttribute('role', 'tablist');
  tablistEl.setAttribute('aria-orientation', 'horizontal');
  if (typeof ariaLabel === 'string' && ariaLabel.trim()) {
    tablistEl.setAttribute('aria-label', ariaLabel.trim());
  }

  const panelsEl = doc.createElement('div');
  panelsEl.className = 'agbox-subtabs-panels';

  for (const tab of tabDefs) {
    const token = sanitizeDomToken(tab.id);
    const tabDomId = `${prefix}-tab-${token}`;
    const panelDomId = `${prefix}-panel-${token}`;

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.id = tabDomId;
    btn.className = 'agbox-subtab-btn';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-controls', panelDomId);
    btn.setAttribute('data-subtab-id', tab.id);
    if (tab.disabled) {
      btn.disabled = true;
      btn.setAttribute('aria-disabled', 'true');
    }

    const labelSpan = doc.createElement('span');
    labelSpan.textContent = tab.label;
    btn.appendChild(labelSpan);

    const badgeSpan = doc.createElement('span');
    badgeSpan.className = 'agbox-subtab-badge';
    badgeSpan.textContent = tab.badge;
    badgeSpan.hidden = !tab.badge;
    btn.appendChild(badgeSpan);

    tablistEl.appendChild(btn);
    buttons.set(tab.id, btn);
    badges.set(tab.id, badgeSpan);

    const panel = doc.createElement('div');
    panel.id = panelDomId;
    panel.className = 'agbox-subtab-panel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tabDomId);
    panel.setAttribute('data-subtab-panel', tab.id);
    panel.hidden = true;

    panelsEl.appendChild(panel);
    panels.set(tab.id, panel);
  }

  rootEl.appendChild(tablistEl);
  rootEl.appendChild(panelsEl);
  container.appendChild(rootEl);

  function buildContext(tabId) {
    return {
      tabId,
      panel: panels.get(tabId) ?? null,
      controller,
    };
  }

  function runPanelCleanup(tabId) {
    const fn = cleanups.get(tabId);
    cleanups.delete(tabId);
    invokeCleanupSafe(fn);
  }

  function renderPanelIfNeeded(tabId) {
    if (destroyed) return;
    if (!state.markRendered(tabId)) return;
    const def = state.getTab(tabId);
    const panel = panels.get(tabId);
    if (!def || !panel || !def.render) return;

    const nextToken = (renderTokens.get(tabId) ?? 0) + 1;
    renderTokens.set(tabId, nextToken);

    const maybeCleanup = def.render(panel, buildContext(tabId));
    if (typeof maybeCleanup === 'function') {
      if (destroyed || renderTokens.get(tabId) !== nextToken) {
        invokeCleanupSafe(maybeCleanup);
      } else {
        cleanups.set(tabId, maybeCleanup);
      }
    } else if (maybeCleanup && typeof maybeCleanup.then === 'function') {
      Promise.resolve(maybeCleanup).then((resolved) => {
        if (typeof resolved !== 'function') return;
        if (destroyed || renderTokens.get(tabId) !== nextToken) {
          invokeCleanupSafe(resolved);
        } else {
          cleanups.set(tabId, resolved);
        }
      }, () => {
        // 异步渲染异常由面板自身处理，不向宿主抛未捕获拒绝
      });
    }
  }

  function syncDom(activeId, previousId, { focus = false } = {}) {
    for (const tab of tabDefs) {
      const isActive = tab.id === activeId;
      const btn = buttons.get(tab.id);
      const panel = panels.get(tab.id);
      if (btn) {
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        btn.setAttribute('tabindex', isActive ? '0' : '-1');
        if (btn.classList && typeof btn.classList.toggle === 'function') {
          btn.classList.toggle('active', isActive);
        } else {
          btn.className = isActive ? 'agbox-subtab-btn active' : 'agbox-subtab-btn';
        }
      }
      if (panel) {
        panel.hidden = !isActive;
      }
    }

    if (previousId && previousId !== activeId) {
      const prevDef = state.getTab(previousId);
      const prevPanel = panels.get(previousId);
      if (prevDef?.onHide && prevPanel) {
        prevDef.onHide(prevPanel, buildContext(previousId));
      }
    }

    renderPanelIfNeeded(activeId);

    const activeDef = state.getTab(activeId);
    const activePanel = panels.get(activeId);
    if (activeDef?.onShow && activePanel) {
      activeDef.onShow(activePanel, buildContext(activeId));
    }

    if (focus) {
      const activeBtn = buttons.get(activeId);
      if (activeBtn && typeof activeBtn.focus === 'function') {
        activeBtn.focus();
      }
    }
  }

  function findTabButton(target) {
    let node = target;
    while (node && node !== tablistEl) {
      if (typeof node.getAttribute === 'function' && node.getAttribute('role') === 'tab') {
        return node;
      }
      node = node.parentNode || null;
    }
    return null;
  }

  function handleClick(event) {
    if (destroyed) return;
    const btn = findTabButton(event?.target);
    if (!btn) return;
    const tabId = btn.getAttribute('data-subtab-id');
    if (!tabId) return;
    controller.setActiveTab(tabId);
  }

  function handleKeydown(event) {
    if (destroyed) return;
    const btn = findTabButton(event?.target);
    if (!btn) return;
    const key = event?.key;
    if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const res = state.navigateByKey(key);
    if (res.changed) {
      syncDom(res.activeTab, res.previousTab, { focus: true });
    } else if (res.handled) {
      const activeBtn = buttons.get(res.activeTab);
      if (activeBtn && typeof activeBtn.focus === 'function') {
        activeBtn.focus();
      }
    }
  }

  tablistEl.addEventListener('click', handleClick);
  tablistEl.addEventListener('keydown', handleKeydown);

  const controller = {
    getActiveTab: () => state.getActiveTab(),
    getTabs: () => state.getTabs(),
    isRendered: (tabId) => state.isRendered(tabId),
    getPanel: (tabId) => panels.get(tabId) ?? null,
    setActiveTab(tabId, opts = {}) {
      if (destroyed) return false;
      const res = state.select(tabId);
      if (!res.changed) return false;
      syncDom(res.activeTab, res.previousTab, opts);
      return true;
    },
    refresh(tabId) {
      if (destroyed) return false;
      const targetId = typeof tabId === 'string' && tabId.trim() ? tabId.trim() : state.getActiveTab();
      const panel = panels.get(targetId);
      if (!panel) return false;
      renderTokens.set(targetId, (renderTokens.get(targetId) ?? 0) + 1);
      runPanelCleanup(targetId);
      clearElement(panel);
      state.unmarkRendered(targetId);
      if (targetId === state.getActiveTab()) {
        renderPanelIfNeeded(targetId);
      }
      return true;
    },
    setBadge(tabId, badge) {
      if (destroyed) return false;
      const badgeSpan = badges.get(tabId);
      if (!badgeSpan) return false;
      const text = badge !== undefined && badge !== null && String(badge) !== '' ? String(badge) : '';
      badgeSpan.textContent = text;
      badgeSpan.hidden = !text;
      return true;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      tablistEl.removeEventListener('click', handleClick);
      tablistEl.removeEventListener('keydown', handleKeydown);
      for (const tab of tabDefs) {
        renderTokens.set(tab.id, (renderTokens.get(tab.id) ?? 0) + 1);
        runPanelCleanup(tab.id);
      }
      cleanups.clear();
      clearElement(container);
      if (activeInstances.get(container) === controller) {
        activeInstances.delete(container);
      }
    },
  };

  activeInstances.set(container, controller);

  // 仅延迟渲染初始激活项对应的 panel
  syncDom(state.getActiveTab(), null, { focus: false });

  return controller;
}
