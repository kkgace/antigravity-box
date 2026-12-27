/**
 * AntigravityBox — P1-4 Prompt 模板库 IPC 安全守卫与安全插入回退策略（纯 Node，便于单测）。
 * 安全底线：
 * 1. 导入导出路径必须由主进程原生系统对话框选定，严禁渲染层传任意文件路径；
 * 2. 插入 Antigravity 聊天框优先安全插入纯文本，插入失败/无活动输入框时自动回退到剪贴板；
 * 3. 绝不自动触发发送（never auto-submit）。
 */
import { lstat, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { atomicText } from '../core/files.js';
import {
  MAX_PROMPT_CONTENT_BYTES,
  MAX_PROMPT_IMPORT_BYTES,
  renderPromptTemplate,
  type PromptImportResult,
  type PromptLibrary,
} from '../core/prompt-library.js';
import type { HudInsertPromptResult } from '../core/hud/types.js';
import { isRegularUserFile } from '../windows/paths.js';

export interface PromptDialogHost {
  showSaveDialog: (options: {
    title: string;
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<{ canceled: boolean; filePath?: string }>;
  showOpenDialog: (options: {
    title: string;
    properties: Array<'openFile'>;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<{ canceled: boolean; filePaths: string[] }>;
}

const FORBIDDEN_RENDERER_PATH_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filePath',
  'filePaths',
  'targetPath',
  'outputPath',
  'savePath',
  'destPath',
  'destination',
  'dir',
  'directory',
]);

export function assertNoRendererPromptPathPayload(
  payload: Record<string, unknown> | null | undefined,
): void {
  if (!payload || typeof payload !== 'object') return;
  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_RENDERER_PATH_KEYS.has(key) && payload[key] !== undefined) {
      throw new Error('不允许渲染层直接传入文件路径，必须通过主进程原生文件对话框选择');
    }
  }
}

export async function exportPromptsViaDialog(
  library: Pick<PromptLibrary, 'exportJson'>,
  dialogHost: PromptDialogHost,
  payload?: Record<string, unknown> | null,
): Promise<{ canceled: boolean; count?: number; fileName?: string }> {
  assertNoRendererPromptPathPayload(payload);
  const exported = await library.exportJson();
  const res = await dialogHost.showSaveDialog({
    title: '导出 Prompt 模板库 (JSON)',
    defaultPath: exported.suggestedName,
    filters: [{ name: 'JSON 文件', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) {
    return { canceled: true };
  }
  await atomicText(res.filePath, exported.json);
  return {
    canceled: false,
    count: exported.count,
    fileName: basename(res.filePath),
  };
}

export async function importPromptsViaDialog(
  library: Pick<PromptLibrary, 'importJson'>,
  dialogHost: PromptDialogHost,
  payload?: Record<string, unknown> | null,
): Promise<({ canceled: true } | ({ canceled: false; fileName: string } & Omit<PromptImportResult, 'templates'>))> {
  assertNoRendererPromptPathPayload(payload);
  const mode = payload?.mode === 'replace' ? 'replace' : 'merge';
  const res = await dialogHost.showOpenDialog({
    title: '导入 Prompt 模板库 (JSON)',
    properties: ['openFile'],
    filters: [{ name: 'JSON 文件', extensions: ['json'] }],
  });
  if (res.canceled || !Array.isArray(res.filePaths) || !res.filePaths[0]) {
    return { canceled: true };
  }
  const chosenPath = res.filePaths[0];
  const st = await lstat(chosenPath);
  if (st.isSymbolicLink() || !st.isFile() || !isRegularUserFile(st)) {
    throw new Error('仅允许导入本地普通 JSON 文件（不支持符号链接或特殊设备文件）');
  }
  if (st.size > MAX_PROMPT_IMPORT_BYTES) {
    throw new Error(`导入文件体积超过 ${Math.floor(MAX_PROMPT_IMPORT_BYTES / (1024 * 1024))}MB 上限`);
  }
  const rawText = await readFile(chosenPath, 'utf8');
  const result = await library.importJson(rawText, mode);
  return {
    canceled: false,
    fileName: basename(chosenPath),
    imported: result.imported,
    updated: result.updated,
    skipped: result.skipped,
    total: result.total,
  };
}

export interface PromptInsertRequest {
  id?: string;
  text?: string;
  variables?: Record<string, string | number | boolean | null | undefined>;
  mode?: 'auto' | 'insert' | 'clipboard';
  targetId?: string;
  paneSlotId?: string;
}

export interface PromptInsertDeliveryResult {
  ok: true;
  mode: 'inserted' | 'clipboard';
  inserted: boolean;
  copiedToClipboard: boolean;
  textLength: number;
  method?: string;
  fallbackReason?: string;
  useCount?: number;
  missingVariables: string[];
}

export interface PromptInsertDeliveryDeps {
  library: Pick<PromptLibrary, 'get' | 'recordUse'>;
  insertIntoChat: (
    text: string,
    opts?: { targetId?: string; paneSlotId?: string },
  ) => Promise<HudInsertPromptResult>;
  writeClipboard: (text: string) => void;
}

/**
 * 安全渲染并投递 Prompt 文本：
 * - mode === 'clipboard'：直接写入剪贴板；
 * - mode === 'auto' / 'insert'：先尝试通过 HUD Isolated World 安全插入当前聊天输入框；
 *   若插入未生效、无连接窗口或异常，立即自动回退到剪贴板并标记 fallbackReason；
 * - 绝不自动提交/发送（never auto-submit）。
 */
export async function deliverPromptTextSafely(
  req: PromptInsertRequest,
  deps: PromptInsertDeliveryDeps,
): Promise<PromptInsertDeliveryResult> {
  const mode = req?.mode === 'clipboard' ? 'clipboard' : 'auto';
  const id = typeof req?.id === 'string' && req.id.trim() ? req.id.trim() : '';
  const variables =
    req?.variables && typeof req.variables === 'object' && !Array.isArray(req.variables)
      ? req.variables
      : undefined;

  let renderedText = '';
  let missingVariables: string[] = [];

  if (id) {
    const tpl = await deps.library.get(id);
    if (!tpl) {
      throw new Error('未找到指定的 Prompt 模板');
    }
    const rendered = renderPromptTemplate(tpl.content, variables);
    renderedText = rendered.text;
    missingVariables = rendered.missingVariables;
  } else if (typeof req?.text === 'string') {
    const rendered = renderPromptTemplate(req.text, variables);
    renderedText = rendered.text;
    missingVariables = rendered.missingVariables;
  } else {
    throw new Error('请指定模板 ID 或要填充的文本内容');
  }

  if (!renderedText.trim()) {
    throw new Error('渲染后的提示词内容为空');
  }
  if (Buffer.byteLength(renderedText, 'utf8') > MAX_PROMPT_CONTENT_BYTES) {
    throw new Error(`填充内容超过 ${Math.floor(MAX_PROMPT_CONTENT_BYTES / 1024)}KB 安全上限`);
  }

  let useCount: number | undefined;
  if (id) {
    const updated = await deps.library.recordUse(id);
    if (updated) useCount = updated.useCount;
  }

  if (mode === 'clipboard') {
    deps.writeClipboard(renderedText);
    return {
      ok: true,
      mode: 'clipboard',
      inserted: false,
      copiedToClipboard: true,
      textLength: renderedText.length,
      useCount,
      missingVariables,
    };
  }

  let insertResult: HudInsertPromptResult | null = null;
  let fallbackReason = 'no_connected_window';
  try {
    insertResult = await deps.insertIntoChat(renderedText, {
      ...(typeof req?.targetId === 'string' && req.targetId.trim() ? { targetId: req.targetId.trim() } : {}),
      ...(typeof req?.paneSlotId === 'string' && req.paneSlotId.trim() ? { paneSlotId: req.paneSlotId.trim() } : {}),
    });
    if (insertResult?.ok && insertResult.inserted) {
      return {
        ok: true,
        mode: 'inserted',
        inserted: true,
        copiedToClipboard: false,
        textLength: renderedText.length,
        method: insertResult.method,
        useCount,
        missingVariables,
      };
    }
    if (insertResult?.reason) fallbackReason = insertResult.reason;
  } catch (err) {
    fallbackReason = err instanceof Error && err.message ? err.message : 'insert_failed';
  }

  deps.writeClipboard(renderedText);
  return {
    ok: true,
    mode: 'clipboard',
    inserted: false,
    copiedToClipboard: true,
    textLength: renderedText.length,
    fallbackReason,
    useCount,
    missingVariables,
  };
}
