import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicJson } from './files.js';
import { isRegularUserFile, stateDir as defaultStateDir } from '../windows/paths.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';

export const PROMPTS_FILENAME = 'prompts.json';
export const PROMPTS_SCHEMA_VERSION = 1;
export const PROMPTS_EXPORT_FORMAT = 'antigravitybox-prompts-v1';

export const MAX_PROMPT_TEMPLATES = 500;
export const MAX_PROMPT_CONTENT_BYTES = 32 * 1024;
export const MAX_PROMPT_TITLE_LENGTH = 120;
export const MAX_PROMPT_CATEGORY_LENGTH = 48;
export const MAX_PROMPT_TAGS = 20;
export const MAX_PROMPT_TAG_LENGTH = 32;
export const MAX_PROMPT_VAR_NAME_LENGTH = 64;
export const MAX_PROMPT_IMPORT_BYTES = 4 * 1024 * 1024;

export const BUILTIN_PROMPT_CATEGORIES = [
  'review',
  'refactor',
  'test',
  'debug',
  'handoff',
] as const;

export interface PromptTemplate {
  id: string;
  title: string;
  category: string;
  tags: string[];
  content: string;
  pinned: boolean;
  useCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PromptVariableSpec {
  name: string;
  defaultValue: string;
  hasDefault: boolean;
}

export interface PromptRenderResult {
  text: string;
  variables: PromptVariableSpec[];
  missingVariables: string[];
  resolvedVariables: Record<string, string>;
}

export interface PromptLibraryStoreFile {
  schema: number;
  updatedAt: string;
  templates: PromptTemplate[];
}

export interface PromptTemplateInput {
  id?: string;
  title: string;
  category?: string;
  tags?: string[] | string;
  content: string;
  pinned?: boolean;
}

export interface PromptSearchOptions {
  query?: string;
  category?: string;
  tag?: string;
  pinnedOnly?: boolean;
}

export interface PromptListResult {
  templates: PromptTemplate[];
  categories: string[];
  tags: string[];
  totalCount: number;
}

export interface PromptImportResult {
  imported: number;
  updated: number;
  skipped: number;
  total: number;
  templates: PromptTemplate[];
}

const VARIABLE_TOKEN_RE = /\{\{([^{}\r\n]+?)\}\}/g;
const DISALLOWED_DEVICE_OR_UNC_RE = /^(\\\\[^\\]|\/\/[^/]|\\\\[?.]\\)/;

function isSafeStorageDirPath(dir: string): boolean {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  if (dir.includes('\0') || /[\r\n]/.test(dir)) return false;
  if (DISALLOWED_DEVICE_OR_UNC_RE.test(dir.trim())) return false;
  return true;
}

export function createDefaultPromptTemplates(nowIso = new Date().toISOString()): PromptTemplate[] {
  return [
    {
      id: 'builtin-pr-review',
      title: 'PR 审查清单',
      category: 'review',
      tags: ['PR', 'Code Review', '安全'],
      content: [
        '请以资深工程师视角审查以下改动：{{目标范围:当前 diff / PR 改动}}。',
        '请重点核查：{{重点关注:正确性、边界条件、安全边界与性能退化}}。',
        '输出要求：',
        '1. 按「阻断问题 / 重要建议 / 轻微优化」分级列出问题，并附具体文件与行号；',
        '2. 指出缺失的测试覆盖与潜在回归风险；',
        '3. 仅提出高信噪比意见，不修改代码。',
      ].join('\n'),
      pinned: true,
      useCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'builtin-safe-refactor',
      title: '安全重构约束',
      category: 'refactor',
      tags: ['重构', '零回归', '架构'],
      content: [
        '请对 {{目标模块}} 进行结构化重构，目标：{{重构目标:降低耦合、拆分职责并提升可读性}}。',
        '硬性约束：',
        '1. 严格保持 {{保留契约:对外 API、数据格式与现有行为}} 完全兼容；',
        '2. 不引入新的第三方运行时依赖，不顺手修改无关文件；',
        '3. 分小步推进，每步保持可编译与测试通过，最后给出改动清单与验证结果。',
      ].join('\n'),
      pinned: false,
      useCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'builtin-unit-test',
      title: '单测补全模板',
      category: 'test',
      tags: ['单测', '边界条件', '回归'],
      content: [
        '请为 {{目标函数或模块}} 补充单元测试（测试框架：{{测试框架:项目现有框架}}）。',
        '必须覆盖：',
        '1. 典型正常路径与返回值契约；',
        '2. 空值、极值、非法输入、并发/竞态等关键边界条件；',
        '3. 已修复缺陷的回归用例（确保改回旧逻辑时会失败）。',
        '请优先使用本地隔离临时目录或纯函数桩，不依赖外网。',
      ].join('\n'),
      pinned: false,
      useCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'builtin-root-cause-debug',
      title: '根因排查框架',
      category: 'debug',
      tags: ['排查', 'Bug', '根因'],
      content: [
        '请按根因分析流程定位以下问题：',
        '- 异常现象：{{现象描述}}',
        '- 复现步骤：{{复现步骤:待结合代码与日志确认}}',
        '- 排查要求：先基于代码与日志列出 Top 3 假设，逐一验证并定位唯一根因；给出最小修复方案、影响面评估及防复发测试，确认后再动手修改。',
      ].join('\n'),
      pinned: false,
      useCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'builtin-handoff-summary',
      title: '长会话 /handoff 总结交接',
      category: 'handoff',
      tags: ['handoff', '上下文', '交接'],
      content: [
        '/handoff 请为当前会话生成一份高密度、可直接在新会话继续执行的交接摘要。',
        '- 当前任务目标：{{当前任务目标}}',
        '- 期望下一步：{{下一步计划:继续完成剩余实现与全量验证}}',
        '请严格按以下 5 节输出：',
        '1. 已完成改动（绝对文件路径 + 关键函数/设计决策）；',
        '2. 已验证通过的命令与测试结果；',
        '3. 未完成项与精确切入点；',
        '4. 已知约束、避坑点与未决问题；',
        '5. 下一会话第一条可直接执行的步骤。',
      ].join('\n'),
      pinned: true,
      useCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

function parsePlaceholderToken(rawInner: string): PromptVariableSpec | null {
  if (typeof rawInner !== 'string') return null;
  const colonIdx = rawInner.indexOf(':');
  const name = (colonIdx >= 0 ? rawInner.slice(0, colonIdx) : rawInner).trim();
  if (!name || name.length > MAX_PROMPT_VAR_NAME_LENGTH) return null;
  if (colonIdx >= 0) {
    const defaultValue = rawInner.slice(colonIdx + 1).trim();
    return { name, defaultValue, hasDefault: true };
  }
  return { name, defaultValue: '', hasDefault: false };
}

/**
 * 提取模板中所有去重且保序的 `{{var}}` / `{{var:default}}` 变量定义。
 */
export function extractPromptVariables(content: string): PromptVariableSpec[] {
  if (typeof content !== 'string' || !content) return [];
  const seen = new Map<string, PromptVariableSpec>();
  const ordered: PromptVariableSpec[] = [];
  VARIABLE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VARIABLE_TOKEN_RE.exec(content)) !== null) {
    const rawInner = match[1];
    if (typeof rawInner !== 'string') continue;
    const parsed = parsePlaceholderToken(rawInner);
    if (!parsed) continue;
    const existing = seen.get(parsed.name);
    if (!existing) {
      seen.set(parsed.name, parsed);
      ordered.push(parsed);
    } else if (!existing.hasDefault && parsed.hasDefault) {
      existing.hasDefault = true;
      existing.defaultValue = parsed.defaultValue;
    }
  }
  return ordered;
}

function readOwnVariableValue(
  values: Record<string, string | number | boolean | null | undefined> | undefined,
  name: string,
): string | undefined {
  if (!values || typeof values !== 'object') return undefined;
  if (!Object.prototype.hasOwnProperty.call(values, name)) return undefined;
  const raw = values[name];
  if (raw === undefined || raw === null) return undefined;
  return String(raw);
}

/**
 * 纯字面变量替换渲染：
 * - 不执行任何代码求值；
 * - 使用回调替换，杜绝 `$&` / `$$` / `$'` 等 String.replace 特殊替换符注入；
 * - 使用 `Object.prototype.hasOwnProperty.call` 防原型链键名（`__proto__`、`constructor`、`toString` 等）泄露。
 */
export function renderPromptTemplate(
  content: string,
  values?: Record<string, string | number | boolean | null | undefined>,
  options?: { keepUnresolved?: boolean },
): PromptRenderResult {
  const source = typeof content === 'string' ? content : '';
  const variables = extractPromptVariables(source);
  const specMap = new Map<string, PromptVariableSpec>();
  for (const spec of variables) specMap.set(spec.name, spec);

  const missingSet = new Set<string>();
  const resolved: Record<string, string> = Object.create(null);
  const keepUnresolved = options?.keepUnresolved === true;

  const text = source.replace(VARIABLE_TOKEN_RE, (fullMatch, rawInner: string) => {
    const parsed = parsePlaceholderToken(rawInner);
    if (!parsed) return fullMatch;

    const spec = specMap.get(parsed.name) ?? parsed;
    const provided = readOwnVariableValue(values, parsed.name);

    if (provided !== undefined && provided.length > 0) {
      resolved[parsed.name] = provided;
      return provided;
    }
    if (parsed.hasDefault) {
      resolved[parsed.name] = parsed.defaultValue;
      return parsed.defaultValue;
    }
    if (spec.hasDefault) {
      resolved[parsed.name] = spec.defaultValue;
      return spec.defaultValue;
    }
    missingSet.add(parsed.name);
    if (provided !== undefined) {
      resolved[parsed.name] = '';
      return '';
    }
    return keepUnresolved ? fullMatch : '';
  });

  return {
    text,
    variables,
    missingVariables: Array.from(missingSet),
    resolvedVariables: { ...resolved },
  };
}

function normalizeCategory(raw: unknown): string {
  if (typeof raw !== 'string') return 'custom';
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'custom';
  return cleaned.slice(0, MAX_PROMPT_CATEGORY_LENGTH);
}

function normalizeTags(raw: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') items.push(item);
    }
  } else if (typeof raw === 'string') {
    for (const piece of raw.split(/[,，、;；\n]+/)) {
      items.push(piece);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of items) {
    const cleaned = entry.trim().slice(0, MAX_PROMPT_TAG_LENGTH);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_PROMPT_TAGS) break;
  }
  return out;
}

function normalizeIsoTimestamp(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : fallback;
}

function sanitizeId(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed && trimmed.length <= 96 && /^[A-Za-z0-9._:-]+$/.test(trimmed)) {
      return trimmed;
    }
  }
  return `prompt-${randomUUID()}`;
}

export function validatePromptTemplateInput(
  input: unknown,
  existing?: PromptTemplate,
  nowIso = new Date().toISOString(),
): PromptTemplate {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('模板数据格式无效');
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.title !== 'string') {
    throw new Error('模板标题不能为空');
  }
  const title = obj.title.trim();
  if (!title) {
    throw new Error('模板标题不能为空');
  }
  if (title.length > MAX_PROMPT_TITLE_LENGTH) {
    throw new Error(`模板标题不能超过 ${MAX_PROMPT_TITLE_LENGTH} 个字符`);
  }

  if (typeof obj.content !== 'string') {
    throw new Error('模板内容不能为空');
  }
  const content = obj.content.replace(/\r\n/g, '\n');
  if (!content.trim()) {
    throw new Error('模板内容不能为空');
  }
  const contentBytes = Buffer.byteLength(content, 'utf8');
  if (contentBytes > MAX_PROMPT_CONTENT_BYTES) {
    throw new Error(`单条模板内容超过 ${Math.floor(MAX_PROMPT_CONTENT_BYTES / 1024)}KB 上限`);
  }

  const category = normalizeCategory(obj.category ?? existing?.category ?? 'custom');
  const tags = obj.tags !== undefined ? normalizeTags(obj.tags) : (existing?.tags ?? []);
  const pinned = typeof obj.pinned === 'boolean' ? obj.pinned : (existing?.pinned ?? false);
  const useCount =
    typeof obj.useCount === 'number' && Number.isInteger(obj.useCount) && obj.useCount >= 0
      ? Math.min(obj.useCount, 1_000_000_000)
      : (existing?.useCount ?? 0);

  const id = existing ? existing.id : sanitizeId(obj.id);
  const createdAt = existing
    ? existing.createdAt
    : normalizeIsoTimestamp(obj.createdAt, nowIso);
  const updatedAt = nowIso;

  return {
    id,
    title,
    category,
    tags,
    content,
    pinned,
    useCount,
    createdAt,
    updatedAt,
  };
}

function subsequenceScore(needle: string, haystack: string): number {
  if (!needle || !haystack) return 0;
  let nIdx = 0;
  let score = 0;
  let consecutive = 0;
  for (let hIdx = 0; hIdx < haystack.length && nIdx < needle.length; hIdx++) {
    if (haystack[hIdx] === needle[nIdx]) {
      consecutive += 1;
      const isBoundary =
        hIdx === 0 ||
        haystack[hIdx - 1] === ' ' ||
        haystack[hIdx - 1] === '-' ||
        haystack[hIdx - 1] === '_' ||
        haystack[hIdx - 1] === '/';
      score += 4 + consecutive * 3 + (isBoundary ? 5 : 0);
      nIdx += 1;
    } else {
      consecutive = 0;
    }
  }
  if (nIdx !== needle.length) return 0;
  return score;
}

function scoreFieldToken(token: string, fieldText: string, weight: number): number {
  if (!fieldText) return 0;
  const hay = fieldText.toLowerCase();
  if (hay === token) return 220 * weight;
  if (hay.startsWith(token)) return 160 * weight;
  const idx = hay.indexOf(token);
  if (idx >= 0) {
    const prevChar = idx > 0 ? (hay[idx - 1] ?? '') : '';
    const boundaryBonus = idx === 0 || /[\s/_-]/.test(prevChar) ? 20 : 0;
    return (110 + boundaryBonus - Math.min(idx, 40)) * weight;
  }
  const sub = subsequenceScore(token, hay);
  return sub > 0 ? Math.min(sub, 95) * weight : 0;
}

export function fuzzyMatchPromptScore(query: string, template: PromptTemplate): number {
  const normalized = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!normalized) return 1;
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (!tokens.length) return 1;

  const tagsText = template.tags.join(' ');
  let total = 0;
  for (const token of tokens) {
    const titleScore = scoreFieldToken(token, template.title, 4);
    const tagScore = scoreFieldToken(token, tagsText, 3);
    const catScore = scoreFieldToken(token, template.category, 2.5);
    const contentScore = scoreFieldToken(token, template.content, 1);
    const best = Math.max(titleScore, tagScore, catScore, contentScore);
    if (best <= 0) return 0;
    total += best;
  }
  return total;
}

export function searchPromptTemplates(
  templates: readonly PromptTemplate[],
  options?: PromptSearchOptions,
): PromptTemplate[] {
  const query = typeof options?.query === 'string' ? options.query.trim() : '';
  const category =
    typeof options?.category === 'string' && options.category.trim() && options.category.trim() !== 'all'
      ? options.category.trim().toLowerCase()
      : '';
  const tag = typeof options?.tag === 'string' && options.tag.trim() ? options.tag.trim().toLowerCase() : '';
  const pinnedOnly = options?.pinnedOnly === true;

  const scored: Array<{ tpl: PromptTemplate; score: number }> = [];
  for (const tpl of templates) {
    if (pinnedOnly && !tpl.pinned) continue;
    if (category && tpl.category.toLowerCase() !== category) continue;
    if (tag && !tpl.tags.some((t) => t.toLowerCase() === tag)) continue;
    const score = query ? fuzzyMatchPromptScore(query, tpl) : 1;
    if (query && score <= 0) continue;
    scored.push({ tpl, score });
  }

  scored.sort((a, b) => {
    if (a.tpl.pinned !== b.tpl.pinned) return a.tpl.pinned ? -1 : 1;
    if (query && a.score !== b.score) return b.score - a.score;
    if (a.tpl.useCount !== b.tpl.useCount) return b.tpl.useCount - a.tpl.useCount;
    const tA = Date.parse(a.tpl.updatedAt) || 0;
    const tB = Date.parse(b.tpl.updatedAt) || 0;
    if (tA !== tB) return tB - tA;
    return a.tpl.title.localeCompare(b.tpl.title, 'zh-Hans');
  });

  return scored.map((entry) => entry.tpl);
}

export function exportPromptTemplatesJson(templates: readonly PromptTemplate[]): string {
  const payload = {
    format: PROMPTS_EXPORT_FORMAT,
    schema: PROMPTS_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    count: templates.length,
    templates: templates.map((t) => ({
      id: t.id,
      title: t.title,
      category: t.category,
      tags: [...t.tags],
      content: t.content,
      pinned: Boolean(t.pinned),
      useCount: t.useCount,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function parseAndValidatePromptImport(
  rawText: string,
  options?: { maxBytes?: number; maxTemplates?: number },
): PromptTemplate[] {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('导入文件为空');
  }
  const maxBytes = options?.maxBytes ?? MAX_PROMPT_IMPORT_BYTES;
  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    throw new Error(`导入文件体积超过 ${Math.floor(maxBytes / (1024 * 1024))}MB 上限`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('导入文件不是有效的 JSON 格式');
  }

  let rawItems: unknown;
  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (obj.format !== undefined && obj.format !== PROMPTS_EXPORT_FORMAT) {
      throw new Error(`不支持的模板导出格式：${String(obj.format)}`);
    }
    if (!Array.isArray(obj.templates)) {
      throw new Error('导入 JSON 缺少 templates 数组字段');
    }
    rawItems = obj.templates;
  } else {
    throw new Error('导入 JSON 顶层必须是对象或模板数组');
  }

  const arr = rawItems as unknown[];
  const maxTemplates = options?.maxTemplates ?? MAX_PROMPT_TEMPLATES;
  if (arr.length === 0) {
    throw new Error('导入文件中不包含任何模板');
  }
  if (arr.length > maxTemplates) {
    throw new Error(`导入模板数量（${arr.length}）超过上限（${maxTemplates}）`);
  }

  const nowIso = new Date().toISOString();
  const seenIds = new Set<string>();
  const validated: PromptTemplate[] = [];
  for (let idx = 0; idx < arr.length; idx++) {
    const item = arr[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`第 ${idx + 1} 条模板格式无效`);
    }
    const rawObj = item as Record<string, unknown>;
    if (rawObj.tags !== undefined && !Array.isArray(rawObj.tags)) {
      throw new Error(`第 ${idx + 1} 条模板的 tags 必须是字符串数组`);
    }
    if (Array.isArray(rawObj.tags)) {
      if (rawObj.tags.length > MAX_PROMPT_TAGS) {
        throw new Error(`第 ${idx + 1} 条模板标签数超过 ${MAX_PROMPT_TAGS} 上限`);
      }
      if (!rawObj.tags.every((t) => typeof t === 'string')) {
        throw new Error(`第 ${idx + 1} 条模板的 tags 包含非字符串项`);
      }
    }
    if (rawObj.pinned !== undefined && typeof rawObj.pinned !== 'boolean') {
      throw new Error(`第 ${idx + 1} 条模板的 pinned 必须是布尔值`);
    }
    if (
      rawObj.useCount !== undefined &&
      (typeof rawObj.useCount !== 'number' || !Number.isInteger(rawObj.useCount) || rawObj.useCount < 0)
    ) {
      throw new Error(`第 ${idx + 1} 条模板的 useCount 必须是非负整数`);
    }

    let tpl: PromptTemplate;
    try {
      tpl = validatePromptTemplateInput(rawObj, undefined, nowIso);
    } catch (err) {
      throw new Error(`第 ${idx + 1} 条模板校验失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (seenIds.has(tpl.id)) {
      tpl = { ...tpl, id: `prompt-${randomUUID()}` };
    }
    seenIds.add(tpl.id);
    validated.push(tpl);
  }

  return validated;
}

function collectCategoriesAndTags(templates: readonly PromptTemplate[]): { categories: string[]; tags: string[] } {
  const catSet = new Set<string>(BUILTIN_PROMPT_CATEGORIES);
  const tagCount = new Map<string, number>();
  for (const tpl of templates) {
    if (tpl.category) catSet.add(tpl.category);
    for (const t of tpl.tags) {
      tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
    }
  }
  const tags = Array.from(tagCount.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans'))
    .map(([t]) => t);
  return { categories: Array.from(catSet), tags };
}

function dedupSignature(title: string, content: string): string {
  return `${title.trim().toLowerCase()}\0${content.trim()}`;
}

export class PromptLibrary {
  private readonly dir: string;
  private readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(customStateDir?: string) {
    const resolvedDir = customStateDir ?? defaultStateDir();
    if (!isSafeStorageDirPath(resolvedDir)) {
      throw new Error('无效的提示词库存储目录路径');
    }
    this.dir = resolve(resolvedDir);
    this.filePath = join(this.dir, PROMPTS_FILENAME);
  }

  public getFilePath(): string {
    return this.filePath;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.catch(() => {}).then(task);
    this.writeChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async assertSafeFileIfExists(): Promise<'missing' | 'regular'> {
    try {
      const st = await lstat(this.filePath);
      if (st.isSymbolicLink() || !st.isFile() || !isRegularUserFile(st)) {
        throw new Error('检测到不安全的提示词库文件路径（符号链接或非普通文件）');
      }
      return 'regular';
    } catch (err: any) {
      if (err?.code === 'ENOENT') return 'missing';
      throw err;
    }
  }

  private async writeStore(templates: readonly PromptTemplate[]): Promise<void> {
    const payload: PromptLibraryStoreFile = {
      schema: PROMPTS_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      templates: [...templates],
    };
    await atomicJson(this.filePath, payload);
    try {
      ensurePrivateDirAcl(this.dir);
    } catch {}
  }

  private async loadOrInitUnlocked(): Promise<PromptTemplate[]> {
    const status = await this.assertSafeFileIfExists();
    if (status === 'missing') {
      const defaults = createDefaultPromptTemplates();
      await this.writeStore(defaults);
      return defaults;
    }
    const raw = await readFile(this.filePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_PROMPT_IMPORT_BYTES) {
      throw new Error('提示词库文件体积超出安全上限');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('提示词库 JSON 已损坏，无法解析');
    }
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as any).templates)
        ? (parsed as any).templates
        : null;
    if (!rawList) {
      throw new Error('提示词库数据结构无效');
    }
    const templates: PromptTemplate[] = [];
    const seen = new Set<string>();
    const fallbackNow = new Date().toISOString();
    for (const item of rawList) {
      if (templates.length >= MAX_PROMPT_TEMPLATES) break;
      try {
        const validated = validatePromptTemplateInput(item, undefined, fallbackNow);
        const orig = item as Record<string, unknown>;
        validated.createdAt = normalizeIsoTimestamp(orig.createdAt, validated.createdAt);
        validated.updatedAt = normalizeIsoTimestamp(orig.updatedAt, validated.updatedAt);
        if (seen.has(validated.id)) continue;
        seen.add(validated.id);
        templates.push(validated);
      } catch {
        // 跳过单条损坏项，避免整个模板库不可用
      }
    }
    return templates;
  }

  public async list(options?: PromptSearchOptions): Promise<PromptListResult> {
    const all = await this.enqueue(() => this.loadOrInitUnlocked());
    const filtered = searchPromptTemplates(all, options);
    const { categories, tags } = collectCategoriesAndTags(all);
    return {
      templates: filtered,
      categories,
      tags,
      totalCount: all.length,
    };
  }

  public async get(id: string): Promise<PromptTemplate | null> {
    if (typeof id !== 'string' || !id.trim()) return null;
    const all = await this.enqueue(() => this.loadOrInitUnlocked());
    return all.find((t) => t.id === id.trim()) ?? null;
  }

  public async save(input: PromptTemplateInput): Promise<PromptTemplate> {
    return this.enqueue(async () => {
      const all = await this.loadOrInitUnlocked();
      const targetId = typeof input?.id === 'string' && input.id.trim() ? input.id.trim() : '';
      const existingIdx = targetId ? all.findIndex((t) => t.id === targetId) : -1;
      const existing = existingIdx >= 0 ? all[existingIdx] : undefined;

      if (!existing && all.length >= MAX_PROMPT_TEMPLATES) {
        throw new Error(`模板总数已达上限（${MAX_PROMPT_TEMPLATES} 条），请先清理部分模板`);
      }

      const saved = validatePromptTemplateInput(input, existing);
      if (existingIdx >= 0) {
        all[existingIdx] = saved;
      } else {
        // 防止新建时碰巧撞 ID
        while (all.some((t) => t.id === saved.id)) {
          saved.id = `prompt-${randomUUID()}`;
        }
        all.push(saved);
      }
      await this.writeStore(all);
      return saved;
    });
  }

  public async delete(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !id.trim()) return false;
    return this.enqueue(async () => {
      const all = await this.loadOrInitUnlocked();
      const next = all.filter((t) => t.id !== id.trim());
      if (next.length === all.length) return false;
      await this.writeStore(next);
      return true;
    });
  }

  public async recordUse(id: string): Promise<PromptTemplate | null> {
    if (typeof id !== 'string' || !id.trim()) return null;
    return this.enqueue(async () => {
      const all = await this.loadOrInitUnlocked();
      const idx = all.findIndex((t) => t.id === id.trim());
      const current = idx >= 0 ? all[idx] : undefined;
      if (!current) return null;
      const updated: PromptTemplate = {
        ...current,
        useCount: current.useCount + 1,
        updatedAt: new Date().toISOString(),
      };
      all[idx] = updated;
      await this.writeStore(all);
      return updated;
    });
  }

  public async restoreDefaults(): Promise<{ restored: number; total: number; templates: PromptTemplate[] }> {
    return this.enqueue(async () => {
      const all = await this.loadOrInitUnlocked();
      const defaults = createDefaultPromptTemplates();
      const existingIds = new Set(all.map((t) => t.id));
      let restored = 0;
      for (const tpl of defaults) {
        if (!existingIds.has(tpl.id)) {
          if (all.length >= MAX_PROMPT_TEMPLATES) break;
          all.push(tpl);
          existingIds.add(tpl.id);
          restored += 1;
        }
      }
      if (restored > 0) {
        await this.writeStore(all);
      }
      return {
        restored,
        total: all.length,
        templates: searchPromptTemplates(all),
      };
    });
  }

  public async exportJson(): Promise<{ json: string; count: number; suggestedName: string }> {
    const all = await this.enqueue(() => this.loadOrInitUnlocked());
    const dateStamp = new Date().toISOString().slice(0, 10);
    return {
      json: exportPromptTemplatesJson(all),
      count: all.length,
      suggestedName: `antigravitybox-prompts-${dateStamp}.json`,
    };
  }

  public async importJson(rawText: string, mode: 'merge' | 'replace' = 'merge'): Promise<PromptImportResult> {
    const incoming = parseAndValidatePromptImport(rawText);
    return this.enqueue(async () => {
      const existing = mode === 'replace' ? [] : await this.loadOrInitUnlocked();
      const next = [...existing];
      const byId = new Map<string, number>();
      const bySig = new Set<string>();
      for (let i = 0; i < next.length; i++) {
        const entry = next[i];
        if (!entry) continue;
        byId.set(entry.id, i);
        bySig.add(dedupSignature(entry.title, entry.content));
      }

      let imported = 0;
      let updated = 0;
      let skipped = 0;
      const nowIso = new Date().toISOString();

      for (const item of incoming) {
        const sig = dedupSignature(item.title, item.content);
        const existingIdx = byId.get(item.id);
        const prev = existingIdx !== undefined ? next[existingIdx] : undefined;
        if (existingIdx !== undefined && prev) {
          if (
            prev.title === item.title &&
            prev.category === item.category &&
            prev.content === item.content &&
            prev.pinned === item.pinned &&
            prev.tags.join('\0') === item.tags.join('\0')
          ) {
            skipped += 1;
            continue;
          }
          next[existingIdx] = {
            ...item,
            id: prev.id,
            createdAt: prev.createdAt,
            useCount: Math.max(prev.useCount, item.useCount),
            updatedAt: nowIso,
          };
          bySig.add(sig);
          updated += 1;
          continue;
        }
        if (bySig.has(sig)) {
          skipped += 1;
          continue;
        }
        if (next.length >= MAX_PROMPT_TEMPLATES) {
          throw new Error(`合并后模板总数超过上限（${MAX_PROMPT_TEMPLATES} 条），导入已取消`);
        }
        byId.set(item.id, next.length);
        bySig.add(sig);
        next.push({
          ...item,
          updatedAt: nowIso,
        });
        imported += 1;
      }

      await this.writeStore(next);
      return {
        imported,
        updated,
        skipped,
        total: next.length,
        templates: searchPromptTemplates(next),
      };
    });
  }
}
