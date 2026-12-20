import { compactPercent } from '../metric-format.js';
import type {
  ComputeHudMetricsInput,
  HudCapacitySource,
  HudContextStageRole,
  HudModelContextStage,
  ParsedGenMetadata,
} from './types.js';
import {
  resolveModelCapacity,
  resolveObservedModelSpecByEnum,
  stripOrchestratorWrapper,
} from './model-catalog.js';
import {
  formatCompactTokenNumber,
  formatThousandsTokens,
  isPositiveSafeInt,
  isStepCompleted,
} from './step-parser.js';

interface ClassifiedContextSlot {
  slotKey: string;
  role: HudContextStageRole;
  modelId: string;
  displayName: string;
  shortLabel: string;
  compactLabel: string;
  capacityTokens: number;
  isFallbackModel: boolean;
  hasExplicitEvidence: boolean;
}

interface StageAccumulator {
  slot: ClassifiedContextSlot;
  latestStep?: ComputeHudMetricsInput['steps'][number];
  latestPrompt: number;
  peakContextTokens: number;
  explicitCapacity?: number;
  compactionCount?: number;
}

const COMPACT_MODEL_LABEL_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^gemini-4-carbon/, 'Carbon', 'C'],
  [/^gemini-4-argon/, 'Argon', 'A'],
  [/^gemini-4-neon/, 'Neon', 'N'],
  [/^gemini-4-hydrogen/, 'Hydrogen', 'H'],
  [/^gemini-(?:[\d.]+-)?pro|^gemini-pro/, 'Pro', 'P'],
  [/^gemini-(?:[\d.]+-)?flash|^gemini-flash/, 'Flash', 'F'],
  [/^claude-(?:.*-)?opus/, 'Opus', 'O'],
  [/^claude-(?:.*-)?sonnet/, 'Sonnet', 'S'],
  [/^claude-(?:.*-)?haiku/, 'Haiku', 'H'],
  [/^gpt-oss/, 'GPT-OSS', 'G'],
];

const MODEL_CODENAME_NOISE_WORDS = new Set([
  'orchestrator', 'worker', 'coordinator', 'default', 'preview', 'trial',
  'exp', 'experimental', 'thinking', 'latest', 'high', 'medium', 'low',
  'minimal', 'max', 'extra', 'xhigh', 'xlow', 'extrahigh', 'extralow',
  'tiered', 'control', 'safety', 'fast', 'batch', 'model', 'models', 'placeholder',
]);

const LEADING_PROVIDER_PREFIX_RE = /^(?:models|google|anthropic|openai|meta|xai|mistral|deepseek|alibaba|moonshot|zhipu)\//i;
const TRAILING_EFFORT_PAREN_RE =
  /\s*[（(]\s*(?:extra[\s-]?high|extra[\s-]?low|x[\s-]?high|x[\s-]?low|high|medium|low|minimal|max|extra|thinking|preview|trial|experimental|高|中|低|思考)\s*[）)]$/i;
const TRAILING_EFFORT_WORD_RE =
  /\s+(?:extra[\s-]?high|extra[\s-]?low|x[\s-]?high|x[\s-]?low|high|medium|low|minimal|max|thinking|preview|trial|experimental)$/i;

function titleCaseToken(token: string): string {
  if (!token) return token;
  if (/^(?:gpt|oss|glm|vl|ai|xl)$/i.test(token)) return token.toUpperCase();
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function cleanDisplayCandidate(raw: string): string {
  let text = raw.trim();
  if (!text) return '';
  text = text
    .replace(/^Orchestrator\s*[（(]\s*([^）)]+?)\s*[）)]$/i, '$1')
    .replace(/^Orchestrator(?:\s*[:·•/-]\s*|\s+)/i, '')
    .replace(/\s*[（(]\s*Orchestrator\s*[）)]$/i, '')
    .trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(TRAILING_EFFORT_PAREN_RE, '').replace(TRAILING_EFFORT_WORD_RE, '').trim();
    if (!next || next === text) break;
    text = next;
  }
  return text;
}

function extractGeminiCodename(rawId: string, cleanedDisplay: string): string | null {
  const fromId = rawId.match(/^gemini-(?:[1-9]\d*(?:\.\d+)?-)?([a-z][a-z0-9]*)/);
  if (fromId?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromId[1])) {
    return titleCaseToken(fromId[1]);
  }
  const fromDisplay = cleanedDisplay.match(/^gemini(?:\s+[1-9]\d*(?:\.\d+)?)?\s+([a-z][a-z0-9]*)\b/i);
  if (fromDisplay?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromDisplay[1].toLowerCase())) {
    return titleCaseToken(fromDisplay[1]);
  }
  return null;
}

function extractClaudeTier(rawId: string, cleanedDisplay: string): string | null {
  const fromId = rawId.match(/^claude-(?:[\d.]+-)?([a-z]{3,16})(?:-[\d.]+|-|$)/);
  if (fromId?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromId[1])) {
    return titleCaseToken(fromId[1]);
  }
  const fromDisplay = cleanedDisplay.match(/^claude(?:\s+[\d.]+)?\s+([a-z]{3,16})\b/i);
  if (fromDisplay?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromDisplay[1].toLowerCase())) {
    return titleCaseToken(fromDisplay[1]);
  }
  return null;
}

function fitWholeWords(text: string, maxChars = 14, maxSingleWord = 16): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= 1) {
    return trimmed.length <= maxSingleWord ? trimmed : `${trimmed.slice(0, maxSingleWord - 1)}…`;
  }
  let acc = '';
  for (const w of words) {
    const candidate = acc ? `${acc} ${w}` : w;
    if (candidate.length <= maxChars) {
      acc = candidate;
    } else {
      break;
    }
  }
  if (acc) return acc;
  const first = words[0]!;
  return first.length <= maxSingleWord ? first : `${first.slice(0, maxSingleWord - 1)}…`;
}

function buildCompactModelLabel(modelId: string, displayName: string): { shortLabel: string; compactLabel: string } {
  const lower = modelId.trim().replace(LEADING_PROVIDER_PREFIX_RE, '').toLowerCase();
  for (const [pattern, shortLabel, compactLabel] of COMPACT_MODEL_LABEL_RULES) {
    if (pattern.test(lower)) return { shortLabel, compactLabel };
  }
  const cleanedDisplay = cleanDisplayCandidate(displayName);
  const geminiCode = extractGeminiCodename(lower, cleanedDisplay);
  if (geminiCode) {
    return { shortLabel: geminiCode, compactLabel: geminiCode.charAt(0).toUpperCase() };
  }
  const claudeTier = extractClaudeTier(lower, cleanedDisplay);
  if (claudeTier) {
    return { shortLabel: claudeTier, compactLabel: claudeTier.charAt(0).toUpperCase() };
  }
  const dynamicGpt = lower.match(/^gpt-([4-9](?:\.\d+)?)/);
  if (dynamicGpt?.[1]) {
    return { shortLabel: `GPT-${dynamicGpt[1]}`, compactLabel: 'G' };
  }
  const cleaned = cleanedDisplay || modelId.trim() || 'Model';
  const shortLabel = fitWholeWords(cleaned);
  const compactLabel = shortLabel.match(/[A-Za-z0-9]/)?.[0]?.toUpperCase() || 'M';
  return { shortLabel, compactLabel };
}

function buildOrchestratorSlotKey(role: 'planner' | 'executor', modelId: string): string {
  const lower = (modelId || '').toLowerCase();
  const g4Match = lower.match(/^gemini-(?:[4-9](?:\.\d+)?)-([a-z][a-z0-9]*)/);
  if (g4Match?.[1]) return `orchestrator:${g4Match[1]}`;
  if (lower === 'gemini-3.8-flash' || /^gemini-(?:[\d.]+-)?flash$/.test(lower)) {
    return 'orchestrator:flash';
  }
  const slug = lower.replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug ? `orchestrator:${slug}` : `orchestrator:${role}`;
}

function createPendingPlannerSlot(params: {
  planModelEnum?: number;
  plannerModelName?: string;
  inputPlannerSlot?: ClassifiedContextSlot | null;
  capacityTokens: number;
  isFallbackModel: boolean;
}): ClassifiedContextSlot {
  const fromEnum = resolveObservedModelSpecByEnum(params.planModelEnum);
  if (fromEnum && fromEnum.modelId !== 'unknown-model') {
    const { shortLabel, compactLabel } = buildCompactModelLabel(fromEnum.modelId, fromEnum.displayName);
    return {
      slotKey: buildOrchestratorSlotKey('planner', fromEnum.modelId),
      role: 'planner',
      modelId: fromEnum.modelId,
      displayName: fromEnum.displayName,
      shortLabel,
      compactLabel,
      capacityTokens: fromEnum.capacityTokens,
      isFallbackModel: fromEnum.isFallback,
      hasExplicitEvidence: true,
    };
  }
  if (
    params.inputPlannerSlot &&
    params.inputPlannerSlot.role === 'planner' &&
    params.inputPlannerSlot.hasExplicitEvidence &&
    params.inputPlannerSlot.modelId !== 'pending' &&
    params.inputPlannerSlot.modelId !== 'unknown'
  ) {
    return params.inputPlannerSlot;
  }
  if (params.plannerModelName && params.plannerModelName.trim()) {
    const fromName = resolveModelCapacity(params.plannerModelName);
    if (fromName.modelId !== 'unknown-model') {
      const { shortLabel, compactLabel } = buildCompactModelLabel(fromName.modelId, fromName.displayName);
      return {
        slotKey: buildOrchestratorSlotKey('planner', fromName.modelId),
        role: 'planner',
        modelId: fromName.modelId,
        displayName: fromName.displayName,
        shortLabel,
        compactLabel,
        capacityTokens: fromName.capacityTokens,
        isFallbackModel: fromName.isFallback,
        hasExplicitEvidence: true,
      };
    }
  }
  return {
    slotKey: 'orchestrator:planner_pending',
    role: 'planner',
    modelId: 'pending',
    displayName: '',
    shortLabel: '',
    compactLabel: '',
    capacityTokens: params.capacityTokens,
    isFallbackModel: true,
    hasExplicitEvidence: false,
  };
}

function createPendingExecutorSlot(params: {
  executionModelEnum?: number;
  capacityTokens: number;
  isFallbackModel: boolean;
}): ClassifiedContextSlot {
  const fromEnum = resolveObservedModelSpecByEnum(params.executionModelEnum);
  if (fromEnum && fromEnum.modelId !== 'unknown-model') {
    const { shortLabel, compactLabel } = buildCompactModelLabel(fromEnum.modelId, fromEnum.displayName);
    return {
      slotKey: buildOrchestratorSlotKey('executor', fromEnum.modelId),
      role: 'executor',
      modelId: fromEnum.modelId,
      displayName: fromEnum.displayName,
      shortLabel,
      compactLabel,
      capacityTokens: fromEnum.capacityTokens,
      isFallbackModel: fromEnum.isFallback,
      hasExplicitEvidence: true,
    };
  }
  return {
    slotKey: 'orchestrator:executor_pending',
    role: 'executor',
    modelId: 'pending',
    displayName: '',
    shortLabel: '',
    compactLabel: '',
    capacityTokens: params.capacityTokens,
    isFallbackModel: params.isFallbackModel,
    hasExplicitEvidence: false,
  };
}

function sanitizeExecMetaPlannerModelName(
  name: string | undefined,
  executionModelEnum: number | undefined,
  planRewritten: boolean,
): string | undefined {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || planRewritten) return undefined;
  const execSpec = executionModelEnum !== undefined ? resolveObservedModelSpecByEnum(executionModelEnum) : null;
  if (execSpec) {
    const trimmedSlotKey = buildOrchestratorSlotKey('planner', trimmed);
    if (
      trimmedSlotKey === buildOrchestratorSlotKey('executor', execSpec.modelId) ||
      trimmedSlotKey === buildOrchestratorSlotKey('planner', execSpec.modelId)
    ) {
      return undefined;
    }
  }
  return trimmed;
}

function classifyContextModelSlot(params: {
  responseModel?: string;
  modelDisplayName?: string;
  plannerModelName?: string;
  stepModelName?: string;
  modelEnum?: number;
  planModelEnum?: number;
  executionModelEnum?: number;
  fallbackInputModelId?: string;
  hasPriorOrchestrator?: boolean;
}): ClassifiedContextSlot {
  const responseModel = (params.responseModel || '').trim();
  const modelDisplayName = (params.modelDisplayName || '').trim();
  const plannerModelName = (params.plannerModelName || '').trim();
  const stepModelName = (params.stepModelName || '').trim();
  const modelEnum = isPositiveSafeInt(params.modelEnum) ? params.modelEnum : undefined;
  const planModelEnum = isPositiveSafeInt(params.planModelEnum) ? params.planModelEnum : undefined;
  const executionModelEnum = isPositiveSafeInt(params.executionModelEnum) ? params.executionModelEnum : undefined;
  const fallbackInputModelId = (params.fallbackInputModelId || '').trim();
  const combinedRaw = [responseModel, modelDisplayName, plannerModelName, stepModelName].filter(Boolean).join(' ');
  const hasStepRaw = Boolean(combinedRaw || modelEnum !== undefined);

  const hasPlanExecuteProtocol = Boolean(executionModelEnum && executionModelEnum > 0);
  const matchesProtocolExecutor = Boolean(
    hasPlanExecuteProtocol &&
      modelEnum !== undefined &&
      modelEnum === executionModelEnum &&
      (planModelEnum === undefined || executionModelEnum !== planModelEnum)
  );
  const matchesProtocolPlanner = Boolean(
    hasPlanExecuteProtocol &&
      modelEnum !== undefined &&
      planModelEnum !== undefined &&
      modelEnum === planModelEnum
  );

  const displayOrch = stripOrchestratorWrapper(modelDisplayName);
  const stepOrch = stripOrchestratorWrapper(stepModelName);
  const plannerOrch = stripOrchestratorWrapper(plannerModelName);
  const fallbackOrch = stripOrchestratorWrapper(fallbackInputModelId);

  const isLegacyWorker =
    /^gemini-flash-worker(?:-agy)?$/i.test(responseModel) ||
    /^gemini-flash-worker(?:-agy)?$/i.test(plannerModelName) ||
    /^gemini-flash-worker(?:-agy)?$/i.test(stepModelName) ||
    (!hasStepRaw && /^gemini-flash-worker(?:-agy)?$/i.test(fallbackInputModelId));

  const isTrailingOrchestratorExecutor =
    displayOrch.isTrailingSuffix || stepOrch.isTrailingSuffix;

  const isLegacyPlanner =
    /\bgemini-pro-orchestrator\b/i.test(combinedRaw) ||
    (displayOrch.isOrchestrator && !displayOrch.isTrailingSuffix) ||
    (plannerOrch.isOrchestrator && !plannerOrch.isTrailingSuffix) ||
    (stepOrch.isOrchestrator && !stepOrch.isTrailingSuffix);

  const isFallbackPlanner =
    !hasStepRaw &&
    ((fallbackOrch.isOrchestrator && !fallbackOrch.isTrailingSuffix) ||
      /\bgemini-pro-orchestrator\b/i.test(fallbackInputModelId));

  const isFallbackExecutor =
    !hasStepRaw &&
    (fallbackOrch.isTrailingSuffix || /^gemini-flash-worker(?:-agy)?$/i.test(fallbackInputModelId));

  const enumSpec = resolveObservedModelSpecByEnum(modelEnum);
  const execEnumSpec = hasPlanExecuteProtocol ? resolveObservedModelSpecByEnum(executionModelEnum) : null;
  const planEnumSpec = hasPlanExecuteProtocol ? resolveObservedModelSpecByEnum(planModelEnum) : null;

  // 解析真实底层物理模型（完全消除硬编码 Argon / Carbon / gemini-4-* 拼接）
  const resolveUnderlyingSpec = (): ReturnType<typeof resolveModelCapacity> | null => {
    if (isLegacyWorker || isTrailingOrchestratorExecutor) {
      if (displayOrch.isTrailingSuffix && displayOrch.inner) {
        return resolveModelCapacity(displayOrch.inner);
      }
      if (stepOrch.isTrailingSuffix && stepOrch.inner) {
        return resolveModelCapacity(stepOrch.inner);
      }
      if (modelDisplayName && !/^gemini-flash-worker(?:-agy)?$/i.test(modelDisplayName)) {
        return resolveModelCapacity(modelDisplayName);
      }
      if (enumSpec && enumSpec.modelId !== 'unknown-model') {
        return enumSpec;
      }
      const workerRef = responseModel || plannerModelName || stepModelName || fallbackInputModelId;
      return workerRef ? resolveModelCapacity(workerRef) : null;
    }

    const candidates: Array<string | undefined> = [];
    if (modelDisplayName && (!displayOrch.isOrchestrator || Boolean(displayOrch.inner))) {
      candidates.push(modelDisplayName);
    }
    const isOpaqueOrchestratorId = /^gemini-pro-orchestrator$/i.test(responseModel);
    if (responseModel && !isOpaqueOrchestratorId) {
      candidates.push(responseModel);
    }
    for (const c of candidates) {
      if (!c) continue;
      const spec = resolveModelCapacity(c);
      if (spec.modelId !== 'unknown-model' && spec.modelId !== 'orchestrator') {
        return spec;
      }
    }
    if (enumSpec && enumSpec.modelId !== 'unknown-model') {
      return enumSpec;
    }
    for (const c of [
      isOpaqueOrchestratorId ? responseModel : undefined,
      plannerModelName && (!plannerOrch.isOrchestrator || Boolean(plannerOrch.inner)) ? plannerModelName : undefined,
      stepModelName && (!stepOrch.isOrchestrator || Boolean(stepOrch.inner)) ? stepModelName : undefined,
      !hasStepRaw && fallbackInputModelId && (!fallbackOrch.isOrchestrator || Boolean(fallbackOrch.inner))
        ? fallbackInputModelId
        : undefined,
    ]) {
      if (!c) continue;
      const spec = resolveModelCapacity(c);
      if (spec.modelId !== 'unknown-model' && spec.modelId !== 'orchestrator') {
        return spec;
      }
    }
    return null;
  };

  const spec = resolveUnderlyingSpec();

  // 裸 "Orchestrator" 且无任何模型证据 -> 中性待介入规划槽位（绝不伪造 Argon 或 Carbon）
  if (!spec || spec.modelId === 'unknown-model') {
    const fallbackCap = resolveModelCapacity('');
    if (isLegacyPlanner || isFallbackPlanner || hasPlanExecuteProtocol) {
      return createPendingPlannerSlot({
        planModelEnum,
        plannerModelName,
        capacityTokens: fallbackCap.capacityTokens,
        isFallbackModel: true,
      });
    }
    if (isLegacyWorker || isTrailingOrchestratorExecutor || isFallbackExecutor) {
      return createPendingExecutorSlot({
        executionModelEnum,
        capacityTokens: fallbackCap.capacityTokens,
        isFallbackModel: true,
      });
    }
    return {
      slotKey: 'model:unknown',
      role: 'model',
      modelId: 'unknown',
      displayName: '—',
      shortLabel: '',
      compactLabel: '',
      capacityTokens: fallbackCap.capacityTokens,
      isFallbackModel: true,
      hasExplicitEvidence: false,
    };
  }

  const matchesProtocolExecutorByModelId = Boolean(
    hasPlanExecuteProtocol &&
      !matchesProtocolPlanner &&
      !isLegacyPlanner &&
      execEnumSpec &&
      execEnumSpec.modelId === spec.modelId &&
      (!planEnumSpec || planEnumSpec.modelId !== spec.modelId)
  );

  const isExecutorRole =
    matchesProtocolExecutor ||
    matchesProtocolExecutorByModelId ||
    isLegacyWorker ||
    isTrailingOrchestratorExecutor ||
    isFallbackExecutor ||
    Boolean(
      params.hasPriorOrchestrator &&
        !hasPlanExecuteProtocol &&
        !isLegacyPlanner &&
        !matchesProtocolPlanner &&
        (spec.modelId === 'gemini-4-hydrogen' || spec.modelId === 'gemini-3.8-flash')
    );

  if (isExecutorRole) {
    const resolvedDisplayName = modelDisplayName || stepModelName || spec.displayName;
    const { shortLabel, compactLabel } = buildCompactModelLabel(spec.modelId, resolvedDisplayName);
    return {
      slotKey: buildOrchestratorSlotKey('executor', spec.modelId),
      role: 'executor',
      modelId: spec.modelId,
      displayName: resolvedDisplayName,
      shortLabel,
      compactLabel,
      capacityTokens: spec.capacityTokens,
      isFallbackModel: spec.isFallback,
      hasExplicitEvidence: true,
    };
  }

  const isPlannerRole =
    matchesProtocolPlanner ||
    hasPlanExecuteProtocol ||
    isLegacyPlanner ||
    isFallbackPlanner;

  if (isPlannerRole) {
    const resolvedDisplayName = modelDisplayName || stepModelName || spec.displayName;
    const { shortLabel, compactLabel } = buildCompactModelLabel(spec.modelId, resolvedDisplayName);
    return {
      slotKey: buildOrchestratorSlotKey('planner', spec.modelId),
      role: 'planner',
      modelId: spec.modelId,
      displayName: resolvedDisplayName,
      shortLabel,
      compactLabel,
      capacityTokens: spec.capacityTokens,
      isFallbackModel: spec.isFallback,
      hasExplicitEvidence: true,
    };
  }

  const resolvedDisplayName = modelDisplayName || spec.displayName;
  const { shortLabel, compactLabel } = buildCompactModelLabel(spec.modelId, resolvedDisplayName);
  return {
    slotKey: `model:${spec.modelId}`,
    role: 'model',
    modelId: spec.modelId,
    displayName: resolvedDisplayName,
    shortLabel,
    compactLabel,
    capacityTokens: spec.capacityTokens,
    isFallbackModel: spec.isFallback,
    hasExplicitEvidence: true,
  };
}

function createStageSnapshot(
  acc: StageAccumulator,
  isActive: boolean,
  inheritedExplicitCapacity?: number,
  section?: 'primary' | 'history'
): HudModelContextStage {
  const hasUsageData = Boolean(acc.latestStep);
  const effectiveExplicitCap = acc.explicitCapacity ?? inheritedExplicitCapacity;
  const capacityTokens = effectiveExplicitCap ?? acc.slot.capacityTokens;
  const capacityTokensCompact = effectiveExplicitCap !== undefined
    ? formatCompactTokenNumber(effectiveExplicitCap)
    : `~${formatCompactTokenNumber(capacityTokens)}`;
  const capacitySource: HudCapacitySource = effectiveExplicitCap !== undefined
    ? 'explicit'
    : acc.slot.isFallbackModel
    ? 'unknown'
    : 'reference';
  const usedTokens = hasUsageData ? acc.latestPrompt : 0;
  const usedRatio = hasUsageData && capacityTokens > 0 ? usedTokens / capacityTokens : 0;
  return {
    slotKey: acc.slot.slotKey,
    role: acc.slot.role,
    ...(section ? { section } : {}),
    modelId: acc.slot.modelId,
    modelDisplayName: acc.slot.displayName,
    shortLabel: acc.slot.shortLabel,
    compactLabel: acc.slot.compactLabel,
    hasUsageData,
    isActive,
    ...(acc.compactionCount && acc.compactionCount > 0 ? { compactionCount: acc.compactionCount } : {}),
    usedTokens,
    usedTokensCompact: formatCompactTokenNumber(usedTokens),
    usedTokensFormatted: formatThousandsTokens(usedTokens),
    peakContextTokens: acc.peakContextTokens,
    peakContextCompact: formatCompactTokenNumber(acc.peakContextTokens),
    peakContextFormatted: formatThousandsTokens(acc.peakContextTokens),
    capacityTokens,
    capacityTokensCompact,
    isFallbackCapacity: effectiveExplicitCap === undefined,
    capacitySource,
    usedRatio,
    usedRatioFormatted: compactPercent(usedRatio),
  };
}

export interface LiveHudContextInfo {
  latestSessionTurn: number;
  latestTurnRunning: boolean;
  trailingActiveModelStep?: {
    step: ComputeHudMetricsInput['steps'][number];
    turnIndex: number;
  };
}

export function resolveContextStagesAndActiveSlot(
  usageContextEntries: ReadonlyArray<{ step: ComputeHudMetricsInput['steps'][number]; prompt: number; turnIndex?: number }>,
  input: ComputeHudMetricsInput,
  compactionContextEntries: ReadonlyArray<{
    step: ComputeHudMetricsInput['steps'][number];
    precedingUsageIndex: number;
    turnIndex: number;
  }> = [],
  liveContext?: LiveHudContextInfo
): {
  latestStep?: ComputeHudMetricsInput['steps'][number];
  latestUsageStep?: ComputeHudMetricsInput['steps'][number];
  latestGenMeta?: ParsedGenMetadata;
  sessionPeakContextTokens: number;
  activeStage: HudModelContextStage;
  hasExplicitModelEvidence: boolean;
  isMultiModel: boolean;
  isOrchestrator: boolean;
  modelStages?: HudModelContextStage[];
  defaultFallbackModel: string;
} {
  const trimmedInputModel = typeof input.modelId === 'string' ? input.modelId.trim() : '';
  const inputAsStandaloneSlot = trimmedInputModel
    ? classifyContextModelSlot({ fallbackInputModelId: trimmedInputModel })
    : null;
  const inputOrch = stripOrchestratorWrapper(trimmedInputModel);
  const inputIsOrchestrator = Boolean(
    trimmedInputModel &&
      (inputOrch.isOrchestrator ||
        /\bgemini-pro-orchestrator\b|^gemini-flash-worker(?:-agy)?$/i.test(trimmedInputModel))
  );
  const inputExplicitCapacity = isPositiveSafeInt(input.modelCapacity) ? input.modelCapacity : undefined;
  const rawExecMetaPlanEnum = isPositiveSafeInt(input.executorMetadata?.planModelEnum)
    ? input.executorMetadata!.planModelEnum
    : undefined;
  const execMetaExecEnum = isPositiveSafeInt(input.executorMetadata?.executionModelEnum)
    ? input.executorMetadata!.executionModelEnum
    : undefined;
  const execMetaPlanRewritten =
    rawExecMetaPlanEnum !== undefined && execMetaExecEnum !== undefined && rawExecMetaPlanEnum === execMetaExecEnum;
  const execMetaPlanEnum = execMetaPlanRewritten ? undefined : rawExecMetaPlanEnum;
  const execMetaPlannerModelName = sanitizeExecMetaPlannerModelName(
    input.executorMetadata?.plannerModelName,
    execMetaExecEnum,
    execMetaPlanRewritten,
  );
  const executorExplicitCap =
    (isPositiveSafeInt(input.executorMetadata?.checkpointMaxTokenLimit)
      ? input.executorMetadata!.checkpointMaxTokenLimit
      : undefined) ??
    (isPositiveSafeInt(input.executorMetadata?.maxContextTokens)
      ? input.executorMetadata!.maxContextTokens
      : undefined);

  const buildHistoricalSlotKeys = (
    enums: ReadonlyArray<number> | undefined,
    names?: ReadonlyArray<string> | undefined
  ): Set<string> => {
    const keys = new Set<string>();
    if (enums) {
      for (const e of enums) {
        if (!isPositiveSafeInt(e)) continue;
        const spec = resolveObservedModelSpecByEnum(e);
        if (spec && spec.modelId !== 'unknown-model') {
          keys.add(buildOrchestratorSlotKey('planner', spec.modelId));
        }
      }
    }
    if (names) {
      for (const name of names) {
        const trimmed = typeof name === 'string' ? name.trim() : '';
        if (!trimmed) continue;
        const spec = resolveModelCapacity(trimmed);
        if (spec.modelId !== 'unknown-model' && spec.modelId !== 'orchestrator') {
          keys.add(buildOrchestratorSlotKey('planner', spec.modelId));
        }
      }
    }
    return keys;
  };
  const historicalPlannerKeys = buildHistoricalSlotKeys(
    input.executorMetadata?.historicalPlanModelEnums,
    input.executorMetadata?.historicalPlannerModelNames
  );
  const historicalExecutorKeys = buildHistoricalSlotKeys(
    input.executorMetadata?.historicalExecutionModelEnums
  );

  if (usageContextEntries.length === 0) {
    const emptyPlanEnum = input.genMetadata?.planModelEnum ?? execMetaPlanEnum;
    const emptyExecEnum = input.genMetadata?.executionModelEnum ?? execMetaExecEnum;
    const emptySlot = classifyContextModelSlot({
      responseModel: input.genMetadata?.responseModel,
      modelDisplayName: input.genMetadata?.modelDisplayName,
      plannerModelName: input.genMetadata?.plannerModelName ?? execMetaPlannerModelName,
      modelEnum: input.genMetadata?.modelEnum ?? emptyPlanEnum,
      planModelEnum: emptyPlanEnum,
      executionModelEnum: emptyExecEnum,
      fallbackInputModelId: trimmedInputModel,
    });
    const emptyExplicitCap = [
      input.genMetadata?.maxContextTokens,
      executorExplicitCap,
      inputExplicitCapacity,
    ].find(isPositiveSafeInt);
    const emptyAcc: StageAccumulator = {
      slot: emptySlot,
      latestStep: undefined,
      latestPrompt: 0,
      peakContextTokens: 0,
      explicitCapacity: emptyExplicitCap,
    };
    const isOrchestrator =
      emptySlot.role === 'planner' ||
      emptySlot.role === 'executor' ||
      Boolean(emptyExecEnum && emptyExecEnum > 0) ||
      inputIsOrchestrator;
    if (isOrchestrator) {
      const pair: StageAccumulator[] = [];
      let historyModelAcc: StageAccumulator | undefined;
      if (emptySlot.role === 'executor') {
        const plannerSlot = createPendingPlannerSlot({
          planModelEnum: emptyPlanEnum,
          plannerModelName: input.genMetadata?.plannerModelName ?? execMetaPlannerModelName,
          inputPlannerSlot: inputAsStandaloneSlot?.role === 'planner' ? inputAsStandaloneSlot : null,
          capacityTokens: emptySlot.capacityTokens,
          isFallbackModel: emptySlot.isFallbackModel,
        });
        pair.push({ slot: plannerSlot, latestPrompt: 0, peakContextTokens: 0, explicitCapacity: emptyExplicitCap });
        pair.push(emptyAcc);
      } else if (emptySlot.role === 'planner') {
        pair.push(emptyAcc);
        const pendingExecSlot = createPendingExecutorSlot({
          executionModelEnum: emptyExecEnum,
          capacityTokens: emptySlot.capacityTokens,
          isFallbackModel: emptySlot.isFallbackModel,
        });
        const sameAsPlanner =
          (pendingExecSlot.modelId !== 'pending' && pendingExecSlot.modelId === emptySlot.modelId) ||
          (!emptyExecEnum && emptySlot.shortLabel === 'Hydrogen');
        if (!sameAsPlanner) {
          pair.push({
            slot: pendingExecSlot,
            latestPrompt: 0,
            peakContextTokens: 0,
            explicitCapacity: emptyExplicitCap,
          });
        }
      } else {
        const plannerSlot = createPendingPlannerSlot({
          planModelEnum: emptyPlanEnum,
          plannerModelName: input.genMetadata?.plannerModelName ?? execMetaPlannerModelName,
          inputPlannerSlot: inputAsStandaloneSlot?.role === 'planner' ? inputAsStandaloneSlot : null,
          capacityTokens: emptySlot.capacityTokens,
          isFallbackModel: emptySlot.isFallbackModel,
        });
        // 空对话未有 DB / DOM 明确上限时，严禁把参考容量写入 explicitCapacity（保持 ~ 前缀）
        pair.push({
          slot: plannerSlot,
          latestPrompt: 0,
          peakContextTokens: 0,
          explicitCapacity: emptyExplicitCap,
        });
        const pendingExecSlot = createPendingExecutorSlot({
          executionModelEnum: emptyExecEnum,
          capacityTokens: plannerSlot.capacityTokens,
          isFallbackModel: plannerSlot.isFallbackModel,
        });
        const sameAsPlanner =
          (pendingExecSlot.modelId !== 'pending' && pendingExecSlot.modelId === plannerSlot.modelId) ||
          (!emptyExecEnum && plannerSlot.shortLabel === 'Hydrogen');
        if (!sameAsPlanner) {
          pair.push({
            slot: pendingExecSlot,
            latestPrompt: 0,
            peakContextTokens: 0,
            explicitCapacity: emptyExplicitCap,
          });
        }
        if (
          emptySlot.hasExplicitEvidence &&
          emptySlot.modelId !== 'unknown' &&
          !pair.some((a) => a.slot.modelId === emptySlot.modelId)
        ) {
          historyModelAcc = emptyAcc;
        }
      }
      const fallbackTargetAcc = pair[0] ?? emptyAcc;
      for (const cpEntry of compactionContextEntries) {
        const cpGen = cpEntry.step.generation;
        let targetAcc: StageAccumulator | undefined;
        if (
          cpGen?.responseModel ||
          cpGen?.modelDisplayName ||
          cpGen?.plannerModelName ||
          cpGen?.modelEnum ||
          cpEntry.step.modelName
        ) {
          const cpSlot = classifyContextModelSlot({
            responseModel: cpGen?.responseModel,
            modelDisplayName: cpGen?.modelDisplayName,
            plannerModelName: cpGen?.plannerModelName,
            stepModelName: cpEntry.step.modelName,
            modelEnum: cpGen?.modelEnum,
            planModelEnum: cpGen?.planModelEnum ?? emptyPlanEnum,
            executionModelEnum: cpGen?.executionModelEnum ?? emptyExecEnum,
            hasPriorOrchestrator: true,
          });
          if (cpSlot.hasExplicitEvidence && cpSlot.modelId !== 'unknown') {
            targetAcc =
              pair.find((a) => a.slot.slotKey === cpSlot.slotKey || a.slot.modelId === cpSlot.modelId) ??
              (historyModelAcc &&
              (historyModelAcc.slot.slotKey === cpSlot.slotKey || historyModelAcc.slot.modelId === cpSlot.modelId)
                ? historyModelAcc
                : undefined);
          }
        }
        const resolved = targetAcc ?? (emptySlot.role === 'model' && historyModelAcc ? historyModelAcc : fallbackTargetAcc);
        resolved.compactionCount = (resolved.compactionCount ?? 0) + 1;
      }
      const stages = [
        ...pair.map((acc) => createStageSnapshot(acc, acc.slot.slotKey === emptySlot.slotKey, emptyExplicitCap, 'primary')),
        ...(historyModelAcc
          ? [createStageSnapshot(historyModelAcc, historyModelAcc.slot.slotKey === emptySlot.slotKey, undefined, 'primary')]
          : []),
      ];
      const activeStage = stages.find((s) => s.isActive) ?? stages[0]!;
      return {
        latestStep: undefined,
        latestUsageStep: undefined,
        latestGenMeta: input.genMetadata,
        sessionPeakContextTokens: 0,
        activeStage,
        hasExplicitModelEvidence: emptySlot.hasExplicitEvidence,
        isMultiModel: stages.length >= 2,
        isOrchestrator: true,
        modelStages: stages.length >= 2 ? stages : undefined,
        defaultFallbackModel: emptySlot.hasExplicitEvidence ? (emptySlot.role === 'model' ? emptySlot.displayName : emptySlot.modelId) : '',
      };
    }
    if (compactionContextEntries.length > 0) {
      emptyAcc.compactionCount = compactionContextEntries.length;
    }
    const activeStage = createStageSnapshot(emptyAcc, true);
    return {
      latestStep: undefined,
      latestUsageStep: undefined,
      latestGenMeta: input.genMetadata,
      sessionPeakContextTokens: 0,
      activeStage,
      hasExplicitModelEvidence: emptySlot.hasExplicitEvidence,
      isMultiModel: false,
      isOrchestrator: false,
      defaultFallbackModel: emptySlot.hasExplicitEvidence ? emptySlot.displayName : '',
    };
  }

  const stageMap = new Map<string, StageAccumulator & { lastSeenSeq: number }>();
  const slotKeyByUsageIndex: string[] = [];
  const orchestratorTurns = new Set<number>();
  const turnPlanExecConfig = new Map<number, { planModelEnum?: number; executionModelEnum?: number }>();
  let sessionPeakContextTokens = 0;
  let latestEntry!: {
    step: ComputeHudMetricsInput['steps'][number];
    slot: ClassifiedContextSlot;
    genMeta?: ParsedGenMetadata;
  };
  let latestPlanModelEnum: number | undefined;
  let latestExecutionModelEnum: number | undefined;
  const lastTurnNum = usageContextEntries[usageContextEntries.length - 1]?.turnIndex ?? 0;
  const execMetaInLatestSessionTurn = lastTurnNum === (liveContext?.latestSessionTurn ?? lastTurnNum);
  const execMetaAppliesToCurrentSession = Boolean(
    execMetaExecEnum &&
      execMetaExecEnum > 0 &&
      (inputIsOrchestrator || !trimmedInputModel)
  );
  const execMetaAppliesToLatestUsageTurn = Boolean(
    execMetaAppliesToCurrentSession && execMetaInLatestSessionTurn
  );
  const execMetaCapAppliesToLatestUsageTurn = Boolean(
    execMetaInLatestSessionTurn &&
      (!execMetaExecEnum || inputIsOrchestrator || !trimmedInputModel)
  );
  const hasAnyExplicitUsageModel = usageContextEntries.some((entry, idx) => {
    const isGlobalLatest = idx === usageContextEntries.length - 1;
    const gm = entry.step.generation ?? (isGlobalLatest ? input.genMetadata : undefined);
    return Boolean(
      gm?.responseModel || gm?.modelDisplayName || gm?.plannerModelName || gm?.modelEnum || entry.step.modelName
    );
  });
  let lastExplicitFallbackModel = '';

  for (let i = 0; i < usageContextEntries.length; i++) {
    const entry = usageContextEntries[i]!;
    const turnIndex = entry.turnIndex ?? 0;
    const isGlobalLatest = i === usageContextEntries.length - 1;
    const stepGenMeta = entry.step.generation ?? (isGlobalLatest ? input.genMetadata : undefined);
    const prevTurnConfig = turnPlanExecConfig.get(turnIndex);
    const stepExecEnum =
      stepGenMeta?.executionModelEnum ??
      prevTurnConfig?.executionModelEnum ??
      (turnIndex === lastTurnNum && execMetaAppliesToLatestUsageTurn ? execMetaExecEnum : undefined);
    const rawStepPlanEnum = stepGenMeta?.planModelEnum;
    const distinctPrevPlanEnum =
      prevTurnConfig?.planModelEnum !== undefined && prevTurnConfig.planModelEnum !== stepExecEnum
        ? prevTurnConfig.planModelEnum
        : undefined;
    const distinctExecMetaPlanEnum =
      execMetaPlanEnum !== undefined && execMetaPlanEnum !== stepExecEnum
        ? execMetaPlanEnum
        : undefined;
    let stepPlanEnum: number | undefined;
    if (rawStepPlanEnum !== undefined && stepExecEnum !== undefined && rawStepPlanEnum === stepExecEnum) {
      // 宿主在执行步会将 gen_metadata.f3.1 改写为当前执行模型枚举（与 f3.60.1 相同）：
      // 优先保留同轮前步或 executor_metadata 中真实的 planModelEnum；若无则校验 DOM 规划模型是否不同，避免把执行步错判为第二个 Planner。
      const execSpec = resolveObservedModelSpecByEnum(stepExecEnum);
      const domSuggestsDifferentPlanner = Boolean(
        inputAsStandaloneSlot &&
          inputAsStandaloneSlot.role === 'planner' &&
          inputAsStandaloneSlot.hasExplicitEvidence &&
          execSpec &&
          inputAsStandaloneSlot.modelId !== execSpec.modelId
      );
      stepPlanEnum =
        distinctPrevPlanEnum ??
        (turnIndex === lastTurnNum || !prevTurnConfig ? distinctExecMetaPlanEnum : undefined) ??
        (domSuggestsDifferentPlanner ? undefined : rawStepPlanEnum);
    } else {
      stepPlanEnum =
        rawStepPlanEnum ??
        prevTurnConfig?.planModelEnum ??
        (turnIndex === lastTurnNum && execMetaAppliesToLatestUsageTurn ? execMetaPlanEnum : undefined);
    }
    if (stepExecEnum && stepExecEnum > 0) {
      const preservedPlanEnum =
        stepPlanEnum !== undefined && stepPlanEnum !== stepExecEnum
          ? stepPlanEnum
          : distinctPrevPlanEnum ?? stepPlanEnum;
      turnPlanExecConfig.set(turnIndex, {
        planModelEnum: preservedPlanEnum,
        executionModelEnum: stepExecEnum,
      });
    }
    const hasStepExplicitModel = Boolean(
      stepGenMeta?.responseModel ||
        stepGenMeta?.modelDisplayName ||
        stepGenMeta?.plannerModelName ||
        stepGenMeta?.modelEnum ||
        entry.step.modelName
    );
    const stepFallbackModel =
      !hasAnyExplicitUsageModel || (isGlobalLatest && !isStepCompleted(entry.step))
        ? trimmedInputModel
        : lastExplicitFallbackModel;
    const slot = classifyContextModelSlot({
      responseModel: stepGenMeta?.responseModel,
      modelDisplayName: stepGenMeta?.modelDisplayName,
      plannerModelName: stepGenMeta?.plannerModelName,
      stepModelName: entry.step.modelName,
      modelEnum: stepGenMeta?.modelEnum,
      planModelEnum: stepPlanEnum,
      executionModelEnum: stepExecEnum,
      fallbackInputModelId: stepFallbackModel,
      hasPriorOrchestrator: orchestratorTurns.has(turnIndex),
    });
    if (hasStepExplicitModel && slot.hasExplicitEvidence && slot.modelId !== 'unknown') {
      lastExplicitFallbackModel = slot.role === 'model' ? slot.displayName : slot.modelId;
    }
    if (slot.role === 'planner' || slot.role === 'executor') {
      orchestratorTurns.add(turnIndex);
    }
    if (isGlobalLatest) {
      latestPlanModelEnum = stepPlanEnum;
      latestExecutionModelEnum = stepExecEnum;
    }
    // 容量优先级：stepGenMeta.maxContextTokens > executorMetadata.checkpointMaxTokenLimit > step.modelMaxTokens > inputExplicitCapacity > 动态目录 > ~200K
    const stepExplicitCap = [
      stepGenMeta?.maxContextTokens,
      execMetaCapAppliesToLatestUsageTurn &&
      (isGlobalLatest || (turnIndex === lastTurnNum && (slot.role === 'planner' || slot.role === 'executor')))
        ? executorExplicitCap
        : undefined,
      entry.step.modelMaxTokens,
      isGlobalLatest ? inputExplicitCapacity : undefined,
    ].find(isPositiveSafeInt);
    const prev = stageMap.get(slot.slotKey);
    stageMap.set(slot.slotKey, {
      slot,
      latestStep: entry.step,
      latestPrompt: entry.prompt,
      peakContextTokens: Math.max(prev?.peakContextTokens ?? 0, entry.prompt),
      explicitCapacity: stepExplicitCap ?? prev?.explicitCapacity,
      ...(prev?.compactionCount ? { compactionCount: prev.compactionCount } : {}),
      lastSeenSeq: i,
    });
    slotKeyByUsageIndex.push(slot.slotKey);
    sessionPeakContextTokens = Math.max(sessionPeakContextTokens, entry.prompt);
    latestEntry = { step: entry.step, slot, genMeta: stepGenMeta };
  }

  for (const cpEntry of compactionContextEntries) {
    let targetSlotKey: string | undefined;
    const cpGen = cpEntry.step.generation;
    const cpTurnCfg = turnPlanExecConfig.get(cpEntry.turnIndex);
    if (
      cpGen?.responseModel ||
      cpGen?.modelDisplayName ||
      cpGen?.plannerModelName ||
      cpGen?.modelEnum ||
      cpEntry.step.modelName
    ) {
      const cpSlot = classifyContextModelSlot({
        responseModel: cpGen?.responseModel,
        modelDisplayName: cpGen?.modelDisplayName,
        plannerModelName: cpGen?.plannerModelName,
        stepModelName: cpEntry.step.modelName,
        modelEnum: cpGen?.modelEnum,
        planModelEnum: cpGen?.planModelEnum ?? cpTurnCfg?.planModelEnum,
        executionModelEnum: cpGen?.executionModelEnum ?? cpTurnCfg?.executionModelEnum,
        hasPriorOrchestrator: orchestratorTurns.has(cpEntry.turnIndex),
      });
      if (cpSlot.hasExplicitEvidence && cpSlot.modelId !== 'unknown') {
        if (stageMap.has(cpSlot.slotKey)) {
          targetSlotKey = cpSlot.slotKey;
        } else {
          const matchedByModelId = [...stageMap.values()].find((a) => a.slot.modelId === cpSlot.modelId);
          if (matchedByModelId) targetSlotKey = matchedByModelId.slot.slotKey;
        }
      }
    }
    if (!targetSlotKey) {
      if (cpEntry.precedingUsageIndex >= 0 && cpEntry.precedingUsageIndex < slotKeyByUsageIndex.length) {
        targetSlotKey = slotKeyByUsageIndex[cpEntry.precedingUsageIndex];
      } else {
        targetSlotKey = slotKeyByUsageIndex[0] ?? latestEntry.slot.slotKey;
      }
    }
    const targetAcc = targetSlotKey ? stageMap.get(targetSlotKey) : undefined;
    if (targetAcc) {
      targetAcc.compactionCount = (targetAcc.compactionCount ?? 0) + 1;
    }
  }

  let effectiveActiveSlotKey = latestEntry.slot.slotKey;
  const activeAcc = stageMap.get(effectiveActiveSlotKey)!;
  const allAccs = [...stageMap.values()];
  const effectivePlanModelEnum = latestPlanModelEnum ?? (execMetaAppliesToCurrentSession ? execMetaPlanEnum : undefined);
  const effectiveExecutionModelEnum =
    latestExecutionModelEnum ?? (execMetaAppliesToCurrentSession ? execMetaExecEnum : undefined);
  const isOrchestrator =
    latestEntry.slot.role === 'planner' ||
    latestEntry.slot.role === 'executor' ||
    Boolean(effectiveExecutionModelEnum && effectiveExecutionModelEnum > 0) ||
    inputIsOrchestrator;

  let orderedEntries: Array<{ acc: StageAccumulator; section: 'primary' | 'history' }>;
  let inheritedOrchCap: number | undefined;
  const hasPendingInputSlot = (accs: ReadonlyArray<StageAccumulator>): boolean =>
    Boolean(
      inputAsStandaloneSlot &&
      inputAsStandaloneSlot.hasExplicitEvidence &&
      inputAsStandaloneSlot.modelId !== 'unknown' &&
      inputAsStandaloneSlot.modelId !== 'pending' &&
      !accs.some(
        (a) => a.slot.slotKey === inputAsStandaloneSlot.slotKey || a.slot.modelId === inputAsStandaloneSlot.modelId
      )
    );
  const findMatchingSlot = (
    accs: ReadonlyArray<StageAccumulator>,
    target: ClassifiedContextSlot
  ): StageAccumulator | undefined =>
    accs.find(
      (a) =>
        a.slot.slotKey === target.slotKey ||
        (target.modelId !== 'unknown' && target.modelId !== 'pending' && a.slot.modelId === target.modelId)
    );
  const resolveTrailingLiveModelSlot = (): { slot: ClassifiedContextSlot; explicitCap?: number } | null => {
    const trailing = liveContext?.trailingActiveModelStep;
    if (!trailing) return null;
    const liveStep = trailing.step;
    const liveGen = liveStep.generation;
    const hasLiveModelEvidence = Boolean(
      liveGen?.responseModel ||
        liveGen?.modelDisplayName ||
        liveGen?.plannerModelName ||
        liveGen?.modelEnum ||
        liveStep.modelName
    );
    if (!hasLiveModelEvidence) return null;
    const liveTurnIdx = trailing.turnIndex;
    const liveTurnCfg = turnPlanExecConfig.get(liveTurnIdx);
    const isCurrentLatestSessionTurn = liveTurnIdx === liveContext!.latestSessionTurn;
    const liveExecEnum =
      liveGen?.executionModelEnum ??
      liveTurnCfg?.executionModelEnum ??
      (execMetaAppliesToCurrentSession && isCurrentLatestSessionTurn ? execMetaExecEnum : undefined);
    const rawLivePlanEnum = liveGen?.planModelEnum;
    const liveDistinctPrevPlan =
      liveTurnCfg?.planModelEnum !== undefined && liveTurnCfg.planModelEnum !== liveExecEnum
        ? liveTurnCfg.planModelEnum
        : undefined;
    const liveDistinctExecMetaPlan =
      execMetaAppliesToCurrentSession &&
      isCurrentLatestSessionTurn &&
      execMetaPlanEnum !== undefined &&
      execMetaPlanEnum !== liveExecEnum
        ? execMetaPlanEnum
        : undefined;
    let livePlanEnum: number | undefined;
    if (rawLivePlanEnum !== undefined && liveExecEnum !== undefined && rawLivePlanEnum === liveExecEnum) {
      const execSpec = resolveObservedModelSpecByEnum(liveExecEnum);
      const domSuggestsDifferentPlanner = Boolean(
        inputAsStandaloneSlot &&
          inputAsStandaloneSlot.role === 'planner' &&
          inputAsStandaloneSlot.hasExplicitEvidence &&
          execSpec &&
          inputAsStandaloneSlot.modelId !== execSpec.modelId
      );
      livePlanEnum =
        liveDistinctPrevPlan ??
        liveDistinctExecMetaPlan ??
        (domSuggestsDifferentPlanner ? undefined : rawLivePlanEnum);
    } else {
      livePlanEnum =
        rawLivePlanEnum ??
        liveTurnCfg?.planModelEnum ??
        (execMetaAppliesToCurrentSession && isCurrentLatestSessionTurn ? execMetaPlanEnum : undefined);
    }
    const slot = classifyContextModelSlot({
      responseModel: liveGen?.responseModel,
      modelDisplayName: liveGen?.modelDisplayName,
      plannerModelName: liveGen?.plannerModelName,
      stepModelName: liveStep.modelName,
      modelEnum: liveGen?.modelEnum,
      planModelEnum: livePlanEnum,
      executionModelEnum: liveExecEnum,
      hasPriorOrchestrator: orchestratorTurns.has(liveTurnIdx),
    });
    const explicitCap = [liveGen?.maxContextTokens, liveStep.modelMaxTokens].find(isPositiveSafeInt);
    return { slot, explicitCap };
  };

  if (isOrchestrator) {
    const planners = allAccs.filter((a) => a.slot.role === 'planner');
    const executors = allAccs.filter((a) => a.slot.role === 'executor');
    const others = allAccs.filter((a) => a.slot.role === 'model');
    inheritedOrchCap =
      [...planners, ...executors].find((a) => a.explicitCapacity !== undefined)?.explicitCapacity ??
      executorExplicitCap;

    if (planners.length === 0) {
      const fallbackPlannerSlot = createPendingPlannerSlot({
        planModelEnum: effectivePlanModelEnum,
        plannerModelName: latestEntry.genMeta?.plannerModelName ?? execMetaPlannerModelName,
        inputPlannerSlot: inputAsStandaloneSlot?.role === 'planner' ? inputAsStandaloneSlot : null,
        capacityTokens: activeAcc.slot.capacityTokens,
        isFallbackModel: activeAcc.slot.isFallbackModel,
      });
      planners.push({
        slot: fallbackPlannerSlot,
        latestPrompt: 0,
        peakContextTokens: 0,
        explicitCapacity: inheritedOrchCap ?? inputExplicitCapacity,
        lastSeenSeq: -1,
      });
    }
    const primaryPlanner = planners[0]!;
    if (executors.length === 0) {
      const pendingExecSlot = createPendingExecutorSlot({
        executionModelEnum: effectiveExecutionModelEnum,
        capacityTokens: primaryPlanner.slot.capacityTokens,
        isFallbackModel: primaryPlanner.slot.isFallbackModel,
      });
      const sameAsAnyPlanner =
        planners.some(
          (p) =>
            p.slot.slotKey === pendingExecSlot.slotKey ||
            (pendingExecSlot.modelId !== 'pending' && p.slot.modelId === pendingExecSlot.modelId)
        ) ||
        (!effectiveExecutionModelEnum && primaryPlanner.slot.shortLabel === 'Hydrogen');
      if (!sameAsAnyPlanner) {
        executors.push({
          slot: pendingExecSlot,
          latestPrompt: 0,
          peakContextTokens: 0,
          explicitCapacity: inheritedOrchCap ?? inputExplicitCapacity,
          lastSeenSeq: -1,
        });
      }
    }

    const peByModelId = new Map<string, StageAccumulator & { lastSeenSeq: number }>();
    for (const pe of [...planners, ...executors]) {
      const modelId = pe.slot.modelId;
      if (modelId && modelId !== 'pending' && modelId !== 'unknown') {
        const existingPe = peByModelId.get(modelId);
        if (!existingPe || (!existingPe.latestStep && Boolean(pe.latestStep))) {
          peByModelId.set(modelId, pe);
        }
      }
    }
    const absorbInto = (
      absorbedTarget: StageAccumulator & { lastSeenSeq: number },
      other: StageAccumulator & { lastSeenSeq: number }
    ) => {
      absorbedTarget.peakContextTokens = Math.max(absorbedTarget.peakContextTokens, other.peakContextTokens);
      if (other.compactionCount && other.compactionCount > 0) {
        absorbedTarget.compactionCount = (absorbedTarget.compactionCount ?? 0) + other.compactionCount;
      }
      if (other.lastSeenSeq > absorbedTarget.lastSeenSeq) {
        absorbedTarget.latestStep = other.latestStep;
        absorbedTarget.latestPrompt = other.latestPrompt;
        if (other.explicitCapacity !== undefined) {
          absorbedTarget.explicitCapacity = other.explicitCapacity;
        }
        absorbedTarget.lastSeenSeq = other.lastSeenSeq;
      } else if (absorbedTarget.explicitCapacity === undefined && other.explicitCapacity !== undefined) {
        absorbedTarget.explicitCapacity = other.explicitCapacity;
      }
      if (other.slot.slotKey === effectiveActiveSlotKey) {
        effectiveActiveSlotKey = absorbedTarget.slot.slotKey;
      }
    };
    const filteredOthersRaw: Array<StageAccumulator & { lastSeenSeq: number }> = [];
    for (const other of others) {
      if (!Boolean(other.latestStep)) continue;
      const absorbedTarget = peByModelId.get(other.slot.modelId);
      if (absorbedTarget) {
        absorbInto(absorbedTarget, other);
        continue;
      }
      const histKey = buildOrchestratorSlotKey('planner', other.slot.modelId);
      const inP = historicalPlannerKeys.has(histKey);
      const inE = historicalExecutorKeys.has(histKey);
      const promotedRole: 'planner' | 'executor' | null =
        inP && !inE ? 'planner' : inE && !inP ? 'executor' : null;
      if (promotedRole) {
        const promotedKey = buildOrchestratorSlotKey(promotedRole, other.slot.modelId);
        const existingPe = [...planners, ...executors].find((pe) => pe.slot.slotKey === promotedKey);
        if (existingPe) {
          absorbInto(existingPe, other);
          continue;
        }
        const promoted: StageAccumulator & { lastSeenSeq: number } = {
          ...other,
          slot: {
            ...other.slot,
            role: promotedRole,
            slotKey: promotedKey,
          },
        };
        if (promotedRole === 'planner') {
          planners.push(promoted);
        } else {
          executors.push(promoted);
        }
        peByModelId.set(other.slot.modelId, promoted);
        if (other.slot.slotKey === effectiveActiveSlotKey) {
          effectiveActiveSlotKey = promotedKey;
        }
        continue;
      }
      filteredOthersRaw.push(other);
    }
    // 吸收可能刚刚填充了 planner/executor 的 explicitCapacity，刷新 inheritedOrchCap 供 pending 槽位继承
    inheritedOrchCap =
      [...planners, ...executors].find((a) => a.explicitCapacity !== undefined)?.explicitCapacity ??
      inheritedOrchCap;
    const filteredOthersSorted: StageAccumulator[] = [...filteredOthersRaw].sort((a, b) => a.lastSeenSeq - b.lastSeenSeq);

    const primaryAccs: StageAccumulator[] = [...planners, ...executors];
    if (hasPendingInputSlot([...primaryAccs, ...filteredOthersSorted]) && inputAsStandaloneSlot) {
      primaryAccs.push({
        slot: inputAsStandaloneSlot,
        latestPrompt: 0,
        peakContextTokens: 0,
        explicitCapacity: inputExplicitCapacity,
      });
    }
    const trailingLiveOrch = resolveTrailingLiveModelSlot();
    if (trailingLiveOrch) {
      const matched = findMatchingSlot([...primaryAccs, ...filteredOthersSorted], trailingLiveOrch.slot);
      if (matched) {
        effectiveActiveSlotKey = matched.slot.slotKey;
      } else if (trailingLiveOrch.slot.hasExplicitEvidence && trailingLiveOrch.slot.modelId !== 'unknown') {
        const pendingLiveAcc: StageAccumulator = {
          slot: trailingLiveOrch.slot,
          latestStep: undefined,
          latestPrompt: 0,
          peakContextTokens: 0,
          ...(trailingLiveOrch.explicitCap !== undefined ? { explicitCapacity: trailingLiveOrch.explicitCap } : {}),
        };
        if (trailingLiveOrch.slot.role === 'planner' || trailingLiveOrch.slot.role === 'executor') {
          primaryAccs.push(pendingLiveAcc);
        } else {
          filteredOthersSorted.push(pendingLiveAcc);
        }
        effectiveActiveSlotKey = trailingLiveOrch.slot.slotKey;
      }
    } else if (liveContext?.latestTurnRunning === true && liveContext.latestSessionTurn > lastTurnNum) {
      const validPlanner = planners.find(
        (p) => p.slot.modelId !== 'unknown' && p.slot.modelId !== 'pending'
      );
      if (validPlanner) {
        effectiveActiveSlotKey = validPlanner.slot.slotKey;
      }
    }
    const allOrchAccs: StageAccumulator[] = [...primaryAccs, ...filteredOthersSorted];
    let cappedAccs: StageAccumulator[];
    if (allOrchAccs.length > 5) {
      const maxOthers = Math.max(0, 5 - primaryAccs.length);
      if (primaryAccs.length >= 5) {
        const tail = primaryAccs.slice(-5);
        const activeInPrimary = primaryAccs.find((a) => a.slot.slotKey === effectiveActiveSlotKey);
        cappedAccs =
          activeInPrimary && !tail.includes(activeInPrimary)
            ? [activeInPrimary, ...tail.slice(1)]
            : tail;
      } else {
        const tailOthers = maxOthers > 0 ? filteredOthersSorted.slice(-maxOthers) : [];
        const activeInOthers = filteredOthersSorted.find((a) => a.slot.slotKey === effectiveActiveSlotKey);
        const keptOthers =
          activeInOthers && !tailOthers.includes(activeInOthers)
            ? maxOthers > 0
              ? [activeInOthers, ...tailOthers.slice(1)]
              : [activeInOthers]
            : tailOthers;
        cappedAccs = [...primaryAccs, ...keptOthers].slice(0, 5);
      }
    } else {
      cappedAccs = allOrchAccs;
    }
    orderedEntries = cappedAccs.map((acc) => ({ acc, section: 'primary' as const }));
  } else {
    const dedupByModelId = new Map<string, StageAccumulator & { lastSeenSeq: number }>();
    const latestOrchRoleByModelId = new Map<
      string,
      { role: 'planner' | 'executor'; slotKey: string; lastSeenSeq: number }
    >();
    for (const acc of allAccs) {
      if (acc.slot.role === 'planner' || acc.slot.role === 'executor') {
        const key = acc.slot.modelId || acc.slot.slotKey;
        const prevOrch = latestOrchRoleByModelId.get(key);
        if (!prevOrch || acc.lastSeenSeq > prevOrch.lastSeenSeq) {
          latestOrchRoleByModelId.set(key, {
            role: acc.slot.role,
            slotKey: acc.slot.slotKey,
            lastSeenSeq: acc.lastSeenSeq,
          });
        }
      }
    }
    for (const acc of allAccs) {
      const key = acc.slot.modelId || acc.slot.slotKey;
      const existing = dedupByModelId.get(key);
      const mergedCompactions = (existing?.compactionCount ?? 0) + (acc.compactionCount ?? 0);
      const mergedPeak = Math.max(existing?.peakContextTokens ?? 0, acc.peakContextTokens);
      if (!existing || acc.lastSeenSeq > existing.lastSeenSeq) {
        if (existing && existing.slot.slotKey === effectiveActiveSlotKey) {
          effectiveActiveSlotKey = acc.slot.slotKey;
        }
        dedupByModelId.set(key, {
          ...acc,
          peakContextTokens: mergedPeak,
          ...(mergedCompactions > 0 ? { compactionCount: mergedCompactions } : {}),
        });
      } else {
        if (acc.slot.slotKey === effectiveActiveSlotKey) {
          effectiveActiveSlotKey = existing.slot.slotKey;
        }
        dedupByModelId.set(key, {
          ...existing,
          peakContextTokens: mergedPeak,
          ...(mergedCompactions > 0 ? { compactionCount: mergedCompactions } : {}),
        });
      }
    }
    for (const [key, acc] of dedupByModelId.entries()) {
      const orch = latestOrchRoleByModelId.get(key);
      if (orch && acc.slot.role === 'model') {
        if (acc.slot.slotKey === effectiveActiveSlotKey) {
          effectiveActiveSlotKey = orch.slotKey;
        }
        dedupByModelId.set(key, {
          ...acc,
          slot: {
            ...acc.slot,
            role: orch.role,
            slotKey: orch.slotKey,
          },
        });
      }
    }
    const orderedAccs: StageAccumulator[] = [...dedupByModelId.values()].sort(
      (a, b) => a.lastSeenSeq - b.lastSeenSeq
    );
    if (hasPendingInputSlot(orderedAccs) && inputAsStandaloneSlot) {
      orderedAccs.push({
        slot: inputAsStandaloneSlot,
        latestPrompt: 0,
        peakContextTokens: 0,
        explicitCapacity: inputExplicitCapacity,
      });
    }
    const trailingLiveStandalone = resolveTrailingLiveModelSlot();
    if (trailingLiveStandalone) {
      const matched = findMatchingSlot(orderedAccs, trailingLiveStandalone.slot);
      if (matched) {
        effectiveActiveSlotKey = matched.slot.slotKey;
      } else if (trailingLiveStandalone.slot.hasExplicitEvidence && trailingLiveStandalone.slot.modelId !== 'unknown') {
        orderedAccs.push({
          slot: trailingLiveStandalone.slot,
          latestStep: undefined,
          latestPrompt: 0,
          peakContextTokens: 0,
          ...(trailingLiveStandalone.explicitCap !== undefined ? { explicitCapacity: trailingLiveStandalone.explicitCap } : {}),
        });
        effectiveActiveSlotKey = trailingLiveStandalone.slot.slotKey;
      }
    } else if (liveContext?.latestTurnRunning === true && liveContext.latestSessionTurn > lastTurnNum) {
      if (
        inputAsStandaloneSlot &&
        inputAsStandaloneSlot.hasExplicitEvidence &&
        inputAsStandaloneSlot.modelId !== 'unknown' &&
        inputAsStandaloneSlot.modelId !== 'pending'
      ) {
        const matched = findMatchingSlot(orderedAccs, inputAsStandaloneSlot);
        if (matched) {
          effectiveActiveSlotKey = matched.slot.slotKey;
        }
      }
    }
    let finalAccs: StageAccumulator[];
    if (orderedAccs.length > 5) {
      const tail = orderedAccs.slice(-5);
      const pinnedInput =
        inputAsStandaloneSlot &&
        inputAsStandaloneSlot.hasExplicitEvidence &&
        inputAsStandaloneSlot.modelId !== 'unknown'
          ? orderedAccs.find(
              (a) =>
                a.slot.slotKey === inputAsStandaloneSlot.slotKey ||
                a.slot.modelId === inputAsStandaloneSlot.modelId
            )
          : undefined;
      const activeInOrdered = orderedAccs.find((a) => a.slot.slotKey === effectiveActiveSlotKey);
      if (activeInOrdered && !tail.includes(activeInOrdered)) {
        const dropIdx = tail.findIndex((a) => a !== pinnedInput && a.slot.slotKey !== effectiveActiveSlotKey);
        if (dropIdx >= 0) {
          tail.splice(dropIdx, 1);
          tail.unshift(activeInOrdered);
        }
      }
      if (pinnedInput && !tail.includes(pinnedInput)) {
        const dropIdx = tail.findIndex((a) => a.slot.slotKey !== effectiveActiveSlotKey);
        if (dropIdx >= 0) {
          tail.splice(dropIdx, 1);
          finalAccs = [pinnedInput, ...tail];
        } else {
          finalAccs = tail;
        }
      } else {
        finalAccs = tail;
      }
    } else {
      finalAccs = orderedAccs;
    }
    orderedEntries = finalAccs.map((acc) => ({ acc, section: 'primary' as const }));
  }

  const primaryNonPending = orderedEntries.filter(({ acc }) => Boolean(acc.latestStep));
  const isMultiModel =
    orderedEntries.length >= 2 &&
    (isOrchestrator ||
      primaryNonPending.length >= 2 ||
      orderedEntries.some(({ acc }) => !acc.latestStep));
  const modelStages = isMultiModel
    ? (() => {
        let assignedActive = false;
        return orderedEntries.map(({ acc, section }) => {
          const inheritCap =
            !acc.latestStep && isOrchestrator && (acc.slot.role === 'planner' || acc.slot.role === 'executor')
              ? inheritedOrchCap
              : undefined;
          const isMatch = !assignedActive && acc.slot.slotKey === effectiveActiveSlotKey;
          if (isMatch) assignedActive = true;
          return createStageSnapshot(acc, isMatch, inheritCap, section);
        });
      })()
    : undefined;
  const activeStageAcc =
    orderedEntries.find(({ acc }) => acc.slot.slotKey === effectiveActiveSlotKey)?.acc ??
    orderedEntries[0]?.acc ??
    activeAcc;
  const activeStage =
    modelStages?.find((s) => s.isActive) ??
    createStageSnapshot(activeStageAcc, true);

  return {
    latestStep: activeStageAcc?.latestStep,
    latestUsageStep: latestEntry.step,
    latestGenMeta: latestEntry.genMeta,
    sessionPeakContextTokens,
    activeStage,
    hasExplicitModelEvidence: activeStageAcc
      ? activeStageAcc.slot.hasExplicitEvidence
      : latestEntry.slot.hasExplicitEvidence,
    isMultiModel,
    isOrchestrator,
    modelStages,
    defaultFallbackModel: latestEntry.slot.hasExplicitEvidence
      ? latestEntry.slot.role === 'model'
        ? latestEntry.slot.displayName
        : latestEntry.slot.modelId
      : '',
  };
}
