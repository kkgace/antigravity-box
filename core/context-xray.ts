/**
 * AntigravityBox — P0-1 10 维上下文构成透视（Context X-Ray）核心模块。
 *
 * 架构与安全边界：
 * 1. 纯只读打开 Antigravity 官方会话 `.db`（经由 `extractConversationFromDb` + `SqliteReadSnapshot`），绝不写原库；
 * 2. 零第三方运行期依赖、纯确定性本地估算；
 * 3. 结合全局/工作区静态 Rules / Skills / MCP 配置体量与对话轮次步骤，输出 10 维上下文拆解、
 *    双水位标尺（200K 阶梯计费/退化线 + 模型 Compaction 上限线）与 Top 8 Context Hogs；
 * 4. 所有 Hog 摘要默认经过 `redactSensitiveText` 脱敏，防止凭据或本机绝对路径泄漏。
 */
import {
  extractConversationFromDb,
  redactSensitiveText,
  resolveSafeConversationDbPath,
  type ConversationStepRecord,
  type ExtractedConversation,
} from './conversation-export.js';
import {
  estimateTokenCount,
  scanCustomizations,
  type CustomizationsScanReport,
} from './customizations.js';
import {
  DEFAULT_CONTEXT_CAPACITY_TOKENS,
  resolveModelCapacity,
} from './hud/model-catalog.js';

export const DEFAULT_TIER_200K_TOKENS = 200_000;
export const DEFAULT_COMPACTION_RATIO = 0.85;
export const DEFAULT_TIER_WARN_RATIO = 0.8;
export const DEFAULT_COMPACTION_WARN_RATIO = 0.75;
export const DEFAULT_MAX_CONTEXT_HOGS = 8;
export const MAX_CONTEXT_HOGS_LIMIT = 20;

const SYSTEM_PROMPT_BASELINE_TOKENS = 1_800;
const SYSTEM_PROMPT_BASELINE_CHARS = 7_200;
const MCP_TOKENS_PER_ENABLED_SERVER = 1_200;
const MCP_TOKENS_PER_DISABLED_TOOL = 140;
const MCP_MIN_TOKENS_PER_SERVER = 300;
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const ATTACHMENT_MARKER_RE = /(?:^|\s)@(?:file|folder|code|diff|image|url):[^\s]+/gi;

export type ContextDimensionKey =
  | 'system_rules'
  | 'skills'
  | 'mcp_tools'
  | 'user_prompts'
  | 'assistant_text'
  | 'thinking'
  | 'tool_calls'
  | 'tool_results'
  | 'attachments_code'
  | 'other';

export interface ContextDimensionSpec {
  key: ContextDimensionKey;
  labelZh: string;
  labelEn: string;
  color: string;
}

export const CONTEXT_DIMENSIONS: readonly ContextDimensionSpec[] = Object.freeze([
  { key: 'system_rules', labelZh: '系统与规则', labelEn: 'System & Rules', color: '#4285f4' },
  { key: 'skills', labelZh: '技能与代理', labelEn: 'Skills & Agents', color: '#0f8b8d' },
  { key: 'mcp_tools', labelZh: 'MCP 工具定义', labelEn: 'MCP Tool Schemas', color: '#7c5dfa' },
  { key: 'user_prompts', labelZh: '用户输入', labelEn: 'User Prompts', color: '#1a9a5c' },
  { key: 'assistant_text', labelZh: '助手回复', labelEn: 'Assistant Text', color: '#38bdf8' },
  { key: 'thinking', labelZh: '思考推理', labelEn: 'Thinking', color: '#a855f7' },
  { key: 'tool_calls', labelZh: '工具调用参数', labelEn: 'Tool Calls', color: '#f59e0b' },
  { key: 'tool_results', labelZh: '工具返回输出', labelEn: 'Tool Results', color: '#ef4444' },
  { key: 'attachments_code', labelZh: '代码块与附件', labelEn: 'Code & Attachments', color: '#ec4899' },
  { key: 'other', labelZh: '子代理与其他', labelEn: 'Subagents & Other', color: '#64748b' },
]);

export interface ContextDimensionBreakdown {
  key: ContextDimensionKey;
  labelZh: string;
  labelEn: string;
  color: string;
  chars: number;
  estimatedTokens: number;
  sharePct: number;
  itemCount: number;
}

export type WatermarkStatus = 'ok' | 'approaching' | 'exceeded';
export type CompactionStatus = 'ok' | 'approaching' | 'critical';
export type OverallWatermarkLevel = 'safe' | 'warn' | 'danger';

export interface DualWatermarkEvaluation {
  effectiveContextTokens: number;
  modelDisplayName: string;
  modelId: string;
  capacityTokens: number;
  capacityCompact: string;
  isFallbackCapacity: boolean;
  scaleMaxTokens: number;
  usedScalePct: number;
  tier200k: {
    thresholdTokens: number;
    ratio: number;
    ratioPct: number;
    scalePct: number;
    status: WatermarkStatus;
    exceeded: boolean;
  };
  compaction: {
    thresholdTokens: number;
    capacityTokens: number;
    compactionRatio: number;
    ratioToCompaction: number;
    ratioToCapacity: number;
    ratioToCapacityPct: number;
    scalePct: number;
    capacityScalePct: number;
    status: CompactionStatus;
    compactionCount: number;
  };
  overallLevel: OverallWatermarkLevel;
  headlineZh: string;
  headlineEn: string;
}

export type ContextHogSourceType =
  | 'turn'
  | 'tool_call'
  | 'tool_result'
  | 'thinking'
  | 'code_block'
  | 'rule'
  | 'skill'
  | 'mcp_server'
  | 'subagent';

export type ContextHogAdviceCode =
  | 'trim_tool_output'
  | 'start_handoff'
  | 'disable_mcp_tools'
  | 'scope_rule_glob'
  | 'trim_code_block'
  | 'lower_thinking_effort'
  | 'compact_subagent'
  | 'trim_static_skill';

export interface ContextHogItem {
  rank: number;
  id: string;
  dimension: ContextDimensionKey;
  sourceType: ContextHogSourceType;
  label: string;
  stepIdx: number | null;
  turnNumber: number | null;
  toolName: string | null;
  chars: number;
  estimatedTokens: number;
  sharePct: number;
  redactedPreview: string;
  adviceCode: ContextHogAdviceCode;
  adviceZh: string;
  adviceEn: string;
}

export interface StaticContextRuleInput {
  name: string;
  displayPath: string;
  scope: 'global' | 'workspace';
  chars: number;
  estimatedTokens: number;
  trigger?: string | null;
  effective?: boolean;
}

export interface StaticContextSkillInput {
  name: string;
  displayPath: string;
  scope: 'global' | 'workspace';
  sizeBytes: number;
  estimatedTokens?: number;
}

export interface StaticContextMcpServerInput {
  name: string;
  displayPath: string;
  scope: 'global' | 'workspace';
  disabled?: boolean;
  disabledToolsCount?: number;
  estimatedTokens?: number;
}

export interface StaticContextSnapshot {
  rules: StaticContextRuleInput[];
  skills: StaticContextSkillInput[];
  mcpServers: StaticContextMcpServerInput[];
  includeSystemBaseline?: boolean;
}

export interface ContextXRayOptions {
  staticContext?: StaticContextSnapshot | null;
  customizationsReport?: CustomizationsScanReport | null;
  includeStaticContext?: boolean;
  geminiDir?: string;
  workspaceDirs?: readonly string[];
  modelOverride?: string;
  modelCapacityOverride?: number;
  tier200kTokens?: number;
  compactionRatio?: number;
  maxHogs?: number;
  redactPrivacy?: boolean;
  includeSubagents?: boolean;
  signal?: AbortSignal;
}

export interface ContextXRayReport {
  schemaVersion: 1;
  generatedAt: string;
  convId: string;
  dbFile: string;
  title: string;
  primaryModel: string;
  models: string[];
  turnCount: number;
  stepCount: number;
  isEmpty: boolean;
  totalChars: number;
  parsedEstimatedTokens: number;
  reportedLatestPromptTokens: number;
  reportedPeakPromptTokens: number;
  reportedTotalTokens: number;
  unattributedOverheadTokens: number;
  effectiveContextTokens: number;
  staticConfigTokens: number;
  dimensions: ContextDimensionBreakdown[];
  watermarks: DualWatermarkEvaluation;
  topHogs: ContextHogItem[];
  degraded: boolean;
  warnings: string[];
}

interface DimensionAccumulator {
  chars: number;
  tokens: number;
  itemCount: number;
}

interface RawHogCandidate {
  id: string;
  dimension: ContextDimensionKey;
  sourceType: ContextHogSourceType;
  label: string;
  stepIdx: number | null;
  turnNumber: number | null;
  toolName: string | null;
  chars: number;
  estimatedTokens: number;
  preview: string;
  adviceCode: ContextHogAdviceCode;
  adviceZh: string;
  adviceEn: string;
}

function roundPct(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.round(ratio * 1000) / 10;
}

function roundRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.round(ratio * 10000) / 10000;
}

function safeNonNegInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function makePreview(raw: string, redactPrivacy: boolean, maxChars = 140): string {
  const text = redactPrivacy ? redactSensitiveText(raw) : String(raw ?? '');
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

/** 将一条消息中的代码块/附件引用剥离，分别计入纯文本与 `attachments_code`。 */
function splitMessageCodeAndAttachments(rawText: string): {
  proseText: string;
  codeBlocks: string[];
  attachmentChars: number;
  attachmentTokens: number;
} {
  if (!rawText) {
    return { proseText: '', codeBlocks: [], attachmentChars: 0, attachmentTokens: 0 };
  }
  const codeBlocks: string[] = [];
  let prose = rawText.replace(FENCED_CODE_BLOCK_RE, (match) => {
    codeBlocks.push(match);
    return ' ';
  });

  let attachmentChars = 0;
  let attachmentTokens = 0;
  for (const block of codeBlocks) {
    attachmentChars += block.length;
    attachmentTokens += estimateTokenCount(block);
  }

  const markerMatches = prose.match(ATTACHMENT_MARKER_RE);
  if (markerMatches && markerMatches.length > 0) {
    const joined = markerMatches.join(' ');
    attachmentChars += joined.length;
    attachmentTokens += estimateTokenCount(joined);
    prose = prose.replace(ATTACHMENT_MARKER_RE, ' ');
  }

  return {
    proseText: prose.trim(),
    codeBlocks,
    attachmentChars,
    attachmentTokens,
  };
}

/** 从 `CustomizationsScanReport` 提取静态 Rules / Skills / MCP 配置体量快照。 */
export function buildStaticContextFromCustomizations(
  report: CustomizationsScanReport,
  options: { workspaceId?: string | null; includeSystemBaseline?: boolean } = {},
): StaticContextSnapshot {
  const targetWsId = options.workspaceId && options.workspaceId !== 'all' && options.workspaceId !== 'global'
    ? options.workspaceId
    : null;
  const scopeFilter = (scope: 'global' | 'workspace', wsId: string | null): boolean => {
    if (scope === 'global') return true;
    if (!targetWsId) return true;
    return wsId === targetWsId;
  };

  const rules: StaticContextRuleInput[] = report.rules
    .filter((r) => r.effective && scopeFilter(r.scope, r.workspaceId))
    .map((r) => ({
      name: r.name,
      displayPath: r.displayPath,
      scope: r.scope,
      chars: r.chars,
      estimatedTokens: r.estimatedTokens,
      trigger: r.trigger,
      effective: r.effective,
    }));

  const skills: StaticContextSkillInput[] = [...report.skills, ...report.agents]
    .filter((item) => scopeFilter(item.scope, item.workspaceId))
    .map((item) => ({
      name: item.name,
      displayPath: item.displayPath,
      scope: item.scope,
      sizeBytes: item.sizeBytes,
      estimatedTokens: Math.max(40, Math.min(4_000, Math.ceil(item.sizeBytes / 3.5))),
    }));

  const mcpServers: StaticContextMcpServerInput[] = [];
  for (const cfg of report.mcpConfigs) {
    if (!cfg.validJson || !scopeFilter(cfg.scope, cfg.workspaceId)) continue;
    for (const srv of cfg.servers) {
      if (srv.disabled) continue;
      const disabledCount = srv.disabledTools.length;
      const estimatedTokens = Math.max(
        MCP_MIN_TOKENS_PER_SERVER,
        MCP_TOKENS_PER_ENABLED_SERVER - disabledCount * MCP_TOKENS_PER_DISABLED_TOOL,
      );
      mcpServers.push({
        name: srv.name,
        displayPath: cfg.displayPath,
        scope: cfg.scope,
        disabled: srv.disabled,
        disabledToolsCount: disabledCount,
        estimatedTokens,
      });
    }
  }

  return {
    rules,
    skills,
    mcpServers,
    includeSystemBaseline: options.includeSystemBaseline ?? true,
  };
}

/**
 * 评估双水位标记：
 * 1. `200K` 阶梯线警告（阶梯计价 / 长上下文退化警戒线）；
 * 2. 模型 Compaction / 上下文上限水位线（支持模型容量目录映射与未知模型合理回退）。
 */
export function evaluateDualWatermarks(params: {
  effectiveContextTokens: number;
  modelName?: string | null;
  modelCapacityOverride?: number;
  tier200kTokens?: number;
  compactionRatio?: number;
  compactionCount?: number;
}): DualWatermarkEvaluation {
  const effectiveTokens = safeNonNegInt(params.effectiveContextTokens);
  const spec = resolveModelCapacity(params.modelName);
  const hasExplicitOverride =
    typeof params.modelCapacityOverride === 'number' &&
    Number.isFinite(params.modelCapacityOverride) &&
    params.modelCapacityOverride >= 4_096;
  const capacityTokens = hasExplicitOverride
    ? Math.floor(params.modelCapacityOverride!)
    : spec.capacityTokens > 0
      ? spec.capacityTokens
      : DEFAULT_CONTEXT_CAPACITY_TOKENS;
  const isFallbackCapacity = hasExplicitOverride ? false : spec.isFallback;
  const capacityCompact = hasExplicitOverride
    ? `${Math.round(capacityTokens / 1000)}K`
    : spec.capacityCompact;

  const tier200kThreshold =
    typeof params.tier200kTokens === 'number' &&
    Number.isFinite(params.tier200kTokens) &&
    params.tier200kTokens >= 10_000
      ? Math.floor(params.tier200kTokens)
      : DEFAULT_TIER_200K_TOKENS;

  const compactionRatio =
    typeof params.compactionRatio === 'number' &&
    Number.isFinite(params.compactionRatio) &&
    params.compactionRatio >= 0.4 &&
    params.compactionRatio <= 0.98
      ? params.compactionRatio
      : DEFAULT_COMPACTION_RATIO;
  const compactionThreshold = Math.max(1, Math.round(capacityTokens * compactionRatio));
  const compactionCount = safeNonNegInt(params.compactionCount);

  const tierRatio = tier200kThreshold > 0 ? effectiveTokens / tier200kThreshold : 0;
  const tierExceeded = effectiveTokens >= tier200kThreshold;
  const tierStatus: WatermarkStatus = tierExceeded
    ? 'exceeded'
    : tierRatio >= DEFAULT_TIER_WARN_RATIO
      ? 'approaching'
      : 'ok';

  const ratioToCompaction = compactionThreshold > 0 ? effectiveTokens / compactionThreshold : 0;
  const ratioToCapacity = capacityTokens > 0 ? effectiveTokens / capacityTokens : 0;
  const compStatus: CompactionStatus =
    effectiveTokens >= compactionThreshold
      ? 'critical'
      : ratioToCompaction >= DEFAULT_COMPACTION_WARN_RATIO
        ? 'approaching'
        : 'ok';

  const overallLevel: OverallWatermarkLevel =
    tierExceeded || compStatus === 'critical'
      ? 'danger'
      : tierStatus === 'approaching' || compStatus === 'approaching' || compactionCount >= 2
        ? 'warn'
        : 'safe';

  const scaleMaxTokens = Math.max(capacityTokens, tier200kThreshold, effectiveTokens, 1);
  const toScalePct = (val: number) => Math.min(100, roundPct(val / scaleMaxTokens));

  let headlineZh: string;
  let headlineEn: string;
  if (tierExceeded) {
    headlineZh = `已越过 ${Math.round(tier200kThreshold / 1000)}K 阶梯水位（${Math.round(effectiveTokens / 1000)}K Tokens），强烈建议生成 0-LLM 交接包并开启新会话`;
    headlineEn = `Exceeded ${Math.round(tier200kThreshold / 1000)}K tier watermark (${Math.round(effectiveTokens / 1000)}K tokens) — generate a 0-LLM handoff and start a fresh chat`;
  } else if (compStatus === 'critical') {
    headlineZh = `已达模型 Compaction 临界水位（${roundPct(ratioToCapacity)}% / ${capacityCompact}），继续追问极易触发压缩失忆`;
    headlineEn = `Reached model compaction threshold (${roundPct(ratioToCapacity)}% of ${capacityCompact}) — continuing risks context compaction`;
  } else if (overallLevel === 'warn') {
    headlineZh = `上下文接近水位预警线（${roundPct(ratioToCapacity)}% / ${capacityCompact}），建议清理大输出或适时交接`;
    headlineEn = `Context approaching watermark (${roundPct(ratioToCapacity)}% of ${capacityCompact}) — trim large outputs or prepare a handoff`;
  } else {
    headlineZh = `上下文水位健康（${roundPct(ratioToCapacity)}% / ${capacityCompact}），缓存复用空间充裕`;
    headlineEn = `Context watermark healthy (${roundPct(ratioToCapacity)}% of ${capacityCompact}) with comfortable headroom`;
  }

  return {
    effectiveContextTokens: effectiveTokens,
    modelDisplayName: spec.displayName,
    modelId: spec.modelId,
    capacityTokens,
    capacityCompact,
    isFallbackCapacity,
    scaleMaxTokens,
    usedScalePct: toScalePct(effectiveTokens),
    tier200k: {
      thresholdTokens: tier200kThreshold,
      ratio: roundRatio(tierRatio),
      ratioPct: roundPct(tierRatio),
      scalePct: toScalePct(tier200kThreshold),
      status: tierStatus,
      exceeded: tierExceeded,
    },
    compaction: {
      thresholdTokens: compactionThreshold,
      capacityTokens,
      compactionRatio,
      ratioToCompaction: roundRatio(ratioToCompaction),
      ratioToCapacity: roundRatio(ratioToCapacity),
      ratioToCapacityPct: roundPct(ratioToCapacity),
      scalePct: toScalePct(compactionThreshold),
      capacityScalePct: toScalePct(capacityTokens),
      status: compStatus,
      compactionCount,
    },
    overallLevel,
    headlineZh,
    headlineEn,
  };
}

function getHogAdvice(
  sourceType: ContextHogSourceType,
  toolName: string | null,
): { code: ContextHogAdviceCode; zh: string; en: string } {
  switch (sourceType) {
    case 'tool_result':
      return {
        code: 'trim_tool_output',
        zh: toolName
          ? `工具 "${toolName}" 返回体量过大，建议过滤输出、按行切片或生成交接包重开会话`
          : '工具返回体量过大，建议缩小查询范围或生成交接包重开会话',
        en: toolName
          ? `Large output from "${toolName}" — filter logs, slice reads, or hand off to a fresh chat`
          : 'Large tool output — narrow query scope or hand off to a fresh chat',
      };
    case 'tool_call':
      return {
        code: 'trim_tool_output',
        zh: '单次工具入参体积较大（常见于大文件整段写入），可在后续任务中分片提交',
        en: 'Large tool call payload — prefer targeted edits over full-file rewrites',
      };
    case 'rule':
      return {
        code: 'scope_rule_glob',
        zh: '常驻规则占用较高，建议精简正文或改为 trigger: glob / model_decision 按需触发',
        en: 'Heavy always-on rule — trim body or switch to trigger: glob / model_decision',
      };
    case 'mcp_server':
      return {
        code: 'disable_mcp_tools',
        zh: 'MCP 服务暴露工具定义占用较高，可在「规则与 MCP」中禁用不常用服务或配置 disabledTools',
        en: 'Heavy MCP schema footprint — disable unused servers or set disabledTools in Rules & MCP',
      };
    case 'skill':
      return {
        code: 'trim_static_skill',
        zh: '技能/代理描述体积较大，建议保留精炼索引、将参考细节拆分到子文档',
        en: 'Large skill/agent definition — keep the entry concise and move reference notes out',
      };
    case 'code_block':
      return {
        code: 'trim_code_block',
        zh: '长代码块/日志粘贴占据大量上下文，建议仅保留报错片段或引用文件路径与行号',
        en: 'Long pasted code/log block — quote only key lines or reference file paths & line numbers',
      };
    case 'thinking':
      return {
        code: 'lower_thinking_effort',
        zh: '单轮思考推理占用较高，常规检索或小改动可切回 Medium / High 档位节省上下文',
        en: 'Heavy thinking trace — lower thinking effort to Medium/High for routine tasks',
      };
    case 'subagent':
      return {
        code: 'compact_subagent',
        zh: '子代理调用上下文占用较高，建议收敛子代理汇报格式，仅回传结论与文件清单',
        en: 'Heavy subagent payload — instruct subagents to return concise summaries only',
      };
    default:
      return {
        code: 'start_handoff',
        zh: '单轮对话正文较长，达到高水位时建议使用 0-LLM 交接包精简续接',
        en: 'Long conversation turn — use a 0-LLM handoff packet when context gets high',
      };
  }
}

/**
 * 对已提取的只读会话执行 10 维上下文透视分析（纯同步确定性计算，便于单测与复用）。
 */
export function analyzeConversationContextXRay(
  conv: ExtractedConversation,
  options: Omit<ContextXRayOptions, 'geminiDir' | 'workspaceDirs' | 'includeStaticContext' | 'includeSubagents' | 'signal'> = {},
): ContextXRayReport {
  const redactPrivacy = options.redactPrivacy !== false;
  const maxHogs = Math.max(
    1,
    Math.min(MAX_CONTEXT_HOGS_LIMIT, Math.floor(options.maxHogs ?? DEFAULT_MAX_CONTEXT_HOGS)),
  );

  const acc = new Map<ContextDimensionKey, DimensionAccumulator>();
  for (const spec of CONTEXT_DIMENSIONS) {
    acc.set(spec.key, { chars: 0, tokens: 0, itemCount: 0 });
  }
  const addDim = (key: ContextDimensionKey, chars: number, tokens: number, items = 1) => {
    const bucket = acc.get(key)!;
    bucket.chars += safeNonNegInt(chars);
    bucket.tokens += safeNonNegInt(tokens);
    if (chars > 0 || tokens > 0) {
      bucket.itemCount += Math.max(0, items);
    }
  };

  const hogCandidates: RawHogCandidate[] = [];
  const pushHog = (candidate: Omit<RawHogCandidate, 'adviceCode' | 'adviceZh' | 'adviceEn'>) => {
    if (candidate.estimatedTokens <= 0 && candidate.chars <= 0) return;
    const advice = getHogAdvice(candidate.sourceType, candidate.toolName);
    hogCandidates.push({
      ...candidate,
      adviceCode: advice.code,
      adviceZh: advice.zh,
      adviceEn: advice.en,
    });
  };

  const hasConversationContent = conv.steps.length > 0;

  // 1) 静态配置维度：system_rules / skills / mcp_tools
  const staticSnapshot =
    options.staticContext ??
    (options.customizationsReport
      ? buildStaticContextFromCustomizations(options.customizationsReport)
      : null);

  let staticConfigTokens = 0;
  if (staticSnapshot) {
    if (staticSnapshot.includeSystemBaseline !== false && hasConversationContent) {
      addDim('system_rules', SYSTEM_PROMPT_BASELINE_CHARS, SYSTEM_PROMPT_BASELINE_TOKENS, 1);
      staticConfigTokens += SYSTEM_PROMPT_BASELINE_TOKENS;
    }
    for (const rule of staticSnapshot.rules) {
      if (rule.effective === false) continue;
      const chars = safeNonNegInt(rule.chars);
      const tokens = safeNonNegInt(rule.estimatedTokens) || (chars > 0 ? Math.ceil(chars / 4) : 0);
      if (tokens <= 0) continue;
      addDim('system_rules', chars, tokens, 1);
      staticConfigTokens += tokens;
      pushHog({
        id: `rule:${rule.displayPath}`,
        dimension: 'system_rules',
        sourceType: 'rule',
        label: `Rule · ${rule.name}`,
        stepIdx: null,
        turnNumber: null,
        toolName: null,
        chars,
        estimatedTokens: tokens,
        preview: makePreview(`${rule.displayPath} (${rule.scope}${rule.trigger ? `, ${rule.trigger}` : ''})`, redactPrivacy),
      });
    }
    for (const skill of staticSnapshot.skills) {
      const chars = safeNonNegInt(skill.sizeBytes);
      const tokens = safeNonNegInt(skill.estimatedTokens) || (chars > 0 ? Math.max(40, Math.ceil(chars / 3.5)) : 0);
      if (tokens <= 0) continue;
      addDim('skills', chars, tokens, 1);
      staticConfigTokens += tokens;
      pushHog({
        id: `skill:${skill.displayPath}`,
        dimension: 'skills',
        sourceType: 'skill',
        label: `Skill · ${skill.name}`,
        stepIdx: null,
        turnNumber: null,
        toolName: null,
        chars,
        estimatedTokens: tokens,
        preview: makePreview(`${skill.displayPath} (${skill.scope})`, redactPrivacy),
      });
    }
    for (const srv of staticSnapshot.mcpServers) {
      if (srv.disabled) continue;
      const disabledCount = safeNonNegInt(srv.disabledToolsCount);
      const tokens =
        safeNonNegInt(srv.estimatedTokens) ||
        Math.max(
          MCP_MIN_TOKENS_PER_SERVER,
          MCP_TOKENS_PER_ENABLED_SERVER - disabledCount * MCP_TOKENS_PER_DISABLED_TOOL,
        );
      const chars = tokens * 4;
      addDim('mcp_tools', chars, tokens, 1);
      staticConfigTokens += tokens;
      pushHog({
        id: `mcp:${srv.displayPath}:${srv.name}`,
        dimension: 'mcp_tools',
        sourceType: 'mcp_server',
        label: `MCP · ${srv.name}`,
        stepIdx: null,
        turnNumber: null,
        toolName: srv.name,
        chars,
        estimatedTokens: tokens,
        preview: makePreview(`${srv.name} (${srv.scope}${disabledCount > 0 ? `, ${disabledCount} disabled tools` : ''})`, redactPrivacy),
      });
    }
  }

  // 2) 会话步骤维度统计
  let turnNumber = 0;
  let compactionCount = 0;
  let reportedLatestPromptTokens = 0;
  let reportedPeakPromptTokens = 0;

  const inspectStep = (step: ConversationStepRecord) => {
    if (step.tokens) {
      const promptTok =
        safeNonNegInt(step.tokens.input) +
        safeNonNegInt(step.tokens.cachedRead) +
        safeNonNegInt(step.tokens.cacheWrite);
      if (promptTok > 0) {
        reportedLatestPromptTokens = promptTok;
        if (promptTok > reportedPeakPromptTokens) {
          reportedPeakPromptTokens = promptTok;
        }
      }
    }

    if (step.role === 'user') {
      turnNumber += 1;
      const raw = step.text ?? '';
      if (!raw.trim()) return;
      const split = splitMessageCodeAndAttachments(raw);
      if (split.proseText) {
        const tok = estimateTokenCount(split.proseText);
        addDim('user_prompts', split.proseText.length, tok, 1);
        pushHog({
          id: `step:${step.idx}:user`,
          dimension: 'user_prompts',
          sourceType: 'turn',
          label: `Turn #${turnNumber} · User`,
          stepIdx: step.idx,
          turnNumber,
          toolName: null,
          chars: split.proseText.length,
          estimatedTokens: tok,
          preview: makePreview(split.proseText, redactPrivacy),
        });
      }
      if (split.attachmentTokens > 0) {
        addDim('attachments_code', split.attachmentChars, split.attachmentTokens, Math.max(1, split.codeBlocks.length));
        pushHog({
          id: `step:${step.idx}:user-code`,
          dimension: 'attachments_code',
          sourceType: 'code_block',
          label: `Turn #${turnNumber} · User Code/Attachments`,
          stepIdx: step.idx,
          turnNumber,
          toolName: null,
          chars: split.attachmentChars,
          estimatedTokens: split.attachmentTokens,
          preview: makePreview(split.codeBlocks[0] ?? raw, redactPrivacy),
        });
      }
    } else if (step.role === 'assistant') {
      const effectiveTurn = turnNumber || 1;
      if (step.text && step.text.trim()) {
        const split = splitMessageCodeAndAttachments(step.text);
        if (split.proseText) {
          const tok = estimateTokenCount(split.proseText);
          addDim('assistant_text', split.proseText.length, tok, 1);
          pushHog({
            id: `step:${step.idx}:assistant`,
            dimension: 'assistant_text',
            sourceType: 'turn',
            label: `Step #${step.idx} · Assistant`,
            stepIdx: step.idx,
            turnNumber: effectiveTurn,
            toolName: null,
            chars: split.proseText.length,
            estimatedTokens: tok,
            preview: makePreview(split.proseText, redactPrivacy),
          });
        }
        if (split.attachmentTokens > 0) {
          addDim('attachments_code', split.attachmentChars, split.attachmentTokens, Math.max(1, split.codeBlocks.length));
          pushHog({
            id: `step:${step.idx}:assistant-code`,
            dimension: 'attachments_code',
            sourceType: 'code_block',
            label: `Step #${step.idx} · Assistant Code Block`,
            stepIdx: step.idx,
            turnNumber: effectiveTurn,
            toolName: null,
            chars: split.attachmentChars,
            estimatedTokens: split.attachmentTokens,
            preview: makePreview(split.codeBlocks[0] ?? step.text, redactPrivacy),
          });
        }
      }

      const thinkingText = step.thinking?.trim() ?? '';
      const thinkingTextTokens = thinkingText ? estimateTokenCount(thinkingText) : 0;
      const reportedReasoningTokens = safeNonNegInt(step.tokens?.reasoning);
      const effectiveThinkingTokens = Math.max(thinkingTextTokens, reportedReasoningTokens);
      if (effectiveThinkingTokens > 0) {
        const thinkingChars = thinkingText.length || effectiveThinkingTokens * 4;
        addDim('thinking', thinkingChars, effectiveThinkingTokens, 1);
        pushHog({
          id: `step:${step.idx}:thinking`,
          dimension: 'thinking',
          sourceType: 'thinking',
          label: `Step #${step.idx} · Thinking`,
          stepIdx: step.idx,
          turnNumber: effectiveTurn,
          toolName: null,
          chars: thinkingChars,
          estimatedTokens: effectiveThinkingTokens,
          preview: makePreview(thinkingText || `Reasoning trace (~${effectiveThinkingTokens} tokens)`, redactPrivacy),
        });
      }

      if (step.toolCalls?.length) {
        step.toolCalls.forEach((tc, tcIdx) => {
          const argsText = [tc.name, tc.arguments].filter(Boolean).join('\n');
          if (argsText) {
            const tok = estimateTokenCount(argsText);
            addDim('tool_calls', argsText.length, tok, 1);
            pushHog({
              id: `step:${step.idx}:tc:${tcIdx}`,
              dimension: 'tool_calls',
              sourceType: 'tool_call',
              label: `Step #${step.idx} · ${tc.name} (args)`,
              stepIdx: step.idx,
              turnNumber: effectiveTurn,
              toolName: tc.name,
              chars: argsText.length,
              estimatedTokens: tok,
              preview: makePreview(tc.arguments || tc.name, redactPrivacy),
            });
          }
          if (tc.output) {
            const outTok = estimateTokenCount(tc.output);
            addDim('tool_results', tc.output.length, outTok, 1);
            pushHog({
              id: `step:${step.idx}:tc-out:${tcIdx}`,
              dimension: 'tool_results',
              sourceType: 'tool_result',
              label: `Step #${step.idx} · ${tc.name} (output)`,
              stepIdx: step.idx,
              turnNumber: effectiveTurn,
              toolName: tc.name,
              chars: tc.output.length,
              estimatedTokens: outTok,
              preview: makePreview(tc.output, redactPrivacy),
            });
          }
        });
      }
    } else if (step.role === 'checkpoint') {
      compactionCount += 1;
      const cpText = step.text || 'Context checkpoint / compaction';
      addDim('other', cpText.length, estimateTokenCount(cpText), 1);
    } else if (step.role === 'subagent') {
      const effectiveTurn = turnNumber || 1;
      const tc = step.toolCall;
      const subSummary = [tc?.name, tc?.arguments, tc?.output].filter(Boolean).join('\n');
      const subChars = subSummary.length;
      const subTokens = subSummary ? estimateTokenCount(subSummary) : 0;
      if (subTokens > 0) {
        addDim('other', subChars, subTokens, 1);
        pushHog({
          id: `step:${step.idx}:subagent`,
          dimension: 'other',
          sourceType: 'subagent',
          label: `Step #${step.idx} · Subagent (${tc?.name || 'invoke_subagent'})`,
          stepIdx: step.idx,
          turnNumber: effectiveTurn,
          toolName: tc?.name ?? 'invoke_subagent',
          chars: subChars,
          estimatedTokens: subTokens,
          preview: makePreview(tc?.output || tc?.arguments || tc?.name || 'Subagent execution', redactPrivacy),
        });
      }
    } else if (step.toolCall) {
      const effectiveTurn = turnNumber || 1;
      const tc = step.toolCall;
      const argsStr = [tc.name, tc.arguments].filter(Boolean).join('\n');
      if (argsStr) {
        const argTok = estimateTokenCount(argsStr);
        addDim('tool_calls', argsStr.length, argTok, 1);
        pushHog({
          id: `step:${step.idx}:tool-args`,
          dimension: 'tool_calls',
          sourceType: 'tool_call',
          label: `Step #${step.idx} · ${tc.name} (args)`,
          stepIdx: step.idx,
          turnNumber: effectiveTurn,
          toolName: tc.name,
          chars: argsStr.length,
          estimatedTokens: argTok,
          preview: makePreview(tc.arguments || tc.name, redactPrivacy),
        });
      }
      if (tc.output) {
        const outTok = estimateTokenCount(tc.output);
        addDim('tool_results', tc.output.length, outTok, 1);
        pushHog({
          id: `step:${step.idx}:tool-out`,
          dimension: 'tool_results',
          sourceType: 'tool_result',
          label: `Step #${step.idx} · ${tc.name} (output)`,
          stepIdx: step.idx,
          turnNumber: effectiveTurn,
          toolName: tc.name,
          chars: tc.output.length,
          estimatedTokens: outTok,
          preview: makePreview(tc.output, redactPrivacy),
        });
      }
    } else if (step.text) {
      const tok = estimateTokenCount(step.text);
      addDim('other', step.text.length, tok, 1);
    }
  };

  for (const step of conv.steps) {
    inspectStep(step);
  }

  // 3) 若数据库上报了真实 prompt token 且高于可解析文本总估算，将未归因的宿主注入/系统开销归入 other 保持总账守恒
  let parsedEstimatedTokens = 0;
  let totalChars = 0;
  for (const bucket of acc.values()) {
    parsedEstimatedTokens += bucket.tokens;
    totalChars += bucket.chars;
  }

  let unattributedOverheadTokens = 0;
  if (reportedLatestPromptTokens > parsedEstimatedTokens) {
    unattributedOverheadTokens = reportedLatestPromptTokens - parsedEstimatedTokens;
    addDim('other', unattributedOverheadTokens * 4, unattributedOverheadTokens, 1);
    totalChars += unattributedOverheadTokens * 4;
  }

  const effectiveContextTokens = parsedEstimatedTokens + unattributedOverheadTokens;

  // 4) 构建 10 维占比清单
  const dimensions: ContextDimensionBreakdown[] = CONTEXT_DIMENSIONS.map((spec) => {
    const bucket = acc.get(spec.key)!;
    return {
      key: spec.key,
      labelZh: spec.labelZh,
      labelEn: spec.labelEn,
      color: spec.color,
      chars: bucket.chars,
      estimatedTokens: bucket.tokens,
      sharePct: effectiveContextTokens > 0 ? roundPct(bucket.tokens / effectiveContextTokens) : 0,
      itemCount: bucket.itemCount,
    };
  });

  // 5) 评估双水位线（200K 阶梯线 + Compaction/上限线）
  const activeModel = (options.modelOverride || conv.primaryModel || '').trim();
  const watermarks = evaluateDualWatermarks({
    effectiveContextTokens,
    modelName: activeModel,
    modelCapacityOverride: options.modelCapacityOverride,
    tier200kTokens: options.tier200kTokens,
    compactionRatio: options.compactionRatio,
    compactionCount,
  });

  // 6) 排序提取 Top 8 Context Hogs
  hogCandidates.sort(
    (a, b) =>
      b.estimatedTokens - a.estimatedTokens ||
      b.chars - a.chars ||
      a.id.localeCompare(b.id),
  );
  const topHogs: ContextHogItem[] = hogCandidates.slice(0, maxHogs).map((item, idx) => ({
    rank: idx + 1,
    id: item.id,
    dimension: item.dimension,
    sourceType: item.sourceType,
    label: item.label,
    stepIdx: item.stepIdx,
    turnNumber: item.turnNumber,
    toolName: item.toolName,
    chars: item.chars,
    estimatedTokens: item.estimatedTokens,
    sharePct: effectiveContextTokens > 0 ? roundPct(item.estimatedTokens / effectiveContextTokens) : 0,
    redactedPreview: item.preview,
    adviceCode: item.adviceCode,
    adviceZh: item.adviceZh,
    adviceEn: item.adviceEn,
  }));

  const safeTitle = redactPrivacy ? redactSensitiveText(conv.title) : conv.title;
  const isEmpty = conv.steps.length === 0 && effectiveContextTokens === 0;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    convId: conv.convId,
    dbFile: conv.dbFile,
    title: safeTitle || conv.convId,
    primaryModel: activeModel || watermarks.modelDisplayName,
    models: conv.models,
    turnCount: conv.turnCount,
    stepCount: conv.stepCount,
    isEmpty,
    totalChars,
    parsedEstimatedTokens,
    reportedLatestPromptTokens,
    reportedPeakPromptTokens,
    reportedTotalTokens: conv.totalTokens,
    unattributedOverheadTokens,
    effectiveContextTokens,
    staticConfigTokens,
    dimensions,
    watermarks,
    topHogs,
    degraded: conv.degraded,
    warnings: conv.warnings.map((w) => (redactPrivacy ? redactSensitiveText(w) : w)),
  };
}

/**
 * 纯只读加载指定会话 `.db`（强路径白名单校验）并生成完整 10 维 Context X-Ray 报告。
 */
export async function inspectConversationContextXRay(
  conversationsDir: string,
  fileOrId: string,
  options: ContextXRayOptions = {},
): Promise<ContextXRayReport> {
  const { dbPath } = await resolveSafeConversationDbPath(conversationsDir, fileOrId);
  const conv = await extractConversationFromDb(dbPath, {
    conversationsDir,
    includeSubagents: options.includeSubagents !== false,
    signal: options.signal,
  });

  let staticContext = options.staticContext ?? null;
  if (!staticContext && options.customizationsReport) {
    staticContext = buildStaticContextFromCustomizations(options.customizationsReport);
  } else if (!staticContext && options.includeStaticContext !== false && (options.geminiDir || options.workspaceDirs?.length)) {
    try {
      const scanRes = await scanCustomizations({
        ...(options.geminiDir ? { geminiDir: options.geminiDir } : {}),
        ...(options.workspaceDirs?.length ? { customWorkspaces: options.workspaceDirs } : {}),
      });
      staticContext = buildStaticContextFromCustomizations(scanRes.report);
    } catch {
      // 静态配置扫描失败不影响会话只读透视主流程
      staticContext = null;
    }
  }

  return analyzeConversationContextXRay(conv, {
    ...options,
    staticContext,
  });
}
