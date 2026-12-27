import { compactRate } from '../metric-format.js';
import { CORTEX_STEP_STATUS } from './cortex-status.js';

/**
 * HUD 实时请求失败分类器与 TTFT 慢等待分级器（纯只读、严格零敏感载荷回显）。
 *
 * 失败分类枚举：
 * - `rate_limit_429`     : HTTP 429 / 频率限流
 * - `quota_exhausted`    : 配额/额度已耗尽
 * - `timeout`            : 请求或首字等待超时
 * - `network_disconnect` : 网络断连 / 代理不可达 / 流式中断
 * - `auth_verify`        : 身份验证 / 401 / 403 / 账号复核
 * - `server_error`       : 服务端 5xx / 上游过载
 * - `unknown`            : 其它未归类异常
 */

export type HudFailureCategory =
  | 'rate_limit_429'
  | 'quota_exhausted'
  | 'timeout'
  | 'network_disconnect'
  | 'auth_verify'
  | 'server_error'
  | 'unknown';

export type HudFailureSeverity = 'none' | 'warn' | 'error';

export type HudTtftGrade = 'idle' | 'normal' | 'slow' | 'stalled';

export const DEFAULT_TTFT_SLOW_SECONDS = 5;
export const DEFAULT_TTFT_STALLED_SECONDS = 15;

export interface FailureClassifierInput {
  hasError?: boolean;
  stepStatus?: number | null;
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface HudFailureClassification {
  hasFailure: boolean;
  category: HudFailureCategory | 'none';
  severity: HudFailureSeverity;
  retryable: boolean;
  /** 仅保留合法整数 HTTP 状态码，绝不回传原始错误正文、URL、Token 或凭据 */
  httpStatus: number | null;
  badgeZh: string;
  badgeEn: string;
  labelZh: string;
  labelEn: string;
  hintZh: string;
  hintEn: string;
}

export interface TtftThresholds {
  slowSeconds?: number;
  stalledSeconds?: number;
}

export interface HudTtftState {
  grade: HudTtftGrade;
  /** 首字延迟或当前在途首字等待秒数，无数据时为 null */
  seconds: number | null;
  /** 是否处于当前轮次流式等待首字阶段 */
  isWaitingFirstToken: boolean;
  slowThresholdSeconds: number;
  stalledThresholdSeconds: number;
  badgeZh: string;
  badgeEn: string;
  formattedZh: string;
  formattedEn: string;
}

export interface TtftExtractionStepLike {
  step_type?: number;
  stepType?: number;
  status?: number;
  t_start?: number | null;
  startTimeSeconds?: number | null;
  createdAtSeconds?: number | null;
  t_first_token?: number | null;
  firstTokenSeconds?: number | null;
  t_end?: number | null;
  endTimeSeconds?: number | null;
  finishedGeneratingSeconds?: number | null;
  completedAtSeconds?: number | null;
  generation?: {
    timeToFirstTokenSeconds?: number;
  };
}

interface FailureCategoryMeta {
  severity: 'warn' | 'error';
  retryable: boolean;
  badgeZh: string;
  badgeEn: string;
  labelZh: string;
  labelEn: string;
  hintZh: string;
  hintEn: string;
}

const FAILURE_CATEGORY_META: Record<HudFailureCategory, FailureCategoryMeta> = {
  rate_limit_429: {
    severity: 'warn',
    retryable: true,
    badgeZh: '限流 429',
    badgeEn: '429 Limit',
    labelZh: '触发频率限流 (429)',
    labelEn: 'Rate limited (429)',
    hintZh: '请求过于频繁，请稍等片刻后重试',
    hintEn: 'Too many requests — wait briefly before retrying',
  },
  quota_exhausted: {
    severity: 'error',
    retryable: false,
    badgeZh: '额度耗尽',
    badgeEn: 'Quota Out',
    labelZh: '模型配额已耗尽',
    labelEn: 'Quota exhausted',
    hintZh: '当前周期配额已用尽，可等待重置或切换模型/账号',
    hintEn: 'Current quota window exhausted — wait for reset or switch model/account',
  },
  timeout: {
    severity: 'warn',
    retryable: true,
    badgeZh: '请求超时',
    badgeEn: 'Timeout',
    labelZh: '请求或响应超时',
    labelEn: 'Request timed out',
    hintZh: '上游响应超时，可检查网络或精简上下文后重试',
    hintEn: 'Upstream timed out — check network or trim context before retrying',
  },
  network_disconnect: {
    severity: 'error',
    retryable: true,
    badgeZh: '连接中断',
    badgeEn: 'Disconnected',
    labelZh: '网络连接或流式中断',
    labelEn: 'Network / stream disconnected',
    hintZh: '连接中断或代理异常，请检查网络与代理设置后重试',
    hintEn: 'Connection lost or proxy unreachable — verify network/proxy and retry',
  },
  auth_verify: {
    severity: 'error',
    retryable: false,
    badgeZh: '验证异常',
    badgeEn: 'Auth Check',
    labelZh: '身份认证或安全验证受阻',
    labelEn: 'Authentication / verification required',
    hintZh: '请检查 Antigravity 登录状态或完成官方账号验证',
    hintEn: 'Check Antigravity sign-in state or complete account verification',
  },
  server_error: {
    severity: 'warn',
    retryable: true,
    badgeZh: '服务异常',
    badgeEn: 'Server 5xx',
    labelZh: '上游服务端异常',
    labelEn: 'Upstream server error',
    hintZh: '服务端暂时不可用或过载，稍后重试即可',
    hintEn: 'Upstream service temporarily unavailable or overloaded — retry shortly',
  },
  unknown: {
    severity: 'error',
    retryable: true,
    badgeZh: '请求异常',
    badgeEn: 'Error',
    labelZh: '请求执行失败',
    labelEn: 'Request failed',
    hintZh: '本轮请求异常终止，可重试或查看客户端状态提示',
    hintEn: 'Request terminated unexpectedly — retry or check client status',
  },
};

const QUOTA_EXHAUSTED_RE =
  /(?:insufficient[_\s-]*quota|quota[_\s-]*(?:exceeded|exhausted|depleted|reached|limit)|usage[_\s-]*limit[_\s-]*(?:reached|exceeded)|billing[_\s-]*(?:hard[_\s-]*)?limit|credit[_\s-]*balance|out\s+of\s+quota|weekly[_\s-]*quota|配额(?:已)?(?:耗尽|用尽|不足|超限)|额度(?:已)?(?:耗尽|用尽|不足|超限))/i;

const RATE_LIMIT_RE =
  /(?:\b429\b|too[\s_-]*many[\s_-]*requests|rate[\s_-]*limit|throttl(?:ed|ing)|retry[\s_-]*after|requests[\s_-]*per[\s_-]*minute|tokens[\s_-]*per[\s_-]*minute|\brpm\b|\btpm\b|resource[_\s-]*exhausted|限流|频率限制|请求过于频繁)/i;

const AUTH_VERIFY_RE =
  /(?:\b401\b|\b403\b|unauthoriz(?:ed|ation)|unauthenticated|forbidden|invalid[_\s-]*(?:api[_\s-]*key|token|grant|credentials?)|auth[_\s-]*(?:expired|failed|error|required)|token[_\s-]*expired|re[\s-]*auth(?:enticate)?|sign[\s-]*in\s+again|verify\s+(?:your\s+)?account|verification\s+required|captcha|phone\s+verif|qr\s*code|扫码验证|身份验证|认证失败|登录已过期|权限不足|需要验证)/i;

const TIMEOUT_RE =
  /(?:\b408\b|\b504\b|etimedout|und_err_(?:headers|body|connect)_timeout|deadline[_\s-]*exceeded|timed?\s*out|request[\s_-]*timeout|gateway[\s_-]*timeout|stream[\s_-]*timeout|超时|响应超时|等待超时)/i;

const NETWORK_DISCONNECT_RE =
  /(?:econnreset|econnrefused|enotfound|ehostunreach|enetunreach|epipe|eai_again|err_network|err_internet_disconnected|err_proxy_connection_failed|err_connection_(?:closed|reset|refused|aborted)|socket\s+hang\s+up|network\s+error|connection\s+(?:lost|closed|reset|refused|dropped|aborted)|stream\s+(?:interrupted|aborted|closed)|fetch\s+failed|disconnected|offline|proxy\s+(?:error|failed|unreachable)|网络(?:错误|异常|断开)|连接(?:中断|断开|失败|重置)|响应中断|断连|代理(?:连接)?失败)/i;

const SERVER_ERROR_RE =
  /(?:\b50[023]\b|\b52[0-9]\b|internal[\s_-]*server[\s_-]*error|internal[\s_-]*error|bad[\s_-]*gateway|service[\s_-]*unavailable|overloaded|upstream[\s_-]*error|\b5xx\b|unavailable|服务(?:暂)?不可用|服务器(?:内部)?错误|内部错误|上游过载)/i;

function normalizeHttpStatus(raw: number | null | undefined, text: string): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599) {
    return raw;
  }
  const m = text.match(/(?:\bhttp(?:\/[\d.]+)?\s+|\bstatus(?:\s*code)?\s*[:=]?\s*)([45]\d{2})\b/i);
  if (m && m[1]) {
    const code = Number(m[1]);
    if (Number.isInteger(code) && code >= 400 && code <= 599) return code;
  }
  return null;
}

/**
 * 将请求状态/错误码/错误信息分类为标准 HUD 失败类别。
 * 严格遵循零敏感信息原则：绝不将原始 errorMessage/errorCode 原样透传至输出对象。
 */
export function classifyHudFailure(
  input: FailureClassifierInput | null | undefined,
): HudFailureClassification {
  if (!input) {
    return {
      hasFailure: false,
      category: 'none',
      severity: 'none',
      retryable: false,
      httpStatus: null,
      badgeZh: '',
      badgeEn: '',
      labelZh: '',
      labelEn: '',
      hintZh: '',
      hintEn: '',
    };
  }

  const rawCode = typeof input.errorCode === 'string' ? input.errorCode.trim() : '';
  const rawMsg = typeof input.errorMessage === 'string' ? input.errorMessage.trim() : '';
  // 限制扫描长度，防止超长异常堆栈造成正则回溯
  const combined = `${rawCode.slice(0, 256)} ${rawMsg.slice(0, 1024)}`.trim();
  const httpStatus = normalizeHttpStatus(input.httpStatus, combined);
  const stepStatus = typeof input.stepStatus === 'number' ? input.stepStatus : null;
  const isErrorStep =
    stepStatus === CORTEX_STEP_STATUS.ERROR || stepStatus === CORTEX_STEP_STATUS.INTERRUPTED;
  const hasHttpError = httpStatus !== null && httpStatus >= 400;
  const hasSignal = Boolean(input.hasError || isErrorStep || hasHttpError || combined.length > 0);

  if (!hasSignal) {
    return {
      hasFailure: false,
      category: 'none',
      severity: 'none',
      retryable: false,
      httpStatus: null,
      badgeZh: '',
      badgeEn: '',
      labelZh: '',
      labelEn: '',
      hintZh: '',
      hintEn: '',
    };
  }

  let category: HudFailureCategory = 'unknown';

  // 优先级：显式配额耗尽 > 429 限流 > 鉴权/验证 > 超时 > 断连 > 服务端 5xx > INTERRUPTED 步骤 > unknown
  if (QUOTA_EXHAUSTED_RE.test(combined)) {
    category = 'quota_exhausted';
  } else if (httpStatus === 429 || RATE_LIMIT_RE.test(combined)) {
    category = 'rate_limit_429';
  } else if (httpStatus === 401 || httpStatus === 403 || AUTH_VERIFY_RE.test(combined)) {
    category = 'auth_verify';
  } else if (httpStatus === 408 || httpStatus === 504 || TIMEOUT_RE.test(combined)) {
    category = 'timeout';
  } else if (NETWORK_DISCONNECT_RE.test(combined)) {
    category = 'network_disconnect';
  } else if (
    (httpStatus !== null && httpStatus >= 500 && httpStatus <= 599) ||
    SERVER_ERROR_RE.test(combined)
  ) {
    category = 'server_error';
  } else if (stepStatus === CORTEX_STEP_STATUS.INTERRUPTED) {
    category = 'network_disconnect';
  } else {
    category = 'unknown';
  }

  const meta = FAILURE_CATEGORY_META[category];
  return {
    hasFailure: true,
    category,
    severity: meta.severity,
    retryable: meta.retryable,
    httpStatus,
    badgeZh: meta.badgeZh,
    badgeEn: meta.badgeEn,
    labelZh: meta.labelZh,
    labelEn: meta.labelEn,
    hintZh: meta.hintZh,
    hintEn: meta.hintEn,
  };
}

export function normalizeTtftThresholds(thresholds?: TtftThresholds): {
  slowSeconds: number;
  stalledSeconds: number;
} {
  const rawSlow = Number(thresholds?.slowSeconds);
  const slowSeconds =
    Number.isFinite(rawSlow) && rawSlow > 0 ? rawSlow : DEFAULT_TTFT_SLOW_SECONDS;
  const rawStalled = Number(thresholds?.stalledSeconds);
  const stalledCandidate =
    Number.isFinite(rawStalled) && rawStalled > 0 ? rawStalled : DEFAULT_TTFT_STALLED_SECONDS;
  const stalledSeconds = Math.max(slowSeconds, stalledCandidate);
  return { slowSeconds, stalledSeconds };
}

/**
 * 纯函数对 TTFT 秒数执行慢等待分级（idle / normal / slow / stalled）。
 */
export function classifyTtftWait(
  ttftSeconds: number | null | undefined,
  options?: TtftThresholds & { isWaitingFirstToken?: boolean },
): HudTtftState {
  const { slowSeconds, stalledSeconds } = normalizeTtftThresholds(options);
  const isWaitingFirstToken = Boolean(options?.isWaitingFirstToken);

  if (typeof ttftSeconds !== 'number' || !Number.isFinite(ttftSeconds) || ttftSeconds < 0) {
    return {
      grade: 'idle',
      seconds: null,
      isWaitingFirstToken,
      slowThresholdSeconds: slowSeconds,
      stalledThresholdSeconds: stalledSeconds,
      badgeZh: '',
      badgeEn: '',
      formattedZh: '—',
      formattedEn: '—',
    };
  }

  const rounded = Math.round(ttftSeconds * 100) / 100;
  const rateText = compactRate(rounded);
  let grade: HudTtftGrade = 'normal';
  if (rounded >= stalledSeconds) {
    grade = 'stalled';
  } else if (rounded >= slowSeconds) {
    grade = 'slow';
  }

  const badgeZh =
    grade === 'stalled'
      ? `首字卡顿 ${rateText}s`
      : grade === 'slow'
        ? `首字慢 ${rateText}s`
        : '';
  const badgeEn =
    grade === 'stalled'
      ? `Stall ${rateText}s`
      : grade === 'slow'
        ? `Slow ${rateText}s`
        : '';

  return {
    grade,
    seconds: rounded,
    isWaitingFirstToken,
    slowThresholdSeconds: slowSeconds,
    stalledThresholdSeconds: stalledSeconds,
    badgeZh,
    badgeEn,
    formattedZh: `${rateText} 秒`,
    formattedEn: `${rateText}s`,
  };
}

/**
 * 从会话步骤列表中提取当前最相关的 TTFT（优先活跃模型步的首字等待耗时，其次最近完结模型步 TTFT）。
 */
export function extractLatestTtftFromSteps(
  steps: ReadonlyArray<TtftExtractionStepLike>,
  options?: TtftThresholds & {
    isStreaming?: boolean;
    nowSeconds?: number;
  },
): HudTtftState {
  const isStreaming = Boolean(options?.isStreaming);
  const nowSec =
    typeof options?.nowSeconds === 'number' && Number.isFinite(options.nowSeconds)
      ? options.nowSeconds
      : Date.now() / 1000;

  // 1. 若当前处于流式生成且末个模型步尚未输出首字，优先计算在途首字等待时长
  if (isStreaming) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i];
      if (!step) continue;
      const stepType = step.step_type ?? step.stepType ?? 0;
      if (stepType !== 15) continue;
      const status = step.status ?? CORTEX_STEP_STATUS.DONE;
      const start = step.t_start ?? step.startTimeSeconds ?? step.createdAtSeconds ?? null;
      const first = step.t_first_token ?? step.firstTokenSeconds ?? null;
      const end =
        step.finishedGeneratingSeconds ?? step.t_end ?? step.endTimeSeconds ?? step.completedAtSeconds ?? null;
      const rawGenTtft = step.generation?.timeToFirstTokenSeconds;
      if (
        (status === CORTEX_STEP_STATUS.RUNNING ||
          status === CORTEX_STEP_STATUS.GENERATING ||
          status === CORTEX_STEP_STATUS.PENDING ||
          status === CORTEX_STEP_STATUS.QUEUED) &&
        end == null &&
        first == null &&
        !(typeof rawGenTtft === 'number' && Number.isFinite(rawGenTtft) && rawGenTtft >= 0) &&
        typeof start === 'number' &&
        Number.isFinite(start) &&
        start > 0 &&
        nowSec >= start
      ) {
        return classifyTtftWait(nowSec - start, { ...options, isWaitingFirstToken: true });
      }
      break;
    }
  }

  // 2. 回退至最近一个含有效 TTFT 的模型步
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step) continue;
    const stepType = step.step_type ?? step.stepType ?? 0;
    if (stepType !== 15) continue;
    const rawGenTtft = step.generation?.timeToFirstTokenSeconds;
    if (typeof rawGenTtft === 'number' && Number.isFinite(rawGenTtft) && rawGenTtft >= 0) {
      return classifyTtftWait(rawGenTtft, { ...options, isWaitingFirstToken: false });
    }
    const start = step.t_start ?? step.startTimeSeconds ?? step.createdAtSeconds ?? null;
    const first = step.t_first_token ?? step.firstTokenSeconds ?? null;
    const end =
      step.finishedGeneratingSeconds ?? step.t_end ?? step.endTimeSeconds ?? step.completedAtSeconds ?? null;
    if (
      typeof start === 'number' &&
      Number.isFinite(start) &&
      typeof first === 'number' &&
      Number.isFinite(first) &&
      first >= start &&
      (end == null || (Number.isFinite(end) && first <= end))
    ) {
      return classifyTtftWait(first - start, { ...options, isWaitingFirstToken: false });
    }
  }

  return classifyTtftWait(null, { ...options, isWaitingFirstToken: false });
}
