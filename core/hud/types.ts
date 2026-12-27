import type { ApiPricingEntry } from '../pricing.js';
import type {
  CacheTtlOptions,
  HudCacheTtlPhase,
  HudCacheTtlState,
} from './cache-ttl-tracker.js';
import type {
  FailureClassifierInput,
  HudFailureCategory,
  HudFailureClassification,
  HudFailureSeverity,
  HudTtftGrade,
  HudTtftState,
  TtftThresholds,
} from './failure-classifier.js';

export type {
  CacheTtlOptions,
  HudCacheTtlPhase,
  HudCacheTtlState,
  FailureClassifierInput,
  HudFailureCategory,
  HudFailureClassification,
  HudFailureSeverity,
  HudTtftGrade,
  HudTtftState,
  TtftThresholds,
};

/**
 * 会话状态 HUD 与向上展开详情卡片 (Popover Panels) 核心类型与接口契约
 * 指标来源、统计范围与缺失值遵循 CONVERSATION_STATUS_HUD_ARCHITECTURE.md。
 */

export type HudPaneKind = 'main' | 'subagent' | 'btw';
export type HudActivityPhase = 'idle' | 'generating' | 'executing';
export type HudDataAvailability =
  | 'loading'
  | 'ready'
  | 'partial'
  | 'cached'
  | 'unavailable'
  | 'remote_unbridged'
  | 'remote_stale';
export type HudCapacitySource = 'explicit' | 'reference' | 'unknown';
export type HudContextStageRole = 'planner' | 'executor' | 'model';

export interface HudModelContextStage {
  slotKey: string;
  role: HudContextStageRole;
  section?: 'primary' | 'history';
  modelId: string;
  modelDisplayName: string;
  shortLabel: string;
  compactLabel: string;
  hasUsageData: boolean;
  isActive: boolean;
  compactionCount?: number;
  usedTokens: number;
  usedTokensCompact: string;
  usedTokensFormatted: string;
  peakContextTokens: number;
  peakContextCompact: string;
  peakContextFormatted: string;
  capacityTokens: number;
  capacityTokensCompact: string;
  isFallbackCapacity: boolean;
  capacitySource: HudCapacitySource;
  usedRatio: number;
  usedRatioFormatted: string;
}

export interface HudSessionDiagnostics {
  /** 是否检测到活跃的异常缓存击穿（同模型在 TTL 内连续 >=2 轮 uncachedInput > 50K 且命中率 < 30%） */
  cacheBustActive: boolean;
  /** 异常缓存击穿轮次数 */
  cacheBustCount: number;
  /** 当前连续缓存未命中轮次数（同模型 TTL 内） */
  consecutiveCacheMissCount: number;
  /** 估算因缓存击穿额外损失的金额 (USD) */
  cacheBustLossUsd: number;
  /** 估算损失格式化展示 */
  cacheBustLossFormatted?: string;
  /** 正常缓存过期次数（TTL 超时或切换模型，不触发告警） */
  normalExpiryCount: number;
  /** 上下文压缩总次数（融合 step_type=23 实测与上下文断崖式回落观测） */
  compactionCount: number;
  /** 最近一次压缩时间戳（秒） */
  lastCompactionAt?: number | null;
  /** 告警级别：none | warn | danger */
  alertLevel: 'none' | 'warn' | 'danger';
  /** 精简建议代码，供前端多语言渲染 */
  adviceCode: 'none' | 'cache_bust_new_chat' | 'high_context_new_chat' | 'compacted_trim_context';
  /** 中文精简建议文案 */
  adviceZh?: string;
  /** 英文精简建议文案 */
  adviceEn?: string;
}

/** 精确本地重置时刻结构化描述（严格遵循本机时区，区分当日/明日/跨多日） */
export interface HudQuotaResetDisplay {
  resetAtIso: string;
  resetAtMs: number;
  remainingSeconds: number;
  isOverdue: boolean;
  /** 本地自然日偏移：0=今日，1=明日，>=2=多日后 */
  dayOffset: number;
  isCrossDay: boolean;
  /** 本机 24 小时制时刻（HH:mm） */
  localClock: string;
  /** 本地日期时间中文短标（如 "今日 14:40"、"明日 09:15"、"12/31 14:00"） */
  localLabelZh: string;
  /** 本地日期时间英文短标（如 "Today 14:40"、"Tmrw 09:15"、"12/31 14:00"） */
  localLabelEn: string;
  /** 紧凑剩余时长（如 "3h 42m"、"4d 6h"、"<1m"、"0m"） */
  countdownCompact: string;
  /** 组合中文展示（如 "3h 42m (14:40)"、"10h 15m (明日 09:15)"、"已重置"） */
  formattedZh: string;
  /** 组合英文展示（如 "3h 42m (14:40)"、"10h 15m (Tmrw 09:15)"、"Reset"） */
  formattedEn: string;
}

export type HudWeeklyPaceStatus = 'ahead' | 'on_pace' | 'behind';

/** 7 天匀速配额基准刻度（expectedPct vs actualPct 均为已消耗百分比 0~100，同步附带剩余视角百分比） */
export interface HudWeeklyPaceBenchmark {
  /** 当前 7 天周期按匀速应消耗百分比（0~100） */
  expectedPct: number;
  /** 当前实际已消耗百分比（0~100） */
  actualPct: number;
  /** 消耗偏差（actualPct - expectedPct，正值=超前消耗，负值=配额充裕） */
  deltaPct: number;
  /** 剩余视角下匀速预期剩余百分比（100 - expectedPct） */
  expectedRemainingPct: number;
  /** 剩余视角下实际剩余百分比（100 - actualPct） */
  actualRemainingPct: number;
  /** 已消耗进度条上的匀速参考刻度位置（0~100%） */
  tickPositionPct: number;
  /** 剩余进度条上的匀速参考刻度位置（0~100%） */
  remainingTickPositionPct: number;
  paceStatus: HudWeeklyPaceStatus;
  elapsedDays: number;
  totalDays: number;
  formattedDelta: string;
  labelZh: string;
  labelEn: string;
}

export interface HudQuotaWindowInput {
  /** 剩余配额百分比（0~100） */
  remainingPct?: number | null;
  /** 已消耗配额百分比（0~100，若同时传入优先取 usedPct） */
  usedPct?: number | null;
  /** 下次重置时间戳（ISO 字符串 / Unix 毫秒 / Unix 秒） */
  resetAt?: string | number | Date | null;
  /** 可选周期起始时间戳（用于显式锚定周期，缺省由 resetAt - windowSeconds 反推） */
  windowStartAt?: string | number | Date | null;
  /** 窗口总时长（秒），周配额默认 7*86400 */
  windowSeconds?: number;
  /** 匀速容差百分比，默认 ±5% */
  tolerancePct?: number;
}

export interface HudQuotaTelemetryInput {
  fiveHour?: HudQuotaWindowInput | null;
  weekly?: HudQuotaWindowInput | null;
}

export interface HudRealtimeTelemetry {
  /** KV-Cache 5 分钟 TTL 活跃倒计时状态 */
  cacheTtl: HudCacheTtlState;
  /** TTFT 首字延迟与慢等待分级状态 */
  ttft: HudTtftState;
  /** 最近请求失败分类（严格不透传任何敏感载荷） */
  failure: HudFailureClassification;
  /** 可选配额窗口的精确本地重置时刻与 7 天匀速基准刻度 */
  quota?: {
    fiveHour?: {
      usedPct: number | null;
      remainingPct: number | null;
      reset: HudQuotaResetDisplay | null;
    };
    weekly?: {
      usedPct: number | null;
      remainingPct: number | null;
      reset: HudQuotaResetDisplay | null;
      pace: HudWeeklyPaceBenchmark | null;
    };
  };
}

/** DOM 探针单条选择器自检项（供 core/doctor.ts 与设置页诊断集成） */
export interface HudDomSelectorCheckItem {
  id: string;
  group: string;
  required: boolean;
  selector: string;
  matched: boolean;
  matchCount: number;
  matchedVia: 'primary' | 'fallback' | 'none' | 'error';
  fallbackSelector: string | null;
  errorCode: string | null;
}

/** DOM 探针选择器自检结构化状态报告（静默降级、零敏感文本） */
export interface HudDomProbeHealthReport {
  schema: 1;
  checkedAt: number;
  status: 'ok' | 'degraded' | 'broken';
  degraded: boolean;
  degradedReasons: string[];
  totalChecks: number;
  matchedCount: number;
  requiredTotal: number;
  requiredMatched: number;
  hitRate: number;
  requiredHitRate: number;
  checks: HudDomSelectorCheckItem[];
}

export interface ConversationHudMetrics {
  /** 目标会话 UUID (对应 ~/.gemini/antigravity/conversations/<id>.db) */
  conversationId: string;
  /** 物理分栏稳定槽位标识 (用于同会话多分栏定向隔离) */
  paneSlotId?: string;
  /** 会话代数版本号 (单调自增，用于防跨会话污染与异步迟到包篡改) */
  sessionRevision: number;
  /** 同代单调递增消息序号 (拒绝同会话同代乱序旧包) */
  metricsSequence?: number;
  /** 数据可信度与可用性状态 */
  availability?: HudDataAvailability;
  /** 指标来源环境（缺省或 'local' 为本机，'remote' 为 SSH 远程主机） */
  sourceKind?: 'local' | 'remote';
  /** 脱敏后的远程主机展示标签 */
  remoteHostLabel?: string;
  /** 底层数据库/WAL 真实观测毫秒时间戳 (读失败回退旧缓存时不刷新) */
  observedAt?: number | null;
  /** 最近一次成功读取底层数据库的毫秒时间戳 */
  lastSuccessAt?: number | null;
  /** 读取失败的关联子会话数据库数量 */
  failedChildCount?: number;
  /** 毫秒级快照生成时间戳 */
  updatedAt: number;
  /** 当前是否处于活跃流式生成中（含主智能体生成与子智能体后台运行） */
  isStreaming: boolean;
  /** 当前精确活动阶段（与当前分栏前台模型绑定）：idle=模型已停止/等待审批/仅后台任务或独立子智能体/空闲灰，generating=模型思考输出常亮蓝，executing=模型与工具互动蓝色呼吸 */
  activityPhase?: HudActivityPhase;
  /** 当前是否有子智能体正在运行 */
  isSubagentRunning?: boolean;
  /** 当前正在运行的子智能体数量 */
  runningSubagentCount?: number;

  /** 模块 1 & Popover 1: 会话与执行耗时统计 (100% 源自 steps 表纳秒时间戳与步骤类型) */
  session: {
    /** 用户输入轮次 (仅统计主会话 step_type === 14 USER_INPUT) */
    turns: number;
    /** 执行总步数 (steps 表总行数，含已关联子智能体步数) */
    steps: number;
    /** 模型生成步数 (step_type === 15 计数) */
    modelSteps?: number;
    samples?: { usage: number; timed: number; ttft: number };
    /** 工具执行步数 (工具调用 step 计数) */
    toolSteps?: number;
    /** 上下文自动压缩次数 (step_type === 23 CHECKPOINT 计数) */
    compactionCount?: number;
    /** 会话累计调度的子智能体数量 */
    subagentCount?: number;
    /** 当前活跃运行中的子智能体数量 */
    runningSubagentCount?: number;
    /** 子智能体累计执行步数 */
    subagentSteps?: number;
    /** 当前轮次是否涉及子智能体调度或运行 */
    hasSubagentInTurn?: boolean;
    /** 当前会话是否为独立子智能体轨迹 */
    isSubagentTrajectory?: boolean;
    /** 当前会话是否为 BTW (Side Question) 独立轨迹 */
    isBtwTrajectory?: boolean;
    /** 前台流式轮次是否处于等待下一步落库的衔接阶段（非工具审批暂停） */
    awaitingFirstTurnStep?: boolean;
    /** 当前轮次末步是否因用户停止或异常而终止 */
    turnAborted?: boolean;
    /** 当前轮次末步因停止/异常终止且底层尚未写入完成时间戳（供前端在多步轮次中保留中止时刻高水位） */
    turnAbortedMissingEnd?: boolean;
    /** 当前轮次末步处于 WAITING (9) 等待用户审批确认状态 */
    waitingApproval?: boolean;
    /** 当前轮次末步处于 ERROR (7) 或 INTERRUPTED (12) 异常中断状态 */
    turnError?: boolean;
    /** 模型累计总用时 (秒) */
    modelDurationSeconds: number;
    /** 模型用时中文格式化展示 (如 "22 分 28 秒") */
    modelDurationFormatted: string;
    /** 模型用时英文格式化展示 (如 "22m 28s") */
    modelDurationFormattedEn?: string;
    /** 工具调用累计总用时 (秒) */
    toolDurationSeconds: number;
    /** 工具调用用时中文格式化展示 (如 "6 分 0 秒") */
    toolDurationFormatted: string;
    /** 工具调用用时英文格式化展示 (如 "6m 0s") */
    toolDurationFormattedEn?: string;
    /** 宿主原始 TTFT（可见回复等待）平均值，未经思维链估算修正 */
    averageTtftSeconds: number;
    /** 首 Token 平均响应时间中文格式化 (如 "3.8 秒" 或 "—") */
    averageTtftFormatted: string;
    /** 首 Token 平均响应时间英文格式化 (如 "3.8s" 或 "—") */
    averageTtftFormattedEn?: string;
    /** 完整有效请求的总输出 / 总耗时，保留未舍入 tok/s；缺失状态见格式化字段 */
    outputTps: number;
    /** 输出速度格式化展示 (如 "82 tok/s" 或 "—") */
    outputTpsFormatted: string;
    /** 当前流式生成尚无完结样本时的测速等待标志，供渲染层按结构化布尔判断占位 */
    outputTpsPending?: boolean;
    /** 最近一个有效完结模型步骤的真实输出速度 (tok/s) */
    latestStepOutputTps?: number;
    /** 最近一个有效完结模型步骤的输出速度格式化展示 */
    latestStepOutputTpsFormatted?: string;
    /** 最近一个有效完结模型步骤的原始 TTFT (秒) */
    latestStepTtftSeconds?: number;
    /** 最近一步 TTFT 中文格式化展示 (如 "1.85 秒"、"15.5 秒" 或 "—") */
    latestStepTtftFormatted?: string;
    /** 最近一步 TTFT 英文格式化展示 (如 "1.85s"、"15.5s" 或 "—") */
    latestStepTtftFormattedEn?: string;
    /** 本轮完整有效请求的总输出 / 总耗时，保留未舍入 tok/s；缺失状态见格式化字段 */
    currentTurnOutputTps?: number;
    /** 本轮输出速度格式化展示 (如 "118.4 tok/s"、"计算中..." 或 "—") */
    currentTurnOutputTpsFormatted?: string;
    /** 本轮流式生成尚无完结样本时的测速等待标志 */
    currentTurnOutputTpsPending?: boolean;
    /** 本轮已完结并参与测速的模型步数量 */
    currentTurnTimedSamples?: number;
    /** 本轮总用时 (秒，含模型生成思考与工具调用) */
    currentTurnDurationSeconds?: number;
    /** 本轮总用时中文卡片格式化 (如 "18.4 秒" 或 "—") */
    currentTurnDurationFormatted?: string;
    /** 本轮总用时英文卡片格式化 (如 "18.4s" 或 "—") */
    currentTurnDurationFormattedEn?: string;
    /** 本轮用时常驻栏紧凑中文展示 (如 "本轮 18s") */
    currentTurnDurationCompactZh?: string;
    /** 本轮用时常驻栏紧凑英文展示 (如 "Turn 18s") */
    currentTurnDurationCompactEn?: string;
    /** 本轮模型思考与生成用时 (秒) */
    currentTurnModelDurationSeconds?: number;
    /** 本轮工具调用用时 (秒) */
    currentTurnToolDurationSeconds?: number;
    /** 进行中（未完结）模型步骤实时累计用时 (秒) */
    inFlightModelDurationSeconds?: number;
    /** 当前活跃（未完结）模型步骤数量 */
    activeModelStepCount?: number;
    /** 进行中（未完结）工具步骤实时累计用时 (秒) */
    inFlightToolDurationSeconds?: number;
    /** 当前活跃（未完结）工具步骤数量 */
    activeToolStepCount?: number;
  };

  /** 模块 2 & Popover 2: 累计 Token 账本 (100% 源自 steps.metadata field 9 ModelUsageStats) */
  tokens: {
    /** 总 Token 数 (uncachedInput + cachedRead + output + cacheWrite) */
    totalTokens: number;
    /** 紧凑读数 (如 "23.2M tok") */
    totalTokensCompact: string;
    /** 千分位全量读数 (如 "23,196,078 tok") */
    totalTokensFormatted: string;
    /** 缓存命中率 (0.0 ~ 1.0) */
    cacheHitRate: number;
    /** 缓存命中率百分比文本 (如 "97%") */
    cacheHitRateFormatted: string;
    /** 未缓存输入 Token 数 (subfield 2) */
    uncachedInputTokens: number;
    /** 未缓存输入千分位读数 (如 "708,929 tok") */
    uncachedInputFormatted: string;
    /** 缓存读取 Token 数 (subfield 5) */
    cachedReadTokens: number;
    /** 缓存读取千分位读数 (如 "22,416,293 tok") */
    cachedReadFormatted: string;
    /** 缓存写入 Token 数 (subfield 4, 若存在) */
    cacheWriteTokens?: number;
    /** 缓存写入千分位读数 */
    cacheWriteFormatted?: string;
    /** 输出 Token 数 (subfield 3) */
    outputTokens: number;
    /** 输出千分位读数 (如 "70,856 tok") */
    outputFormatted: string;
    /** 思维链/推理 Token 数 (subfield 9, 恒满足 reasoning + candidate === output) */
    reasoningTokens?: number;
    /** 思维链 Token 千分位读数 */
    reasoningFormatted?: string;
    /** 候选文本回复 Token 数 (subfield 10) */
    candidateTokens?: number;
    /** 候选文本 Token 千分位读数 */
    candidateFormatted?: string;
    /** 按模型与时序官方费率估算的会话参考总费用 (USD；无已匹配定价步时不设置) */
    estimatedCostUsd?: number;
    /** 估算参考总费用格式化展示 (如 "~$0.86" 或 "—") */
    estimatedCostFormatted?: string;
    /** 缓存读取相比未缓存输入单价所节省的估算金额 (USD) */
    cacheSavedUsd?: number;
    /** 缓存节省金额格式化展示 (如 "~$6.42" 或 "—") */
    cacheSavedFormatted?: string;
    /** 已匹配到有效定价并计入费用的模型步数量 */
    pricedStepCount?: number;
    /** 是否存在未匹配到定价的模型步（混用无公开费率模型时为 true） */
    hasUnpricedSteps?: boolean;
  };

  /** 模块 3 & Popover 3: 当前上下文实况 (100% 源自最近一步生成记录与当前模型真实峰值，零虚构 1M/1.9K/7.6K) */
  context: {
    hasUsageData?: boolean;
    /** 当前激活模型 ID (如 "gemini-3.8-flash") */
    modelId: string;
    /** 模型展示名称 (如 "Gemini 3.8 Flash") */
    modelDisplayName: string;
    /** 是否处于多模型或 Orchestrator 双阶段上下文模式 */
    isMultiModel?: boolean;
    /** 是否为 Orchestrator 规划/执行双阶段模式 */
    isOrchestrator?: boolean;
    /** 当前上下文归属模型的常驻短标 (如 "Carbon" / "Hydrogen") */
    modelShortLabel?: string;
    /** 窄分栏下的单字符模型紧凑徽标 (如 "C" / "H") */
    modelCompactLabel?: string;
    /** 会话级跨模型单步最高上下文 Token 数（与当前模型专属峰值分离保留） */
    sessionPeakContextTokens?: number;
    /** 当前激活模型在会话内经历的上下文压缩次数（多模型模式下与全对话总压缩次数解耦） */
    activeModelCompactionCount?: number;
    /** 按模型/阶段拆分的独立上下文水位列表 */
    modelStages?: HudModelContextStage[];
    /** 当前上下文实际总输入 Token 数 (最近一步 rawInput + cachedRead + cacheWrite) */
    usedTokens: number;
    /** 当前上下文紧凑读数 (如 "226.4K" 或 "0") */
    usedTokensCompact: string;
    /** 当前上下文千分位精确读数 (如 "226,412 tok") */
    usedTokensFormatted?: string;
    /** 当前激活模型阶段单步最高上下文 Token 数 (真实观测峰值；多模型模式下与全会话峰值 sessionPeakContextTokens 分离) */
    peakContextTokens?: number;
    /** 当前激活模型阶段峰值紧凑读数 (如 "226.4K") */
    peakContextCompact?: string;
    /** 当前激活模型阶段峰值千分位读数 (如 "226,412 tok") */
    peakContextFormatted?: string;
    /** 当前上下文窗口有效容量阈值 (优先取 DB context_window_metadata / planner_config 真实阈值，无则取 Antigravity 标准压缩阈值) */
    capacityTokens: number;
    /** 容量阈值紧凑读数 (如 "200K" / "256K") */
    capacityTokensCompact: string;
    /** 容量是否直接来自会话底层 Protobuf 显式字段 */
    hasExplicitDbCapacity?: boolean;
    /** 是否为未知模型回退容量 */
    isFallbackCapacity?: boolean;
    /** 容量来源分类：explicit=数据库明确返回，reference=模型族参考阈值，unknown=未知模型默认参考 */
    capacitySource?: HudCapacitySource;
    /** 当前上下文占有效容量比例（原始比值，文本展示允许超过 1.0，图形绘制层夹紧至 0.0 ~ 1.0） */
    usedRatio: number;
    /** 上下文占比格式化 (如 "88%") */
    usedRatioFormatted: string;
    /** 当前单步上下文缓存复用率 (0.0 ~ 1.0, 无实测 usage 时为 null) */
    stepCacheRatio?: number | null;
    /** 当前单步上下文缓存复用率格式化 (如 "96%", 无实测 usage 时为空串) */
    stepCacheRatioFormatted?: string;
    /**
     * 100% 真实底层上下文构成明细：
     * - cachedContextTokens (缓存复用上下文, 对应原 system 槽位兼容字段)
     * - uncachedContextTokens (本步新增未缓存输入, 对应原 tool 槽位兼容字段)
     * - latestOutputTokens (本步生成输出, 对应原 message 槽位兼容字段)
     */
    breakdown: {
      /** 当前步缓存复用上下文 Token (lastStep.cachedReadTokens) */
      cachedContextTokens?: number;
      /** 当前步缓存复用千分位读数 (如 "218,100 tok") */
      cachedContextFormatted?: string;
      /** 当前步缓存复用占当前上下文比例 (0 ~ 100) */
      cachedContextRatio?: number;
      /** 当前步新增未缓存输入 Token (lastStep.rawInputTokens + lastStep.cacheWriteTokens) */
      uncachedContextTokens?: number;
      /** 当前步新增未缓存千分位读数 (如 "8,312 tok") */
      uncachedContextFormatted?: string;
      /** 当前步新增未缓存占当前上下文比例 (0 ~ 100) */
      uncachedContextRatio?: number;
      /** 当前步生成输出 Token (lastStep.outputTokens) */
      latestOutputTokens?: number;
      /** 当前步生成输出千分位读数 (如 "1,240 tok") */
      latestOutputFormatted?: string;
      /** 兼容字段：若底层存在真实分组或映射至真实缓存复用/新增输入 */
      systemTokens: number;
      systemTokensCompact: string;
      systemRatio: number;
      toolTokens: number;
      toolTokensCompact: string;
      toolRatio: number;
      messageTokens: number;
      messageTokensCompact: string;
      messageRatio: number;
    };
  };

  /** 模块 4 (P0-3): 实时缓存击穿预警、压缩追踪与精简建议（纯只读观测） */
  diagnostics?: HudSessionDiagnostics;

  /** 模块 5 (v0.4.0 P0-2): KV-Cache 5 分钟 TTL 倒计时、TTFT 慢等待、失败分类与配额本地重置/7 天匀速刻度 */
  telemetry?: HudRealtimeTelemetry;
}

/** 单步解析后的数据结构 */
export interface ParsedConversationStep {
  idx: number;
  stepType: number;
  status: number;
  /** 步骤创建时间 (CortexStepMetadata.field 1 created_at) */
  createdAtSeconds?: number | null;
  /** 原始 metadata 字节长度 (用于增量缓存前缀校验) */
  metadataByteLength?: number;
  /** 工具实际启动时间 (CortexStepMetadata.field 32 started_at) */
  startedAtSeconds?: number | null;
  /** 步骤有效起始时间 (模型步取 created_at，工具步优先取 started_at) */
  startTimeSeconds: number | null;
  /** 步骤可见时间 / 首块时间 (CortexStepMetadata.field 6 viewable_at) */
  firstTokenSeconds: number | null;
  /** 模型完成生成时间 (CortexStepMetadata.field 7 finished_generating_at) */
  finishedGeneratingSeconds?: number | null;
  /** 步骤完成时间 (CortexStepMetadata.field 8 completed_at) */
  completedAtSeconds?: number | null;
  /** 步骤有效结束时间 (模型步优先取 finished_generating_at，工具步优先取 completed_at) */
  endTimeSeconds: number | null;
  rawInputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cachedReadTokens: number;
  reasoningTokens: number;
  candidateTokens: number;
  modelMaxTokens?: number;
  modelName?: string;
  /** 工具调用名称 (CortexStepMetadata.field 4 tool_call.field 2 name) */
  toolCallName?: string;
  /** 是否为子智能体调度步骤 (step_type === 127 或 tool_call.name === 'invoke_subagent' | 'browser_subagent') */
  isSubagentStep?: boolean;
  /** 从步骤元数据/载荷中提取出的关联子智能体会话 UUID 列表 */
  childConversationIds?: string[];
  executionId?: string;
  hasUsage?: boolean;
  generation?: ParsedGenMetadata;
}

/** 从 gen_metadata 提取的真实会话配置、权威流式耗时与上下文元数据 */
export interface ParsedGenMetadata {
  stepIndices?: number[];
  executionId?: string;
  usage?: {
    rawInputTokens: number;
    outputTokens: number;
    cacheWriteTokens: number;
    cachedReadTokens: number;
    reasoningTokens: number;
    candidateTokens: number;
  };
  modelEnum?: number;
  planModelEnum?: number;
  executionModelEnum?: number;
  responseModel?: string;
  modelDisplayName?: string;
  plannerModelName?: string;
  maxContextTokens?: number;
  estimatedTokensUsed?: number;
  systemTokens?: number;
  toolTokens?: number;
  messageTokens?: number;
  /** ChatStartMetadata.field 4 started_at (秒) */
  startedAtSeconds?: number;
  /** ChatModelMetadata.field 11 time_to_first_token (秒) */
  timeToFirstTokenSeconds?: number;
  /** ChatModelMetadata.field 12 streaming_duration (秒) */
  streamingDurationSeconds?: number;
}

/** 从 executor_metadata.data 提取的会话级 Plan&Execute 配置与压缩阈值上限 */
export interface ParsedExecutorMetadata {
  planModelEnum?: number;
  executionModelEnum?: number;
  plannerModelName?: string;
  maxContextTokens?: number;
  checkpointMaxTokenLimit?: number;
  /** executor_metadata 全部历史行中真实规划配置（plan!==exec）的 planModelEnum，去重、按首次出现排序 */
  historicalPlanModelEnums?: number[];
  /** 同上对应的 plannerModelName（去重） */
  historicalPlannerModelNames?: string[];
  /** 全部历史行出现过的 executionModelEnum（去重） */
  historicalExecutionModelEnums?: number[];
}

/** 前端隔离世界向 Node.js 派发的事件负载 */
export type HudClientEvent =
  | {
      type: 'SESSION_ATTACHED';
      conversationId: string;
      cascadeId: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      sessionRevision?: number;
      modelId?: string;
      modelCapacity?: number;
      isStreaming?: boolean;
      activityPhase?: HudActivityPhase;
      isSubagentRunning?: boolean;
      runningSubagentCount?: number;
      childConversationIds?: string[];
      waitingApproval?: boolean;
      hasError?: boolean;
      timestamp: number;
    }
  | {
      type: 'SESSION_DETACHED';
      conversationId: string;
      cascadeId: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      sessionRevision?: number;
      timestamp: number;
    }
  | {
      type: 'REQUEST_REFRESH';
      softWake?: boolean;
      conversationId: string;
      cascadeId: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      sessionRevision?: number;
      modelId?: string;
      modelCapacity?: number;
      isStreaming?: boolean;
      activityPhase?: HudActivityPhase;
      isSubagentRunning?: boolean;
      runningSubagentCount?: number;
      childConversationIds?: string[];
      waitingApproval?: boolean;
      hasError?: boolean;
      timestamp: number;
    }
  | {
      type: 'MODEL_CHANGED';
      conversationId: string;
      cascadeId: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      sessionRevision?: number;
      modelId: string;
      modelCapacity?: number;
      isStreaming?: boolean;
      activityPhase?: HudActivityPhase;
      isSubagentRunning?: boolean;
      runningSubagentCount?: number;
      childConversationIds?: string[];
      waitingApproval?: boolean;
      hasError?: boolean;
      timestamp: number;
    }
  | {
      type: 'STREAMING_CHANGED';
      conversationId: string;
      cascadeId: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      sessionRevision?: number;
      modelId?: string;
      modelCapacity?: number;
      isStreaming: boolean;
      activityPhase?: HudActivityPhase;
      isSubagentRunning?: boolean;
      runningSubagentCount?: number;
      childConversationIds?: string[];
      waitingApproval?: boolean;
      hasError?: boolean;
      timestamp: number;
    }
  | {
      type: 'EXPORT_CONVERSATION';
      conversationId: string;
      cascadeId: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      sessionRevision?: number;
      format?: 'markdown' | 'json';
      requestId?: string;
      timestamp: number;
    }
  | {
      type: 'OPEN_PROMPT_PICKER';
      conversationId?: string;
      cascadeId?: string;
      paneSlotId?: string;
      paneKind?: HudPaneKind;
      timestamp: number;
    };

export interface HudAgentActivitySignal {
  targetId: string;
  paneSlotId: string;
  conversationId: string;
  isStreaming: boolean;
  isSubagentRunning: boolean;
  activityPhase: HudActivityPhase;
  waitingApproval: boolean;
  hasError: boolean;
  turnError?: boolean;
  turnDurationSec?: number;
  tokensTotal?: number;
  timestamp: number;
}

export interface HudPromptPickerRequest {
  targetId: string;
  conversationId?: string;
  paneSlotId?: string;
}

export interface HudInsertPromptResult {
  ok: boolean;
  inserted: boolean;
  method?: string;
  reason?: string;
  targetId?: string;
}

export interface HudExportRequest {
  targetId: string;
  conversationId: string;
  paneSlotId?: string;
  format: 'markdown' | 'json';
  requestId?: string;
}

export interface HudExportResult {
  ok: boolean;
  conversationId: string;
  paneSlotId?: string;
  requestId?: string;
  format?: 'markdown' | 'json';
  turnCount?: number;
  subagentCount?: number;
  error?: string;
}

/** CDP 桥接器接口 */
export interface ICdpHudBridge {
  attachToTarget(targetId: string): Promise<void>;
  broadcastMetrics(metrics: ConversationHudMetrics): Promise<void>;
  onClientEvent(handler: (event: HudClientEvent) => void): void;
  dispose(): void;
}

export interface ComputeHudMetricsInput {
  conversationId?: string;
  paneSlotId?: string;
  sessionRevision?: number;
  metricsSequence?: number;
  availability?: HudDataAvailability;
  observedAt?: number | null;
  lastSuccessAt?: number | null;
  failedChildCount?: number;
  isStreaming?: boolean;
  activityPhase?: HudActivityPhase;
  isSubagentRunning?: boolean;
  runningSubagentCount?: number;
  subagentCount?: number;
  subagentSteps?: number;
  totalStepsOverride?: number;
  allowDbActiveStepInference?: boolean;
  isSubagentTrajectory?: boolean;
  isBtwTrajectory?: boolean;
  inheritedContextStep?: ComputeHudMetricsInput['steps'][number];
  inheritedGenMetadata?: ParsedGenMetadata;
  modelId?: string;
  modelCapacity?: number;
  pricingTable?: Record<string, ApiPricingEntry>;
  genMetadata?: ParsedGenMetadata;
  executorMetadata?: ParsedExecutorMetadata;
  extraUsageGenerations?: Array<{
    generation: ParsedGenMetadata;
    isChildStep?: boolean;
    timestampSeconds?: number | null;
  }>;
  contextSteps?: ComputeHudMetricsInput['steps'];
  /** 可选参考当前时间戳（毫秒，主要用于单测确定性校验与回放） */
  nowMs?: number;
  /** 可选 KV-Cache TTL 状态机配置 */
  cacheTtlOptions?: CacheTtlOptions;
  /** 可选 TTFT 慢等待分级阈值 */
  ttftThresholds?: TtftThresholds;
  /** 可选最近请求错误上下文（经分类器脱敏后仅输出结构化类别，不泄露敏感载荷） */
  latestError?: FailureClassifierInput | null;
  /** 可选配额窗口输入（用于生成精确本地重置时刻与 7 天匀速基准刻度） */
  quota?: HudQuotaTelemetryInput | null;
  steps: Array<{
    idx?: number;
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
    childConversationIds?: string[];
    rawInput?: number;
    rawInputTokens?: number;
    cachedTokens?: number;
    cachedReadTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    candidateTokens?: number;
    modelMaxTokens?: number;
    modelName?: string;
    toolCallName?: string;
    isSubagentStep?: boolean;
    hasUsage?: boolean;
    generation?: ParsedGenMetadata;
  }>;
}
