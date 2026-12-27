/**
 * AntigravityBox — P1-2 Agent 任务状态观测、焦点感知智能通知与可选脱敏 Webhook 推送。
 * 设计底线：
 * 1. 纯本地优先：Webhook 默认严格关闭（webhookEnabled = false），零默认外联；
 * 2. 零隐私外发：Webhook 仅构造脱敏元信息（匿名项目代号、事件类型、耗时秒数、Token 汇总），
 *    严禁包含聊天正文、代码片段、绝对路径或邮箱；
 * 3. 安全边界：Webhook URL 仅允许合法 https://（拦截内网/元数据等 SSRF 地址）或本机回环 http://127.0.0.1 / http://localhost，
 *    经 core/proxy.ts 代理并设严格超时，落盘支持 DPAPI 加密保护。
 */
import * as net from 'node:net';
import { resolveOutboundFetch } from './proxy.js';
import {
  isDpapiEnvelope,
  protectStringDpapi,
  unprotectStringDpapi,
  type CredentialProtector,
} from '../windows/dpapi.js';
import type { ForegroundFocusState } from '../windows/foreground.js';

export type AgentSessionStatus = 'idle' | 'running' | 'waiting_approval' | 'error';

export type AgentAlertEventType = 'task_completed' | 'approval_blocked' | 'task_error';

export type WebhookEventType = AgentAlertEventType | 'test';

export type WebhookPreset = 'custom' | 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'bark';

export const ALLOWED_WEBHOOK_PRESETS: ReadonlySet<WebhookPreset> = new Set([
  'custom',
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'bark',
]);

export interface AgentNotifierConfig {
  /** 系统通知总开关。 */
  notificationsEnabled: boolean;
  /** Agent 任务状态提醒总开关。 */
  agentNotifyEnabled: boolean;
  /** Antigravity 在前台聚焦时静默桌面提醒（默认开启）。 */
  notifySilentWhenFocused: boolean;
  /** 长任务完成提醒开关（默认开启）。 */
  agentNotifyLongTaskEnabled: boolean;
  /** 长任务完成最低耗时门槛（秒，默认 30）。 */
  agentNotifyLongTaskMinSec: number;
  /** 审批阻塞提醒开关（默认开启）。 */
  agentNotifyApprovalEnabled: boolean;
  /** 审批阻塞持续等待秒数门槛（秒，默认 15）。 */
  agentNotifyApprovalWaitSec: number;
  /** 运行异常中断提醒开关（默认开启）。 */
  agentNotifyErrorEnabled: boolean;
  /** 可选本地轻柔提示音（默认关闭）。 */
  agentNotifySoundEnabled: boolean;
  /** 同一会话同类事件冷却去重窗口（毫秒，默认 30000）。 */
  cooldownMs: number;
  /** 可选 Webhook 推送总开关（默认严格关闭）。 */
  webhookEnabled: boolean;
  /** Webhook 平台预设。 */
  webhookPreset: WebhookPreset;
  /** Webhook 目标 URL（内存中为明文，落盘经 DPAPI 保护，UI 投影脱敏）。 */
  webhookUrl: string;
  /** 自定义 JSON 模板（为空时按 preset 生成标准脱敏 JSON）。 */
  webhookTemplate: string;
  /** Webhook 请求超时（毫秒，默认 5000）。 */
  webhookTimeoutMs: number;
}

export const DEFAULT_AGENT_NOTIFIER_CONFIG: Readonly<AgentNotifierConfig> = Object.freeze({
  notificationsEnabled: true,
  agentNotifyEnabled: true,
  notifySilentWhenFocused: true,
  agentNotifyLongTaskEnabled: true,
  agentNotifyLongTaskMinSec: 30,
  agentNotifyApprovalEnabled: true,
  agentNotifyApprovalWaitSec: 15,
  agentNotifyErrorEnabled: true,
  agentNotifySoundEnabled: false,
  cooldownMs: 30_000,
  webhookEnabled: false,
  webhookPreset: 'custom',
  webhookUrl: '',
  webhookTemplate: '',
  webhookTimeoutMs: 5_000,
});

export interface AgentSessionObservation {
  sessionId: string;
  conversationId?: string;
  /** 可选项目名称提示（强制经 anonymizeProjectLabel 脱敏，绝不透传绝对路径或邮箱）。 */
  projectLabel?: string;
  /** 显式状态；未传时由下方主/增强信号字段自动归并推导。 */
  status?: AgentSessionStatus;
  isStreaming?: boolean;
  isSubagentRunning?: boolean;
  activityPhase?: 'idle' | 'generating' | 'executing';
  waitingApproval?: boolean;
  hasError?: boolean;
  turnError?: boolean;
  turnDurationSec?: number;
  tokensTotal?: number;
  nowMs?: number;
}

export interface SanitizedWebhookMeta {
  event: WebhookEventType;
  eventLabel: string;
  project: string;
  durationSec: number;
  tokens: number;
  timestamp: string;
}

export interface AgentAlertEvent {
  type: AgentAlertEventType;
  sessionId: string;
  title: string;
  body: string;
  meta: SanitizedWebhookMeta;
  at: number;
}

export interface AgentNotifyLogEntry {
  at: number;
  type: AgentAlertEventType;
  sessionId: string;
  project: string;
  action: 'dispatched' | 'silenced_focused' | 'cooldown_suppressed' | 'disabled' | 'webhook_failed';
  detail?: string;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  skipped?: boolean;
  status?: number;
  host?: string;
  durationMs: number;
  error?: string;
  payloadPreview?: string;
}

export interface AgentObserveResult {
  status: AgentSessionStatus;
  triggered: AgentAlertEventType[];
  dispatched: AgentAlertEventType[];
  silencedByFocus: AgentAlertEventType[];
  suppressedByCooldown: AgentAlertEventType[];
  webhookResults: WebhookDeliveryResult[];
}

export interface AgentNotifierDeps {
  checkFocused?: () => Promise<Pick<ForegroundFocusState, 'isAntigravityFocused' | 'available'>> | Pick<ForegroundFocusState, 'isAntigravityFocused' | 'available'>;
  sendDesktopNotification?: (event: AgentAlertEvent) => Promise<void> | void;
  playSound?: (event: AgentAlertEvent) => Promise<void> | void;
  onAlert?: (event: AgentAlertEvent) => void;
  onLog?: (entry: AgentNotifyLogEntry) => void;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
}

interface TrackedSession {
  sessionId: string;
  projectIndex: number;
  projectAlias: string;
  status: AgentSessionStatus;
  startedAt: number | null;
  waitingSince: number | null;
  approvalAlertedForWaitSince: number | null;
  turnStartTokens: number | null;
  lastTokensTotal: number;
  lastSeenAt: number;
}

const MAX_TRACKED_SESSIONS = 256;
const MAX_COOLDOWN_ENTRIES = 256;
const MAX_LOG_ENTRIES = 50;
const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_WEBHOOK_TEMPLATE_LENGTH = 4096;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const WIN_ABS_PATH_RE = /[A-Za-z]:\\(?:[^\\\s'"<>|]+\\)*[^\\\s'"<>|]*/g;
const POSIX_HOME_PATH_RE = /\/(?:Users|home|root|var|etc|opt|tmp|private)\/[^\s'"<>|]+/g;
const ALLOWED_PLACEHOLDER_KEYS = new Set(['event', 'eventLabel', 'project', 'durationSec', 'tokens', 'timestamp']);

const EVENT_LABELS_ZH: Record<WebhookEventType, string> = {
  task_completed: '长任务完成',
  approval_blocked: '等待审批确认',
  task_error: '运行异常中断',
  test: '脱敏测试推送',
};

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function unbracketHostname(hostname: string): string {
  const low = hostname.trim().toLowerCase();
  return low.startsWith('[') && low.endsWith(']') ? low.slice(1, -1) : low;
}

/** 判断主机名是否为允许的本机回环地址（仅 127.0.0.1 / localhost / ::1）。 */
export function isLoopbackWebhookHost(hostname: string): boolean {
  const host = unbracketHostname(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function extractMappedIpv4FromIpv6(host: string): string | null {
  const dotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (dotted && dotted[1]) return dotted[1];
  const hexMatch = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexMatch && hexMatch[1] && hexMatch[2]) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    if (hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
      return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

function isBlockedPrivateOrMetadataIpv4(ip: string): boolean {
  const u = ipv4ToUint32(ip);
  if (u === null) return false;
  const o1 = (u >>> 24) & 0xff;
  const o2 = (u >>> 16) & 0xff;
  // 0.0.0.0/8 (unspecified)
  if (o1 === 0) return true;
  // 169.254.0.0/16 (link-local & AWS/GCP/Azure metadata 169.254.169.254)
  if (o1 === 169 && o2 === 254) return true;
  // 10.0.0.0/8 (RFC1918)
  if (o1 === 10) return true;
  // 172.16.0.0/12 (RFC1918)
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (o1 === 192 && o2 === 168) return true;
  // 100.64.0.0/10 (CGNAT & Alibaba Cloud metadata 100.100.100.200)
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
  // 127.0.0.0/8 other than exact 127.0.0.1 handled separately
  if (o1 === 127 && ip !== '127.0.0.1') return true;
  // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  if (o1 >= 224) return true;
  return false;
}

function isBlockedPrivateOrMetadataHost(hostname: string): boolean {
  const host = unbracketHostname(hostname);
  if (!host) return true;
  if (isLoopbackWebhookHost(host)) return false;
  if (BLOCKED_METADATA_HOSTS.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    return true;
  }
  const ipKind = net.isIP(host);
  if (ipKind === 4) {
    return isBlockedPrivateOrMetadataIpv4(host);
  }
  if (ipKind === 6) {
    if (host === '::' || host === '0:0:0:0:0:0:0:0') return true;
    const mapped = extractMappedIpv4FromIpv6(host);
    if (mapped) {
      return isBlockedPrivateOrMetadataIpv4(mapped) || mapped === '127.0.0.1';
    }
    const firstGroup = host.split(':')[0] ?? '';
    const g0 = Number.parseInt(firstGroup || '0', 16);
    // fe80::/10 (link-local), fc00::/7 (ULA), ff00::/8 (multicast)
    if ((g0 & 0xffc0) === 0xfe80) return true;
    if ((g0 & 0xfe00) === 0xfc00) return true;
    if ((g0 & 0xff00) === 0xff00) return true;
  }
  // Reject alternative numeric IP notations (e.g. integer IP 2852039166 or octal/hex 0xa9fea9fe)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  if (/^0[0-7]+\./.test(host)) return true;
  return false;
}

export interface WebhookUrlValidationResult {
  ok: boolean;
  normalizedUrl?: string;
  host?: string;
  isLoopback?: boolean;
  error?: string;
}

/**
 * 严格校验 Webhook 目标 URL：
 * - 仅允许合法 https:// 或本机回环 http://127.0.0.1 / http://localhost / http://[::1]；
 * - 拦截 file://、ftp://、javascript:、非回环 http://、内嵌账密、以及 169.254.169.254 等 SSRF/内网元数据地址。
 */
export function validateWebhookUrl(rawUrl: unknown): WebhookUrlValidationResult {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'Webhook URL 必须为字符串' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Webhook URL 不能为空' };
  }
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'Webhook URL 包含非法字符或超出长度上限' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL 格式无效' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL 不允许内嵌用户名或口令' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Webhook URL 缺少目标主机名' };
  }
  const loopback = isLoopbackWebhookHost(parsed.hostname);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      return { ok: false, error: '仅本机回环地址（127.0.0.1 / localhost）允许使用 http://，远端必须使用 https://' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, error: `不支持的 Webhook 协议：${parsed.protocol}` };
  }
  if (!loopback && isBlockedPrivateOrMetadataHost(parsed.hostname)) {
    return { ok: false, error: `拒绝访问内网或元数据风险地址：${parsed.hostname}` };
  }
  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'Webhook URL 端口无效' };
    }
  }
  return {
    ok: true,
    normalizedUrl: parsed.href,
    host: parsed.host,
    isLoopback: loopback,
  };
}

/** 提取合法 Webhook URL 的目标域名/主机（用于 UI 显式展示）。 */
export function extractWebhookHost(rawUrl: unknown): string {
  const checked = validateWebhookUrl(rawUrl);
  return checked.ok && checked.host ? checked.host : '';
}

/**
 * 脱敏 Webhook URL 中的路径 token、Telegram bot token 与查询参数 secret，供 UI 展示与日志使用。
 */
export function redactWebhookUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || isDpapiEnvelope(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const maskedSegments = segments.map((seg, idx) => {
      if (/^bot\d+:.+/i.test(seg)) return 'bot[REDACTED]';
      const isLast = idx === segments.length - 1;
      const looksSecret =
        seg.length >= 12 ||
        /[0-9a-f]{8}-[0-9a-f]{4}/i.test(seg) ||
        /^(?:hook|key|token|sec|webhook)/i.test(seg);
      if (isLast && (looksSecret || segments.length >= 2)) {
        return '[REDACTED]';
      }
      if (looksSecret && seg.length >= 20) {
        return '[REDACTED]';
      }
      return seg;
    });
    const safePath = maskedSegments.length > 0 ? `/${maskedSegments.join('/')}` : '';
    let safeQuery = '';
    if (parsed.search) {
      const keys: string[] = [];
      parsed.searchParams.forEach((_v, k) => {
        keys.push(`${encodeURIComponent(k)}=[REDACTED]`);
      });
      if (keys.length > 0) safeQuery = `?${keys.join('&')}`;
    }
    return `${parsed.protocol}//${parsed.host}${safePath}${safeQuery}`;
  } catch {
    return '';
  }
}

/** 落盘前通过 DPAPI 保护非空 Webhook URL（防止路径/查询中的 token/secret 明文落盘）。 */
export async function protectWebhookUrlForStorage(
  rawUrl: string,
  options?: {
    protector?: Pick<CredentialProtector, 'protect'>;
    platform?: NodeJS.Platform;
  },
): Promise<string> {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  if (isDpapiEnvelope(trimmed)) return trimmed;
  if (options?.protector) {
    return await options.protector.protect(trimmed);
  }
  if ((options?.platform ?? process.platform) === 'win32') {
    return await protectStringDpapi(trimmed);
  }
  return trimmed;
}

/** 读取已落盘的 Webhook URL（自动解密 DPAPI 信封，兼容历史明文）。 */
export async function unprotectWebhookUrlFromStorage(
  stored: string,
  options?: {
    protector?: Pick<CredentialProtector, 'unprotect'>;
  },
): Promise<string> {
  const trimmed = String(stored ?? '').trim();
  if (!trimmed) return '';
  if (!isDpapiEnvelope(trimmed)) return trimmed;
  if (options?.protector) {
    return (await options.protector.unprotect(trimmed)).trim();
  }
  return (await unprotectStringDpapi(trimmed)).trim();
}

/** 清洗并剥离字符串中的邮箱、绝对路径与控制字符。 */
export function scrubPrivacyText(raw: string): string {
  return String(raw ?? '')
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(WIN_ABS_PATH_RE, '[redacted-path]')
    .replace(POSIX_HOME_PATH_RE, '[redacted-path]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();
}

/**
 * 将可选项目名称严格匿名化为 `Project #N` 或仅含目录末段的安全短名（绝不含绝对路径或邮箱）。
 */
export function anonymizeProjectLabel(rawLabel: unknown, fallbackIndex = 1): string {
  const fallback = `Project #${Math.max(1, Math.floor(fallbackIndex))}`;
  if (typeof rawLabel !== 'string') return fallback;
  const trimmed = rawLabel.trim();
  if (!trimmed || /[\r\n{};=<>`"'()[\]]/.test(trimmed)) return fallback;
  if (EMAIL_RE.test(trimmed)) {
    EMAIL_RE.lastIndex = 0;
    return fallback;
  }
  EMAIL_RE.lastIndex = 0;
  // 若传入路径，仅提取目录末段
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  const leaf = normalized.includes('/') ? (normalized.split('/').pop() ?? '') : normalized;
  const cleaned = leaf
    .replace(EMAIL_RE, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fff._ -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  if (!cleaned || /^[A-Za-z]:?$/.test(cleaned) || cleaned === '.' || cleaned === '..' || cleaned.split(' ').length > 3) {
    return fallback;
  }
  return cleaned;
}

/** 仅构造严格白名单脱敏元信息，严禁纳入正文/代码/绝对路径/邮箱。 */
export function buildSanitizedWebhookMeta(input: {
  event: WebhookEventType;
  project?: unknown;
  projectIndex?: number;
  durationSec?: number;
  tokens?: number;
  timestampMs?: number;
}): SanitizedWebhookMeta {
  const event: WebhookEventType =
    input.event === 'task_completed' ||
    input.event === 'approval_blocked' ||
    input.event === 'task_error' ||
    input.event === 'test'
      ? input.event
      : 'task_completed';
  const durationSec =
    typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec >= 0
      ? Math.round(input.durationSec * 10) / 10
      : 0;
  const tokens =
    typeof input.tokens === 'number' && Number.isFinite(input.tokens) && input.tokens >= 0
      ? Math.round(input.tokens)
      : 0;
  const ts =
    typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
      ? new Date(input.timestampMs).toISOString()
      : new Date().toISOString();
  return {
    event,
    eventLabel: EVENT_LABELS_ZH[event],
    project: anonymizeProjectLabel(input.project, input.projectIndex ?? 1),
    durationSec,
    tokens,
    timestamp: ts,
  };
}

const NUMERIC_PLACEHOLDER_SENTINEL_RE = /^__AGBOX_NUM_(durationSec|tokens)__$/;

function normalizeNumericPlaceholdersForJson(raw: string): string {
  return raw.replace(
    /([:\[,]\s*)\{\{\s*(durationSec|tokens)\s*\}\}(\s*[,}\]])/g,
    '$1"__AGBOX_NUM_$2__"$3',
  );
}

/** 校验用户自定义 Webhook JSON 模板语法与体积边界。 */
export function validateWebhookTemplate(rawTemplate: unknown): { ok: true; template: string } | { ok: false; error: string } {
  if (rawTemplate === undefined || rawTemplate === null || rawTemplate === '') {
    return { ok: true, template: '' };
  }
  if (typeof rawTemplate !== 'string') {
    return { ok: false, error: 'Webhook 模板必须为字符串' };
  }
  const trimmed = rawTemplate.trim();
  if (!trimmed) return { ok: true, template: '' };
  if (trimmed.length > MAX_WEBHOOK_TEMPLATE_LENGTH) {
    return { ok: false, error: `Webhook 模板超过 ${MAX_WEBHOOK_TEMPLATE_LENGTH} 字符上限` };
  }
  try {
    const parsed = JSON.parse(normalizeNumericPlaceholdersForJson(trimmed));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Webhook 模板顶层必须为 JSON 对象' };
    }
    return { ok: true, template: trimmed };
  } catch {
    return { ok: false, error: 'Webhook 自定义模板不是合法的 JSON 格式' };
  }
}

function buildDefaultSummaryLine(meta: SanitizedWebhookMeta): string {
  const parts = [`[AntigravityBox] ${meta.eventLabel}`, meta.project];
  if (meta.durationSec > 0) parts.push(`${meta.durationSec}s`);
  if (meta.tokens > 0) parts.push(`${meta.tokens} tok`);
  return parts.join(' · ');
}

function substituteTemplateNode(node: unknown, meta: SanitizedWebhookMeta): unknown {
  if (typeof node === 'string') {
    const numMatch = NUMERIC_PLACEHOLDER_SENTINEL_RE.exec(node);
    if (numMatch) {
      const key = numMatch[1] as 'durationSec' | 'tokens';
      return meta[key];
    }
    const replaced = node.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_full, key: string) => {
      if (!ALLOWED_PLACEHOLDER_KEYS.has(key)) return '';
      const val = meta[key as keyof SanitizedWebhookMeta];
      return val === undefined || val === null ? '' : String(val);
    });
    return scrubPrivacyText(replaced);
  }
  if (Array.isArray(node)) {
    return node.map((item) => substituteTemplateNode(item, meta));
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = substituteTemplateNode(v, meta);
    }
    return out;
  }
  return node;
}

/**
 * 渲染最终出站 Webhook JSON 载荷：
 * - 优先使用用户合法自定义 JSON 模板（仅替换白名单占位符，剥离未知占位符与路径/邮箱）；
 * - 模板为空时按平台 preset 构造标准脱敏 JSON。
 */
export function renderWebhookPayload(
  meta: SanitizedWebhookMeta,
  options?: { preset?: WebhookPreset; template?: string },
): string {
  const cleanMeta = buildSanitizedWebhookMeta({
    event: meta.event,
    project: meta.project,
    durationSec: meta.durationSec,
    tokens: meta.tokens,
    timestampMs: Date.parse(meta.timestamp) || Date.now(),
  });
  const trimmedTemplate = (options?.template ?? '').trim();
  if (trimmedTemplate) {
    const checked = validateWebhookTemplate(trimmedTemplate);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    const ast = JSON.parse(normalizeNumericPlaceholdersForJson(checked.template));
    const rendered = substituteTemplateNode(ast, cleanMeta);
    return JSON.stringify(rendered);
  }

  const summary = buildDefaultSummaryLine(cleanMeta);
  const preset: WebhookPreset = options?.preset && ALLOWED_WEBHOOK_PRESETS.has(options.preset)
    ? options.preset
    : 'custom';

  switch (preset) {
    case 'feishu':
      return JSON.stringify({
        msg_type: 'text',
        content: { text: summary },
      });
    case 'wecom':
      return JSON.stringify({
        msgtype: 'text',
        text: { content: summary },
      });
    case 'dingtalk':
      return JSON.stringify({
        msgtype: 'text',
        text: { content: summary },
      });
    case 'telegram':
      return JSON.stringify({
        text: summary,
      });
    case 'bark':
      return JSON.stringify({
        title: `AntigravityBox · ${cleanMeta.eventLabel}`,
        body: summary,
        group: 'AntigravityBox',
      });
    case 'custom':
    default:
      return JSON.stringify({
        source: 'AntigravityBox',
        ...cleanMeta,
        summary,
      });
  }
}

/**
 * 投递脱敏 Webhook JSON（走 core/proxy.ts 代理、禁用 3xx 重定向防 SSRF、严格超时控制）。
 */
export async function sendSanitizedWebhook(params: {
  url: string;
  meta: SanitizedWebhookMeta;
  preset?: WebhookPreset;
  template?: string;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<WebhookDeliveryResult> {
  const startedAt = Date.now();
  const checked = validateWebhookUrl(params.url);
  if (!checked.ok || !checked.normalizedUrl) {
    return {
      ok: false,
      durationMs: Date.now() - startedAt,
      error: checked.error || 'Webhook URL 无效',
    };
  }

  let body: string;
  try {
    body = renderWebhookPayload(params.meta, {
      preset: params.preset,
      template: params.template,
    });
  } catch (err) {
    return {
      ok: false,
      host: checked.host,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : '模板渲染失败',
    };
  }

  const timeoutMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
      ? Math.max(500, Math.min(15_000, Math.floor(params.timeoutMs)))
      : DEFAULT_AGENT_NOTIFIER_CONFIG.webhookTimeoutMs;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Webhook 请求超时（${timeoutMs}ms）`)), timeoutMs);
  timer.unref?.();

  try {
    const outboundFetch = resolveOutboundFetch(params.fetchImpl ?? globalThis.fetch);
    const res = await outboundFetch(checked.normalizedUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'AntigravityBox-Notifier/1.0',
      },
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: res.status,
        host: checked.host,
        durationMs,
        error: `已拦截 Webhook 重定向响应（HTTP ${res.status}）`,
        payloadPreview: body,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        host: checked.host,
        durationMs,
        error: `Webhook 返回非成功状态码（HTTP ${res.status}）`,
        payloadPreview: body,
      };
    }
    return {
      ok: true,
      status: res.status,
      host: checked.host,
      durationMs,
      payloadPreview: body,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const isAbort =
      (err instanceof Error && (err.name === 'AbortError' || /超时|timeout|abort/i.test(err.message))) ||
      controller.signal.aborted;
    return {
      ok: false,
      host: checked.host,
      durationMs,
      error: isAbort ? `Webhook 请求超时（${timeoutMs}ms）` : 'Webhook 投递失败',
      payloadPreview: body,
    };
  } finally {
    clearTimeout(timer);
  }
}

let cachedGentleChimeWavBase64: string | null = null;

/**
 * 生成内置零外部文件依赖的轻柔提示音（16-bit PCM WAV，约 180ms 柔和双音铃声）。
 */
export function generateGentleChimeWavBase64(): string {
  if (cachedGentleChimeWavBase64) return cachedGentleChimeWavBase64;
  const sampleRate = 16_000;
  const durationSec = 0.18;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  // RIFF / WAVE header
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // ByteRate
  buf.writeUInt16LE(2, 32);  // BlockAlign
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  const half = Math.floor(numSamples * 0.45);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const freq = i < half ? 587.33 : 880.0; // D5 -> A5 gentle chime
    const attack = Math.min(1, i / (sampleRate * 0.012));
    const decay = Math.exp(-t * 14);
    const sample = Math.sin(2 * Math.PI * freq * t) * 0.22 * attack * decay;
    const pcm = Math.max(-32767, Math.min(32767, Math.round(sample * 32767)));
    buf.writeInt16LE(pcm, 44 + i * 2);
  }
  cachedGentleChimeWavBase64 = buf.toString('base64');
  return cachedGentleChimeWavBase64;
}

function deriveObservedStatus(obs: AgentSessionObservation): AgentSessionStatus {
  if (
    obs.status === 'idle' ||
    obs.status === 'running' ||
    obs.status === 'waiting_approval' ||
    obs.status === 'error'
  ) {
    return obs.status;
  }
  if (obs.waitingApproval === true) return 'waiting_approval';
  if (obs.hasError === true || obs.turnError === true) return 'error';
  if (
    obs.isStreaming === true ||
    obs.isSubagentRunning === true ||
    obs.activityPhase === 'generating' ||
    obs.activityPhase === 'executing'
  ) {
    return 'running';
  }
  return 'idle';
}

function formatDurationBrief(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m} 分 ${rem} 秒` : `${m} 分`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K tok`;
  return `${Math.round(tokens)} tok`;
}

export class AgentTaskNotifier {
  private config: AgentNotifierConfig;
  private readonly deps: AgentNotifierDeps;
  private readonly sessions = new Map<string, TrackedSession>();
  private readonly cooldowns = new Map<string, number>();
  private readonly logs: AgentNotifyLogEntry[] = [];
  private nextProjectSeq = 1;

  constructor(initialConfig: Partial<AgentNotifierConfig> = {}, deps: AgentNotifierDeps = {}) {
    this.config = this.mergeConfig(DEFAULT_AGENT_NOTIFIER_CONFIG, initialConfig);
    this.deps = deps;
  }

  private mergeConfig(base: AgentNotifierConfig, patch: Partial<AgentNotifierConfig>): AgentNotifierConfig {
    const preset: WebhookPreset =
      patch.webhookPreset && ALLOWED_WEBHOOK_PRESETS.has(patch.webhookPreset)
        ? patch.webhookPreset
        : base.webhookPreset;
    return {
      notificationsEnabled:
        typeof patch.notificationsEnabled === 'boolean' ? patch.notificationsEnabled : base.notificationsEnabled,
      agentNotifyEnabled:
        typeof patch.agentNotifyEnabled === 'boolean' ? patch.agentNotifyEnabled : base.agentNotifyEnabled,
      notifySilentWhenFocused:
        typeof patch.notifySilentWhenFocused === 'boolean'
          ? patch.notifySilentWhenFocused
          : base.notifySilentWhenFocused,
      agentNotifyLongTaskEnabled:
        typeof patch.agentNotifyLongTaskEnabled === 'boolean'
          ? patch.agentNotifyLongTaskEnabled
          : base.agentNotifyLongTaskEnabled,
      agentNotifyLongTaskMinSec:
        typeof patch.agentNotifyLongTaskMinSec === 'number' && Number.isFinite(patch.agentNotifyLongTaskMinSec)
          ? Math.max(5, Math.min(3600, Math.round(patch.agentNotifyLongTaskMinSec)))
          : base.agentNotifyLongTaskMinSec,
      agentNotifyApprovalEnabled:
        typeof patch.agentNotifyApprovalEnabled === 'boolean'
          ? patch.agentNotifyApprovalEnabled
          : base.agentNotifyApprovalEnabled,
      agentNotifyApprovalWaitSec:
        typeof patch.agentNotifyApprovalWaitSec === 'number' && Number.isFinite(patch.agentNotifyApprovalWaitSec)
          ? Math.max(3, Math.min(600, Math.round(patch.agentNotifyApprovalWaitSec)))
          : base.agentNotifyApprovalWaitSec,
      agentNotifyErrorEnabled:
        typeof patch.agentNotifyErrorEnabled === 'boolean'
          ? patch.agentNotifyErrorEnabled
          : base.agentNotifyErrorEnabled,
      agentNotifySoundEnabled:
        typeof patch.agentNotifySoundEnabled === 'boolean'
          ? patch.agentNotifySoundEnabled
          : base.agentNotifySoundEnabled,
      cooldownMs:
        typeof patch.cooldownMs === 'number' && Number.isFinite(patch.cooldownMs) && patch.cooldownMs >= 0
          ? Math.round(patch.cooldownMs)
          : base.cooldownMs,
      webhookEnabled:
        typeof patch.webhookEnabled === 'boolean' ? patch.webhookEnabled : base.webhookEnabled,
      webhookPreset: preset,
      webhookUrl: typeof patch.webhookUrl === 'string' ? patch.webhookUrl.trim() : base.webhookUrl,
      webhookTemplate:
        typeof patch.webhookTemplate === 'string' ? patch.webhookTemplate.trim() : base.webhookTemplate,
      webhookTimeoutMs:
        typeof patch.webhookTimeoutMs === 'number' && Number.isFinite(patch.webhookTimeoutMs)
          ? Math.max(500, Math.min(15_000, Math.round(patch.webhookTimeoutMs)))
          : base.webhookTimeoutMs,
    };
  }

  public getConfig(): AgentNotifierConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<AgentNotifierConfig>): AgentNotifierConfig {
    this.config = this.mergeConfig(this.config, patch);
    return this.getConfig();
  }

  public getRecentLogs(): AgentNotifyLogEntry[] {
    return this.logs.map((entry) => ({ ...entry }));
  }

  public getSessionSnapshot(sessionId: string): {
    status: AgentSessionStatus;
    startedAt: number | null;
    waitingSince: number | null;
    projectAlias: string;
  } | null {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    return {
      status: entry.status,
      startedAt: entry.startedAt,
      waitingSince: entry.waitingSince,
      projectAlias: entry.projectAlias,
    };
  }

  public removeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  public reset(): void {
    this.sessions.clear();
    this.cooldowns.clear();
    this.logs.length = 0;
    this.nextProjectSeq = 1;
  }

  private now(explicit?: number): number {
    if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private recordLog(entry: AgentNotifyLogEntry): void {
    this.logs.push(entry);
    while (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.shift();
    }
    try {
      this.deps.onLog?.(entry);
    } catch { /* 日志回调异常不影响主路径 */ }
  }

  private touchSession(sessionId: string, entry: TrackedSession): void {
    if (this.sessions.has(sessionId)) {
      this.sessions.delete(sessionId);
    } else if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) this.sessions.delete(oldestKey);
    }
    this.sessions.set(sessionId, entry);
  }

  private checkAndMarkCooldown(key: string, nowMs: number): boolean {
    const cooldownMs = this.config.cooldownMs;
    if (cooldownMs <= 0) return true;
    const prev = this.cooldowns.get(key);
    if (prev !== undefined && nowMs - prev < cooldownMs) {
      return false;
    }
    if (this.cooldowns.has(key)) {
      this.cooldowns.delete(key);
    } else if (this.cooldowns.size >= MAX_COOLDOWN_ENTRIES) {
      const oldestKey = this.cooldowns.keys().next().value;
      if (oldestKey !== undefined) this.cooldowns.delete(oldestKey);
    }
    this.cooldowns.set(key, nowMs);
    return true;
  }

  private buildAlertEvent(
    type: AgentAlertEventType,
    session: TrackedSession,
    durationSec: number,
    tokens: number,
    nowMs: number,
  ): AgentAlertEvent {
    const meta = buildSanitizedWebhookMeta({
      event: type,
      project: session.projectAlias,
      projectIndex: session.projectIndex,
      durationSec,
      tokens,
      timestampMs: nowMs,
    });
    const tokSuffix = tokens > 0 ? ` · ${formatCompactTokens(tokens)}` : '';
    let title: string;
    let body: string;
    if (type === 'task_completed') {
      title = 'Agent 长任务已完成';
      body = `${meta.project} 任务已完成（耗时 ${formatDurationBrief(meta.durationSec)}${tokSuffix}）`;
    } else if (type === 'approval_blocked') {
      title = 'Agent 等待审批确认';
      body = `${meta.project} 已等待审批 ${formatDurationBrief(meta.durationSec)}，请返回 Antigravity 处理`;
    } else {
      title = 'Agent 运行异常中断';
      body = `${meta.project} 检测到异常中断或错误状态，请查看当前会话`;
    }
    return {
      type,
      sessionId: session.sessionId,
      title,
      body,
      meta,
      at: nowMs,
    };
  }

  private async dispatchAlert(
    event: AgentAlertEvent,
    result: AgentObserveResult,
  ): Promise<void> {
    result.triggered.push(event.type);

    if (!this.config.notificationsEnabled || !this.config.agentNotifyEnabled) {
      this.recordLog({
        at: event.at,
        type: event.type,
        sessionId: event.sessionId,
        project: event.meta.project,
        action: 'disabled',
      });
      return;
    }

    const cooldownKey = `${event.sessionId}:${event.type}`;
    if (!this.checkAndMarkCooldown(cooldownKey, event.at)) {
      result.suppressedByCooldown.push(event.type);
      this.recordLog({
        at: event.at,
        type: event.type,
        sessionId: event.sessionId,
        project: event.meta.project,
        action: 'cooldown_suppressed',
      });
      return;
    }

    if (this.config.notifySilentWhenFocused && this.deps.checkFocused) {
      try {
        const focus = await this.deps.checkFocused();
        if (focus && focus.available !== false && focus.isAntigravityFocused === true) {
          result.silencedByFocus.push(event.type);
          this.recordLog({
            at: event.at,
            type: event.type,
            sessionId: event.sessionId,
            project: event.meta.project,
            action: 'silenced_focused',
            detail: 'Antigravity foreground focused',
          });
          return;
        }
      } catch {
        // 焦点探测异常时宽容降级为不静默
      }
    }

    try {
      await this.deps.sendDesktopNotification?.(event);
    } catch { /* 系统通知发送失败不中断后续逻辑 */ }

    if (this.config.agentNotifySoundEnabled && this.deps.playSound) {
      try {
        await this.deps.playSound(event);
      } catch { /* 提示音播放失败不中断 */ }
    }

    try {
      this.deps.onAlert?.(event);
    } catch { /* 主窗口/托盘通知回调异常不中断 */ }

    result.dispatched.push(event.type);
    this.recordLog({
      at: event.at,
      type: event.type,
      sessionId: event.sessionId,
      project: event.meta.project,
      action: 'dispatched',
    });

    if (this.config.webhookEnabled && this.config.webhookUrl) {
      const delivery = await sendSanitizedWebhook({
        url: this.config.webhookUrl,
        meta: event.meta,
        preset: this.config.webhookPreset,
        template: this.config.webhookTemplate,
        timeoutMs: this.config.webhookTimeoutMs,
        fetchImpl: this.deps.fetchImpl,
      });
      result.webhookResults.push(delivery);
      if (!delivery.ok) {
        this.recordLog({
          at: event.at,
          type: event.type,
          sessionId: event.sessionId,
          project: event.meta.project,
          action: 'webhook_failed',
          detail: delivery.error,
        });
      }
    }
  }

  /**
   * 观测一次会话状态更新并按状态机规则触发长任务完成 / 审批阻塞 / 运行异常中断提醒。
   */
  public async observe(obs: AgentSessionObservation): Promise<AgentObserveResult> {
    const sessionId = String(obs.sessionId || obs.conversationId || '').trim();
    const nowMs = this.now(obs.nowMs);
    const nextStatus = deriveObservedStatus(obs);
    const result: AgentObserveResult = {
      status: nextStatus,
      triggered: [],
      dispatched: [],
      silencedByFocus: [],
      suppressedByCooldown: [],
      webhookResults: [],
    };
    if (!sessionId) return result;

    const observedTokens =
      typeof obs.tokensTotal === 'number' && Number.isFinite(obs.tokensTotal) && obs.tokensTotal >= 0
        ? Math.round(obs.tokensTotal)
        : undefined;

    const existing = this.sessions.get(sessionId);
    if (!existing) {
      const projectIndex = this.nextProjectSeq++;
      const entry: TrackedSession = {
        sessionId,
        projectIndex,
        projectAlias: anonymizeProjectLabel(obs.projectLabel, projectIndex),
        status: nextStatus,
        startedAt: nextStatus === 'running' ? nowMs : null,
        waitingSince: nextStatus === 'waiting_approval' ? nowMs : null,
        approvalAlertedForWaitSince: null,
        turnStartTokens: nextStatus === 'running' && observedTokens !== undefined ? observedTokens : null,
        lastTokensTotal: observedTokens ?? 0,
        lastSeenAt: nowMs,
      };
      this.touchSession(sessionId, entry);
      return result;
    }

    const prevStatus = existing.status;
    if (obs.projectLabel) {
      existing.projectAlias = anonymizeProjectLabel(obs.projectLabel, existing.projectIndex);
    }
    if (observedTokens !== undefined) {
      existing.lastTokensTotal = observedTokens;
    }
    existing.lastSeenAt = nowMs;

    const eventsToFire: AgentAlertEvent[] = [];

    if (prevStatus !== nextStatus) {
      if (nextStatus === 'running') {
        if (existing.startedAt === null) {
          existing.startedAt = nowMs;
          existing.turnStartTokens = observedTokens ?? existing.lastTokensTotal;
        }
        existing.waitingSince = null;
        existing.approvalAlertedForWaitSince = null;
      } else if (nextStatus === 'waiting_approval') {
        existing.waitingSince = nowMs;
        existing.approvalAlertedForWaitSince = null;
      } else if (nextStatus === 'idle') {
        if (prevStatus === 'running' && this.config.agentNotifyLongTaskEnabled) {
          const wallSec = existing.startedAt !== null ? Math.max(0, (nowMs - existing.startedAt) / 1000) : 0;
          const durationSec =
            wallSec > 0
              ? wallSec
              : (typeof obs.turnDurationSec === 'number' && Number.isFinite(obs.turnDurationSec) && obs.turnDurationSec > 0
                  ? obs.turnDurationSec
                  : 0);
          if (durationSec >= this.config.agentNotifyLongTaskMinSec) {
            const turnTokens =
              existing.turnStartTokens !== null && existing.lastTokensTotal >= existing.turnStartTokens
                ? (existing.lastTokensTotal - existing.turnStartTokens) || existing.lastTokensTotal
                : existing.lastTokensTotal;
            eventsToFire.push(this.buildAlertEvent('task_completed', existing, durationSec, turnTokens, nowMs));
          }
        }
        existing.startedAt = null;
        existing.waitingSince = null;
        existing.approvalAlertedForWaitSince = null;
        existing.turnStartTokens = null;
      } else if (nextStatus === 'error') {
        if (this.config.agentNotifyErrorEnabled) {
          const durationSec = existing.startedAt !== null ? Math.max(0, (nowMs - existing.startedAt) / 1000) : 0;
          eventsToFire.push(this.buildAlertEvent('task_error', existing, durationSec, existing.lastTokensTotal, nowMs));
        }
        existing.startedAt = null;
        existing.waitingSince = null;
        existing.approvalAlertedForWaitSince = null;
        existing.turnStartTokens = null;
      }
      existing.status = nextStatus;
    } else if (nextStatus === 'waiting_approval') {
      if (existing.waitingSince === null) {
        existing.waitingSince = nowMs;
      }
      const waitedSec = Math.max(0, (nowMs - existing.waitingSince) / 1000);
      if (
        this.config.agentNotifyApprovalEnabled &&
        waitedSec >= this.config.agentNotifyApprovalWaitSec &&
        existing.approvalAlertedForWaitSince !== existing.waitingSince
      ) {
        existing.approvalAlertedForWaitSince = existing.waitingSince;
        eventsToFire.push(this.buildAlertEvent('approval_blocked', existing, waitedSec, existing.lastTokensTotal, nowMs));
      }
    }

    this.touchSession(sessionId, existing);

    for (const ev of eventsToFire) {
      await this.dispatchAlert(ev, result);
    }
    return result;
  }

  /**
   * 周期巡检等待审批状态的会话（页面无新 DOM 变更时也能在超过等待门槛后准时提醒）。
   */
  public async tick(nowMs?: number): Promise<AgentObserveResult> {
    const ts = this.now(nowMs);
    const agg: AgentObserveResult = {
      status: 'idle',
      triggered: [],
      dispatched: [],
      silencedByFocus: [],
      suppressedByCooldown: [],
      webhookResults: [],
    };
    if (!this.config.agentNotifyApprovalEnabled) return agg;
    for (const session of this.sessions.values()) {
      if (session.status !== 'waiting_approval' || session.waitingSince === null) continue;
      const waitedSec = Math.max(0, (ts - session.waitingSince) / 1000);
      if (
        waitedSec >= this.config.agentNotifyApprovalWaitSec &&
        session.approvalAlertedForWaitSince !== session.waitingSince
      ) {
        session.approvalAlertedForWaitSince = session.waitingSince;
        const ev = this.buildAlertEvent('approval_blocked', session, waitedSec, session.lastTokensTotal, ts);
        await this.dispatchAlert(ev, agg);
      }
    }
    return agg;
  }

  /** 发送一次仅含脱敏样例元信息的 Webhook 测试推送（独立于 webhookEnabled 开关，仅响应用户显式点击）。 */
  public async sendTestWebhook(override?: {
    url?: string;
    preset?: WebhookPreset;
    template?: string;
    timeoutMs?: number;
  }): Promise<WebhookDeliveryResult> {
    const targetUrl = (override?.url ?? this.config.webhookUrl ?? '').trim();
    const preset = override?.preset ?? this.config.webhookPreset;
    const template = override?.template !== undefined ? override.template : this.config.webhookTemplate;
    const meta = buildSanitizedWebhookMeta({
      event: 'test',
      project: 'Project #1',
      durationSec: 42,
      tokens: 12800,
      timestampMs: this.now(),
    });
    return sendSanitizedWebhook({
      url: targetUrl,
      meta,
      preset,
      template,
      timeoutMs: override?.timeoutMs ?? this.config.webhookTimeoutMs,
      fetchImpl: this.deps.fetchImpl,
    });
  }
}
