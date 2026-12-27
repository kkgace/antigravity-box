/**
 * AntigravityBox — P1-2 跨 IDE / Agent 规则只读扫描、Antigravity Frontmatter 转换与原子比对导入模块。
 *
 * 支持只读扫描工作区常见规则源：
 * - `CLAUDE.md`
 * - `.cursorrules`
 * - `.cursor/rules/*.mdc`
 * - `AGENTS.md`
 * - `.github/copilot-instructions.md`
 *
 * 安全基线：
 * 1. 所有目标文件严格限定为 `<workspace>/.agents/rules/<flat-safe-name>.md`（禁止嵌套路径、防路径穿越）；
 * 2. 写入前必须经调用方显式确认（`confirmed: true`），且全路径链经 `assertNoReparsePointChain` 校验；
 * 3. 写入前自动在 `<stateDir>/rules-sync-backups/` 生成带 SHA-256 校验的多文件可撤回快照，走 `atomicText` 原子写盘。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicJson, atomicText, readOptionalJson } from './files.js';
import {
  MAX_CUSTOMIZATION_FILE_BYTES,
  RULE_TOKEN_BUDGET_LIMIT,
  RULE_TOKEN_BUDGET_WARN_RATIO,
  estimateTokenCount,
  makeOpaqueId,
  parseRuleFrontmatter,
  validateWorkspaceDirectory,
} from './customizations.js';
import { isPathUnder, isWindows, normalizePathForCompare, pathsEqual } from './platform/index.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import {
  assertNoReparsePointChain,
  defaultGeminiDir,
  isRegularUserFile,
  pathsEqualCanonical,
  resolveCanonicalPath,
  stateDir as platformStateDir,
  type ReparsePointChecker,
} from '../windows/paths.js';

const RULES_SYNC_BACKUP_DIRNAME = 'rules-sync-backups' as const;
export const MAX_RULES_SYNC_ROLLBACKS = 20;
const SAFE_TARGET_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,96}\.md$/i;
const MAX_DIFF_PREVIEW_LINES = 80;

export type CrossIdeSourceKind =
  | 'claude_md'
  | 'cursorrules'
  | 'cursor_mdc'
  | 'agents_md'
  | 'copilot_instructions';

export type RuleImportDiffStatus = 'new' | 'overwrite' | 'identical';

export type AntigravityRuleTrigger = 'always_on' | 'glob' | 'model_decision' | 'manual';

export interface CrossIdeRuleDraft {
  trigger: AntigravityRuleTrigger;
  description: string;
  globs: string[];
  frontmatterValid: boolean;
  content: string;
  chars: number;
  estimatedTokens: number;
}

export interface CrossIdeRuleDiffItem {
  id: string;
  sourceKind: CrossIdeSourceKind;
  sourceLabel: string;
  sourceDisplayPath: string;
  targetFileName: string;
  targetDisplayPath: string;
  status: RuleImportDiffStatus;
  draft: CrossIdeRuleDraft;
  existingChars: number;
  existingTokens: number;
  deltaTokens: number;
  addedLines: number;
  removedLines: number;
  diffPreview: string;
}

export interface CrossIdeRulesBudgetImpact {
  limit: number;
  currentGlobalTokens: number;
  currentWorkspaceTokens: number;
  currentTotalTokens: number;
  selectedDeltaTokens: number;
  projectedTotalTokens: number;
  projectedUtilizationPct: number;
  projectedStatus: 'ok' | 'warning' | 'exceeded';
}

export interface RuleImportRollbackSummary {
  available: boolean;
  count: number;
  latest: {
    snapshotId: string;
    workspaceLabel: string;
    createdAt: string;
    fileCount: number;
  } | null;
}

export interface CrossIdeRulesScanReport {
  scannedAt: string;
  workspaceId: string;
  workspaceLabel: string;
  items: CrossIdeRuleDiffItem[];
  summary: {
    totalFound: number;
    newCount: number;
    overwriteCount: number;
    identicalCount: number;
  };
  budget: CrossIdeRulesBudgetImpact;
  rollback: RuleImportRollbackSummary;
  warnings: string[];
}

export interface InternalCrossIdeRuleEntry {
  id: string;
  sourceFullPath: string;
  targetFileName: string;
  targetFullPath: string;
  item: CrossIdeRuleDiffItem;
}

export interface ScanCrossIdeRulesResult {
  report: CrossIdeRulesScanReport;
  /** 仅主进程内部保留的源与目标路径白名单（绝不直接跨 IPC 暴露）。 */
  entriesById: Map<string, InternalCrossIdeRuleEntry>;
  workspaceRealPath: string;
}

export interface ScanCrossIdeRulesOptions {
  workspacePath: string;
  workspaceId?: string;
  workspaceLabel?: string;
  geminiDir?: string;
  stateDir?: string;
  checkFileOwner?: ReparsePointChecker;
}

export interface ApplyCrossIdeRuleImportOptions extends ScanCrossIdeRulesOptions {
  sourceIds: readonly string[];
  /** 必须经用户明确确认后传 `true`，否则拒绝任何写盘。 */
  confirmed: boolean;
}

export interface ApplyCrossIdeRuleImportResult {
  imported: true;
  snapshotId: string | null;
  workspaceId: string;
  workspaceLabel: string;
  writtenFiles: string[];
  skippedIdentical: string[];
  totalWritten: number;
}

export interface RollbackRuleImportOptions {
  workspacePath: string;
  stateDir?: string;
  snapshotId?: string;
  checkFileOwner?: ReparsePointChecker;
}

export interface RollbackRuleImportResult {
  rolledBack: true;
  snapshotId: string;
  workspaceLabel: string;
  restoredFiles: string[];
  removedCreatedFiles: string[];
}

interface RuleSyncSnapshotFile {
  targetFileName: string;
  targetPath: string;
  displayPath: string;
  existedBefore: boolean;
  originalSha256: string | null;
  snapshotFileName: string | null;
}

interface RuleSyncRollbackRecord {
  snapshotId: string;
  workspacePath: string;
  workspaceLabel: string;
  createdAt: string;
  files: RuleSyncSnapshotFile[];
  rolledBackAt: string | null;
}

interface RuleSyncRollbackHistory {
  schema: 1;
  snapshots: RuleSyncRollbackRecord[];
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function resolveStateDir(stateDir?: string): string {
  return resolve(stateDir?.trim() || platformStateDir());
}

function normalizeEol(text: string): string {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function escapeYamlDoubleQuoted(value: string): string {
  const cleaned = String(value ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const escaped = cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function sanitizeSlug(raw: string): string {
  const slug = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64);
  return slug || 'rule';
}

/** 验证并生成扁平安全目标文件名，彻底杜绝路径穿越。 */
export function buildSafeTargetRuleFileName(sourceKind: CrossIdeSourceKind, relPath?: string): string {
  let candidate: string;
  switch (sourceKind) {
    case 'claude_md':
      candidate = 'imported-claude.md';
      break;
    case 'cursorrules':
      candidate = 'imported-cursorrules.md';
      break;
    case 'agents_md':
      candidate = 'imported-agents.md';
      break;
    case 'copilot_instructions':
      candidate = 'imported-copilot-instructions.md';
      break;
    case 'cursor_mdc': {
      const noExt = String(relPath ?? 'rule').replace(/\.mdc$/i, '').replace(/[\\/]+/g, '-');
      candidate = `imported-cursor-${sanitizeSlug(noExt)}.md`;
      break;
    }
  }
  if (
    candidate.includes('..') ||
    candidate.includes('/') ||
    candidate.includes('\\') ||
    !SAFE_TARGET_FILENAME_RE.test(candidate)
  ) {
    throw new Error(`生成的规则目标文件名不安全：${candidate}`);
  }
  return candidate;
}

function toGlobList(val: unknown): string[] {
  if (Array.isArray(val)) {
    return [...new Set(val.map((v) => String(v ?? '').trim()).filter(Boolean))];
  }
  if (typeof val === 'string' && val.trim()) {
    return [...new Set(val.split(',').map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

/**
 * 将其他 IDE / Agent 的规则原文转换为带合法 Antigravity YAML frontmatter 的规则草案。
 * 转换完成后自动通过 `parseRuleFrontmatter()` 复核语法有效性。
 */
export function convertRuleToAntigravityDraft(params: {
  sourceKind: CrossIdeSourceKind;
  sourceRelPath: string;
  rawText: string;
}): CrossIdeRuleDraft {
  const normalized = normalizeEol(params.rawText);
  const parsed = parseRuleFrontmatter(normalized);

  let trigger: AntigravityRuleTrigger = 'always_on';
  let globs: string[] = [];
  let description = `Imported from ${params.sourceRelPath}`;
  let body = normalized;

  if (parsed.hasFrontmatter && parsed.valid) {
    body = parsed.body;
    const data = parsed.data;
    const rawDesc = typeof data.description === 'string' ? data.description.trim() : '';
    if (rawDesc) {
      description = rawDesc.slice(0, 200);
    }
    const parsedGlobs = toGlobList(data.globs ?? data.glob);
    const rawTrigger = typeof data.trigger === 'string' ? data.trigger.trim() : '';

    if (
      rawTrigger === 'always_on' ||
      rawTrigger === 'glob' ||
      rawTrigger === 'model_decision' ||
      rawTrigger === 'manual'
    ) {
      trigger = rawTrigger;
      globs = parsedGlobs;
    } else if (data.alwaysApply === true) {
      trigger = 'always_on';
    } else if (parsedGlobs.length > 0) {
      trigger = 'glob';
      globs = parsedGlobs;
    } else if (rawDesc && data.alwaysApply === false) {
      trigger = 'model_decision';
    } else {
      trigger = 'always_on';
    }
  } else {
    // 提取首个 Markdown 标题作为更友好的 description
    const headingMatch = normalized.match(/^#{1,3}\s+(.+)$/m);
    if (headingMatch?.[1]) {
      const heading = headingMatch[1].trim().slice(0, 140);
      if (heading) description = `${heading} (${params.sourceRelPath})`;
    }
  }

  // 确保 glob 触发必带 globs；否则安全降级为 model_decision
  if (trigger === 'glob' && globs.length === 0) {
    trigger = 'model_decision';
  }

  const fmLines = [
    '---',
    `trigger: ${trigger}`,
    `description: ${escapeYamlDoubleQuoted(description)}`,
  ];
  if (trigger === 'glob' && globs.length > 0) {
    fmLines.push(`globs: [${globs.map((g) => escapeYamlDoubleQuoted(g)).join(', ')}]`);
  }
  fmLines.push(`source: ${escapeYamlDoubleQuoted(params.sourceRelPath)}`);
  fmLines.push('---');

  const trimmedBody = body.replace(/^\n+/, '').replace(/\s+$/, '');
  const content = `${fmLines.join('\n')}\n\n${trimmedBody}\n`;

  const verified = parseRuleFrontmatter(content);
  const chars = trimmedBody.length;
  const estimatedTokens = estimateTokenCount(trimmedBody);

  return {
    trigger,
    description,
    globs,
    frontmatterValid: verified.hasFrontmatter && verified.valid,
    content,
    chars,
    estimatedTokens,
  };
}

function buildCompactLineDiff(
  existingText: string | null,
  nextText: string,
): { addedLines: number; removedLines: number; diffPreview: string } {
  const nextLines = normalizeEol(nextText).split('\n');
  if (existingText === null) {
    const preview = nextLines
      .slice(0, MAX_DIFF_PREVIEW_LINES)
      .map((l) => `+ ${l}`)
      .join('\n');
    const suffix = nextLines.length > MAX_DIFF_PREVIEW_LINES
      ? `\n… (+${nextLines.length - MAX_DIFF_PREVIEW_LINES} lines)`
      : '';
    return {
      addedLines: nextLines.length,
      removedLines: 0,
      diffPreview: `${preview}${suffix}`,
    };
  }

  const prevLines = normalizeEol(existingText).split('\n');
  const prevSet = new Map<string, number>();
  for (const line of prevLines) prevSet.set(line, (prevSet.get(line) ?? 0) + 1);
  const nextSet = new Map<string, number>();
  for (const line of nextLines) nextSet.set(line, (nextSet.get(line) ?? 0) + 1);

  const previewOut: string[] = [];
  let addedLines = 0;
  let removedLines = 0;

  const maxLen = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < maxLen; i++) {
    const oldL = prevLines[i];
    const newL = nextLines[i];
    if (oldL === newL) continue;
    if (oldL !== undefined) {
      removedLines += 1;
      if (previewOut.length < MAX_DIFF_PREVIEW_LINES) previewOut.push(`- ${oldL}`);
    }
    if (newL !== undefined) {
      addedLines += 1;
      if (previewOut.length < MAX_DIFF_PREVIEW_LINES) previewOut.push(`+ ${newL}`);
    }
  }

  if (addedLines + removedLines > previewOut.length) {
    previewOut.push(`… (+${addedLines + removedLines - previewOut.length} more changed lines)`);
  }

  return {
    addedLines,
    removedLines,
    diffPreview: previewOut.join('\n'),
  };
}

function computeBudgetStatus(totalTokens: number): 'ok' | 'warning' | 'exceeded' {
  if (totalTokens > RULE_TOKEN_BUDGET_LIMIT) return 'exceeded';
  if (totalTokens >= Math.floor(RULE_TOKEN_BUDGET_LIMIT * RULE_TOKEN_BUDGET_WARN_RATIO)) {
    return 'warning';
  }
  return 'ok';
}

async function estimateEffectiveRuleTokensInDir(dirPath: string): Promise<number> {
  const st = await lstat(dirPath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return 0;
  let names: string[];
  try {
    names = (await readdir(dirPath)).sort();
  } catch {
    return 0;
  }
  let tokens = 0;
  for (const name of names) {
    const full = join(dirPath, name);
    const fStat = await lstat(full).catch(() => null);
    if (!fStat || !isRegularUserFile(fStat) || fStat.size > MAX_CUSTOMIZATION_FILE_BYTES) continue;
    const ext = extname(name).toLowerCase();
    if (ext !== '.md' && ext !== '.mdc' && ext !== '.txt') continue;
    const raw = await readFile(full, 'utf8').catch(() => '');
    const parsed = parseRuleFrontmatter(raw);
    if (parsed.hasFrontmatter && !parsed.valid) continue;
    const body = parsed.hasFrontmatter ? parsed.body : raw;
    tokens += estimateTokenCount(body);
  }
  return tokens;
}

async function estimateOptionalRootRuleTokens(filePath: string): Promise<number> {
  const st = await lstat(filePath).catch(() => null);
  if (!st || !isRegularUserFile(st) || st.size > MAX_CUSTOMIZATION_FILE_BYTES) return 0;
  const raw = await readFile(filePath, 'utf8').catch(() => '');
  const parsed = parseRuleFrontmatter(raw);
  if (parsed.hasFrontmatter && !parsed.valid) return 0;
  return estimateTokenCount(parsed.hasFrontmatter ? parsed.body : raw);
}

async function walkCursorMdcFiles(
  cursorRulesDir: string,
  warnings: string[],
): Promise<Array<{ fullPath: string; relFromCursorRules: string }>> {
  const st = await lstat(cursorRulesDir).catch(() => null);
  if (!st) return [];
  if (st.isSymbolicLink() || !st.isDirectory()) {
    if (st.isSymbolicLink()) warnings.push('跳过符号链接目录 .cursor/rules');
    return [];
  }
  const out: Array<{ fullPath: string; relFromCursorRules: string }> = [];

  const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 2 || out.length >= 100) return;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= 100) break;
      const fullPath = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const entryStat = await lstat(fullPath).catch(() => null);
      if (!entryStat) continue;
      if (entryStat.isSymbolicLink()) {
        warnings.push(`跳过符号链接规则源 .cursor/rules/${rel}`);
        continue;
      }
      if (entryStat.isDirectory()) {
        await visit(fullPath, rel, depth + 1);
      } else if (entryStat.isFile() && extname(name).toLowerCase() === '.mdc') {
        if (entryStat.size <= MAX_CUSTOMIZATION_FILE_BYTES) {
          out.push({ fullPath, relFromCursorRules: rel });
        }
      }
    }
  };

  await visit(cursorRulesDir, '', 0);
  return out;
}

/* ---------------- 回滚历史读写 ---------------- */

function getRollbackDir(stateDir: string): string {
  return join(resolve(stateDir), RULES_SYNC_BACKUP_DIRNAME);
}

function getRollbackHistoryPath(stateDir: string): string {
  return join(getRollbackDir(stateDir), 'history.json');
}

async function loadRollbackHistory(stateDir: string): Promise<RuleSyncRollbackHistory> {
  const raw = await readOptionalJson<RuleSyncRollbackHistory>(
    getRollbackHistoryPath(stateDir),
    'rules-sync-rollback-history.json',
  );
  if (raw && raw.schema === 1 && Array.isArray(raw.snapshots)) {
    return raw;
  }
  return { schema: 1, snapshots: [] };
}

export async function getRuleImportRollbackSummary(
  options: { stateDir?: string; workspacePath?: string } = {},
): Promise<RuleImportRollbackSummary> {
  const history = await loadRollbackHistory(resolveStateDir(options.stateDir));
  const targetWs = options.workspacePath ? await resolveCanonicalPath(options.workspacePath) : null;
  const active = [];
  for (const s of history.snapshots) {
    if (s.rolledBackAt) continue;
    if (targetWs && !(await pathsEqualCanonical(s.workspacePath, targetWs))) continue;
    active.push(s);
  }
  const latest = active[active.length - 1] ?? null;
  return {
    available: active.length > 0,
    count: active.length,
    latest: latest
      ? {
          snapshotId: latest.snapshotId,
          workspaceLabel: latest.workspaceLabel,
          createdAt: latest.createdAt,
          fileCount: latest.files.length,
        }
      : null,
  };
}

/**
 * 纯只读扫描工作区常见其他 IDE / Agent 规则文件，
 * 生成 Antigravity 规则草案、估算 20K 规则预算影响并与现有 `.agents/rules/*.md` 逐项比对差异。
 */
export async function scanCrossIdeRules(
  options: ScanCrossIdeRulesOptions,
): Promise<ScanCrossIdeRulesResult> {
  const checkedWs = await validateWorkspaceDirectory(options.workspacePath, {
    checkFileOwner: options.checkFileOwner,
  });
  if (!checkedWs.ok) {
    throw new Error(checkedWs.error);
  }

  const wsRealPath = checkedWs.realPath;
  const wsLabel = options.workspaceLabel?.trim() || checkedWs.label;
  const wsId = options.workspaceId?.trim() || makeOpaqueId('ws', normalizePathForCompare(wsRealPath));
  const geminiDir = resolve(options.geminiDir?.trim() || defaultGeminiDir());
  const warnings: string[] = [];

  const discoveredSources: Array<{
    sourceKind: CrossIdeSourceKind;
    sourceLabel: string;
    sourceRelPath: string;
    sourceFullPath: string;
    targetFileName: string;
  }> = [];

  const fixedCandidates: Array<{
    sourceKind: CrossIdeSourceKind;
    sourceLabel: string;
    relPath: string;
  }> = [
    { sourceKind: 'claude_md', sourceLabel: 'Claude Code (CLAUDE.md)', relPath: 'CLAUDE.md' },
    { sourceKind: 'cursorrules', sourceLabel: 'Cursor (.cursorrules)', relPath: '.cursorrules' },
    { sourceKind: 'agents_md', sourceLabel: 'OpenAI / Universal (AGENTS.md)', relPath: 'AGENTS.md' },
    {
      sourceKind: 'copilot_instructions',
      sourceLabel: 'GitHub Copilot (.github/copilot-instructions.md)',
      relPath: '.github/copilot-instructions.md',
    },
  ];

  for (const cand of fixedCandidates) {
    const fullPath = join(wsRealPath, ...cand.relPath.split('/'));
    const st = await lstat(fullPath).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      warnings.push(`跳过符号链接规则源 ${cand.relPath}`);
      continue;
    }
    if (!st.isFile() || st.size > MAX_CUSTOMIZATION_FILE_BYTES) continue;
    discoveredSources.push({
      sourceKind: cand.sourceKind,
      sourceLabel: cand.sourceLabel,
      sourceRelPath: cand.relPath,
      sourceFullPath: fullPath,
      targetFileName: buildSafeTargetRuleFileName(cand.sourceKind),
    });
  }

  const mdcFiles = await walkCursorMdcFiles(join(wsRealPath, '.cursor', 'rules'), warnings);
  const usedTargetNames = new Set(discoveredSources.map((s) => s.targetFileName.toLowerCase()));
  for (const mdc of mdcFiles) {
    const relPath = `.cursor/rules/${mdc.relFromCursorRules}`;
    let targetFileName = buildSafeTargetRuleFileName('cursor_mdc', mdc.relFromCursorRules);
    if (usedTargetNames.has(targetFileName.toLowerCase())) {
      const hashSuffix = sha256Hex(relPath).slice(0, 6);
      targetFileName = targetFileName.replace(/\.md$/i, `-${hashSuffix}.md`);
    }
    usedTargetNames.add(targetFileName.toLowerCase());
    discoveredSources.push({
      sourceKind: 'cursor_mdc',
      sourceLabel: `Cursor Rule (${relPath})`,
      sourceRelPath: relPath,
      sourceFullPath: mdc.fullPath,
      targetFileName,
    });
  }

  const targetRulesDir = join(wsRealPath, '.agents', 'rules');
  const entriesById = new Map<string, InternalCrossIdeRuleEntry>();
  const items: CrossIdeRuleDiffItem[] = [];

  for (const src of discoveredSources) {
    const rawText = await readFile(src.sourceFullPath, 'utf8').catch(() => null);
    if (rawText === null) continue;

    const draft = convertRuleToAntigravityDraft({
      sourceKind: src.sourceKind,
      sourceRelPath: src.sourceRelPath,
      rawText,
    });

    const targetFullPath = join(targetRulesDir, src.targetFileName);
    let existingRaw: string | null = null;
    let existingChars = 0;
    let existingTokens = 0;

    const targetStat = await lstat(targetFullPath).catch(() => null);
    if (targetStat) {
      if (targetStat.isSymbolicLink()) {
        warnings.push(`目标规则路径 .agents/rules/${src.targetFileName} 为符号链接，导入时将被安全拦截。`);
      } else if (targetStat.isFile() && targetStat.size <= MAX_CUSTOMIZATION_FILE_BYTES) {
        existingRaw = await readFile(targetFullPath, 'utf8').catch(() => null);
        if (existingRaw !== null) {
          const parsedExisting = parseRuleFrontmatter(existingRaw);
          const existingBody = parsedExisting.hasFrontmatter && parsedExisting.valid
            ? parsedExisting.body
            : existingRaw;
          existingChars = existingBody.length;
          existingTokens = estimateTokenCount(existingBody);
        }
      }
    }

    const status: RuleImportDiffStatus =
      existingRaw === null
        ? 'new'
        : normalizeEol(existingRaw).trim() === normalizeEol(draft.content).trim()
          ? 'identical'
          : 'overwrite';

    const deltaTokens = status === 'identical' ? 0 : draft.estimatedTokens - existingTokens;
    const diff = status === 'identical'
      ? { addedLines: 0, removedLines: 0, diffPreview: '' }
      : buildCompactLineDiff(existingRaw, draft.content);

    const id = makeOpaqueId('xrule', normalizePathForCompare(src.sourceFullPath));
    const item: CrossIdeRuleDiffItem = {
      id,
      sourceKind: src.sourceKind,
      sourceLabel: src.sourceLabel,
      sourceDisplayPath: `${wsLabel}/${src.sourceRelPath}`,
      targetFileName: src.targetFileName,
      targetDisplayPath: `${wsLabel}/.agents/rules/${src.targetFileName}`,
      status,
      draft,
      existingChars,
      existingTokens,
      deltaTokens,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diffPreview: diff.diffPreview,
    };

    items.push(item);
    entriesById.set(id, {
      id,
      sourceFullPath: src.sourceFullPath,
      targetFileName: src.targetFileName,
      targetFullPath,
      item,
    });
  }

  // 估算当前全局 + 工作区规则 20K 预算基线与全量待导入项的增量影响
  const [globalRulesTok, globalGeminiTok, wsRulesTok, wsGeminiTok, wsAgentsTok] = await Promise.all([
    estimateEffectiveRuleTokensInDir(join(geminiDir, 'config', 'rules')),
    estimateOptionalRootRuleTokens(join(geminiDir, 'GEMINI.md')),
    estimateEffectiveRuleTokensInDir(targetRulesDir),
    estimateOptionalRootRuleTokens(join(wsRealPath, 'GEMINI.md')),
    estimateOptionalRootRuleTokens(join(wsRealPath, 'AGENTS.md')),
  ]);

  const currentGlobalTokens = globalRulesTok + globalGeminiTok;
  const currentWorkspaceTokens = wsRulesTok + wsGeminiTok + wsAgentsTok;
  const currentTotalTokens = currentGlobalTokens + currentWorkspaceTokens;
  const selectedDeltaTokens = items
    .filter((it) => it.status !== 'identical')
    .reduce((sum, it) => sum + it.deltaTokens, 0);
  const projectedTotalTokens = Math.max(0, currentTotalTokens + selectedDeltaTokens);
  const projectedUtilizationPct = Math.round((projectedTotalTokens / RULE_TOKEN_BUDGET_LIMIT) * 1000) / 10;

  const rollback = options.stateDir
    ? await getRuleImportRollbackSummary({ stateDir: options.stateDir, workspacePath: wsRealPath })
    : { available: false, count: 0, latest: null };

  return {
    report: {
      scannedAt: new Date().toISOString(),
      workspaceId: wsId,
      workspaceLabel: wsLabel,
      items,
      summary: {
        totalFound: items.length,
        newCount: items.filter((i) => i.status === 'new').length,
        overwriteCount: items.filter((i) => i.status === 'overwrite').length,
        identicalCount: items.filter((i) => i.status === 'identical').length,
      },
      budget: {
        limit: RULE_TOKEN_BUDGET_LIMIT,
        currentGlobalTokens,
        currentWorkspaceTokens,
        currentTotalTokens,
        selectedDeltaTokens,
        projectedTotalTokens,
        projectedUtilizationPct,
        projectedStatus: computeBudgetStatus(projectedTotalTokens),
      },
      rollback,
      warnings,
    },
    entriesById,
    workspaceRealPath: wsRealPath,
  };
}

/** 计算指定勾选子集 (`sourceIds`) 的精准预算与导入预览。 */
export function buildCrossIdeSelectionPreview(
  scan: ScanCrossIdeRulesResult,
  sourceIds: readonly string[],
): {
  selectedItems: CrossIdeRuleDiffItem[];
  budget: CrossIdeRulesBudgetImpact;
} {
  const uniqueIds = [...new Set(sourceIds.map((s) => String(s ?? '').trim()).filter(Boolean))];
  const selectedItems: CrossIdeRuleDiffItem[] = [];
  for (const id of uniqueIds) {
    const entry = scan.entriesById.get(id);
    if (!entry) {
      throw new Error(`未找到规则源标识 "${id}"，可能已失效，请重新扫描工作区`);
    }
    selectedItems.push(entry.item);
  }
  const selectedDeltaTokens = selectedItems
    .filter((it) => it.status !== 'identical')
    .reduce((sum, it) => sum + it.deltaTokens, 0);
  const projectedTotalTokens = Math.max(0, scan.report.budget.currentTotalTokens + selectedDeltaTokens);
  const projectedUtilizationPct = Math.round((projectedTotalTokens / RULE_TOKEN_BUDGET_LIMIT) * 1000) / 10;

  return {
    selectedItems,
    budget: {
      ...scan.report.budget,
      selectedDeltaTokens,
      projectedTotalTokens,
      projectedUtilizationPct,
      projectedStatus: computeBudgetStatus(projectedTotalTokens),
    },
  };
}

async function ensureSafeRulesTargetDir(
  workspaceRoot: string,
  targetFullPath: string,
  checkFileOwner?: ReparsePointChecker,
): Promise<{ resolvedRoot: string; resolvedTarget: string; realTarget: string }> {
  const targetRulesDir = join(workspaceRoot, '.agents', 'rules');
  if (!isPathUnder(targetFullPath, targetRulesDir) || dirname(targetFullPath) !== targetRulesDir) {
    throw new Error('目标规则路径越界或包含嵌套子目录，已拒绝写入');
  }

  await assertNoReparsePointChain(workspaceRoot, workspaceRoot, {
    allowRootItself: true,
    checkFileOwner,
  });

  const relParent = relative(workspaceRoot, targetRulesDir);
  const segments = relParent.split(sep).filter(Boolean);
  let cursor = workspaceRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) {
      await mkdir(cursor, { mode: 0o700 });
    }
    await assertNoReparsePointChain(workspaceRoot, cursor, {
      allowRootItself: true,
      checkFileOwner,
    });
  }

  return await assertNoReparsePointChain(workspaceRoot, targetFullPath, {
    allowMissingLeaf: true,
    requireRegularFile: true,
    checkFileOwner,
  });
}

/**
 * 经用户明确确认后，将所选跨 IDE 规则原子写入 `<workspace>/.agents/rules/*.md`：
 * - 强校验 `confirmed === true`；
 * - 仅接受扫描白名单内不透明 `sourceIds`；
 * - 全链经 `assertNoReparsePointChain` 校验防符号链接与 NTFS 重解析点；
 * - 先落盘可撤回多文件快照，再经 `atomicText` 原子写入。
 */
export async function applyCrossIdeRuleImport(
  options: ApplyCrossIdeRuleImportOptions,
): Promise<ApplyCrossIdeRuleImportResult> {
  if (options.confirmed !== true) {
    throw new Error('跨 IDE 规则导入需要用户明确确认（confirmed: true）后方可执行写盘');
  }
  const sourceIds = Array.isArray(options.sourceIds)
    ? [...new Set(options.sourceIds.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : [];
  if (sourceIds.length === 0) {
    throw new Error('请至少选择一条要导入的规则文件');
  }

  const scan = await scanCrossIdeRules(options);
  const stateDirPath = resolveStateDir(options.stateDir);
  const wsRealPath = scan.workspaceRealPath;

  const entriesToWrite: InternalCrossIdeRuleEntry[] = [];
  const skippedIdentical: string[] = [];

  for (const id of sourceIds) {
    const entry = scan.entriesById.get(id);
    if (!entry) {
      throw new Error(`规则源 "${id}" 不在当前工作区扫描白名单内，已拒绝导入`);
    }
    if (!SAFE_TARGET_FILENAME_RE.test(entry.targetFileName)) {
      throw new Error(`目标规则文件名 "${entry.targetFileName}" 非法，已拒绝导入`);
    }
    if (entry.item.status === 'identical') {
      skippedIdentical.push(entry.item.targetDisplayPath);
      continue;
    }
    entriesToWrite.push(entry);
  }

  if (entriesToWrite.length === 0) {
    return {
      imported: true,
      snapshotId: null,
      workspaceId: scan.report.workspaceId,
      workspaceLabel: scan.report.workspaceLabel,
      writtenFiles: [],
      skippedIdentical,
      totalWritten: 0,
    };
  }

  const preparedWrites: Array<{
    entry: InternalCrossIdeRuleEntry;
    realTarget: string;
    existedBefore: boolean;
    originalRaw: string | null;
  }> = [];

  for (const entry of entriesToWrite) {
    const verified = await ensureSafeRulesTargetDir(
      wsRealPath,
      entry.targetFullPath,
      options.checkFileOwner,
    );
    const curStat = await lstat(verified.realTarget).catch(() => null);
    let originalRaw: string | null = null;
    if (curStat) {
      if (!isRegularUserFile(curStat)) {
        throw new Error(`目标文件 ${entry.item.targetDisplayPath} 不是常规文件，已拒绝覆盖`);
      }
      originalRaw = await readFile(verified.realTarget, 'utf8');
    }
    preparedWrites.push({
      entry,
      realTarget: verified.realTarget,
      existedBefore: curStat !== null,
      originalRaw,
    });
  }

  // 1. 先落盘多文件可撤回快照
  const rollbackDir = getRollbackDir(stateDirPath);
  await mkdir(rollbackDir, { recursive: true, mode: 0o700 });
  if (isWindows()) {
    await ensurePrivateDirAcl(rollbackDir).catch(() => {});
  }
  const snapshotId = `rules-sync-snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const snapshotFiles: RuleSyncSnapshotFile[] = [];

  for (let i = 0; i < preparedWrites.length; i++) {
    const w = preparedWrites[i]!;
    let snapshotFileName: string | null = null;
    if (w.originalRaw !== null) {
      snapshotFileName = `${snapshotId}-${i}.md.bak`;
      await atomicText(join(rollbackDir, snapshotFileName), w.originalRaw);
    }
    snapshotFiles.push({
      targetFileName: w.entry.targetFileName,
      targetPath: w.realTarget,
      displayPath: w.entry.item.targetDisplayPath,
      existedBefore: w.existedBefore,
      originalSha256: w.originalRaw !== null ? sha256Hex(w.originalRaw) : null,
      snapshotFileName,
    });
  }

  const history = await loadRollbackHistory(stateDirPath);
  history.snapshots.push({
    snapshotId,
    workspacePath: wsRealPath,
    workspaceLabel: scan.report.workspaceLabel,
    createdAt: new Date().toISOString(),
    files: snapshotFiles,
    rolledBackAt: null,
  });
  if (history.snapshots.length > MAX_RULES_SYNC_ROLLBACKS) {
    history.snapshots = history.snapshots.slice(history.snapshots.length - MAX_RULES_SYNC_ROLLBACKS);
  }
  await atomicJson(getRollbackHistoryPath(stateDirPath), history);

  // 2. 二次校验重解析点链并原子落盘
  const writtenFiles: string[] = [];
  for (const w of preparedWrites) {
    await assertNoReparsePointChain(wsRealPath, w.entry.targetFullPath, {
      allowMissingLeaf: !w.existedBefore,
      requireRegularFile: true,
      checkFileOwner: options.checkFileOwner,
    });
    await atomicText(w.realTarget, w.entry.item.draft.content);
    writtenFiles.push(w.entry.item.targetDisplayPath);
  }

  return {
    imported: true,
    snapshotId,
    workspaceId: scan.report.workspaceId,
    workspaceLabel: scan.report.workspaceLabel,
    writtenFiles,
    skippedIdentical,
    totalWritten: writtenFiles.length,
  };
}

/** 撤回指定工作区最近一次（或指定 snapshotId）跨 IDE 规则导入。 */
export async function rollbackLastRuleImport(
  options: RollbackRuleImportOptions,
): Promise<RollbackRuleImportResult> {
  const checkedWs = await validateWorkspaceDirectory(options.workspacePath, {
    checkFileOwner: options.checkFileOwner,
  });
  if (!checkedWs.ok) {
    throw new Error(checkedWs.error);
  }
  const wsRealPath = checkedWs.realPath;
  const stateDirPath = resolveStateDir(options.stateDir);
  const history = await loadRollbackHistory(stateDirPath);

  let targetIdx = -1;
  for (let i = history.snapshots.length - 1; i >= 0; i--) {
    const snap = history.snapshots[i]!;
    if (snap.rolledBackAt) continue;
    if (!pathsEqual(resolve(snap.workspacePath), wsRealPath)) continue;
    if (options.snapshotId && snap.snapshotId !== options.snapshotId) continue;
    targetIdx = i;
    break;
  }
  if (targetIdx < 0) {
    throw new Error('该工作区暂无可撤回的跨 IDE 规则导入记录');
  }

  const snap = history.snapshots[targetIdx]!;
  const rollbackDir = getRollbackDir(stateDirPath);
  const targetRulesDir = join(wsRealPath, '.agents', 'rules');

  const prepared: Array<{
    file: RuleSyncSnapshotFile;
    expectedTarget: string;
    content: string | null;
  }> = [];

  for (const file of snap.files) {
    if (!SAFE_TARGET_FILENAME_RE.test(file.targetFileName)) {
      throw new Error(`回滚记录包含非法文件名：${file.targetFileName}`);
    }
    const expectedTarget = join(targetRulesDir, file.targetFileName);
    if (!pathsEqual(resolve(file.targetPath), resolve(expectedTarget))) {
      throw new Error(`回滚目标路径与工作区边界不符（${file.displayPath}），已拒绝恢复`);
    }

    if (!file.existedBefore) {
      prepared.push({ file, expectedTarget, content: null });
      continue;
    }

    if (!file.snapshotFileName) {
      throw new Error(`回滚快照缺少原始备份文件（${file.displayPath}）`);
    }
    const backupPath = join(rollbackDir, file.snapshotFileName);
    const st = await lstat(backupPath).catch(() => null);
    if (!st || !isRegularUserFile(st)) {
      throw new Error(`回滚快照文件缺失或已损坏（${file.displayPath}）`);
    }
    const raw = await readFile(backupPath, 'utf8');
    if (file.originalSha256 && sha256Hex(raw) !== file.originalSha256) {
      throw new Error(`回滚快照 SHA-256 校验失败（${file.displayPath}），已中止恢复`);
    }
    prepared.push({ file, expectedTarget, content: raw });
  }

  const restoredFiles: string[] = [];
  const removedCreatedFiles: string[] = [];

  for (const item of prepared) {
    if (item.content === null) {
      const curStat = await lstat(item.expectedTarget).catch(() => null);
      if (curStat) {
        const verified = await assertNoReparsePointChain(wsRealPath, item.expectedTarget, {
          requireRegularFile: true,
          checkFileOwner: options.checkFileOwner,
        });
        await unlink(verified.realTarget);
        removedCreatedFiles.push(item.file.displayPath);
      }
    } else {
      const verified = await ensureSafeRulesTargetDir(
        wsRealPath,
        item.expectedTarget,
        options.checkFileOwner,
      );
      await atomicText(verified.realTarget, item.content);
      restoredFiles.push(item.file.displayPath);
    }
  }

  snap.rolledBackAt = new Date().toISOString();
  await atomicJson(getRollbackHistoryPath(stateDirPath), history);

  return {
    rolledBack: true,
    snapshotId: snap.snapshotId,
    workspaceLabel: snap.workspaceLabel,
    restoredFiles,
    removedCreatedFiles,
  };
}
