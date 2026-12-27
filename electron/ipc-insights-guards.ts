/**
 * AntigravityBox — P1-3 洞察战报 PNG 导出与剪贴板写入安全守卫（纯 Node，便于单测）。
 *
 * 安全红线：
 * 1. 严禁渲染层传入任何磁盘路径字段，落盘路径只能由主进程原生 showSaveDialog 选定；
 * 2. 严格限制最大字节数（<= 10 MB），拒绝超限负载或非法 base64；
 * 3. 严格校验 PNG 8 字节魔数头（89 50 4E 47 0D 0A 1A 0A）与 IHDR 块标识，拒绝伪造二进制；
 * 4. 默认文件名执行 basename() 与非法字符净化，防止路径穿越。
 */
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

export const MAX_INSIGHTS_PNG_BYTES = 10 * 1024 * 1024; // 10 MB
const MIN_INSIGHTS_PNG_BYTES = 24;
const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_BYTES = Buffer.from([0x49, 0x48, 0x44, 0x52]); // "IHDR"

const FORBIDDEN_PNG_PATH_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filePath',
  'filePaths',
  'targetPath',
  'outputPath',
  'savePath',
  'dest',
  'destPath',
  'destination',
  'dir',
  'directory',
]);

export interface InsightsPngSaveDialogResult {
  canceled: boolean;
  filePath?: string;
}

export interface InsightsPngDialogHost {
  showSaveDialog: (options: {
    title: string;
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<InsightsPngSaveDialogResult>;
}

export type InsightsPngValidationResult =
  | { ok: true; buffer: Buffer; fileName: string }
  | { ok: false; error: string };

/** 拒绝渲染层传入任意目标路径字段。 */
export function assertNoRendererPngPathPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PNG_PATH_KEYS.has(key) && rec[key] !== undefined) {
      throw new Error('不允许渲染层直接指定保存路径，必须通过主进程原生保存对话框选择');
    }
  }
}

export function sanitizeInsightsPngFileName(rawName: unknown, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const fallback = `antigravity-insights-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.png`;
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  const rawBase = basename(rawName.replace(/\\/g, '/').trim());
  const cleaned = rawBase.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  const withExt = cleaned.toLowerCase().endsWith('.png') ? cleaned : `${cleaned}.png`;
  return withExt.slice(0, 120);
}

/**
 * 严格校验 PNG base64 / dataUrl 载荷：
 * - 限制解码前/后体积 <= maxBytes（默认 10 MB）；
 * - 严格验证 PNG 魔数头（89 50 4E 47 0D 0A 1A 0A）与 IHDR 块头。
 */
export function validateInsightsPngPayload(
  payload: unknown,
  maxBytes = MAX_INSIGHTS_PNG_BYTES,
): InsightsPngValidationResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: '无效的 PNG 导出载荷' };
  }
  try {
    assertNoRendererPngPathPayload(payload);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '不允许渲染层指定路径' };
  }
  const rec = payload as Record<string, unknown>;
  const rawInput =
    typeof rec.dataUrl === 'string'
      ? rec.dataUrl
      : typeof rec.base64 === 'string'
        ? rec.base64
        : '';
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: '缺少 PNG 图像数据' };
  }

  let b64 = trimmed;
  if (trimmed.startsWith('data:')) {
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx < 0) return { ok: false, error: 'PNG Data URL 格式无效' };
    const header = trimmed.slice(0, commaIdx).toLowerCase();
    if (header !== 'data:image/png;base64') {
      return { ok: false, error: '仅允许标准 PNG base64 图像数据' };
    }
    b64 = trimmed.slice(commaIdx + 1);
  }

  const compact = b64.replace(/\s+/g, '');
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return { ok: false, error: 'PNG base64 编码格式无效' };
  }

  const maxBase64Len = Math.ceil(maxBytes / 3) * 4 + 4;
  if (compact.length > maxBase64Len) {
    return { ok: false, error: `PNG 图像体积超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）` };
  }

  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length < MIN_INSIGHTS_PNG_BYTES) {
    return { ok: false, error: 'PNG 图像数据不完整' };
  }
  if (buffer.length > maxBytes) {
    return { ok: false, error: `PNG 图像体积超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）` };
  }
  if (!buffer.subarray(0, 8).equals(PNG_MAGIC_BYTES)) {
    return { ok: false, error: '非法文件头：仅接受标准 PNG 魔数头图像' };
  }
  if (!buffer.subarray(12, 16).equals(PNG_IHDR_BYTES)) {
    return { ok: false, error: '非法 PNG 结构：缺少 IHDR 头部块' };
  }

  const fileName = sanitizeInsightsPngFileName(rec.suggestedName ?? rec.fileName);
  return { ok: true, buffer, fileName };
}

export async function handleInsightsSavePng(
  payload: unknown,
  dialogs: InsightsPngDialogHost,
  options?: { maxBytes?: number; writeFileFn?: (filePath: string, data: Buffer) => Promise<void> },
): Promise<{ saved: boolean; canceled: boolean; fileName: string; bytes: number }> {
  assertNoRendererPngPathPayload(payload);
  const checked = validateInsightsPngPayload(payload, options?.maxBytes ?? MAX_INSIGHTS_PNG_BYTES);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const dlgRes = await dialogs.showSaveDialog({
    title: '保存周期复盘战报 (Zero-PII PNG)',
    defaultPath: checked.fileName,
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
  });
  if (dlgRes.canceled || !dlgRes.filePath) {
    return { saved: false, canceled: true, fileName: checked.fileName, bytes: 0 };
  }
  const writer = options?.writeFileFn ?? ((p: string, data: Buffer) => writeFile(p, data));
  await writer(dlgRes.filePath, checked.buffer);
  return {
    saved: true,
    canceled: false,
    fileName: checked.fileName,
    bytes: checked.buffer.length,
  };
}
