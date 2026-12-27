import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  IpcChannelConflictError,
  createIpcDomainRegistry,
  defineIpcDomain,
} from '../dist/electron/ipc-domain-registry.js';
import {
  createSubtabState,
  getNextTabId,
  mountSubtabs,
  normalizeSubtabs,
  readPersistedTab,
  resolveInitialTab,
  writePersistedTab,
} from '../renderer/subtabs.js';

// ============================================================================
// Minimal DOM & Storage mocks for pure Node.js testing (zero third-party deps)
// ============================================================================
function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    snapshot: () => Object.fromEntries(map),
  };
}

function createMockDocument() {
  const byId = new Map();

  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    toggle(cls, force) {
      if (force === true) this._set.add(cls);
      else if (force === false) this._set.delete(cls);
      else if (this._set.has(cls)) this._set.delete(cls);
      else this._set.add(cls);
      return this._set.has(cls);
    }
    contains(cls) {
      return this._set.has(cls);
    }
    toString() {
      return Array.from(this._set).join(' ');
    }
  }

  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.type = '';
      this.textContent = '';
      this.listeners = new Map();
      this.focusedCount = 0;
      this._id = '';
      this.classList = new MockClassList(this);
    }
    get id() { return this._id; }
    set id(val) {
      if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      this._id = String(val || '');
      if (this._id) byId.set(this._id, this);
    }
    get className() { return this.classList.toString(); }
    set className(val) { this.classList._syncFromString(val); }
    get firstChild() { return this.children[0] ?? null; }
    setAttribute(name, value) {
      if (name === 'id') { this.id = value; return; }
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      if (name === 'id') return this._id || null;
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type, event) {
      const evt = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
      let node = this;
      while (node) {
        for (const fn of [...(node.listeners.get(type) ?? [])]) {
          fn(evt);
        }
        node = node.parentNode;
      }
      return evt;
    }
    focus() {
      this.focusedCount += 1;
      this.ownerDocument.activeElement = this;
    }
    findAll(predicate) {
      const result = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (predicate(c)) result.push(c);
          walk(c);
        }
      };
      walk(this);
      return result;
    }
  }

  const doc = {
    activeElement: null,
    head: null,
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    getElementById(id) {
      return byId.get(id) ?? null;
    },
  };
  doc.head = new MockElement('head', doc);
  return doc;
}

// ============================================================================
// 1. IPC Domain Registry: 注册、元数据查询、冲突检测与原子性
// ============================================================================
test('ipc-domain-registry: registers multiple domains, preserves order, and exports handler map', () => {
  const handoffMod = defineIpcDomain('handoff', {
    context_xray: async () => ({ dimensions: 10 }),
    smart_handoff: async (p) => ({ prompt: `handoff:${p?.id ?? ''}` }),
  });
  const safetyMod = defineIpcDomain('safety', {
    secret_shield_scan: async () => ({ clean: true }),
  });

  const registry = createIpcDomainRegistry([handoffMod]);
  registry.register(safetyMod);
  registry.registerHandler('governance', 'plugin_xray', async () => ({ count: 2 }));

  assert.deepEqual(registry.listDomains(), ['handoff', 'safety', 'governance']);
  assert.deepEqual(registry.listChannels(), [
    'context_xray',
    'smart_handoff',
    'secret_shield_scan',
    'plugin_xray',
  ]);
  assert.equal(registry.has('context_xray'), true);
  assert.equal(registry.has('nonexistent'), false);
  assert.equal(registry.has('toString'), false);
  assert.equal(registry.getDomain('smart_handoff'), 'handoff');
  assert.equal(registry.getDomain('plugin_xray'), 'governance');
  assert.equal(registry.get('toString'), undefined);

  const map = registry.toHandlerMap();
  assert.deepEqual(Object.keys(map), [
    'context_xray',
    'smart_handoff',
    'secret_shield_scan',
    'plugin_xray',
  ]);
  assert.equal(typeof map.context_xray, 'function');
  // 导出为浅拷贝，外部修改不影响注册表内部状态
  delete map.context_xray;
  assert.equal(registry.has('context_xray'), true);
});

test('ipc-domain-registry: throws IpcChannelConflictError on duplicate channel and keeps registration atomic', () => {
  const registry = createIpcDomainRegistry([
    defineIpcDomain('core', {
      ping: async () => ({ ok: true }),
      status: async () => ({ running: true }),
    }),
  ]);

  assert.throws(
    () => {
      registry.register(defineIpcDomain('plugin-a', {
        plugin_a_fresh: async () => ({}),
        status: async () => ({ override: true }),
      }));
    },
    (err) => {
      assert.ok(err instanceof IpcChannelConflictError);
      assert.equal(err.channel, 'status');
      assert.equal(err.existingDomain, 'core');
      assert.equal(err.incomingDomain, 'plugin-a');
      assert.match(err.message, /status/);
      assert.match(err.message, /core/);
      assert.match(err.message, /plugin-a/);
      return true;
    },
  );

  // 原子性验证：冲突模块中的前置新通道 plugin_a_fresh 不应残留
  assert.equal(registry.has('plugin_a_fresh'), false);
  assert.deepEqual(registry.listDomains(), ['core']);

  // 单通道重复注册同样抛 IpcChannelConflictError
  assert.throws(
    () => registry.registerHandler('core', 'ping', async () => ({})),
    (err) => err instanceof IpcChannelConflictError && err.channel === 'ping',
  );
});

test('ipc-domain-registry: validates domain name, channel name, and handler function', () => {
  const registry = createIpcDomainRegistry();
  assert.throws(() => registry.register({ domain: '   ', handlers: {} }), /domain name/i);
  assert.throws(() => registry.register({ domain: 'bad', handlers: { '  ': async () => ({}) } }), /channel name/i);
  assert.throws(
    () => registry.register({ domain: 'bad', handlers: { ch: 'not-a-fn' } }),
    TypeError,
  );
  assert.throws(() => registry.registerHandler('bad', 'ch', null), TypeError);
});

// ============================================================================
// 2. IPC Domain Registry: registerAll(ipcMain, wrapHandler) 与 createDispatcher
// ============================================================================
test('ipc-domain-registry: registerAll wraps handlers and binds them to ipcMain', async () => {
  const registry = createIpcDomainRegistry([
    defineIpcDomain('work', {
      work_summary_get: async (p) => ({ day: p.day }),
      work_summary_export: async () => ({ exported: true }),
    }),
  ]);

  const registered = new Map();
  const mockIpcMain = {
    handle(channel, listener) {
      registered.set(channel, listener);
    },
  };

  const wrapAudit = [];
  const channels = registry.registerAll(mockIpcMain, (channel, handler, domain) => {
    wrapAudit.push({ channel, domain });
    return async (event, payload) => {
      if (!event?.trusted) return { ok: false, error: 'untrusted' };
      const data = await handler(payload ?? {});
      return { ok: true, domain, ...data };
    };
  });

  assert.deepEqual(channels, ['work_summary_get', 'work_summary_export']);
  assert.deepEqual(wrapAudit, [
    { channel: 'work_summary_get', domain: 'work' },
    { channel: 'work_summary_export', domain: 'work' },
  ]);

  const denied = await registered.get('work_summary_get')({ trusted: false }, { day: '2026-12-27' });
  assert.deepEqual(denied, { ok: false, error: 'untrusted' });

  const allowed = await registered.get('work_summary_get')({ trusted: true }, { day: '2026-12-27' });
  assert.deepEqual(allowed, { ok: true, domain: 'work', day: '2026-12-27' });

  // 无 wrapHandler 时使用默认透传
  const rawHandlers = new Map();
  registry.registerAll({ handle: (ch, fn) => rawHandlers.set(ch, fn) });
  const rawRes = await rawHandlers.get('work_summary_export')({}, undefined);
  assert.deepEqual(rawRes, { exported: true });
});

test('ipc-domain-registry: createDispatcher matches ipc-router contract and blocks prototype keys', async () => {
  const registry = createIpcDomainRegistry([
    defineIpcDomain('core', {
      echo: async (p) => ({ keys: Object.keys(p), value: p.value ?? null }),
      explode: async () => { throw new Error('boom C:\\Users\\alice\\secret'); },
    }),
  ]);

  const dispatch = registry.createDispatcher({
    sanitizeError: (err) => String(err instanceof Error ? err.message : err).replace(/C:\\Users\\[^\s]+/, '[路径]'),
  });

  assert.deepEqual(await dispatch('echo', { value: 42 }), { ok: true, keys: ['value'], value: 42 });
  assert.deepEqual(await dispatch('echo', undefined), { ok: true, keys: [], value: null });
  assert.deepEqual(await dispatch('missing_cmd', {}), { ok: false, error: 'unknown command: missing_cmd' });
  assert.deepEqual(await dispatch('toString', {}), { ok: false, error: 'unknown command: toString' });
  assert.deepEqual(await dispatch('constructor', {}), { ok: false, error: 'unknown command: constructor' });
  assert.deepEqual(await dispatch('__proto__', {}), { ok: false, error: 'unknown command: __proto__' });
  assert.deepEqual(await dispatch('explode', {}), { ok: false, error: 'boom [路径]' });
});

test('ipc-router.ts wires ipc-domain-registry while preserving ~60 core handlers for check-renderer', async () => {
  const routerSrc = await readFile(new URL('../electron/ipc-router.ts', import.meta.url), 'utf8');
  assert.ok(routerSrc.includes("from './ipc-domain-registry.js'"), 'ipc-router.ts must import ipc-domain-registry.js');
  assert.ok(routerSrc.includes('createIpcDomainRegistry()'), 'ipc-router.ts must construct an IpcDomainRegistry');
  assert.ok(routerSrc.includes('export function createRouterRegistry('), 'ipc-router.ts must export createRouterRegistry');
  assert.ok(routerSrc.includes('BUILTIN_EXTENSION_DOMAINS'), 'ipc-router.ts must expose extension domain mount point');
  assert.ok(routerSrc.includes('hooks.domains'), 'ipc-router.ts must support hooks.domains extension modules');

  // 与 tools/check-renderer.mjs 保持一致的 4 空格 handler 静态匹配校验
  const handlerNames = [...routerSrc.matchAll(/^\s{4}([a-z_]+):\s*async/gm)].map(m => m[1]);
  assert.ok(handlerNames.length >= 60, `expected >= 60 core handlers, got ${handlerNames.length}`);
  assert.ok(handlerNames.includes('ping'));
  assert.ok(handlerNames.includes('customizations_scan'));
  assert.ok(handlerNames.includes('prompts_shortcut_status'));
});

// ============================================================================
// 3. renderer/subtabs.js: 纯逻辑状态机、持久化与键盘导航
// ============================================================================
test('subtabs: normalizeSubtabs validates ids and rejects duplicates', () => {
  const normalized = normalizeSubtabs([
    { id: 'static', label: '静态体检', badge: 3 },
    { id: 'plugins', label: '插件与场景' },
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].badge, '3');
  assert.equal(normalized[1].badge, '');

  assert.throws(() => normalizeSubtabs([]), /non-empty/);
  assert.throws(() => normalizeSubtabs([{ id: ' ', label: 'x' }]), /non-empty string/);
  assert.throws(() => normalizeSubtabs([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }]), /duplicate/);
});

test('subtabs: resolveInitialTab prioritizes persisted > defaultTab > first enabled', () => {
  const tabs = [
    { id: 'static', label: '静态体检' },
    { id: 'plugins', label: '插件与场景', disabled: true },
    { id: 'safety', label: '安全护栏' },
  ];

  // 有效持久化值优先于 defaultTab
  const s1 = createMemoryStorage({ 'agbox:cust:subtab': 'safety' });
  assert.equal(
    resolveInitialTab({ tabs, defaultTab: 'static', storageKey: 'agbox:cust:subtab', storage: s1 }),
    'safety',
  );

  // 持久化项已被禁用或无效时，回退至 defaultTab
  const s2 = createMemoryStorage({ 'agbox:cust:subtab': 'plugins' });
  assert.equal(
    resolveInitialTab({ tabs, defaultTab: 'static', storageKey: 'agbox:cust:subtab', storage: s2 }),
    'static',
  );

  // defaultTab 也被禁用时，回退至首个可用项
  assert.equal(
    resolveInitialTab({ tabs, defaultTab: 'plugins', storageKey: 'agbox:cust:missing', storage: s2 }),
    'static',
  );

  // storage 抛异常时静默降级不崩溃
  const brokenStorage = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('quota'); },
  };
  assert.equal(readPersistedTab('k', brokenStorage), null);
  assert.equal(writePersistedTab('k', 'static', brokenStorage), false);
});

test('subtabs: getNextTabId wraps around with ArrowRight/ArrowLeft/Home/End and skips disabled tabs', () => {
  const tabs = [
    { id: 't1', label: 'T1' },
    { id: 't2', label: 'T2', disabled: true },
    { id: 't3', label: 'T3' },
    { id: 't4', label: 'T4' },
  ];

  assert.equal(getNextTabId(tabs, 't1', 'ArrowRight'), 't3');
  assert.equal(getNextTabId(tabs, 't3', 'ArrowRight'), 't4');
  assert.equal(getNextTabId(tabs, 't4', 'ArrowRight'), 't1');
  assert.equal(getNextTabId(tabs, 't1', 'ArrowLeft'), 't4');
  assert.equal(getNextTabId(tabs, 't3', 'ArrowLeft'), 't1');
  assert.equal(getNextTabId(tabs, 't3', 'Home'), 't1');
  assert.equal(getNextTabId(tabs, 't1', 'End'), 't4');
  assert.equal(getNextTabId(tabs, 't1', 'Enter'), null);
});

test('subtabs: createSubtabState persists switches, deduplicates onChange, and tracks rendered panels', () => {
  const storage = createMemoryStorage();
  const changes = [];
  const state = createSubtabState({
    storageKey: 'agbox:insights:subtab',
    storage,
    defaultTab: 'overview',
    tabs: [
      { id: 'overview', label: '洞察总览' },
      { id: 'daily', label: '工作日报' },
      { id: 'locked', label: '禁用项', disabled: true },
    ],
    onChange: (next, prev) => changes.push([prev, next]),
  });

  assert.equal(state.getActiveTab(), 'overview');
  assert.equal(state.markRendered('overview'), true);
  assert.equal(state.markRendered('overview'), false);
  assert.equal(state.isRendered('overview'), true);
  assert.equal(state.isRendered('daily'), false);

  // 切换到禁用项或相同项不触发 onChange
  assert.equal(state.select('locked').changed, false);
  assert.equal(state.select('overview').changed, false);
  assert.equal(changes.length, 0);

  // 键盘切换至下一项并持久化
  const nav = state.navigateByKey('ArrowRight');
  assert.equal(nav.handled, true);
  assert.equal(nav.changed, true);
  assert.equal(nav.activeTab, 'daily');
  assert.equal(storage.getItem('agbox:insights:subtab'), 'daily');
  assert.deepEqual(changes, [['overview', 'daily']]);
});

// ============================================================================
// 4. renderer/subtabs.js: mountSubtabs DOM、ARIA、懒渲染、键盘交互与防泄漏清理
// ============================================================================
test('subtabs: mountSubtabs renders accessible tablist, lazily renders panels once, supports keyboard nav, and cleans up on remount/destroy', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const storage = createMemoryStorage();
  const renderCounts = { static: 0, plugins: 0, safety: 0 };
  const cleanupCounts = { static: 0, plugins: 0, safety: 0 };
  const changes = [];

  const tabs = [
    {
      id: 'static',
      label: '静态体检',
      badge: '2',
      render(panel) {
        renderCounts.static += 1;
        const node = doc.createElement('p');
        node.textContent = 'static-content';
        panel.appendChild(node);
        return () => { cleanupCounts.static += 1; };
      },
    },
    {
      id: 'plugins',
      label: '插件与场景',
      render(panel) {
        renderCounts.plugins += 1;
        const node = doc.createElement('p');
        node.textContent = 'plugins-content';
        panel.appendChild(node);
        return Promise.resolve(() => { cleanupCounts.plugins += 1; });
      },
    },
    {
      id: 'safety',
      label: '安全护栏',
      render(panel) {
        renderCounts.safety += 1;
        const node = doc.createElement('p');
        node.textContent = 'safety-content';
        panel.appendChild(node);
        return () => { cleanupCounts.safety += 1; };
      },
    },
  ];

  const ctrl = mountSubtabs({
    container,
    storageKey: 'agbox:cust:tab',
    storage,
    tabs,
    defaultTab: 'static',
    ariaLabel: '规则与 MCP 子视图',
    onChange: (next, prev) => changes.push([prev, next]),
  });

  // 样式表只注入一次
  assert.ok(doc.getElementById('agbox-subtabs-style'));
  assert.equal(doc.head.children.length, 1);

  // ARIA 角色与属性校验
  const tablists = container.findAll(n => n.getAttribute('role') === 'tablist');
  assert.equal(tablists.length, 1);
  assert.equal(tablists[0].getAttribute('aria-label'), '规则与 MCP 子视图');

  const tabBtns = container.findAll(n => n.getAttribute('role') === 'tab');
  const panels = container.findAll(n => n.getAttribute('role') === 'tabpanel');
  assert.equal(tabBtns.length, 3);
  assert.equal(panels.length, 3);

  assert.equal(tabBtns[0].getAttribute('aria-selected'), 'true');
  assert.equal(tabBtns[0].getAttribute('tabindex'), '0');
  assert.equal(tabBtns[0].getAttribute('aria-controls'), panels[0].id);
  assert.equal(panels[0].getAttribute('aria-labelledby'), tabBtns[0].id);
  assert.equal(panels[0].hidden, false);
  assert.equal(tabBtns[1].getAttribute('aria-selected'), 'false');
  assert.equal(tabBtns[1].getAttribute('tabindex'), '-1');
  assert.equal(panels[1].hidden, true);

  // 按需延迟渲染：初始仅渲染 static，其余两个未渲染
  assert.deepEqual(renderCounts, { static: 1, plugins: 0, safety: 0 });
  assert.equal(ctrl.isRendered('static'), true);
  assert.equal(ctrl.isRendered('plugins'), false);

  // 键盘 ArrowRight 切换至 plugins 并移动焦点
  const keyEvt = tabBtns[0].dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(keyEvt.defaultPrevented, true);
  assert.equal(ctrl.getActiveTab(), 'plugins');
  assert.equal(tabBtns[1].getAttribute('aria-selected'), 'true');
  assert.equal(tabBtns[1].getAttribute('tabindex'), '0');
  assert.equal(tabBtns[1].focusedCount, 1);
  assert.equal(panels[0].hidden, true);
  assert.equal(panels[1].hidden, false);
  assert.equal(storage.getItem('agbox:cust:tab'), 'plugins');
  assert.deepEqual(renderCounts, { static: 1, plugins: 1, safety: 0 });

  // 等待异步清理函数注册完成
  await Promise.resolve();

  // 点击切回 static：不重复调用 render（避免重复 DOM/事件泄漏）
  tabBtns[0].dispatch('click', {});
  assert.equal(ctrl.getActiveTab(), 'static');
  assert.deepEqual(renderCounts, { static: 1, plugins: 1, safety: 0 });
  assert.equal(panels[0].children.length, 1);

  // 键盘 ArrowLeft 从第一项回绕至最后一项 safety
  tabBtns[0].dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(ctrl.getActiveTab(), 'safety');
  assert.deepEqual(renderCounts, { static: 1, plugins: 1, safety: 1 });
  assert.deepEqual(changes, [
    ['static', 'plugins'],
    ['plugins', 'static'],
    ['static', 'safety'],
  ]);

  // refresh 触发旧 panel 清理并重新渲染
  ctrl.refresh('safety');
  assert.equal(cleanupCounts.safety, 1);
  assert.equal(renderCounts.safety, 2);
  assert.equal(ctrl.getPanel('safety').children.length, 1);

  // 在同一容器重复 mountSubtabs：自动销毁旧实例、执行全部清理并恢复持久化选中项 safety
  const ctrl2 = mountSubtabs({
    container,
    storageKey: 'agbox:cust:tab',
    storage,
    tabs,
    defaultTab: 'static',
  });
  assert.equal(cleanupCounts.static, 1);
  assert.equal(cleanupCounts.plugins, 1);
  assert.equal(cleanupCounts.safety, 2);
  assert.equal(ctrl2.getActiveTab(), 'safety');
  assert.equal(doc.head.children.length, 1, 'style element must not be duplicated on remount');

  ctrl2.destroy();
  assert.equal(cleanupCounts.safety, 3);
  assert.equal(container.children.length, 0);
  // 幂等销毁不重复执行清理
  ctrl2.destroy();
  assert.equal(cleanupCounts.safety, 3);
});
