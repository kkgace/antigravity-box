/**
 * HUD Isolated World 聊天输入框纯文本安全填充模块（P1-4）。
 * 底线约束：
 * - 仅插入纯文本到已聚焦或可见的聊天输入控件（contenteditable / textarea / input）；
 * - 插入后校验 DOM 内容确实发生变化，若受控编辑器未接受则返回 { ok: false, inserted: false } 交由主进程自动回退剪贴板；
 * - 绝不派发 Enter 按键、绝不调用 submit、绝不点击发送按钮（never auto-submit）。
 */

function isHudOwnedElement(el) {
  let cur = el;
  while (cur) {
    if (cur.getAttribute?.('data-gravitybox-hud') === '1' || cur.id === 'hud-toolbar') {
      return true;
    }
    cur = cur.parentNode || cur.host || null;
  }
  return false;
}

function isEditableChatControl(el) {
  if (!el || typeof el !== 'object') return false;
  if (isHudOwnedElement(el)) return false;
  if (el.disabled || el.readOnly) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase();
    return type === 'text' || type === 'search' || type === '';
  }
  if (
    el.isContentEditable === true ||
    el.getAttribute?.('contenteditable') === 'true' ||
    el.getAttribute?.('contenteditable') === 'plaintext-only'
  ) {
    return true;
  }
  return false;
}

function isVisibleEditable(el) {
  if (!isEditableChatControl(el)) return false;
  if (el.isConnected === false) return false;
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect && rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}

function findEditableInContainer(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return null;
  const list = container.querySelectorAll(
    '[contenteditable="true"], [contenteditable="plaintext-only"], textarea, [role="textbox"]',
  );
  for (const candidate of list) {
    if (isVisibleEditable(candidate)) return candidate;
  }
  return null;
}

function resolveTargetEditableElement(doc, options) {
  const paneSlotId = typeof options?.paneSlotId === 'string' ? options.paneSlotId.trim() : '';
  const instances = options?.instances;

  if (paneSlotId && instances && typeof instances.values === 'function') {
    for (const inst of instances.values()) {
      if (inst?.paneSlotId === paneSlotId || inst?.cascadeId === paneSlotId) {
        const found = findEditableInContainer(inst.targetComposer);
        if (found) return found;
      }
    }
  }

  if (doc?.activeElement && isVisibleEditable(doc.activeElement)) {
    return doc.activeElement;
  }

  if (instances && typeof instances.values === 'function') {
    for (const inst of instances.values()) {
      const found = findEditableInContainer(inst?.targetComposer);
      if (found) return found;
    }
  }

  if (typeof doc?.querySelectorAll === 'function') {
    const fallbackSelectors = [
      '[data-testid="agent-input-box"] [contenteditable="true"]',
      '[data-testid="agent-input-box"] textarea',
      '.surface-composer [contenteditable="true"]',
      '.surface-composer textarea',
      '[role="textbox"][contenteditable="true"]',
      'textarea',
    ];
    for (const sel of fallbackSelectors) {
      const nodes = doc.querySelectorAll(sel);
      for (const node of nodes) {
        if (isVisibleEditable(node)) return node;
      }
    }
  }

  return null;
}

function buildProbeSnippet(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines[0] || String(text).trim();
  return first.slice(0, 32);
}

function verifyTextInserted(before, after, text) {
  if (typeof after !== 'string') return false;
  if (after === before) return false;
  const probe = buildProbeSnippet(text);
  if (!probe) return after.length > before.length;
  return after.includes(probe);
}

function ensureSelectionInsideElement(doc, el) {
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const sel = win?.getSelection?.() || doc?.getSelection?.();
  if (!sel || typeof doc?.createRange !== 'function') return;
  const anchorInside = sel.anchorNode && typeof el.contains === 'function' && el.contains(sel.anchorNode);
  if (anchorInside) return;
  try {
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
}

function dispatchSafeInputEvent(el, type, text) {
  if (typeof el.dispatchEvent !== 'function') return false;
  try {
    if (typeof InputEvent === 'function') {
      return el.dispatchEvent(
        new InputEvent(type, {
          bubbles: true,
          cancelable: type === 'beforeinput',
          inputType: 'insertText',
          data: text,
        }),
      );
    }
  } catch {}
  try {
    if (typeof Event === 'function') {
      return el.dispatchEvent(new Event(type, { bubbles: true, cancelable: type === 'beforeinput' }));
    }
  } catch {}
  return false;
}

function insertIntoTextInputControl(doc, el, text) {
  const before = typeof el.value === 'string' ? el.value : '';
  try {
    el.focus?.();
  } catch {}

  // 1. 首选标准 execCommand('insertText')，兼容框架受控状态与撤销栈
  if (typeof doc?.execCommand === 'function') {
    try {
      const ok = doc.execCommand('insertText', false, text);
      const after = typeof el.value === 'string' ? el.value : '';
      if (ok && verifyTextInserted(before, after, text)) {
        return { ok: true, inserted: true, method: 'execCommand' };
      }
    } catch {}
  }

  // 2. 次选：通过原生 value setter 在光标位置插入纯文本并派发标准 input 事件
  try {
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : before.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : before.length;
    const nextValue = `${before.slice(0, start)}${text}${before.slice(end)}`;
    const proto =
      String(el.tagName || '').toUpperCase() === 'TEXTAREA'
        ? typeof HTMLTextAreaElement !== 'undefined'
          ? HTMLTextAreaElement.prototype
          : null
        : typeof HTMLInputElement !== 'undefined'
          ? HTMLInputElement.prototype
          : null;
    const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    if (typeof nativeSetter === 'function') {
      nativeSetter.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
    const caret = start + text.length;
    try {
      el.setSelectionRange?.(caret, caret);
    } catch {}
    dispatchSafeInputEvent(el, 'input', text);
    const after = typeof el.value === 'string' ? el.value : '';
    if (verifyTextInserted(before, after, text)) {
      return { ok: true, inserted: true, method: 'inputEvent' };
    }
  } catch {}

  return { ok: false, inserted: false, reason: 'insert_unverified' };
}

function insertIntoContentEditable(doc, el, text) {
  const before = typeof el.textContent === 'string' ? el.textContent : '';
  try {
    el.focus?.();
  } catch {}
  ensureSelectionInsideElement(doc, el);

  // 1. 首选标准 execCommand('insertText')，兼容大多数现代受控富文本编辑器
  if (typeof doc?.execCommand === 'function') {
    try {
      const ok = doc.execCommand('insertText', false, text);
      const after = typeof el.textContent === 'string' ? el.textContent : '';
      if (ok && verifyTextInserted(before, after, text)) {
        return { ok: true, inserted: true, method: 'execCommand' };
      }
    } catch {}
  }

  // 2. 次选：派发标准 beforeinput (insertText)，供 Lexical / ProseMirror / Slate 等受控编辑器捕获
  try {
    dispatchSafeInputEvent(el, 'beforeinput', text);
    const after = typeof el.textContent === 'string' ? el.textContent : '';
    if (verifyTextInserted(before, after, text)) {
      return { ok: true, inserted: true, method: 'beforeinput' };
    }
  } catch {}

  // 若受控富文本编辑器未响应，绝不强行篡改 innerHTML，交由主进程立即回退剪贴板
  return { ok: false, inserted: false, reason: 'insert_unverified' };
}

export function hudInsertPromptText(text, options = undefined) {
  if (typeof text !== 'string' || !text.length) {
    return { ok: false, inserted: false, reason: 'empty_text' };
  }
  const doc = options?.document || (typeof document !== 'undefined' ? document : null);
  if (!doc) {
    return { ok: false, inserted: false, reason: 'no_document' };
  }
  const target = resolveTargetEditableElement(doc, options);
  if (!target) {
    return { ok: false, inserted: false, reason: 'no_editable_target' };
  }
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    return insertIntoTextInputControl(doc, target, text);
  }
  return insertIntoContentEditable(doc, target, text);
}
