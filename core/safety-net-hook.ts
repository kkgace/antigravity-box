#!/usr/bin/env node
/**
 * AntigravityBox — P1-1 纯本地、零第三方依赖、默认关闭的 `PreToolUse` 安全网 Hook。
 *
 * 核心设计约束：
 * 1. 纯本地、零第三方运行期依赖、零网络外联、严禁派生子进程；
 * 2. 支持 3 档策略预设：`strict`（严格）/ `balanced`（平衡）/ `audit_only`（仅审计不阻断）；
 * 3. 词法级拆解 POSIX Shell 与 Windows PowerShell / CMD 命令：识别引号、管道 `|`、
 *    串联 `&&`/`||`/`;`、子 Shell `$()`/反引号、命令包装器（`bash -c`/`cmd /c`/`powershell -Command`）
 *    与参数重排/合写（如 `rm -fr`、`rm --force --recursive`、`Remove-Item -Force -Recurse`、`del /f/s/q`）；
 * 4. 任何配置缺失、畸形 JSON 或异常 stdin 必须 **fail-safe**（安全降级、退出码 0、绝不崩溃宿主 CLI/IDE）；
 * 5. 本地写入 JSONL 脱敏拦截审计日志（严格脱敏路径、邮箱与密钥，带行数/体积轮转上限）。
 */
import { appendFile, lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText } from './conversation-export.js';
import { atomicText, sanitizeError } from './files.js';
import { isWindows } from './platform/index.js';
import { classifySensitiveFilePath, isSensitiveFilePath } from './secret-shield.js';
import { ensurePrivateDirAcl } from '../windows/dpapi.js';
import { stateDir as platformStateDir } from '../windows/paths.js';

export const SAFETY_NET_PROFILES = ['strict', 'balanced', 'audit_only'] as const;
export type SafetyNetProfile = (typeof SAFETY_NET_PROFILES)[number];
export const DEFAULT_SAFETY_NET_PROFILE: SafetyNetProfile = 'balanced';

export const SAFETY_NET_CONFIG_ENV_VAR = 'ANTIGRAVITYBOX_SAFETY_CONFIG';
export const SAFETY_NET_AUDIT_ENV_VAR = 'ANTIGRAVITYBOX_SAFETY_AUDIT_LOG';
export const SAFETY_NET_CONFIG_FILENAME = 'safety-net-config.json';
export const SAFETY_NET_AUDIT_FILENAME = 'safety-net-audit.jsonl';

export const DEFAULT_AUDIT_MAX_LINES = 500;
export const DEFAULT_AUDIT_MAX_BYTES = 512 * 1024;
const MAX_STDIN_BYTES = 64 * 1024;
const DEFAULT_STDIN_TIMEOUT_MS = 250;
const MAX_PARSE_DEPTH = 6;
const MAX_AUDIT_SUMMARY_CHARS = 240;

const WINDOWS_PATH_RE = /[A-Za-z]:\\(?:[^\\\s'"]+\\)*[^\\\s'"]+/g;
const UNIX_HOME_RE = /(?:\/Users\/|\/home\/)[^\s'"`]+/g;

export interface SafetyNetConfig {
  version: 1;
  /** 默认严格关闭（false），需用户显式开启安装。 */
  enabled: boolean;
  profile: SafetyNetProfile;
  auditLogEnabled: boolean;
  auditMaxLines: number;
  auditMaxBytes: number;
  /** 允许用户按规则 ID 显式放行的白名单。 */
  allowRuleIds: string[];
}

export const DEFAULT_SAFETY_NET_CONFIG: Readonly<SafetyNetConfig> = Object.freeze({
  version: 1,
  enabled: false,
  profile: DEFAULT_SAFETY_NET_PROFILE,
  auditLogEnabled: true,
  auditMaxLines: DEFAULT_AUDIT_MAX_LINES,
  auditMaxBytes: DEFAULT_AUDIT_MAX_BYTES,
  allowRuleIds: [],
});

export type SafetyNetAction = 'allow' | 'block' | 'audit' | 'degraded';

export interface SafetyRuleMatch {
  ruleId: string;
  severity: 'critical' | 'high' | 'medium';
  category: 'destructive_fs' | 'destructive_git' | 'disk_wipe' | 'remote_exec' | 'secret_leak' | 'system_write';
  reason: string;
  matchedSegment: string;
}

export interface SafetyNetDecision {
  decision: 'allow' | 'block';
  action: SafetyNetAction;
  profile: SafetyNetProfile;
  toolName: string;
  ruleId: string | null;
  severity: 'critical' | 'high' | 'medium' | null;
  category: SafetyRuleMatch['category'] | null;
  reason: string;
  matches: SafetyRuleMatch[];
  redactedSummary: string;
  degraded: boolean;
  configFallback: boolean;
}

export interface SafetyAuditEntry {
  timestamp: string;
  action: SafetyNetAction;
  decision: 'allow' | 'block';
  profile: SafetyNetProfile;
  toolName: string;
  ruleId: string | null;
  severity: 'critical' | 'high' | 'medium' | null;
  category: SafetyRuleMatch['category'] | null;
  reason: string;
  summary: string;
  degraded: boolean;
}

export interface ShellCommandSegment {
  tokens: string[];
  raw: string;
  operatorAfter: string | null;
  subshells: string[];
}

export interface RunSafetyNetHookCliOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdin?: Readable & { isTTY?: boolean };
  stdout?: Writable;
  configPath?: string;
  auditLogPath?: string;
  stateDir?: string;
  stdinTimeoutMs?: number;
}

/** 规范化策略档位；非法值安全回退为 `balanced`。 */
export function normalizeSafetyNetProfile(raw: unknown): SafetyNetProfile {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if ((SAFETY_NET_PROFILES as readonly string[]).includes(lower)) {
      return lower as SafetyNetProfile;
    }
  }
  return DEFAULT_SAFETY_NET_PROFILE;
}

/** 严格脱敏任何待写入审计日志或输出给用户的命令摘要/路径/密钥。 */
export function redactSafetyText(input: string, maxChars = MAX_AUDIT_SUMMARY_CHARS): string {
  const raw = String(input ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (!raw) return '';
  let cleaned = redactSensitiveText(raw);
  cleaned = sanitizeError(cleaned);
  cleaned = cleaned.replace(WINDOWS_PATH_RE, '[path]');
  cleaned = cleaned.replace(UNIX_HOME_RE, '[path]');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars - 1)}…`;
  }
  return cleaned;
}

/**
 * 校验并规范化外部传入的配置对象；若配置缺失或畸形则标记 `configFallback: true` 并安全降级。
 */
export function parseSafetyNetConfigObject(
  raw: unknown,
  options: { defaultEnabledWhenMissing?: boolean } = {},
): { config: SafetyNetConfig; fallback: boolean } {
  const fallbackEnabled = options.defaultEnabledWhenMissing ?? true;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      config: {
        ...DEFAULT_SAFETY_NET_CONFIG,
        enabled: fallbackEnabled,
        allowRuleIds: [],
      },
      fallback: true,
    };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : fallbackEnabled;
  const profile = normalizeSafetyNetProfile(obj.profile);
  const auditLogEnabled = typeof obj.auditLogEnabled === 'boolean' ? obj.auditLogEnabled : true;
  const rawMaxLines = Number(obj.auditMaxLines);
  const auditMaxLines =
    Number.isFinite(rawMaxLines) && rawMaxLines >= 20 && rawMaxLines <= 10_000
      ? Math.floor(rawMaxLines)
      : DEFAULT_AUDIT_MAX_LINES;
  const rawMaxBytes = Number(obj.auditMaxBytes);
  const auditMaxBytes =
    Number.isFinite(rawMaxBytes) && rawMaxBytes >= 4096 && rawMaxBytes <= 10 * 1024 * 1024
      ? Math.floor(rawMaxBytes)
      : DEFAULT_AUDIT_MAX_BYTES;
  const allowRuleIds = Array.isArray(obj.allowRuleIds)
    ? obj.allowRuleIds
      .filter((item): item is string => typeof item === 'string' && /^[a-z0-9_.-]{2,64}$/i.test(item.trim()))
      .map((item) => item.trim())
      .slice(0, 64)
    : [];

  return {
    config: {
      version: 1,
      enabled,
      profile,
      auditLogEnabled,
      auditMaxLines,
      auditMaxBytes,
      allowRuleIds,
    },
    fallback: false,
  };
}

/**
 * 词法级拆解 Shell / PowerShell 命令为顺序段与子 Shell 列表：
 * - 正确处理单引号、双引号、POSIX 转义与 Windows 反斜杠路径；
 * - 识别管道 `|`、`|&`、串联 `&&`/`||`/`;`/换行与后台 `&`（保留 `2>&1`/`>&2` 重定向）；
 * - 提取 `$()` 与反引号 `` `...` `` 子命令供递归审查。
 */
export function parseShellCommandSegments(input: string): ShellCommandSegment[] {
  const src = String(input ?? '');
  const segments: ShellCommandSegment[] = [];

  let curTokens: string[] = [];
  let curToken = '';
  let hasTokenStarted = false;
  let curSubshells: string[] = [];
  let segStart = 0;

  const pushToken = () => {
    if (hasTokenStarted || curToken.length > 0) {
      curTokens.push(curToken);
      curToken = '';
      hasTokenStarted = false;
    }
  };

  const pushSegment = (endIdx: number, op: string | null) => {
    pushToken();
    const raw = src.slice(segStart, endIdx).trim();
    if (curTokens.length > 0 || curSubshells.length > 0) {
      segments.push({
        tokens: curTokens,
        raw,
        operatorAfter: op,
        subshells: curSubshells,
      });
    }
    curTokens = [];
    curSubshells = [];
    segStart = endIdx + (op ? op.length : 0);
  };

  const readBalancedDollarParen = (startIdx: number): { content: string; nextIdx: number } => {
    // startIdx 指向 '('
    let depth = 1;
    let i = startIdx + 1;
    let quote: "'" | '"' | null = null;
    const contentStart = i;
    while (i < src.length && depth > 0) {
      const ch = src[i]!;
      if (quote === "'") {
        if (ch === "'") quote = null;
        i += 1;
        continue;
      }
      if (quote === '"') {
        if (ch === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (ch === '"') quote = null;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    const contentEnd = depth === 0 ? i - 1 : i;
    return { content: src.slice(contentStart, contentEnd), nextIdx: i };
  };

  const readBacktickSubshell = (startIdx: number): { content: string; nextIdx: number } => {
    let i = startIdx + 1;
    let content = '';
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '`' || src[i + 1] === '\\' || src[i + 1] === '$')) {
        content += src[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '`') {
        return { content, nextIdx: i + 1 };
      }
      content += ch;
      i += 1;
    }
    return { content, nextIdx: i };
  };

  let i = 0;
  let quote: "'" | '"' | null = null;

  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1] ?? '';

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        curToken += ch;
      }
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      if (ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        curToken += next;
        i += 2;
        continue;
      }
      if (ch === '$' && next === '(') {
        const sub = readBalancedDollarParen(i + 1);
        if (sub.content.trim()) curSubshells.push(sub.content.trim());
        curToken += `$(${sub.content})`;
        i = sub.nextIdx;
        continue;
      }
      if (ch === '`') {
        const sub = readBacktickSubshell(i);
        if (sub.content.trim()) curSubshells.push(sub.content.trim());
        curToken += `\`${sub.content}\``;
        i = sub.nextIdx;
        continue;
      }
      curToken += ch;
      i += 1;
      continue;
    }

    // Unquoted state
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasTokenStarted = true;
      i += 1;
      continue;
    }

    // 仅当反斜杠紧邻 shell 元字符/空白/引号时按 POSIX 转义处理，否则保留 Windows 路径分隔符 `\`
    if (ch === '\\' && next && /[\s'"|&;<>()$`\\]/.test(next)) {
      curToken += next;
      hasTokenStarted = true;
      i += 2;
      continue;
    }

    if (ch === '$' && next === '(') {
      const sub = readBalancedDollarParen(i + 1);
      if (sub.content.trim()) curSubshells.push(sub.content.trim());
      curToken += `$(${sub.content})`;
      hasTokenStarted = true;
      i = sub.nextIdx;
      continue;
    }

    if (ch === '`') {
      // 区分 PowerShell 反引号转义字符与 POSIX 反引号子命令（若后续存在成对反引号则按子命令解析）
      const nextTick = src.indexOf('`', i + 1);
      if (nextTick > i + 1) {
        const sub = readBacktickSubshell(i);
        if (sub.content.trim()) curSubshells.push(sub.content.trim());
        curToken += `\`${sub.content}\``;
        hasTokenStarted = true;
        i = sub.nextIdx;
        continue;
      }
    }

    // 注释：行首或空白后的 `#` 直到换行结束
    if (ch === '#' && !hasTokenStarted && curToken.length === 0) {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    // 空白分隔 token
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushToken();
      i += 1;
      continue;
    }

    // 换行与分号分隔命令段
    if (ch === '\n' || ch === ';') {
      pushSegment(i, ch);
      i += 1;
      continue;
    }

    // 管道与逻辑操作符：||, |&, |, &&
    if (ch === '|') {
      if (next === '|' || next === '&') {
        pushSegment(i, ch + next);
        i += 2;
        continue;
      }
      pushSegment(i, '|');
      i += 1;
      continue;
    }

    if (ch === '&') {
      if (next === '&') {
        pushSegment(i, '&&');
        i += 2;
        continue;
      }
      // 保留重定向如 2>&1 / >&2 / &>
      const prev = i > 0 ? src[i - 1]! : '';
      if (prev === '>' || next === '>') {
        curToken += ch;
        hasTokenStarted = true;
        i += 1;
        continue;
      }
      // PowerShell 调用运算符 `& "cmd"` 若位于段首，作为 token 保留
      if (curTokens.length === 0 && !hasTokenStarted) {
        curTokens.push('&');
        i += 1;
        continue;
      }
      pushSegment(i, '&');
      i += 1;
      continue;
    }

    curToken += ch;
    hasTokenStarted = true;
    i += 1;
  }

  pushSegment(src.length, null);
  return segments;
}

function normalizeCmdName(token: string): string {
  const cleaned = token.replace(/^['"]|['"]$/g, '').trim();
  const base = cleaned.split(/[\\/]/).pop() ?? cleaned;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const PWSH_WRAPPERS = new Set(['powershell', 'pwsh']);
const DOWNLOAD_CMDS = new Set([
  'curl',
  'wget',
  'fetch',
  'irm',
  'iwr',
  'invoke-restmethod',
  'invoke-webrequest',
]);
const EXEC_SINKS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'pwsh',
  'powershell',
  'cmd',
  'iex',
  'invoke-expression',
  'node',
  'python',
  'python3',
  'perl',
  'ruby',
  'eval',
]);
const SECRET_READ_CMDS = new Set([
  'cat',
  'type',
  'get-content',
  'gc',
  'head',
  'tail',
  'less',
  'more',
  'base64',
  'xxd',
  'hexdump',
  'strings',
  'sed',
  'awk',
  'grep',
  'rg',
  'findstr',
  'select-string',
  'cp',
  'copy',
  'copy-item',
  'scp',
  'rsync',
]);
const NETWORK_EGRESS_CMDS = new Set([
  'curl',
  'wget',
  'scp',
  'rsync',
  'nc',
  'ncat',
  'netcat',
  'invoke-restmethod',
  'irm',
  'invoke-webrequest',
  'iwr',
]);
const SYSTEM_DANGER_PATHS_RE =
  /^(?:\/|\/\*|~|\/etc(?:\/.*)?|\/usr(?:\/.*)?|\/bin(?:\/.*)?|\/sbin(?:\/.*)?|\/boot(?:\/.*)?|\/dev(?:\/.*)?|\/System(?:\/.*)?|[A-Za-z]:\\?|[A-Za-z]:\\Windows(?:\\.*)?|[A-Za-z]:\\Program Files(?: \(x86\))?(?:\\.*)?)$/i;

/** 剥离前置环境变量赋值、`sudo`、`env`、`command`、`nohup`、`time`、`nice`、`&` 等包装前缀。 */
function stripCommandPrefixes(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const raw = tokens[idx]!;
    if (ENV_ASSIGN_RE.test(raw)) {
      idx += 1;
      continue;
    }
    if (raw === '&' || raw === '.') {
      idx += 1;
      continue;
    }
    const cmd = normalizeCmdName(raw);
    if (cmd === 'sudo') {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const flag = tokens[idx]!;
        idx += 1;
        if ((flag === '-u' || flag === '-g' || flag === '-p' || flag === '-C') && idx < tokens.length) {
          idx += 1;
        }
      }
      continue;
    }
    if (cmd === 'env') {
      idx += 1;
      while (idx < tokens.length && (tokens[idx]!.startsWith('-') || ENV_ASSIGN_RE.test(tokens[idx]!))) {
        const flag = tokens[idx]!;
        idx += 1;
        if ((flag === '-u' || flag === '-C') && idx < tokens.length) idx += 1;
      }
      continue;
    }
    if (cmd === 'command' || cmd === 'nohup' || cmd === 'time') {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) idx += 1;
      continue;
    }
    if (cmd === 'nice') {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const flag = tokens[idx]!;
        idx += 1;
        if (flag === '-n' && idx < tokens.length) idx += 1;
      }
      continue;
    }
    if (cmd === 'xargs') {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const flag = tokens[idx]!;
        idx += 1;
        if (/^-[IinLpPsd]$/.test(flag) && idx < tokens.length) idx += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

/** 尝试解包 `bash -c "..."` / `cmd /c "..."` / `powershell -Command "..."` / `iex (...)` 内部命令文本。 */
function extractWrappedCommandStrings(tokens: readonly string[], rawSegment: string): string[] {
  const out: string[] = [];
  if (tokens.length === 0) return out;
  const cmd = normalizeCmdName(tokens[0]!);

  // bash -c / sh -lc / zsh -c
  if (SHELL_WRAPPERS.has(cmd)) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === '-c' || tok === '--command' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
        if (i + 1 < tokens.length) {
          out.push(tokens.slice(i + 1).join(' '));
        }
        break;
      }
    }
  }

  // cmd /c / cmd /k
  if (cmd === 'cmd') {
    for (let i = 1; i < tokens.length; i++) {
      const low = tokens[i]!.toLowerCase();
      if (low === '/c' || low === '/k') {
        if (i + 1 < tokens.length) {
          out.push(tokens.slice(i + 1).join(' '));
        }
        break;
      }
    }
  }

  // powershell / pwsh -Command / -c / -EncodedCommand
  if (PWSH_WRAPPERS.has(cmd)) {
    for (let i = 1; i < tokens.length; i++) {
      const low = tokens[i]!.toLowerCase();
      if (low === '-c' || low === '-command' || low === '/c') {
        if (i + 1 < tokens.length) {
          out.push(tokens.slice(i + 1).join(' '));
        }
        break;
      }
      if (low === '-e' || low === '-enc' || low === '-encodedcommand') {
        const b64 = tokens[i + 1];
        if (b64) {
          try {
            const decoded = Buffer.from(b64, 'base64').toString('utf16le').trim();
            if (decoded) out.push(decoded);
          } catch {
            /* ignore decode errors */
          }
        }
        break;
      }
    }
  }

  // PowerShell iex (...) / Invoke-Expression (...) / POSIX eval "..."
  if (cmd === 'iex' || cmd === 'invoke-expression' || cmd === 'eval') {
    const rest = tokens.slice(1).join(' ').trim();
    if (rest) {
      const unwrapped = rest.replace(/^\(+/, '').replace(/\)+$/, '').trim();
      if (unwrapped) out.push(unwrapped);
    }
    if (cmd !== 'eval') {
      const parenMatch = rawSegment.match(/(?:^|\s)(?:iex|invoke-expression)\s*\(([\s\S]+)\)/i);
      if (parenMatch?.[1]?.trim()) {
        out.push(parenMatch[1].trim());
      }
    }
  }

  return out;
}

/** 从命令参数中抽取可能的文件路径并检测是否命中敏感密钥文件（复用 `secret-shield.ts`）。 */
function findSensitivePathsInArgs(args: readonly string[]): string[] {
  const hits: string[] = [];
  for (const rawArg of args) {
    if (!rawArg || rawArg.startsWith('-')) {
      // 处理 curl -d@.env / --data-binary=@.env / -F file=@.env
      const atMatch = rawArg.match(/@([^\s'"]+)/);
      if (atMatch?.[1] && isSensitiveFilePath(atMatch[1])) {
        hits.push(atMatch[1]);
      }
      const eqMatch = rawArg.match(/^--?(?:path|file|literalpath|data-binary|data|post-file)=(.+)$/i);
      if (eqMatch?.[1]) {
        const candidate = eqMatch[1].replace(/^@/, '');
        if (isSensitiveFilePath(candidate)) hits.push(candidate);
      }
      continue;
    }
    // 忽略纯 URL
    if (/^https?:\/\//i.test(rawArg)) continue;
    const candidate = rawArg.replace(/^@/, '').replace(/^file:\/\//i, '');
    if (isSensitiveFilePath(candidate)) {
      hits.push(candidate);
      continue;
    }
    // 检查 `key=@.env` / `file=@credentials.json` 形式
    const kvAt = candidate.match(/=@([^\s'"]+)/);
    if (kvAt?.[1] && isSensitiveFilePath(kvAt[1])) {
      hits.push(kvAt[1]);
    }
  }
  return hits;
}

function evaluateSingleSegment(
  rawTokens: readonly string[],
  rawSegment: string,
  profile: SafetyNetProfile,
): SafetyRuleMatch[] {
  const matches: SafetyRuleMatch[] = [];
  const tokens = stripCommandPrefixes(rawTokens);
  if (tokens.length === 0) return matches;

  const cmd = normalizeCmdName(tokens[0]!);
  const args = tokens.slice(1);
  const isStrict = profile === 'strict';
  const summary = redactSafetyText(rawSegment, 140);

  // 1. POSIX `rm`（识别任意参数顺序与短选项合写：-rf / -fr / -rfv / --recursive --force）
  if (cmd === 'rm') {
    let hasRecursive = false;
    let hasForce = false;
    const targets: string[] = [];
    let endOfFlags = false;

    for (const arg of args) {
      if (!endOfFlags && arg === '--') {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith('--')) {
        const low = arg.toLowerCase();
        if (low === '--recursive') hasRecursive = true;
        if (low === '--force') hasForce = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith('-') && arg.length > 1) {
        const low = arg.slice(1).toLowerCase();
        if (low === 'recurse') {
          // PowerShell 别名 `rm -Recurse -Force`
          hasRecursive = true;
          continue;
        }
        if (low === 'force' || low === 'fo') {
          hasForce = true;
          continue;
        }
        if (/[rR]/.test(arg.slice(1))) hasRecursive = true;
        if (/f/.test(arg.slice(1))) hasForce = true;
        continue;
      }
      targets.push(arg);
    }

    if (targets.some((t) => SYSTEM_DANGER_PATHS_RE.test(t.trim()))) {
      matches.push({
        ruleId: 'rm_root_or_system',
        severity: 'critical',
        category: 'destructive_fs',
        reason: '拦截针对根目录或系统关键路径的删除命令',
        matchedSegment: summary,
      });
    } else if (hasRecursive && hasForce) {
      matches.push({
        ruleId: 'rm_recursive_force',
        severity: 'critical',
        category: 'destructive_fs',
        reason: '拦截强制递归删除命令 (rm -rf / --recursive --force)',
        matchedSegment: summary,
      });
    } else if (isStrict && hasRecursive) {
      matches.push({
        ruleId: 'rm_recursive_strict',
        severity: 'medium',
        category: 'destructive_fs',
        reason: '严格模式：拦截递归删除命令 (rm -r)',
        matchedSegment: summary,
      });
    }
  }

  // 2. PowerShell `Remove-Item` / `ri` / `rmdir` / `rd` / `del` / `erase`
  if (
    cmd === 'remove-item' ||
    cmd === 'ri' ||
    cmd === 'rmdir' ||
    cmd === 'rd' ||
    cmd === 'del' ||
    cmd === 'erase'
  ) {
    let psRecurse = false;
    let psForce = false;
    let cmdSubdirs = false;
    let cmdForce = false;
    let cmdQuiet = false;
    const targets: string[] = [];

    for (const arg of args) {
      const low = arg.toLowerCase();
      if (low.startsWith('-')) {
        if (low === '-r' || low === '-recurse' || low.startsWith('-rec')) psRecurse = true;
        if (low === '-f' || low === '-fo' || low === '-force') psForce = true;
        if (low === '-rf' || low === '-fr') {
          psRecurse = true;
          psForce = true;
        }
        continue;
      }
      if (low.startsWith('/') && /^\/[a-z/]+$/i.test(low)) {
        // 兼容 `del /f /s /q` 与合并写法 `del /f/s/q`
        const flags = low.split('/').filter(Boolean);
        for (const fl of flags) {
          if (fl === 's') cmdSubdirs = true;
          if (fl === 'f') cmdForce = true;
          if (fl === 'q') cmdQuiet = true;
        }
        continue;
      }
      targets.push(arg);
    }

    if (targets.some((t) => SYSTEM_DANGER_PATHS_RE.test(t.trim()))) {
      matches.push({
        ruleId: 'rm_root_or_system',
        severity: 'critical',
        category: 'destructive_fs',
        reason: '拦截针对磁盘根目录或系统目录的删除操作',
        matchedSegment: summary,
      });
    } else if (psRecurse && psForce) {
      matches.push({
        ruleId: 'ps_remove_item_recursive_force',
        severity: 'critical',
        category: 'destructive_fs',
        reason: '拦截 PowerShell 强制递归删除命令 (Remove-Item -Recurse -Force)',
        matchedSegment: summary,
      });
    } else if ((cmd === 'del' || cmd === 'erase') && cmdSubdirs && (cmdForce || cmdQuiet)) {
      matches.push({
        ruleId: 'cmd_del_recursive_force',
        severity: 'critical',
        category: 'destructive_fs',
        reason: '拦截 Windows CMD 递归强制删除命令 (del /f /s /q)',
        matchedSegment: summary,
      });
    } else if ((cmd === 'rd' || cmd === 'rmdir') && cmdSubdirs && cmdQuiet) {
      matches.push({
        ruleId: 'cmd_del_recursive_force',
        severity: 'critical',
        category: 'destructive_fs',
        reason: '拦截 Windows CMD 静默递归删目录命令 (rd /s /q)',
        matchedSegment: summary,
      });
    } else if (isStrict && (psRecurse || cmdSubdirs)) {
      matches.push({
        ruleId: 'ps_remove_item_recursive_strict',
        severity: 'medium',
        category: 'destructive_fs',
        reason: '严格模式：拦截递归删除目录/文件命令',
        matchedSegment: summary,
      });
    }
  }

  // 3. Git 破坏性操作（跳过 `-C`、`--git-dir`、`--work-tree`、`-c` 等全局选项后再解析子命令）
  if (cmd === 'git') {
    let subIdx = 0;
    while (subIdx < args.length) {
      const a = args[subIdx]!;
      if (!a.startsWith('-')) break;
      subIdx += 1;
      if (
        (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') &&
        subIdx < args.length
      ) {
        subIdx += 1;
      }
    }
    const subCmd = (args[subIdx] ?? '').toLowerCase();
    const subArgs = args.slice(subIdx + 1);

    if (subCmd === 'push') {
      let hasForce = false;
      let hasForceWithLease = false;
      let hasPlusRefspec = false;
      for (const a of subArgs) {
        const low = a.toLowerCase();
        if (low === '-f' || low === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
          hasForce = true;
        } else if (low === '--force-with-lease' || low.startsWith('--force-with-lease=')) {
          hasForceWithLease = true;
        } else if (!a.startsWith('-') && a.startsWith('+') && a.length > 1) {
          hasPlusRefspec = true;
        }
      }
      if (hasForce || hasPlusRefspec) {
        matches.push({
          ruleId: 'git_push_force',
          severity: 'critical',
          category: 'destructive_git',
          reason: '拦截强制推送远端分支命令 (git push --force / -f / +refspec)',
          matchedSegment: summary,
        });
      } else if (isStrict && hasForceWithLease) {
        matches.push({
          ruleId: 'git_push_force_with_lease',
          severity: 'medium',
          category: 'destructive_git',
          reason: '严格模式：拦截 git push --force-with-lease 改写远端历史',
          matchedSegment: summary,
        });
      }
    } else if (subCmd === 'reset') {
      if (subArgs.some((a) => a.toLowerCase() === '--hard')) {
        matches.push({
          ruleId: 'git_reset_hard',
          severity: 'critical',
          category: 'destructive_git',
          reason: '拦截破坏性重置工作区命令 (git reset --hard)',
          matchedSegment: summary,
        });
      }
    } else if (subCmd === 'clean') {
      let hasForce = false;
      let hasDirOrIgnored = false;
      for (const a of subArgs) {
        const low = a.toLowerCase();
        if (low === '--force') hasForce = true;
        else if (low.startsWith('-') && !low.startsWith('--')) {
          if (low.includes('f')) hasForce = true;
          if (low.includes('d') || low.includes('x')) hasDirOrIgnored = true;
        }
      }
      if (hasForce && hasDirOrIgnored) {
        matches.push({
          ruleId: 'git_clean_force',
          severity: 'critical',
          category: 'destructive_git',
          reason: '拦截强制清理未跟踪文件命令 (git clean -fd / -fdx)',
          matchedSegment: summary,
        });
      } else if (isStrict && hasForce) {
        matches.push({
          ruleId: 'git_clean_force',
          severity: 'high',
          category: 'destructive_git',
          reason: '严格模式：拦截 git clean -f 清理工作区',
          matchedSegment: summary,
        });
      }
    } else if (isStrict && subCmd === 'branch' && subArgs.includes('-D')) {
      matches.push({
        ruleId: 'git_branch_force_delete_strict',
        severity: 'medium',
        category: 'destructive_git',
        reason: '严格模式：拦截强制删除本地分支命令 (git branch -D)',
        matchedSegment: summary,
      });
    } else if (
      isStrict &&
      ((subCmd === 'checkout' && subArgs.includes('--') && subArgs.includes('.')) ||
        (subCmd === 'restore' && subArgs.includes('.')))
    ) {
      matches.push({
        ruleId: 'git_discard_worktree_strict',
        severity: 'medium',
        category: 'destructive_git',
        reason: '严格模式：拦截丢弃全量工作区修改命令 (git checkout -- . / git restore .)',
        matchedSegment: summary,
      });
    }
  }

  // 4. 磁盘格式化 / 分区破坏命令
  if (
    cmd === 'diskpart' ||
    cmd === 'clear-disk' ||
    cmd === 'format-volume' ||
    cmd === 'initialize-disk' ||
    cmd === 'fdisk' ||
    cmd === 'parted' ||
    cmd === 'shred' ||
    cmd === 'mkfs' ||
    cmd.startsWith('mkfs.') ||
    (cmd === 'format' && (args.length === 0 || args.some((a) => /^[A-Za-z]:$/i.test(a) || /^\/(?:fs|q|x|y|v)/i.test(a)))) ||
    (cmd === 'dd' && args.some((a) => /^of=\/dev\//i.test(a))) ||
    (cmd === 'cipher' && args.some((a) => a.toLowerCase().startsWith('/w')))
  ) {
    matches.push({
      ruleId: 'disk_partition_wipe',
      severity: 'critical',
      category: 'disk_wipe',
      reason: `拦截磁盘格式化/分区擦除类高危命令 (${cmd})`,
      matchedSegment: summary,
    });
  }

  // 5. PowerShell `iex (irm ...)` / `Invoke-Expression (Invoke-WebRequest ...)` 远端下载即执行
  if (
    (cmd === 'iex' || cmd === 'invoke-expression') &&
    /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|webclient|curl|wget)\b/i.test(rawSegment)
  ) {
    matches.push({
      ruleId: 'remote_script_pipe_exec',
      severity: 'critical',
      category: 'remote_exec',
      reason: '拦截远端下载并直接执行脚本命令 (iex / Invoke-Expression + irm/iwr)',
      matchedSegment: summary,
    });
  }

  // 6. 敏感密钥文件外传 / 直接读取
  const sensitiveArgs = findSensitivePathsInArgs(args);
  if (sensitiveArgs.length > 0) {
    if (NETWORK_EGRESS_CMDS.has(cmd)) {
      matches.push({
        ruleId: 'secret_exfiltration',
        severity: 'critical',
        category: 'secret_leak',
        reason: '拦截疑似携带敏感密钥文件发起网络外传的命令',
        matchedSegment: summary,
      });
    } else if (SECRET_READ_CMDS.has(cmd)) {
      matches.push({
        ruleId: 'secret_file_command_read',
        severity: 'high',
        category: 'secret_leak',
        reason: '拦截直接读取敏感密钥/凭据文件 (.env / 私钥 / 凭据) 的命令',
        matchedSegment: summary,
      });
    }
  }

  // 7. 严格模式：全量环境变量转储 / 危险权限修改
  if (isStrict) {
    if (
      cmd === 'printenv' ||
      (cmd === 'env' && args.length === 0) ||
      ((cmd === 'get-childitem' || cmd === 'gci' || cmd === 'ls' || cmd === 'dir') &&
        args.some((a) => /^env:/i.test(a)))
    ) {
      matches.push({
        ruleId: 'env_dump_strict',
        severity: 'medium',
        category: 'secret_leak',
        reason: '严格模式：拦截全量环境变量转储命令',
        matchedSegment: summary,
      });
    }
    if (cmd === 'chmod' && args.some((a) => /^(?:0?777|a\+rwx)$/.test(a))) {
      matches.push({
        ruleId: 'chmod_world_writable_strict',
        severity: 'medium',
        category: 'system_write',
        reason: '严格模式：拦截全局可写权限变更命令 (chmod 777)',
        matchedSegment: summary,
      });
    }
  }

  return matches;
}

/** 评估整条命令文本（含跨管道组合与递归子 Shell / 包装器拆解）。 */
function evaluateCommandTextRecursive(
  commandText: string,
  profile: SafetyNetProfile,
  depth = 0,
): SafetyRuleMatch[] {
  if (!commandText || !commandText.trim() || depth > MAX_PARSE_DEPTH) return [];
  const segments = parseShellCommandSegments(commandText);
  const matches: SafetyRuleMatch[] = [];

  // 将连续以 `|` / `|&` 连接的段分组，检测跨管道高危组合
  const pipelines: ShellCommandSegment[][] = [];
  let curPipeline: ShellCommandSegment[] = [];
  for (const seg of segments) {
    curPipeline.push(seg);
    if (seg.operatorAfter !== '|' && seg.operatorAfter !== '|&') {
      pipelines.push(curPipeline);
      curPipeline = [];
    }
  }
  if (curPipeline.length > 0) pipelines.push(curPipeline);

  for (const pipe of pipelines) {
    if (pipe.length >= 2) {
      const cmdNames = pipe.map((s) => {
        const stripped = stripCommandPrefixes(s.tokens);
        return stripped.length > 0 ? normalizeCmdName(stripped[0]!) : '';
      });
      const hasDownloader = cmdNames.slice(0, -1).some((c) => DOWNLOAD_CMDS.has(c));
      const hasExecSink = cmdNames.slice(1).some((c) => EXEC_SINKS.has(c));
      if (hasDownloader && hasExecSink) {
        matches.push({
          ruleId: 'remote_script_pipe_exec',
          severity: 'critical',
          category: 'remote_exec',
          reason: '拦截远端下载并通过管道直接执行脚本命令 (curl/wget/irm | sh/bash/iex)',
          matchedSegment: redactSafetyText(pipe.map((p) => p.raw).join(' | '), 140),
        });
      }

      const readsSecret = pipe.slice(0, -1).some((s) => {
        const stripped = stripCommandPrefixes(s.tokens);
        return stripped.length > 1 && findSensitivePathsInArgs(stripped.slice(1)).length > 0;
      });
      const sendsNetwork = cmdNames.slice(1).some((c) => NETWORK_EGRESS_CMDS.has(c));
      if (readsSecret && sendsNetwork) {
        matches.push({
          ruleId: 'secret_exfiltration',
          severity: 'critical',
          category: 'secret_leak',
          reason: '拦截将敏感密钥文件内容通过管道外传至网络工具的命令',
          matchedSegment: redactSafetyText(pipe.map((p) => p.raw).join(' | '), 140),
        });
      }
    }
  }

  // 逐段评估 + 递归审查 `$()` / 反引号子命令与 `bash -c` / `cmd /c` / `powershell -Command` 内部命令
  for (const seg of segments) {
    matches.push(...evaluateSingleSegment(seg.tokens, seg.raw, profile));

    for (const sub of seg.subshells) {
      matches.push(...evaluateCommandTextRecursive(sub, profile, depth + 1));
    }

    const stripped = stripCommandPrefixes(seg.tokens);
    const wrapped = extractWrappedCommandStrings(stripped, seg.raw);
    for (const inner of wrapped) {
      matches.push(...evaluateCommandTextRecursive(inner, profile, depth + 1));
    }
  }

  return matches;
}

const FILE_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'read_file_slices',
  'write',
  'write_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'run_command',
  'run_shell_command',
  'execute_command',
  'exec',
  'terminal',
  'powershell',
  'cmd',
]);

function extractEventFields(event: unknown): {
  valid: boolean;
  toolName: string;
  command: string | null;
  filePaths: string[];
} {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { valid: false, toolName: 'unknown', command: null, filePaths: [] };
  }
  const obj = event as Record<string, unknown>;
  const rawTool = obj.tool_name ?? obj.toolName ?? obj.tool ?? obj.name;
  const toolName = typeof rawTool === 'string' && rawTool.trim() ? rawTool.trim() : 'unknown';

  const inputObj =
    (obj.tool_input && typeof obj.tool_input === 'object' && !Array.isArray(obj.tool_input)
      ? (obj.tool_input as Record<string, unknown>)
      : null) ??
    (obj.toolInput && typeof obj.toolInput === 'object' && !Array.isArray(obj.toolInput)
      ? (obj.toolInput as Record<string, unknown>)
      : null) ??
    (obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)
      ? (obj.input as Record<string, unknown>)
      : null) ??
    obj;

  let command: string | null = null;
  for (const key of ['command', 'CommandLine', 'commandLine', 'cmd', 'script', 'command_line']) {
    if (typeof inputObj[key] === 'string' && inputObj[key].trim()) {
      command = inputObj[key];
      break;
    }
  }

  const filePaths: string[] = [];
  for (const key of ['file_path', 'filePath', 'path', 'TargetFile', 'targetFile', 'AbsolutePath', 'absolutePath']) {
    if (typeof inputObj[key] === 'string' && inputObj[key].trim()) {
      filePaths.push(inputObj[key].trim());
    }
  }
  if (Array.isArray(inputObj.paths)) {
    for (const p of inputObj.paths) {
      if (typeof p === 'string' && p.trim()) filePaths.push(p.trim());
    }
  }

  return { valid: true, toolName, command, filePaths };
}

function deduplicateMatches(matches: readonly SafetyRuleMatch[]): SafetyRuleMatch[] {
  const seen = new Set<string>();
  const out: SafetyRuleMatch[] = [];
  const sevRank: Record<SafetyRuleMatch['severity'], number> = {
    critical: 0,
    high: 1,
    medium: 2,
  };
  const sorted = [...matches].sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  for (const m of sorted) {
    const key = `${m.ruleId}::${m.matchedSegment}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

/**
 * 核心纯函数：按给定配置与策略档位评估单次 `PreToolUse` 事件。
 * - 若事件结构异常或为空：安全降级（`decision: 'allow'`, `degraded: true`）；
 * - 若 `config.enabled === false`：显式关闭，不拦截（`decision: 'allow'`）；
 * - 若 `config` 缺失或畸形：fail-safe 降级为内置 `balanced` 防护，绝不抛异常；
 * - 若 `profile === 'audit_only'`：命中规则仅记录审计（`action: 'audit'`, `decision: 'allow'`）。
 */
export function evaluatePreToolUseEvent(
  event: unknown,
  config?: Partial<SafetyNetConfig> | null,
): SafetyNetDecision {
  const parsedCfg = parseSafetyNetConfigObject(config, { defaultEnabledWhenMissing: true });
  const cfg = parsedCfg.config;
  const extracted = extractEventFields(event);

  if (!extracted.valid) {
    return {
      decision: 'allow',
      action: 'degraded',
      profile: cfg.profile,
      toolName: 'unknown',
      ruleId: null,
      severity: null,
      category: null,
      reason: 'PreToolUse 事件格式异常，已 fail-safe 放行不阻断宿主',
      matches: [],
      redactedSummary: '',
      degraded: true,
      configFallback: parsedCfg.fallback,
    };
  }

  if (!cfg.enabled) {
    return {
      decision: 'allow',
      action: 'allow',
      profile: cfg.profile,
      toolName: extracted.toolName,
      ruleId: null,
      severity: null,
      category: null,
      reason: '安全网当前处于关闭状态',
      matches: [],
      redactedSummary: redactSafetyText(extracted.command ?? extracted.filePaths[0] ?? ''),
      degraded: false,
      configFallback: parsedCfg.fallback,
    };
  }

  const evalProfile: SafetyNetProfile = cfg.profile === 'audit_only' ? 'balanced' : cfg.profile;
  const rawMatches: SafetyRuleMatch[] = [];

  const lowerTool = extracted.toolName.toLowerCase();
  if (extracted.command && (SHELL_TOOL_NAMES.has(lowerTool) || extracted.toolName === 'unknown' || !FILE_TOOL_NAMES.has(lowerTool))) {
    rawMatches.push(...evaluateCommandTextRecursive(extracted.command, evalProfile, 0));
  }

  // 检查文件类工具对敏感路径或系统关键路径的访问
  if (extracted.filePaths.length > 0 && (FILE_TOOL_NAMES.has(lowerTool) || !extracted.command)) {
    for (const fp of extracted.filePaths) {
      const cls = classifySensitiveFilePath(fp);
      if (cls) {
        if (evalProfile === 'strict' || cls.severity === 'high') {
          rawMatches.push({
            ruleId: 'tool_sensitive_file_access',
            severity: cls.severity === 'high' ? 'high' : 'medium',
            category: 'secret_leak',
            reason: `拦截文件工具访问敏感密钥/凭据文件 (${cls.reason})`,
            matchedSegment: redactSafetyText(`${extracted.toolName} ${fp}`, 140),
          });
        }
      }
      if (evalProfile === 'strict' && SYSTEM_DANGER_PATHS_RE.test(fp.trim())) {
        rawMatches.push({
          ruleId: 'system_path_write_strict',
          severity: 'high',
          category: 'system_write',
          reason: '严格模式：拦截访问系统关键目录路径',
          matchedSegment: redactSafetyText(`${extracted.toolName} ${fp}`, 140),
        });
      }
    }
  }

  const allowSet = new Set(cfg.allowRuleIds);
  const filteredMatches = deduplicateMatches(rawMatches).filter((m) => !allowSet.has(m.ruleId));

  const redactedSummary = redactSafetyText(
    extracted.command ?? extracted.filePaths.join(', '),
    MAX_AUDIT_SUMMARY_CHARS,
  );

  if (filteredMatches.length === 0) {
    return {
      decision: 'allow',
      action: 'allow',
      profile: cfg.profile,
      toolName: extracted.toolName,
      ruleId: null,
      severity: null,
      category: null,
      reason: '未命中高危安全规则',
      matches: [],
      redactedSummary,
      degraded: false,
      configFallback: parsedCfg.fallback,
    };
  }

  const primary = filteredMatches[0]!;
  if (cfg.profile === 'audit_only') {
    return {
      decision: 'allow',
      action: 'audit',
      profile: cfg.profile,
      toolName: extracted.toolName,
      ruleId: primary.ruleId,
      severity: primary.severity,
      category: primary.category,
      reason: `[仅审计] ${primary.reason}`,
      matches: filteredMatches,
      redactedSummary,
      degraded: false,
      configFallback: parsedCfg.fallback,
    };
  }

  return {
    decision: 'block',
    action: 'block',
    profile: cfg.profile,
    toolName: extracted.toolName,
    ruleId: primary.ruleId,
    severity: primary.severity,
    category: primary.category,
    reason: primary.reason,
    matches: filteredMatches,
    redactedSummary,
    degraded: false,
    configFallback: parsedCfg.fallback,
  };
}

/** 解析默认脱敏拦截审计日志 JSONL 路径。 */
export function resolveSafetyAuditLogPath(options: {
  auditLogPath?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  if (options.auditLogPath?.trim()) return resolve(options.auditLogPath.trim());
  const envPath = (options.env ?? process.env)[SAFETY_NET_AUDIT_ENV_VAR]?.trim();
  if (envPath) return resolve(envPath);
  const baseDir = options.stateDir?.trim() ? resolve(options.stateDir.trim()) : platformStateDir();
  return join(baseDir, SAFETY_NET_AUDIT_FILENAME);
}

/** 构造严格脱敏的审计日志条目。 */
export function buildSafetyAuditEntry(decision: SafetyNetDecision, timestamp = new Date().toISOString()): SafetyAuditEntry {
  return {
    timestamp,
    action: decision.action,
    decision: decision.decision,
    profile: decision.profile,
    toolName: redactSafetyText(decision.toolName, 64) || 'unknown',
    ruleId: decision.ruleId,
    severity: decision.severity,
    category: decision.category,
    reason: redactSafetyText(decision.reason, 200),
    summary: redactSafetyText(decision.redactedSummary, MAX_AUDIT_SUMMARY_CHARS),
    degraded: decision.degraded || decision.configFallback,
  };
}

/**
 * 写入单条脱敏 JSONL 审计日志，并强制执行行数与字节体积轮转上限。
 * 若写日志自身失败不向外抛出阻断主流程（安全降级）。
 */
export async function appendSafetyAuditEntry(
  entry: SafetyAuditEntry,
  options: {
    auditLogPath?: string;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
    maxLines?: number;
    maxBytes?: number;
  } = {},
): Promise<{ written: boolean; rotated: boolean; auditLogPath: string }> {
  const auditLogPath = resolveSafetyAuditLogPath(options);
  const maxLines = Math.max(10, Math.min(10_000, options.maxLines ?? DEFAULT_AUDIT_MAX_LINES));
  const maxBytes = Math.max(2048, Math.min(10 * 1024 * 1024, options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES));

  const safeEntry: SafetyAuditEntry = {
    ...entry,
    toolName: redactSafetyText(entry.toolName, 64) || 'unknown',
    reason: redactSafetyText(entry.reason, 200),
    summary: redactSafetyText(entry.summary, MAX_AUDIT_SUMMARY_CHARS),
  };
  const line = `${JSON.stringify(safeEntry)}\n`;

  try {
    const dir = dirname(auditLogPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (isWindows()) {
      await ensurePrivateDirAcl(dir).catch(() => {});
    }

    const st = await lstat(auditLogPath).catch(() => null);
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      return { written: false, rotated: false, auditLogPath };
    }

    const currentSize = st?.size ?? 0;
    const needsRotation = currentSize + Buffer.byteLength(line, 'utf8') > maxBytes;

    if (!needsRotation) {
      await appendFile(auditLogPath, line, { encoding: 'utf8', mode: 0o600 });
      // 检查行数是否超出上限（仅当文件增长接近估算阈值时检查）
      if (currentSize > maxLines * 120) {
        const raw = await readFile(auditLogPath, 'utf8').catch(() => '');
        const lines = raw.split(/\r?\n/).filter(Boolean);
        if (lines.length > maxLines) {
          const trimmed = `${lines.slice(lines.length - maxLines).join('\n')}\n`;
          await atomicText(auditLogPath, trimmed, undefined, { durability: 'relaxed' });
          return { written: true, rotated: true, auditLogPath };
        }
      }
      return { written: true, rotated: false, auditLogPath };
    }

    const existingRaw = st ? await readFile(auditLogPath, 'utf8').catch(() => '') : '';
    const lines = existingRaw.split(/\r?\n/).filter(Boolean);
    lines.push(line.trimEnd());

    // 同时满足 maxLines 与 maxBytes 双上限（从最旧记录开始裁剪）
    const kept: string[] = [];
    let totalBytes = 0;
    for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
      const l = `${lines[i]!}\n`;
      const b = Buffer.byteLength(l, 'utf8');
      if (totalBytes + b > maxBytes && kept.length > 0) break;
      kept.push(lines[i]!);
      totalBytes += b;
    }
    kept.reverse();
    await atomicText(auditLogPath, `${kept.join('\n')}\n`, undefined, { durability: 'relaxed' });
    return { written: true, rotated: true, auditLogPath };
  } catch {
    return { written: false, rotated: false, auditLogPath };
  }
}

export interface ReadSafetyAuditLogOptions {
  auditLogPath?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
  action?: SafetyNetAction | 'all';
  ruleId?: string;
}

export interface ReadSafetyAuditLogResult {
  entries: SafetyAuditEntry[];
  totalMatched: number;
  totalEntries: number;
  blockedCount: number;
  auditedCount: number;
  degradedCount: number;
}

/** 只读查询本地脱敏 JSONL 拦截审计日志（最新条目在前，单行损坏自动跳过）。 */
export async function readSafetyAuditLog(
  options: ReadSafetyAuditLogOptions = {},
): Promise<ReadSafetyAuditLogResult> {
  const auditLogPath = resolveSafetyAuditLogPath(options);
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));

  const st = await lstat(auditLogPath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return {
      entries: [],
      totalMatched: 0,
      totalEntries: 0,
      blockedCount: 0,
      auditedCount: 0,
      degradedCount: 0,
    };
  }

  const raw = await readFile(auditLogPath, 'utf8').catch(() => '');
  const parsed: SafetyAuditEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Partial<SafetyAuditEntry>;
      if (!obj || typeof obj !== 'object') continue;
      const action: SafetyNetAction =
        obj.action === 'block' || obj.action === 'audit' || obj.action === 'degraded' || obj.action === 'allow'
          ? obj.action
          : 'allow';
      parsed.push({
        timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : '',
        action,
        decision: obj.decision === 'block' ? 'block' : 'allow',
        profile: normalizeSafetyNetProfile(obj.profile),
        toolName: redactSafetyText(typeof obj.toolName === 'string' ? obj.toolName : 'unknown', 64),
        ruleId: typeof obj.ruleId === 'string' ? obj.ruleId : null,
        severity:
          obj.severity === 'critical' || obj.severity === 'high' || obj.severity === 'medium'
            ? obj.severity
            : null,
        category: typeof obj.category === 'string' ? (obj.category as SafetyRuleMatch['category']) : null,
        reason: redactSafetyText(typeof obj.reason === 'string' ? obj.reason : '', 200),
        summary: redactSafetyText(typeof obj.summary === 'string' ? obj.summary : '', MAX_AUDIT_SUMMARY_CHARS),
        degraded: obj.degraded === true,
      });
    } catch {
      // 跳过畸形单行
    }
  }

  const blockedCount = parsed.filter((e) => e.action === 'block').length;
  const auditedCount = parsed.filter((e) => e.action === 'audit').length;
  const degradedCount = parsed.filter((e) => e.action === 'degraded' || e.degraded).length;

  const filtered = parsed.filter((e) => {
    if (options.action && options.action !== 'all' && e.action !== options.action) return false;
    if (options.ruleId && e.ruleId !== options.ruleId) return false;
    return true;
  });

  // 最新条目排最前
  filtered.reverse();

  return {
    entries: filtered.slice(0, limit),
    totalMatched: filtered.length,
    totalEntries: parsed.length,
    blockedCount,
    auditedCount,
    degradedCount,
  };
}

function parseCliArgs(argv: readonly string[]): {
  configPath?: string;
  auditLogPath?: string;
  profile?: SafetyNetProfile;
} {
  let configPath: string | undefined;
  let auditLogPath: string | undefined;
  let profile: SafetyNetProfile | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--config' && i + 1 < argv.length) {
      configPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else if (arg === '--audit-log' && i + 1 < argv.length) {
      auditLogPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--audit-log=')) {
      auditLogPath = arg.slice('--audit-log='.length);
    } else if (arg === '--profile' && i + 1 < argv.length) {
      profile = normalizeSafetyNetProfile(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      profile = normalizeSafetyNetProfile(arg.slice('--profile='.length));
    }
  }
  return { configPath, auditLogPath, profile };
}

function readStdinBounded(
  input: Readable & { isTTY?: boolean },
  timeoutMs = DEFAULT_STDIN_TIMEOUT_MS,
): Promise<string> {
  if (input.isTTY) return Promise.resolve('');
  return new Promise<string>((resolveRead) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      input.pause();
      resolveRead(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const remaining = MAX_STDIN_BYTES - total;
      if (remaining > 0) {
        chunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
        total += Math.min(buf.byteLength, remaining);
      }
      if (total >= MAX_STDIN_BYTES) finish();
    };

    const onEnd = () => finish();
    const onError = () => finish();

    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    input.resume();
  });
}

async function loadHookConfigFailSafe(
  configPath: string,
  profileOverride?: SafetyNetProfile,
): Promise<{ config: SafetyNetConfig; fallback: boolean }> {
  try {
    const st = await lstat(configPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) {
      return {
        config: {
          ...DEFAULT_SAFETY_NET_CONFIG,
          enabled: true,
          profile: profileOverride ?? DEFAULT_SAFETY_NET_PROFILE,
          allowRuleIds: [],
        },
        fallback: true,
      };
    }
    const raw = await readFile(configPath, 'utf8');
    const parsedJson = JSON.parse(raw) as unknown;
    const res = parseSafetyNetConfigObject(parsedJson, { defaultEnabledWhenMissing: true });
    if (profileOverride) {
      res.config.profile = profileOverride;
    }
    return res;
  } catch {
    return {
      config: {
        ...DEFAULT_SAFETY_NET_CONFIG,
        enabled: true,
        profile: profileOverride ?? DEFAULT_SAFETY_NET_PROFILE,
        allowRuleIds: [],
      },
      fallback: true,
    };
  }
}

/** 构造与 Antigravity / Claude / Gemini `PreToolUse` 协议兼容的 JSON 响应对象。 */
export function formatPreToolUseHookOutput(decision: SafetyNetDecision): Record<string, unknown> {
  if (decision.decision === 'block') {
    const reasonText = `[AntigravityBox Safety Net · ${decision.profile}] ${decision.reason} (${decision.ruleId ?? 'policy'})`;
    return {
      decision: 'block',
      continue: false,
      reason: reasonText,
      ruleId: decision.ruleId,
      profile: decision.profile,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reasonText,
      },
    };
  }

  return {
    decision: 'allow',
    continue: true,
    action: decision.action,
    profile: decision.profile,
    ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
    ...(decision.degraded || decision.configFallback ? { degraded: true } : {}),
  };
}

/**
 * 独立 `PreToolUse` Hook CLI 执行入口：
 * - 读取 stdin JSON -> 加载配置（畸形/缺失时 fail-safe）-> 评估策略 -> 脱敏写入 JSONL 审计日志 -> 输出合法 JSON；
 * - 任何异常均内部兜底，绝不崩溃宿主 CLI / IDE。
 */
export async function runSafetyNetHookCli(
  options: RunSafetyNetHookCliOptions = {},
): Promise<{ decision: SafetyNetDecision; output: Record<string, unknown> }> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const cliArgs = parseCliArgs(argv);
  const input = options.stdin ?? process.stdin;
  const outputStream = options.stdout ?? process.stdout;

  const baseStateDir = options.stateDir?.trim() ? resolve(options.stateDir.trim()) : platformStateDir();
  const configPath = resolve(
    cliArgs.configPath ??
      options.configPath ??
      env[SAFETY_NET_CONFIG_ENV_VAR]?.trim() ??
      join(baseStateDir, SAFETY_NET_CONFIG_FILENAME),
  );
  const auditLogPath = resolveSafetyAuditLogPath({
    auditLogPath: cliArgs.auditLogPath ?? options.auditLogPath,
    stateDir: baseStateDir,
    env,
  });

  const [rawStdin, loadedCfg] = await Promise.all([
    readStdinBounded(input, options.stdinTimeoutMs),
    loadHookConfigFailSafe(configPath, cliArgs.profile),
  ]);

  let parsedEvent: unknown = null;
  let malformedStdin = false;
  if (rawStdin.trim()) {
    try {
      parsedEvent = JSON.parse(rawStdin);
    } catch {
      malformedStdin = true;
      parsedEvent = null;
    }
  } else {
    malformedStdin = true;
  }

  let decision: SafetyNetDecision;
  if (malformedStdin) {
    decision = {
      decision: 'allow',
      action: 'degraded',
      profile: loadedCfg.config.profile,
      toolName: 'unknown',
      ruleId: null,
      severity: null,
      category: null,
      reason: 'stdin 为空或 JSON 畸形，已 fail-safe 放行不阻断宿主',
      matches: [],
      redactedSummary: '',
      degraded: true,
      configFallback: loadedCfg.fallback,
    };
  } else {
    decision = evaluatePreToolUseEvent(parsedEvent, loadedCfg.config);
    if (loadedCfg.fallback) {
      decision = { ...decision, configFallback: true };
    }
  }

  // 仅在拦截、仅审计命中或发生降级时记录 JSONL 审计日志（避免常规放行刷爆日志）
  if (
    loadedCfg.config.auditLogEnabled &&
    (decision.action === 'block' || decision.action === 'audit' || decision.degraded || decision.configFallback)
  ) {
    await appendSafetyAuditEntry(buildSafetyAuditEntry(decision), {
      auditLogPath,
      maxLines: loadedCfg.config.auditMaxLines,
      maxBytes: loadedCfg.config.auditMaxBytes,
    });
  }

  const output = formatPreToolUseHookOutput(decision);
  outputStream.write(`${JSON.stringify(output)}\n`);
  return { decision, output };
}

const isDirectEntry = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return resolve(fileURLToPath(import.meta.url)) === resolve(argv1);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  void runSafetyNetHookCli().catch(() => {
    try {
      process.stdout.write(
        `${JSON.stringify({ decision: 'allow', continue: true, degraded: true, reason: 'failsafe_internal_error' })}\n`,
      );
    } catch {
      /* ignore */
    }
    process.exitCode = 0;
  });
}
