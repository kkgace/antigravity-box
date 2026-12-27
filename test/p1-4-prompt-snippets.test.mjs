import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BUILTIN_PROMPT_CATEGORIES,
  MAX_PROMPT_CONTENT_BYTES,
  MAX_PROMPT_TEMPLATES,
  PROMPTS_EXPORT_FORMAT,
  PROMPTS_FILENAME,
  PromptLibrary,
  createDefaultPromptTemplates,
  exportPromptTemplatesJson,
  extractPromptVariables,
  parseAndValidatePromptImport,
  renderPromptTemplate,
  searchPromptTemplates,
} from '../dist/core/prompt-library.js';
import {
  assertNoRendererPromptPathPayload,
  deliverPromptTextSafely,
  exportPromptsViaDialog,
  importPromptsViaDialog,
} from '../dist/electron/ipc-prompt-guards.js';
import {
  ALLOWED_RUNTIME_PREFERENCE_KEYS,
  DEFAULT_PROMPT_PICKER_SHORTCUT,
  sanitizePromptPickerShortcut,
  sanitizeRuntimePreferencesPatch,
} from '../dist/electron/config-store.js';
import { CdpHudBridge } from '../dist/core/hud/hud-bridge.js';
import {
  createBackupArchive,
  previewBackupRestore,
  restoreBackupArchive,
} from '../dist/core/backup-migration.js';
import { HudInstance } from '../runtime/hud-instance.js';
import { hudInsertPromptText } from '../runtime/hud-prompt-insert.js';

async function makeTempDir(prefix = 'agbox-p1-4-') {
  return mkdtemp(join(tmpdir(), prefix));
}

// ============================================================================
// 1. 默认模板初始化、CRUD 与原子持久化
// ============================================================================
test('P1-4: 首次初始化写入 5 条精选内置模板，支持 CRUD、原子持久化与恢复默认', async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const lib = new PromptLibrary(dir);
  const initial = await lib.list();
  assert.equal(initial.totalCount, 5);
  assert.equal(initial.templates.length, 5);
  for (const cat of BUILTIN_PROMPT_CATEGORIES) {
    assert.ok(initial.categories.includes(cat), `缺少内置分类 ${cat}`);
  }
  assert.ok(initial.templates.some((x) => x.id === 'builtin-pr-review'));
  assert.ok(initial.templates.some((x) => x.id === 'builtin-handoff-summary'));

  // 文件确实落盘到 stateDir/prompts.json
  const diskRaw = JSON.parse(await readFile(join(dir, PROMPTS_FILENAME), 'utf8'));
  assert.equal(diskRaw.schema, 1);
  assert.equal(diskRaw.templates.length, 5);

  // 新建自定义模板
  const created = await lib.save({
    title: '架构评审提示词',
    category: 'architecture',
    tags: '架构, 设计, 权衡',
    content: '请评审 {{模块名称}} 的设计方案，重点比较 {{备选方案:方案 A 与方案 B}}。',
    pinned: true,
  });
  assert.ok(created.id.startsWith('prompt-'));
  assert.deepEqual(created.tags, ['架构', '设计', '权衡']);
  assert.equal(created.pinned, true);
  assert.equal(created.useCount, 0);

  // 记录使用次数 + 更新（保持 createdAt 与 useCount 不丢）
  const used = await lib.recordUse(created.id);
  assert.equal(used?.useCount, 1);

  const updated = await lib.save({
    id: created.id,
    title: '架构评审提示词 v2',
    category: 'architecture',
    tags: ['架构', 'ADR'],
    content: created.content,
    pinned: false,
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(updated.useCount, 1);
  assert.equal(updated.pinned, false);

  // 删除 1 条内置模板，再恢复默认（不覆盖用户自定义模板）
  const removed = await lib.delete('builtin-unit-test');
  assert.equal(removed, true);
  assert.equal((await lib.get('builtin-unit-test')), null);

  const restored = await lib.restoreDefaults();
  assert.equal(restored.restored, 1);
  assert.equal(restored.total, 6);

  // 重新实例化验证持久化一致
  const reloaded = new PromptLibrary(dir);
  const fetched = await reloaded.get(created.id);
  assert.equal(fetched?.title, '架构评审提示词 v2');
  assert.equal(fetched?.useCount, 1);

  // 路径安全校验：拒绝 UNC / 设备路径
  assert.throws(() => new PromptLibrary('\\\\server\\share\\prompts'), /无效/);
  assert.throws(() => new PromptLibrary('\\\\?\\C:\\evil'), /无效/);
});

test('P1-4: 强制校验单条 32KB 长度上限与非法空字段', async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = new PromptLibrary(dir);

  await assert.rejects(() => lib.save({ title: '   ', content: 'abc' }), /标题不能为空/);
  await assert.rejects(() => lib.save({ title: 'ok', content: '   ' }), /内容不能为空/);

  const huge = 'a'.repeat(MAX_PROMPT_CONTENT_BYTES + 16);
  await assert.rejects(() => lib.save({ title: 'oversize', content: huge }), /32KB/);
});

// ============================================================================
// 2. 变量提取（含默认值与重复变量去重）与字面渲染（防 $& / 原型链键名注入）
// ============================================================================
test('P1-4: 变量提取去重保序，字面渲染安全处理 $& / $$ / 原型链键名且绝不求值', () => {
  const tpl = [
    '审查 {{target}}，对比 {{baseline:main}}，再次确认 {{target:默认目标}} 与 {{toString}} / {{__proto__}} / {{constructor}}。',
    '输出格式：{{format:Markdown}}，重复引用 {{format}}。',
  ].join('\n');

  const vars = extractPromptVariables(tpl);
  assert.deepEqual(
    vars.map((v) => ({ name: v.name, hasDefault: v.hasDefault, defaultValue: v.defaultValue })),
    [
      { name: 'target', hasDefault: true, defaultValue: '默认目标' },
      { name: 'baseline', hasDefault: true, defaultValue: 'main' },
      { name: 'toString', hasDefault: false, defaultValue: '' },
      { name: '__proto__', hasDefault: false, defaultValue: '' },
      { name: 'constructor', hasDefault: false, defaultValue: '' },
      { name: 'format', hasDefault: true, defaultValue: 'Markdown' },
    ],
  );

  // 特殊 String.replace 替换符（$& / $$ / $' / $` / $1）与代码片段均必须原样字面输出
  const trickyValue = '$& $$ $\' $` $1 ${process.exit(1)} <script>alert(1)</script>';
  const rendered = renderPromptTemplate(tpl, {
    target: trickyValue,
  });

  assert.ok(rendered.text.includes(trickyValue), '特殊替换符必须原样字面保留');
  // 第二次 {{target:默认目标}} 也应替换为 trickyValue
  assert.equal(rendered.text.split(trickyValue).length - 1, 2);
  // 未传入 baseline 与 format，自动使用默认值
  assert.ok(rendered.text.includes('对比 main'));
  assert.ok(rendered.text.includes('输出格式：Markdown，重复引用 Markdown'));
  // 原型链键名绝不泄漏 Object.prototype.toString / constructor 函数体
  assert.equal(rendered.text.includes('function toString'), false);
  assert.equal(rendered.text.includes('function Object'), false);
  assert.equal(rendered.text.includes('[object Object]'), false);
  assert.deepEqual(rendered.missingVariables.sort(), ['__proto__', 'constructor', 'toString']);
});

// ============================================================================
// 3. 模糊搜索与置顶 / 匹配度 / 使用频次排序
// ============================================================================
test('P1-4: 模糊搜索支持标题/标签/分类/内容与子序列匹配，置顶优先且按频次排序', () => {
  const now = '2026-12-27T08:00:00.000Z';
  const older = '2026-12-26T08:00:00.000Z';
  const templates = [
    {
      id: 't1',
      title: '代码性能剖析',
      category: 'debug',
      tags: ['perf', 'cpu'],
      content: '分析火焰图与热点路径',
      pinned: false,
      useCount: 15,
      createdAt: older,
      updatedAt: older,
    },
    {
      id: 't2',
      title: 'PR 安全审查',
      category: 'review',
      tags: ['security', 'audit'],
      content: '检查 SQL 注入与路径穿越',
      pinned: true,
      useCount: 1,
      createdAt: older,
      updatedAt: older,
    },
    {
      id: 't3',
      title: '代码规范检查',
      category: 'review',
      tags: ['lint'],
      content: '检查命名与风格',
      pinned: false,
      useCount: 3,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 't4',
      title: '长会话交接',
      category: 'handoff',
      tags: ['handoff'],
      content: '/handoff 生成上下文摘要',
      pinned: false,
      useCount: 25,
      createdAt: older,
      updatedAt: older,
    },
  ];

  // 空搜索：置顶优先 -> useCount 降序
  const all = searchPromptTemplates(templates);
  assert.deepEqual(all.map((x) => x.id), ['t2', 't4', 't1', 't3']);

  // 模糊子序列匹配（'hdo' -> handoff）
  const fuzzy = searchPromptTemplates(templates, { query: 'hdo' });
  assert.deepEqual(fuzzy.map((x) => x.id), ['t4']);

  // 分类筛选 + 置顶优先
  const reviews = searchPromptTemplates(templates, { category: 'review' });
  assert.deepEqual(reviews.map((x) => x.id), ['t2', 't3']);

  // 标签筛选
  const tagged = searchPromptTemplates(templates, { tag: 'perf' });
  assert.deepEqual(tagged.map((x) => x.id), ['t1']);

  // 仅看置顶
  const pinnedOnly = searchPromptTemplates(templates, { pinnedOnly: true });
  assert.deepEqual(pinnedOnly.map((x) => x.id), ['t2']);
});

// ============================================================================
// 4. 安全 JSON 导入导出与 IPC 路径守卫
// ============================================================================
test('P1-4: JSON 导出与导入合并/去重，严格拒绝超大与畸形文件，IPC 拒绝渲染层直传路径', async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = new PromptLibrary(dir);

  // 正常导出与导入合并去重
  const exported = await lib.exportJson();
  const parsedExport = JSON.parse(exported.json);
  assert.equal(parsedExport.format, PROMPTS_EXPORT_FORMAT);
  assert.equal(parsedExport.count, 5);

  const dupRes = await lib.importJson(exported.json, 'merge');
  assert.equal(dupRes.imported, 0);
  assert.equal(dupRes.updated, 0);
  assert.equal(dupRes.skipped, 5);

  // 构造增量 + 更新导入包
  const customJson = exportPromptTemplatesJson([
    {
      ...createDefaultPromptTemplates()[0],
      title: 'PR 审查清单（增强版）',
      useCount: 9,
    },
    {
      id: 'custom-sql-opt',
      title: 'SQL 索引优化',
      category: 'debug',
      tags: ['SQL', '性能'],
      content: '分析慢查询 {{sql}} 的执行计划。',
      pinned: false,
      useCount: 2,
      createdAt: '2026-12-27T01:00:00.000Z',
      updatedAt: '2026-12-27T01:00:00.000Z',
    },
  ]);
  const merged = await lib.importJson(customJson, 'merge');
  assert.equal(merged.imported, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.total, 6);

  // 拒绝畸形/非法 JSON
  assert.throws(() => parseAndValidatePromptImport('{broken json'), /不是有效的 JSON/);
  assert.throws(() => parseAndValidatePromptImport('{"format":"unknown-v9","templates":[]}'), /不支持/);
  assert.throws(() => parseAndValidatePromptImport('{"templates":[]}'), /不包含任何模板/);
  assert.throws(() => parseAndValidatePromptImport('[{"title":"x","content":"y","tags":"not-array"}]'), /字符串数组/);
  assert.throws(() => parseAndValidatePromptImport('[{"title":"x","content":"y","pinned":"yes"}]'), /布尔值/);
  assert.throws(() => parseAndValidatePromptImport('[{"title":"x","content":"y","useCount":-1}]'), /非负整数/);

  // 拒绝超过 500 条上限
  const tooMany = Array.from({ length: MAX_PROMPT_TEMPLATES + 1 }, (_, i) => ({
    id: `m-${i}`,
    title: `T${i}`,
    content: 'hello',
  }));
  assert.throws(() => parseAndValidatePromptImport(JSON.stringify({ templates: tooMany })), /超过上限/);

  // 拒绝超大文件
  const hugeRaw = JSON.stringify({ templates: [{ title: 'big', content: 'x'.repeat(200) }] });
  assert.throws(() => parseAndValidatePromptImport(hugeRaw, { maxBytes: 50 }), /体积超过/);

  // IPC 路径守卫：绝不允许渲染层传入文件路径
  assert.throws(() => assertNoRendererPromptPathPayload({ path: 'C:\\evil.json' }), /不允许渲染层直接传入文件路径/);
  assert.throws(() => assertNoRendererPromptPathPayload({ filePath: '/etc/passwd' }), /不允许渲染层直接传入文件路径/);
  assert.throws(() => assertNoRendererPromptPathPayload({ outputPath: 'D:\\out.json' }), /不允许渲染层直接传入文件路径/);

  // 经主进程原生对话框导出再导入
  const outFile = join(dir, 'exported-prompts.json');
  const dialogHost = {
    showSaveDialog: async () => ({ canceled: false, filePath: outFile }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [outFile] }),
  };
  const expRes = await exportPromptsViaDialog(lib, dialogHost, {});
  assert.equal(expRes.canceled, false);
  assert.equal(expRes.count, 6);

  const impRes = await importPromptsViaDialog(lib, dialogHost, { mode: 'merge' });
  assert.equal(impRes.canceled, false);
  assert.equal(impRes.skipped, 6);
});

// ============================================================================
// 5. 安全插入策略、自动回退剪贴板与源码级「绝不自动提交发送」底线校验
// ============================================================================
test('P1-4: Isolated World 安全插入（execCommand / InputEvent / beforeinput），失败自动回退剪贴板且绝不自动提交', async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = new PromptLibrary(dir);

  // 5.1 textarea + execCommand 成功
  const ta1 = {
    tagName: 'TEXTAREA',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    focused: false,
    focus() { this.focused = true; },
    dispatchEvent() { return true; },
  };
  const doc1 = {
    activeElement: ta1,
    execCommand(cmd, _ui, val) {
      if (cmd === 'insertText') {
        ta1.value += val;
        return true;
      }
      return false;
    },
  };
  const r1 = hudInsertPromptText('请审查当前 diff', { document: doc1 });
  assert.equal(r1.ok, true);
  assert.equal(r1.inserted, true);
  assert.equal(r1.method, 'execCommand');
  assert.equal(ta1.value, '请审查当前 diff');

  // 5.2 textarea + execCommand 失效 -> 回退原生 value + InputEvent('input')
  const dispatchedEvents = [];
  const ta2 = {
    tagName: 'TEXTAREA',
    value: '前缀 ',
    selectionStart: 3,
    selectionEnd: 3,
    focus() {},
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
    dispatchEvent(ev) { dispatchedEvents.push(ev); return true; },
  };
  const doc2 = {
    activeElement: ta2,
    execCommand() { return false; },
  };
  const r2 = hudInsertPromptText('插入内容', { document: doc2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.inserted, true);
  assert.equal(r2.method, 'inputEvent');
  assert.equal(ta2.value, '前缀 插入内容');
  assert.equal(dispatchedEvents.length, 1);
  assert.equal(dispatchedEvents[0].type, 'input');

  // 5.3 contenteditable 拒绝受控写入 -> 返回 insert_unverified（绝不篡改 innerHTML）
  let innerHtmlMutated = false;
  const ce = {
    tagName: 'DIV',
    isContentEditable: true,
    textContent: '旧文本',
    set innerHTML(_v) { innerHtmlMutated = true; },
    focus() {},
    dispatchEvent() { return true; },
    getAttribute(k) { return k === 'contenteditable' ? 'true' : null; },
  };
  const doc3 = {
    activeElement: ce,
    execCommand() { return false; },
  };
  const r3 = hudInsertPromptText('受控富文本测试', { document: doc3 });
  assert.equal(r3.ok, false);
  assert.equal(r3.inserted, false);
  assert.equal(r3.reason, 'insert_unverified');
  assert.equal(innerHtmlMutated, false);

  // 5.4 无可写输入控件 -> 返回 no_editable_target
  const r4 = hudInsertPromptText('无焦点测试', { document: { activeElement: null, querySelectorAll: () => [] } });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'no_editable_target');

  // 5.5 deliverPromptTextSafely：插入成功时不污染剪贴板；插入失败时自动回退剪贴板
  const clipboardWrites = [];
  const okDelivery = await deliverPromptTextSafely(
    { id: 'builtin-pr-review', variables: { 目标范围: 'core/prompt-library.ts' }, mode: 'auto' },
    {
      library: lib,
      insertIntoChat: async (text) => {
        assert.ok(text.includes('core/prompt-library.ts'));
        return { ok: true, inserted: true, method: 'execCommand' };
      },
      writeClipboard: (text) => clipboardWrites.push(text),
    },
  );
  assert.equal(okDelivery.mode, 'inserted');
  assert.equal(okDelivery.copiedToClipboard, false);
  assert.equal(okDelivery.useCount, 1);
  assert.equal(clipboardWrites.length, 0);

  const fallbackDelivery = await deliverPromptTextSafely(
    { id: 'builtin-pr-review', variables: { 目标范围: 'renderer/pages/prompts.js' }, mode: 'auto' },
    {
      library: lib,
      insertIntoChat: async () => ({ ok: false, inserted: false, reason: 'no_editable_target' }),
      writeClipboard: (text) => clipboardWrites.push(text),
    },
  );
  assert.equal(fallbackDelivery.mode, 'clipboard');
  assert.equal(fallbackDelivery.inserted, false);
  assert.equal(fallbackDelivery.copiedToClipboard, true);
  assert.equal(fallbackDelivery.fallbackReason, 'no_editable_target');
  assert.equal(fallbackDelivery.useCount, 2);
  assert.equal(clipboardWrites.length, 1);
  assert.ok(clipboardWrites[0].includes('renderer/pages/prompts.js'));

  // 5.6 源码底线审计：所有提示词填充模块绝不允许自动触发 Enter / KeyboardEvent / submit / 点击发送按钮
  const auditFiles = [
    '../runtime/hud-prompt-insert.js',
    '../electron/ipc-prompt-guards.ts',
    '../core/prompt-library.ts',
  ];
  for (const rel of auditFiles) {
    const src = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/\bnew\s+KeyboardEvent\b/.test(src), false, `${rel} 不得构造 KeyboardEvent`);
    assert.equal(/\.submit\s*\(/.test(src), false, `${rel} 不得调用 form.submit()`);
    assert.equal(/\.click\s*\(/.test(src), false, `${rel} 不得自动点击按钮`);
    assert.equal(/key\s*:\s*['"]Enter['"]/.test(src), false, `${rel} 不得伪造 Enter 按键`);
  }
});

// ============================================================================
// 6. HUD 片段按钮事件、CdpHudBridge OPEN_PROMPT_PICKER 与 Isolated World 插入调用
// ============================================================================
test('P1-4: HUD 片段按钮在空新会话也可触发 OPEN_PROMPT_PICKER，CdpHudBridge 回调并定向插入', async () => {
  const emitted = [];
  const inst = new HudInstance('pane-new', {
    paneSlotId: 'slot-new',
    locale: 'zh-Hans',
    onBridgeEvent: (payload) => emitted.push(payload),
  });
  // 模拟新会话尚未产生 currentConvId
  inst.currentConvId = null;
  inst.handleSnippetsClick({ stopPropagation() {} });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, 'OPEN_PROMPT_PICKER');
  assert.equal(emitted[0].paneSlotId, 'slot-new');
  inst.dispose();

  const evaluated = [];
  const openedRequests = [];
  const engine = { getConversationMetrics: async () => null, clearCache() {} };
  const bridge = new CdpHudBridge({
    engine,
    pollIntervalMs: 0,
    onOpenPromptPicker: (req) => {
      openedRequests.push(req);
    },
  });
  try {
    await bridge.attachToTarget(
      'target-chat-1',
      {
        send: async () => ({}),
        evaluate: async (expr) => {
          evaluated.push(expr);
          return { ok: true, inserted: true, method: 'execCommand' };
        },
      },
      () => 11,
    );

    bridge.handleRawBindingPayload(
      'target-chat-1',
      JSON.stringify({
        type: 'OPEN_PROMPT_PICKER',
        conversationId: '',
        cascadeId: 'pane-new',
        paneSlotId: 'slot-new',
        timestamp: Date.now(),
      }),
    );

    assert.equal(openedRequests.length, 1);
    assert.equal(openedRequests[0].targetId, 'target-chat-1');
    assert.equal(openedRequests[0].paneSlotId, 'slot-new');
    // OPEN_PROMPT_PICKER 不应污染 activePanes
    assert.equal(bridge.getActivePanes().length, 0);

    const insRes = await bridge.insertPromptText('测试安全填充');
    assert.equal(insRes.ok, true);
    assert.equal(insRes.inserted, true);
    assert.equal(insRes.targetId, 'target-chat-1');
    assert.equal(evaluated.length, 1);
    assert.ok(evaluated[0].includes('insertPromptText'));
    assert.ok(evaluated[0].includes('slot-new'));
  } finally {
    bridge.dispose();
  }
});

// ============================================================================
// 7. 全局快捷键偏好白名单与校验
// ============================================================================
test('P1-4: config-store 允许并严格校验 promptPickerShortcut 快捷键配置', () => {
  assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('promptPickerShortcut'), true);
  assert.equal(DEFAULT_PROMPT_PICKER_SHORTCUT, 'CommandOrControl+Shift+P');
  assert.equal(sanitizePromptPickerShortcut('CommandOrControl+Shift+P'), 'CommandOrControl+Shift+P');
  assert.equal(sanitizePromptPickerShortcut('Alt+Shift+K'), 'Alt+Shift+K');
  assert.equal(sanitizePromptPickerShortcut(''), '');
  assert.equal(sanitizePromptPickerShortcut('P'), undefined);
  assert.equal(sanitizePromptPickerShortcut('Ctrl+Shift+Bad Key'), undefined);
  assert.equal(sanitizePromptPickerShortcut('Ctrl+\nP'), undefined);

  const patched = sanitizeRuntimePreferencesPatch({
    promptPickerShortcut: 'Control+Alt+P',
    unknownKey: 'ignored',
  });
  assert.equal(patched.promptPickerShortcut, 'Control+Alt+P');
  assert.equal('unknownKey' in patched, false);
});

// ============================================================================
// 8. 联动 P0-4 备份与恢复（box_data 包含 prompts.json）
// ============================================================================
test('P1-4: P0-4 box_data 备份与恢复完整包含并还原 prompts.json', async (t) => {
  const sandbox = await makeTempDir('agbox-p1-4-backup-');
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const stateDir = join(sandbox, 'state');
  const outDir = join(sandbox, 'exports');
  await mkdir(join(geminiDir, 'antigravity'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  const lib = new PromptLibrary(stateDir);
  const saved = await lib.save({
    title: '备份恢复校验模板',
    category: 'handoff',
    tags: ['backup', 'p0-4'],
    content: '确认 {{目标}} 已完整备份。',
    pinned: true,
  });

  const zipPath = join(outDir, 'box-data-prompts.zip');
  const backupRes = await createBackupArchive({
    targetZipPath: zipPath,
    geminiDir,
    stateDir,
    scopes: ['box_data'],
  });
  assert.ok(
    backupRes.manifest.entries.some(
      (e) => e.scope === 'box_data' && e.relativeTargetPath === PROMPTS_FILENAME && e.archivePath === `box_data/${PROMPTS_FILENAME}`,
    ),
  );

  // 修改本地 prompts.json 后通过覆盖策略恢复
  await lib.delete(saved.id);
  assert.equal(await lib.get(saved.id), null);

  const preview = await previewBackupRestore({
    zipPath,
    geminiDir,
    stateDir,
    selectedScopes: ['box_data'],
    isAntigravityRunning: async () => false,
  });
  assert.equal(preview.ok, true);
  assert.ok(preview.conflictItems.some((e) => e.relativeTargetPath === PROMPTS_FILENAME && e.status === 'conflict'));

  const trashLog = [];
  const restoreRes = await restoreBackupArchive({
    zipPath,
    geminiDir,
    stateDir,
    selectedScopes: ['box_data'],
    conflictStrategy: 'overwrite',
    expectedArchiveSha256: preview.archiveSha256,
    isAntigravityRunning: async () => false,
    moveToSystemTrash: async (paths) => {
      trashLog.push(...paths);
      return true;
    },
  });
  assert.ok(restoreRes.overwrittenCount >= 1);
  assert.ok(trashLog.length >= 1);

  const restoredTpl = await new PromptLibrary(stateDir).get(saved.id);
  assert.equal(restoredTpl?.title, '备份恢复校验模板');
  assert.equal(restoredTpl?.content, '确认 {{目标}} 已完整备份。');
});
