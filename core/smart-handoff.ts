/**
 * AntigravityBox — P0-1 0-LLM 脱敏智能交接包生成器（Smart Handoff）。
 *
 * 架构与安全边界：
 * 1. 纯确定性本地提取（0-LLM、零网络外联、零第三方运行期依赖），绝不写官方 `.db`；
 * 2. 结构化抽取五大交接模块：「核心目标 / 近期进展 / 涉及与变更文件 / 未解决报错与约束 / 下一步待办」；
 * 3. 强制全量经过统一脱敏管道（复用 `redactSensitiveText` + PEM/连接串/扩展令牌深度防线），
 *    并返回精确脱敏统计；
 * 4. 内置默认字符上限（6000 字符）与防爆窗硬上限（24000 字符），超限时按优先级确定性裁剪并记录截断统计。
 */
import {
  extractConversationFromDb,
  redactSensitiveText,
  resolveSafeConversationDbPath,
  type ConversationStepRecord,
  type ExtractedConversation,
} from './conversation-export.js';
import { estimateTokenCount } from './customizations.js';

export const DEFAULT_HANDOFF_MAX_CHARS = 6_000;
export const MIN_HANDOFF_MAX_CHARS = 500;
export const HARD_MAX_HANDOFF_CHARS = 24_000;

export type HandoffLanguage = 'zh-Hans' | 'en';

export interface SmartHandoffOptions {
  fromTurn?: number;
  toTurn?: number;
  maxChars?: number;
  language?: HandoffLanguage;
  includeSubagents?: boolean;
  signal?: AbortSignal;
}

export interface HandoffRedactionStats {
  redacted: boolean;
  totalRedactions: number;
  tokensRedacted: number;
  emailsRedacted: number;
  pathsRedacted: number;
}

export interface HandoffTruncationStats {
  maxChars: number;
  rawChars: number;
  finalChars: number;
  truncated: boolean;
  omittedChars: number;
  truncatedSections: string[];
}

export interface SmartHandoffSections {
  coreGoal: string[];
  recentProgress: string[];
  modifiedFiles: string[];
  referencedFiles: string[];
  unresolvedErrors: string[];
  constraints: string[];
  nextSteps: string[];
}

export interface SmartHandoffResult {
  schemaVersion: 1;
  generatedAt: string;
  convId: string;
  dbFile: string;
  title: string;
  primaryModel: string;
  language: HandoffLanguage;
  turnRange: {
    from: number;
    to: number;
    totalTurns: number;
  };
  sections: SmartHandoffSections;
  markdown: string;
  estimatedTokens: number;
  redaction: HandoffRedactionStats;
  truncation: HandoffTruncationStats;
  degraded: boolean;
  warnings: string[];
}

// 深度防线：补充 PEM 私钥、连接串密码与扩展第三方密钥格式，并配合 conversation-export 的 redactSensitiveText
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const URI_CREDENTIAL_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@'"]+:)(?!\[redacted-token\])([^@\s/'"]{4,})@/gi;
const EXTRA_TOKEN_RE =
  /\b(?:glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|sq0[a-z]{3}-[A-Za-z0-9_-]{18,}|rk_live_[A-Za-z0-9]{16,}|sk_live_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,})\b/g;

// 用于统计 redactSensitiveText 各类命中次数的匹配器（与 core/conversation-export.ts 保持一致）
const COUNT_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|ya29\.[A-Za-z0-9._-]{20,}|AKIA[0-9A-Z]{16})\b/g,
  /\b1\/\/[A-Za-z0-9._-]{20,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|auth[_-]?token)\b\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{10,}['"]?/gi,
];
const COUNT_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const COUNT_PATH_PATTERNS: readonly RegExp[] = [
  /file:\/\/\/[A-Za-z]:\/[^\s'"`<>)]+/gi,
  /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+(?:\\[^\\\r\n'"`<>|*?\s]*)*/g,
  /[A-Za-z]:\\(?:[^\\\r\n'"`<>|*?\s]+\\)*[^\\\r\n'"`<>|*?\s]*/g,
  /(?:\/Users|\/home)\/[A-Za-z0-9._-]+(?:\/[^\s'"`<>)]*)?/g,
];

const WRITE_TOOL_NAME_RE =
  /(?:write|edit|replace|patch|create|modify|save|delete|remove|rename|move|apply_edit|strreplace)/i;

const FILE_EXT_GROUP =
  '(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdc|css|scss|less|html|htm|yml|yaml|toml|py|go|rs|java|kt|cs|cpp|c|h|hpp|sh|ps1|bat|cmd|sql|proto|xml|txt|ini|cfg|vue|svelte)';

const RELATIVE_FILE_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_@/-])(?:[A-Za-z0-9._-]+\\/)+[A-Za-z0-9._-]+\\.${FILE_EXT_GROUP}\\b`,
  'g',
);
const ABS_FILE_PATH_RE = new RegExp(
  `(?:[A-Za-z]:\\\\[^\\r\\n'"\`<>|*?\\s]+|(?:/Users|/home)/[^\\r\\n'"\`<>|*?\\s]+)\\.${FILE_EXT_GROUP}\\b`,
  'g',
);
const DIFF_FILE_RE = /^(?:\+\+\+|---)\s+[ab]\/([^\r\n\t]+)$/gm;
const JSON_PATH_KEY_RE =
  /"(?:path|file|file_path|filePath|filepath|target_file|targetFile|TargetFile|AbsolutePath|sourcePath|destPath)"\s*:\s*"([^"\r\n]+)"/g;

const ERROR_LINE_RE =
  /(?:\b(?:error|typeerror|syntaxerror|referenceerror|rangeerror|assertionerror|exception|failed|failure|fatal|panic|enoent|eacces|eperm|etimedout|econnrefused|err_[a-z0-9_]+)\b|exit\s+code\s+[1-9]\d*|退出码\s*[1-9]\d*|报错|失败|异常|未找到|崩溃)/i;
const PASSING_LINE_RE =
  /(?:\b(?:0\s+failed|all\s+tests\s+passed|build\s+complete|passed\s+\d+\s+tests?|ok\s+0)\b|全部通过|测试通过|已修复|编译通过)/i;

const CONSTRAINT_LINE_RE =
  /(?:禁止|严禁|不要|绝不|必须|务必|只读|不得|不可|限制|约束|\b(?:do not|don't|must not|never|strictly|read-only|forbidden|zero dependency|no third-party|constraint)\b)/i;

const UNCHECKED_TODO_RE = /^\s*[-*]\s*\[\s\]\s+(.+)$/;
const EXPLICIT_NEXT_STEP_RE =
  /(?:^(?:[-*•]|\d+[.)])\s*(?:TODO|FIXME|NEXT|待办|下一步|后续|接下来)[:：\s]+(.+)$|(?:下一步|后续待办|还需要|尚待|next\s+step|remaining|follow[- ]?up|todo)\s*[:：]\s*(.+)$)/i;

/** 对单段文本执行强制脱敏并累加脱敏统计。 */
export function redactHandoffText(
  input: string,
  acc?: HandoffRedactionStats,
): { text: string; stats: HandoffRedactionStats } {
  const stats: HandoffRedactionStats = acc ?? {
    redacted: false,
    totalRedactions: 0,
    tokensRedacted: 0,
    emailsRedacted: 0,
    pathsRedacted: 0,
  };
  if (!input) return { text: '', stats };

  let working = String(input);

  // 1) PEM private keys
  working = working.replace(PEM_PRIVATE_KEY_RE, () => {
    stats.tokensRedacted += 1;
    stats.totalRedactions += 1;
    return '[redacted-private-key]';
  });

  // 2) URI credentials (e.g., postgres://user:pass@host)
  working = working.replace(URI_CREDENTIAL_RE, (_m, prefix: string) => {
    stats.tokensRedacted += 1;
    stats.totalRedactions += 1;
    return `${prefix}[redacted-token]@`;
  });

  // 3) Extra provider tokens
  working = working.replace(EXTRA_TOKEN_RE, () => {
    stats.tokensRedacted += 1;
    stats.totalRedactions += 1;
    return '[redacted-token]';
  });

  // 4) Count hits that `redactSensitiveText` will sanitize
  for (const re of COUNT_TOKEN_PATTERNS) {
    const matches = working.match(re);
    if (matches?.length) {
      stats.tokensRedacted += matches.length;
      stats.totalRedactions += matches.length;
    }
  }
  const emailMatches = working.match(COUNT_EMAIL_RE);
  if (emailMatches?.length) {
    stats.emailsRedacted += emailMatches.length;
    stats.totalRedactions += emailMatches.length;
  }
  for (const re of COUNT_PATH_PATTERNS) {
    const matches = working.match(re);
    if (matches?.length) {
      stats.pathsRedacted += matches.length;
      stats.totalRedactions += matches.length;
    }
  }

  // 5) Canonical repository redaction pipeline
  const text = redactSensitiveText(working);
  if (text !== working && stats.totalRedactions === 0) {
    stats.totalRedactions += 1;
  }
  stats.redacted = stats.totalRedactions > 0;
  return { text, stats };
}

/** 将提取出的绝对路径安全归一为相对路径尾段（不暴露盘符、用户名或宿主根路径）。 */
function toSafeRelativeDisplayPath(rawPath: string): string | null {
  const cleaned = String(rawPath ?? '')
    .trim()
    .replace(/^['"`(]+|['"`),:;]+$/g, '')
    .replace(/\\/g, '/');
  if (!cleaned || cleaned.length > 260) return null;
  if (/^https?:\/\//i.test(cleaned)) return null;

  // Strip Windows drive or Unix home prefix, preserving the last 2–4 repo-like segments
  const isAbs = /^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/');
  const parts = cleaned.split('/').filter((p) => p && p !== '.' && p !== '..');
  if (parts.length === 0) return null;

  // Avoid leaking user profile names right after Users/ or home/
  if (isAbs) {
    const anchorIdx = parts.findIndex((seg) =>
      /^(?:src|core|electron|renderer|runtime|windows|test|tests|tools|assets|docs|packages|apps|lib|app|components|pages|api|server|client|scripts|config)$/i.test(seg),
    );
    if (anchorIdx >= 0) {
      return parts.slice(anchorIdx).join('/');
    }
    // Keep at most last 2 segments (parentDir/filename) so user directory is never exposed
    const tail = parts.slice(-Math.min(2, parts.length));
    // Guard against still exposing a username if path was C:\Users\alice\file.txt
    if (tail.length === 2 && /^(?:users|home)$/i.test(parts[parts.length - 3] ?? '')) {
      return tail[1]!;
    }
    return tail.join('/');
  }

  return parts.join('/');
}

function extractPathsFromText(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  let m: RegExpExecArray | null;

  const jsonRe = new RegExp(JSON_PATH_KEY_RE.source, 'g');
  while ((m = jsonRe.exec(text)) !== null) {
    const safe = toSafeRelativeDisplayPath(m[1] ?? '');
    if (safe) found.push(safe);
  }

  const diffRe = new RegExp(DIFF_FILE_RE.source, 'gm');
  while ((m = diffRe.exec(text)) !== null) {
    const safe = toSafeRelativeDisplayPath(m[1] ?? '');
    if (safe) found.push(safe);
  }

  const absRe = new RegExp(ABS_FILE_PATH_RE.source, 'g');
  while ((m = absRe.exec(text)) !== null) {
    const safe = toSafeRelativeDisplayPath(m[0]);
    if (safe) found.push(safe);
  }

  const relRe = new RegExp(RELATIVE_FILE_PATH_RE.source, 'g');
  while ((m = relRe.exec(text)) !== null) {
    const safe = toSafeRelativeDisplayPath(m[0]);
    if (safe) found.push(safe);
  }

  return found;
}

function stripFencedBlocks(text: string): string {
  return String(text ?? '').replace(/```[\s\S]*?```/g, ' [code] ');
}

function compactSummaryLine(raw: string, maxChars = 220): string {
  const noCode = stripFencedBlocks(raw)
    .replace(PEM_PRIVATE_KEY_RE, ' [redacted-private-key] ')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!noCode) return '';
  return noCode.length > maxChars ? `${noCode.slice(0, maxChars - 1)}…` : noCode;
}

function dedupeStrings(items: readonly string[], limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const item = raw.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

interface TurnBucket {
  turnNumber: number;
  steps: ConversationStepRecord[];
}

function groupStepsByTurn(steps: readonly ConversationStepRecord[]): TurnBucket[] {
  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;
  let turnNum = 0;

  for (const step of steps) {
    if (step.role === 'user') {
      turnNum += 1;
      current = { turnNumber: turnNum, steps: [step] };
      buckets.push(current);
    } else {
      if (!current) {
        turnNum = 1;
        current = { turnNumber: turnNum, steps: [] };
        buckets.push(current);
      }
      current.steps.push(step);
    }
  }
  return buckets;
}

function clampMaxChars(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_HANDOFF_MAX_CHARS;
  }
  return Math.max(MIN_HANDOFF_MAX_CHARS, Math.min(HARD_MAX_HANDOFF_CHARS, Math.floor(raw)));
}

interface RenderableSection {
  id: string;
  heading: string;
  priority: number; // higher = protected longer during truncation
  lines: string[];
}

function assembleAndTrimMarkdown(
  headerLines: string[],
  footerLines: string[],
  sections: RenderableSection[],
  maxChars: number,
  lang: HandoffLanguage,
): { markdown: string; truncation: HandoffTruncationStats } {
  const renderAll = (secs: RenderableSection[], includeFooter: boolean): string => {
    const parts: string[] = [...headerLines, ''];
    for (const sec of secs) {
      parts.push(sec.heading);
      if (sec.lines.length > 0) {
        parts.push(...sec.lines);
      } else {
        parts.push(lang === 'en' ? '- _None detected_' : '- _无_');
      }
      parts.push('');
    }
    if (includeFooter && footerLines.length > 0) {
      parts.push(...footerLines);
    }
    return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  };

  const working: RenderableSection[] = sections.map((s) => ({ ...s, lines: [...s.lines] }));
  const rawMarkdown = renderAll(working, true);
  const rawChars = rawMarkdown.length;

  if (rawChars <= maxChars) {
    return {
      markdown: rawMarkdown,
      truncation: {
        maxChars,
        rawChars,
        finalChars: rawChars,
        truncated: false,
        omittedChars: 0,
        truncatedSections: [],
      },
    };
  }

  const truncatedSet = new Set<string>();
  const noticeLine =
    lang === 'en'
      ? `> _[Handoff trimmed to fit ${maxChars} char limit]_`
      : `> _[已按 ${maxChars} 字符上限精简裁剪]_`;

  // 按优先级从低到高逐条裁剪列表项，优先保留核心目标、未解决报错与下一步待办
  const byLowPriority = [...working].sort((a, b) => a.priority - b.priority);
  for (const sec of byLowPriority) {
    while (sec.lines.length > 1 && renderAll(working, true).length + noticeLine.length + 2 > maxChars) {
      sec.lines.pop();
      truncatedSet.add(sec.id);
    }
  }

  // 若仍超限，压缩每条行长度
  for (const sec of byLowPriority) {
    if (renderAll(working, true).length + noticeLine.length + 2 <= maxChars) break;
    sec.lines = sec.lines.map((line) => {
      if (line.length > 100) {
        truncatedSet.add(sec.id);
        return `${line.slice(0, 99)}…`;
      }
      return line;
    });
  }

  // 仍超限时优先保留至少 1 行或移除低优条目
  for (const sec of byLowPriority) {
    if (renderAll(working, true).length + noticeLine.length + 2 <= maxChars) break;
    if (sec.lines.length > 0 && sec.priority <= 2) {
      sec.lines = [];
      truncatedSet.add(sec.id);
    }
  }

  let candidate = renderAll(working, false).trimEnd() + `\n\n${noticeLine}\n`;
  if (candidate.length > maxChars) {
    const suffix = lang === 'en' ? '\n…[truncated]\n' : '\n…[已截断]\n';
    const sliceLen = Math.max(0, maxChars - suffix.length);
    candidate = `${candidate.slice(0, sliceLen)}${suffix}`.slice(0, maxChars);
  }

  return {
    markdown: candidate,
    truncation: {
      maxChars,
      rawChars,
      finalChars: candidate.length,
      truncated: true,
      omittedChars: Math.max(0, rawChars - candidate.length),
      truncatedSections: [...truncatedSet],
    },
  };
}

/**
 * 纯确定性 0-LLM 智能交接包生成（接受已提取的只读会话对象）。
 * 强制经过统一脱敏管道，保证输出绝不包含敏感密钥、邮箱或绝对用户路径。
 */
export function buildSmartHandoffFromConversation(
  conv: ExtractedConversation,
  options: SmartHandoffOptions = {},
): SmartHandoffResult {
  const language: HandoffLanguage = options.language === 'en' ? 'en' : 'zh-Hans';
  const maxChars = clampMaxChars(options.maxChars);
  const redactionStats: HandoffRedactionStats = {
    redacted: false,
    totalRedactions: 0,
    tokensRedacted: 0,
    emailsRedacted: 0,
    pathsRedacted: 0,
  };
  const redact = (raw: string): string => redactHandoffText(raw, redactionStats).text;

  const allTurns = groupStepsByTurn(conv.steps);
  const totalTurns = allTurns.length;

  let fromTurn = totalTurns > 0 ? 1 : 0;
  let toTurn = totalTurns;
  if (totalTurns > 0) {
    if (typeof options.fromTurn === 'number' && Number.isFinite(options.fromTurn) && options.fromTurn >= 1) {
      fromTurn = Math.min(totalTurns, Math.floor(options.fromTurn));
    }
    if (typeof options.toTurn === 'number' && Number.isFinite(options.toTurn) && options.toTurn >= 1) {
      toTurn = Math.min(totalTurns, Math.floor(options.toTurn));
    }
    if (fromTurn > toTurn) {
      const tmp = fromTurn;
      fromTurn = toTurn;
      toTurn = tmp;
    }
  }

  const selectedTurns = totalTurns > 0
    ? allTurns.filter((b) => b.turnNumber >= fromTurn && b.turnNumber <= toTurn)
    : [];
  const selectedSteps = selectedTurns.flatMap((b) => b.steps);

  // 1) 核心目标（Core Goal）
  const rawGoals: string[] = [];
  if (conv.title && conv.title !== conv.convId) {
    rawGoals.push(compactSummaryLine(conv.title, 180));
  }
  const firstSelectedUser = selectedSteps.find((s) => s.role === 'user' && s.text?.trim());
  if (firstSelectedUser?.text) {
    const goalText = compactSummaryLine(firstSelectedUser.text, 320);
    if (goalText) rawGoals.push(goalText);
  }
  if (selectedTurns.length > 1) {
    const lastUser = [...selectedSteps].reverse().find((s) => s.role === 'user' && s.text?.trim());
    if (lastUser && lastUser !== firstSelectedUser && lastUser.text) {
      const latestGoal = compactSummaryLine(lastUser.text, 220);
      if (latestGoal) {
        rawGoals.push(language === 'en' ? `Latest focus: ${latestGoal}` : `最新聚焦：${latestGoal}`);
      }
    }
  }
  const coreGoal = dedupeStrings(rawGoals.map(redact), 3);

  // 2) 涉及与变更文件（Modified & Referenced Files）
  const modifiedSet = new Set<string>();
  const referencedSet = new Set<string>();

  for (const step of selectedSteps) {
    if (step.text) {
      for (const p of extractPathsFromText(step.text)) {
        referencedSet.add(p);
      }
    }
    const calls = [
      ...(step.toolCalls ?? []),
      ...(step.toolCall ? [step.toolCall] : []),
    ];
    for (const tc of calls) {
      const isWrite = WRITE_TOOL_NAME_RE.test(tc.name);
      const argPaths = extractPathsFromText(tc.arguments ?? '');
      const outPaths = extractPathsFromText(tc.output ?? '');
      for (const p of argPaths) {
        if (isWrite) modifiedSet.add(p);
        else referencedSet.add(p);
      }
      for (const p of outPaths) {
        referencedSet.add(p);
      }
    }
  }
  for (const m of modifiedSet) {
    referencedSet.delete(m);
  }
  const modifiedFiles = dedupeStrings([...modifiedSet].map(redact), 16);
  const referencedFiles = dedupeStrings([...referencedSet].map(redact), 16);

  // 3) 近期进展（Recent Progress）
  const recentProgressRaw: string[] = [];
  const tailTurns = selectedTurns.slice(-6);
  for (const bucket of tailTurns) {
    const assistantSteps = bucket.steps.filter((s) => s.role === 'assistant' && s.text?.trim());
    const toolNames = [
      ...new Set(
        bucket.steps
          .flatMap((s) => [
            ...(s.toolCalls?.map((tc) => tc.name) ?? []),
            ...(s.toolCall ? [s.toolCall.name] : []),
          ])
          .filter(Boolean),
      ),
    ];
    const lastAssist = assistantSteps[assistantSteps.length - 1];
    if (lastAssist?.text) {
      const summary = compactSummaryLine(lastAssist.text, 220);
      if (summary) {
        const prefix = language === 'en' ? `Turn ${bucket.turnNumber}` : `第 ${bucket.turnNumber} 轮`;
        const toolTag = toolNames.length > 0 ? ` [${toolNames.slice(0, 3).join(', ')}]` : '';
        recentProgressRaw.push(`${prefix}${toolTag}: ${summary}`);
      }
    } else if (toolNames.length > 0) {
      const prefix = language === 'en' ? `Turn ${bucket.turnNumber}` : `第 ${bucket.turnNumber} 轮`;
      recentProgressRaw.push(
        language === 'en'
          ? `${prefix}: executed tools (${toolNames.slice(0, 4).join(', ')})`
          : `${prefix}：执行了工具调用（${toolNames.slice(0, 4).join(', ')}）`,
      );
    }
  }
  const recentProgress = dedupeStrings(recentProgressRaw.map(redact), 6);

  // 4) 未解决报错与约束（Unresolved Errors & Constraints）
  const errorCandidates: Array<{ stepIdx: number; text: string }> = [];
  const constraintCandidates: string[] = [];
  let lastPassingStepIdx = -1;

  for (const step of selectedSteps) {
    const textSources: Array<{ label: string; content: string; isToolOut: boolean; failedStatus: boolean }> = [];
    if (step.role === 'user' && step.text) {
      textSources.push({ label: 'User', content: step.text, isToolOut: false, failedStatus: false });
    } else if (step.role === 'assistant' && step.text) {
      textSources.push({ label: 'Assistant', content: step.text, isToolOut: false, failedStatus: false });
    }
    if (step.toolCall?.output) {
      textSources.push({
        label: step.toolCall.name,
        content: step.toolCall.output,
        isToolOut: true,
        failedStatus: step.status !== 3 && step.status !== 0,
      });
    }
    for (const tc of step.toolCalls ?? []) {
      if (tc.output) {
        textSources.push({
          label: tc.name,
          content: tc.output,
          isToolOut: true,
          failedStatus: false,
        });
      }
    }

    for (const src of textSources) {
      // 先对整段多行文本剥离 PEM 私钥块，避免按行切分后私钥中间行绕过脱敏
      const preSanitizedContent = src.content.replace(PEM_PRIVATE_KEY_RE, () => {
        redactionStats.tokensRedacted += 1;
        redactionStats.totalRedactions += 1;
        redactionStats.redacted = true;
        return '[redacted-private-key]';
      });
      const lines = preSanitizedContent.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.length < 4) continue;

        if (PASSING_LINE_RE.test(line) && !ERROR_LINE_RE.test(line)) {
          lastPassingStepIdx = Math.max(lastPassingStepIdx, step.idx);
        }

        if (src.label === 'User' && CONSTRAINT_LINE_RE.test(line)) {
          constraintCandidates.push(compactSummaryLine(line, 180));
        }

        if (ERROR_LINE_RE.test(line) || (src.isToolOut && src.failedStatus && line.length > 8)) {
          const prefix = src.isToolOut ? `[${src.label}] ` : '';
          errorCandidates.push({
            stepIdx: step.idx,
            text: `${prefix}${compactSummaryLine(line, 200)}`,
          });
        }
      }
    }
  }

  // 优先保留最近一次通过检查之后仍出现的未解决报错；若无则保留尾段代表性报错
  const afterPassErrors = errorCandidates.filter((e) => e.stepIdx > lastPassingStepIdx);
  const chosenErrors = (afterPassErrors.length > 0 ? afterPassErrors : errorCandidates.slice(-4)).map((e) => e.text);
  const unresolvedErrors = dedupeStrings(chosenErrors.map(redact), 6);
  const constraints = dedupeStrings(constraintCandidates.map(redact), 6);

  // 5) 下一步待办（Next Steps / Open TODOs）
  const nextStepRaw: string[] = [];
  const recentStepsForTodos = selectedSteps.slice(-14);
  for (const step of recentStepsForTodos) {
    if (!step.text) continue;
    for (const rawLine of step.text.split(/\r?\n/)) {
      const unchecked = rawLine.match(UNCHECKED_TODO_RE);
      if (unchecked?.[1]) {
        nextStepRaw.push(compactSummaryLine(unchecked[1], 180));
        continue;
      }
      const explicit = rawLine.match(EXPLICIT_NEXT_STEP_RE);
      const matchedTodo = explicit?.[1] || explicit?.[2];
      if (matchedTodo) {
        nextStepRaw.push(compactSummaryLine(matchedTodo, 180));
      }
    }
  }

  // 若最后一轮只有用户输入尚无助手回复，将其视为当前待执行任务
  const lastStep = selectedSteps[selectedSteps.length - 1];
  if (lastStep?.role === 'user' && lastStep.text?.trim()) {
    const pendingUser = compactSummaryLine(lastStep.text, 200);
    if (pendingUser) {
      nextStepRaw.unshift(
        language === 'en' ? `Pending user request: ${pendingUser}` : `待响应的用户请求：${pendingUser}`,
      );
    }
  }

  if (nextStepRaw.length === 0 && unresolvedErrors.length > 0) {
    nextStepRaw.push(
      language === 'en'
        ? 'Investigate and resolve the unresolved error(s) listed above, then re-run verification.'
        : '优先定位并修复上方列出的未解决报错，完成后重新执行构建与测试验证。',
    );
  }
  if (nextStepRaw.length === 0 && modifiedFiles.length > 0) {
    nextStepRaw.push(
      language === 'en'
        ? `Continue from the latest changes in ${modifiedFiles.slice(0, 3).join(', ')} and verify tests.`
        : `基于近期变更文件（${modifiedFiles.slice(0, 3).join('、')}）继续推进剩余实现并补齐验证。`,
    );
  }
  const nextSteps = dedupeStrings(nextStepRaw.map(redact), 6);

  const safeTitle = redact(conv.title || conv.convId) || conv.convId;
  const rangeLabel = totalTurns > 0 ? `${fromTurn}–${toTurn} / ${totalTurns}` : '0 / 0';

  const headerLines =
    language === 'en'
      ? [
          `# Context Handoff — ${safeTitle}`,
          '',
          `- **Source Session**: \`${conv.convId}\` · **Turns**: ${rangeLabel}${conv.primaryModel ? ` · **Model**: ${conv.primaryModel}` : ''}`,
          '- **Mode**: Deterministic 0-LLM Handoff (sensitive tokens, emails & local paths redacted)',
        ]
      : [
          `# 会话智能交接包 — ${safeTitle}`,
          '',
          `- **来源会话**：\`${conv.convId}\` · **回合范围**：${rangeLabel}${conv.primaryModel ? ` · **主模型**：${conv.primaryModel}` : ''}`,
          '- **生成方式**：纯本地 0-LLM 确定性提取（已自动脱敏密钥、Token、邮箱与本机绝对路径）',
        ];

  const fileLines: string[] = [];
  if (modifiedFiles.length > 0) {
    fileLines.push(
      language === 'en'
        ? `- **Modified / Written**: ${modifiedFiles.map((f) => `\`${f}\``).join(', ')}`
        : `- **已变更 / 写入**：${modifiedFiles.map((f) => `\`${f}\``).join('、')}`,
    );
  }
  if (referencedFiles.length > 0) {
    fileLines.push(
      language === 'en'
        ? `- **Referenced / Read**: ${referencedFiles.map((f) => `\`${f}\``).join(', ')}`
        : `- **已查阅 / 涉及**：${referencedFiles.map((f) => `\`${f}\``).join('、')}`,
    );
  }

  const errorAndConstraintLines: string[] = [
    ...unresolvedErrors.map((e) => (language === 'en' ? `- [Error] ${e}` : `- [报错] ${e}`)),
    ...constraints.map((c) => (language === 'en' ? `- [Constraint] ${c}` : `- [约束] ${c}`)),
  ];

  const renderSections: RenderableSection[] = [
    {
      id: 'coreGoal',
      heading: language === 'en' ? '## 1. Core Goal' : '## 1. 核心目标',
      priority: 5,
      lines: coreGoal.map((g) => `- ${g}`),
    },
    {
      id: 'recentProgress',
      heading: language === 'en' ? '## 2. Recent Progress' : '## 2. 近期进展',
      priority: 2,
      lines: recentProgress.map((p) => `- ${p}`),
    },
    {
      id: 'files',
      heading: language === 'en' ? '## 3. Touched & Modified Files' : '## 3. 涉及与变更文件',
      priority: 3,
      lines: fileLines,
    },
    {
      id: 'errorsConstraints',
      heading: language === 'en' ? '## 4. Unresolved Errors & Constraints' : '## 4. 未解决报错与约束',
      priority: 4,
      lines: errorAndConstraintLines,
    },
    {
      id: 'nextSteps',
      heading: language === 'en' ? '## 5. Next Steps' : '## 5. 下一步待办',
      priority: 5,
      lines: nextSteps.map((n) => `- [ ] ${n}`),
    },
  ];

  const footerLines =
    language === 'en'
      ? [
          '---',
          'Please pick up directly from Section 5 (Next Steps) while honoring all constraints in Section 4.',
        ]
      : [
          '---',
          '请直接承接第 5 节「下一步待办」继续推进，并严格遵守第 4 节中的约束与已知报错上下文。',
        ];

  const { markdown: trimmedMarkdown, truncation } = assembleAndTrimMarkdown(
    headerLines,
    footerLines,
    renderSections,
    maxChars,
    language,
  );

  // 最终输出再过一次幂等脱敏校验，确保裁剪拼接后也绝无敏感串漏网
  const finalRedacted = redactSensitiveText(trimmedMarkdown);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    convId: conv.convId,
    dbFile: conv.dbFile,
    title: safeTitle,
    primaryModel: conv.primaryModel,
    language,
    turnRange: {
      from: fromTurn,
      to: toTurn,
      totalTurns,
    },
    sections: {
      coreGoal,
      recentProgress,
      modifiedFiles,
      referencedFiles,
      unresolvedErrors,
      constraints,
      nextSteps,
    },
    markdown: finalRedacted,
    estimatedTokens: estimateTokenCount(finalRedacted),
    redaction: redactionStats,
    truncation: {
      ...truncation,
      finalChars: finalRedacted.length,
    },
    degraded: conv.degraded,
    warnings: conv.warnings.map(redact),
  };
}

/**
 * 纯只读打开受信任目录下的会话 `.db`，生成 0-LLM 脱敏智能交接包。
 */
export async function generateSmartHandoffFromDir(
  conversationsDir: string,
  fileOrId: string,
  options: SmartHandoffOptions = {},
): Promise<SmartHandoffResult> {
  const { dbPath } = await resolveSafeConversationDbPath(conversationsDir, fileOrId);
  const conv = await extractConversationFromDb(dbPath, {
    conversationsDir,
    includeSubagents: options.includeSubagents !== false,
    signal: options.signal,
  });
  return buildSmartHandoffFromConversation(conv, options);
}
