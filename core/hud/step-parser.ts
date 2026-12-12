import { compactNumber, compactRate, compactUsd, durationText, formatTurnDurationCompact } from '../metric-format.js';
export { formatTurnDurationCompact };
import type {
  ParsedConversationStep,
  ParsedExecutorMetadata,
  ParsedGenMetadata,
} from './types.js';
import { decodeVarint64, skipProtobufField } from '../protobuf.js';

export const UUID_REGEX_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const TRANSPARENT_HANDOFF_STEP_TYPES = new Set([81, 98, 99, 101, 102, 104]);

export function findLastSubstantiveStep<T extends { stepType?: number; step_type?: number }>(
  steps: readonly T[]
): T | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const candidate = steps[i]!;
    const st = candidate.step_type ?? candidate.stepType ?? 0;
    if (!TRANSPARENT_HANDOFF_STEP_TYPES.has(st)) return candidate;
  }
  return steps[steps.length - 1];
}
export const SUBAGENT_TOOL_NAMES = new Set([
  'invoke_subagent',
  'default_api:invoke_subagent',
  'browser_subagent',
  'start_subagent',
  'spawn_subagent',
]);
export const SUBAGENT_WAITING_TOOL_NAMES = new Set([
  'swarm_wait',
  'default_api:swarm_wait',
]);

export function isWaitingSubagentToolName(toolCallName: string | undefined): boolean {
  if (!toolCallName) return false;
  return SUBAGENT_WAITING_TOOL_NAMES.has(toolCallName.trim().toLowerCase());
}

const UTF8_DECODER = new TextDecoder('utf-8');

/**
 * 解析 Protobuf Timestamp / Duration (field 1: 秒数 int64/uint64, field 2: 纳秒数 int32)
 * 完整支持 wireType 0 / 1 / 2 / 5 安全跳过
 */
export function parseProtobufTimestamp(fieldBuf: Uint8Array): number {
  const cursor = { pos: 0 };
  let seconds = 0n;
  let nanos = 0n;
  while (cursor.pos < fieldBuf.length) {
    const tag = Number(decodeVarint64(fieldBuf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = decodeVarint64(fieldBuf, cursor);
      if (fieldNum === 1) seconds = val;
      else if (fieldNum === 2) nanos = val;
    } else {
      if (!skipProtobufField(fieldBuf, cursor, wireType)) break;
    }
  }
  return Number(seconds) + Number(nanos) / 1e9;
}

/**
 * 解析 steps.metadata 中的 ModelUsageStats (field 9)
 * subfield 2: input_tokens (uncached input tokens)
 * subfield 3: output_tokens (total completion tokens)
 * subfield 4: cache_write_tokens
 * subfield 5: cache_read_tokens (cached read tokens)
 * subfield 9: thinking_output_tokens (reasoning output tokens)
 * subfield 10: response_output_tokens (candidate output tokens)
 */
export function parseModelUsageStatsField9(usageBuf: Uint8Array): {
  rawInputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cachedReadTokens: number;
  reasoningTokens: number;
  candidateTokens: number;
} {
  const cursor = { pos: 0 };
  let rawInputTokens = 0;
  let outputTokens = 0;
  let cacheWriteTokens = 0;
  let cachedReadTokens = 0;
  let reasoningTokens = 0;
  let candidateTokens = 0;

  while (cursor.pos < usageBuf.length) {
    const tag = Number(decodeVarint64(usageBuf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = Number(decodeVarint64(usageBuf, cursor));
      const safeVal = Number.isFinite(val) && val >= 0 ? val : 0;
      if (fieldNum === 2) rawInputTokens = safeVal;
      else if (fieldNum === 3) outputTokens = safeVal;
      else if (fieldNum === 4) cacheWriteTokens = safeVal;
      else if (fieldNum === 5) cachedReadTokens = safeVal;
      else if (fieldNum === 9) reasoningTokens = safeVal;
      else if (fieldNum === 10) candidateTokens = safeVal;
    } else {
      if (!skipProtobufField(usageBuf, cursor, wireType)) break;
    }
  }

  return {
    rawInputTokens,
    outputTokens,
    cacheWriteTokens,
    cachedReadTokens,
    reasoningTokens,
    candidateTokens,
  };
}

/**
 * 解析 ModelInfo (steps.metadata field 24 或 planner_config field 27)
 * subfield 4: max_tokens
 * subfield 8: model_name
 * subfield 12: chat_model_name
 * subfield 20: display_name
 */
function parseModelInfoBlob(buf: Uint8Array): { maxTokens?: number; modelName?: string } {
  const cursor = { pos: 0 };
  let maxTokens: number | undefined;
  let modelName: string | undefined;

  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = Number(decodeVarint64(buf, cursor));
      if (fieldNum === 4 && val > 0) maxTokens = val;
    } else if (wireType === 2) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      if ((fieldNum === 8 || fieldNum === 12 || fieldNum === 20) && len > 0 && len < 256) {
        const str = UTF8_DECODER.decode(buf.subarray(cursor.pos, cursor.pos + len)).trim();
        if (str && (!modelName || fieldNum === 20)) modelName = str;
      }
      cursor.pos += len;
    } else {
      if (!skipProtobufField(buf, cursor, wireType)) break;
    }
  }
  return { maxTokens, modelName };
}

/**
 * 解析 ChatToolCall (CortexStepMetadata.field 4)
 * subfield 2: name (e.g. "invoke_subagent", "browser_subagent", "send_message")
 * subfield 3: arguments_json
 */
function parseChatToolCallBlob(buf: Uint8Array): { name?: string; childIds: string[] } {
  const cursor = { pos: 0 };
  let name: string | undefined;
  const candidateSlices: Array<{ start: number; end: number }> = [];

  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      if (fieldNum === 2 && len > 0 && len < 256) {
        name = UTF8_DECODER.decode(buf.subarray(cursor.pos, cursor.pos + len)).trim();
      } else if ((fieldNum === 3 || fieldNum === 8) && len > 0 && len < 65536) {
        candidateSlices.push({ start: cursor.pos, end: cursor.pos + len });
      }
      cursor.pos += len;
    } else {
      if (!skipProtobufField(buf, cursor, wireType)) break;
    }
  }

  // 仅当工具确实为子智能体调度工具时才提取参数/结果中的子会话 UUID，杜绝 run_command / read_file 参数中的无关 UUID 串号污染
  const childIds = new Set<string>();
  if (name && SUBAGENT_TOOL_NAMES.has(name)) {
    for (const slice of candidateSlices) {
      const jsonStr = UTF8_DECODER.decode(buf.subarray(slice.start, slice.end));
      for (const m of jsonStr.matchAll(UUID_REGEX_GLOBAL)) {
        if (m[0]) childIds.add(m[0].toLowerCase());
      }
    }
  }
  return { name, childIds: [...childIds] };
}

/**
 * 从二进制切片中提取 UUID 字符串（用于 step_type = 127 INVOKE_SUBAGENT 等载荷提取子会话 ID）
 */
function extractUuidsFromBlob(buf: Uint8Array | null | undefined, maxBytes = 65536): string[] {
  if (!buf || buf.length === 0) return [];
  const slice = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  const text = UTF8_DECODER.decode(slice);
  const found = new Set<string>();
  for (const m of text.matchAll(UUID_REGEX_GLOBAL)) {
    if (m[0]) found.add(m[0].toLowerCase());
  }
  return [...found];
}

export const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function walkStrictProtobufFields(
  buf: Uint8Array,
  onLengthDelimited: (fieldNum: number, subBuf: Uint8Array) => void
): boolean {
  if (!buf || buf.length === 0) return false;
  const cursor = { pos: 0 };
  const pending: Array<{ fieldNum: number; subBuf: Uint8Array }> = [];
  while (cursor.pos < buf.length) {
    let tagNum: number;
    try {
      tagNum = Number(decodeVarint64(buf, cursor));
    } catch {
      return false;
    }
    if (!tagNum) return false;
    const fieldNum = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNum < 1 || fieldNum > 16384) return false;
    if (wireType === 2) {
      let len: number;
      try {
        len = Number(decodeVarint64(buf, cursor));
      } catch {
        return false;
      }
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) return false;
      pending.push({ fieldNum, subBuf: buf.subarray(cursor.pos, cursor.pos + len) });
      cursor.pos += len;
    } else if (wireType === 0 || wireType === 1 || wireType === 5) {
      if (!skipProtobufField(buf, cursor, wireType)) return false;
    } else {
      return false;
    }
  }
  if (cursor.pos !== buf.length) return false;
  for (const item of pending) {
    onLengthDelimited(item.fieldNum, item.subBuf);
  }
  return true;
}

function extractAgentRefConversationId(agentRefBuf: Uint8Array): string | null {
  let foundUuid: string | null = null;
  const valid = walkStrictProtobufFields(agentRefBuf, (fieldNum, subBuf) => {
    if (fieldNum === 1 && subBuf.length === 36 && !foundUuid) {
      const candidate = UTF8_DECODER.decode(subBuf);
      if (EXACT_UUID_RE.test(candidate)) {
        foundUuid = candidate.toLowerCase();
      }
    }
  });
  return valid ? foundUuid : null;
}

/**
 * 从 StepRenderInfo (exa.cortex_pb.StepRenderInfo) 中结构化提取并行子智能体 AgentRef.conversation_id：
 * - field 9: title_parts (TitlePart.field 5 -> AgentRef.field 1)
 * - field 10: content_blocks (ContentBlock.field 4 -> AgentRef.field 1, ContentBlock.field 5 -> StepBlock.field 1 -> StepRenderInfo)
 * 严格验证完整 Protobuf 边界与精确 36 字节 UUID，对 run_command 等普通工具的纯文本/JSON 载荷零误判。
 */
function collectAgentRefsFromStepRenderInfo(
  renderInfoBuf: Uint8Array,
  out: Set<string>,
  depth = 0
): void {
  if (depth > 4 || !renderInfoBuf || renderInfoBuf.length === 0) return;
  walkStrictProtobufFields(renderInfoBuf, (fieldNum, subBuf) => {
    if (fieldNum === 9) {
      walkStrictProtobufFields(subBuf, (partField, partSub) => {
        if (partField === 5) {
          const uuid = extractAgentRefConversationId(partSub);
          if (uuid) out.add(uuid);
        }
      });
    } else if (fieldNum === 10) {
      walkStrictProtobufFields(subBuf, (blockField, blockSub) => {
        if (blockField === 4) {
          const uuid = extractAgentRefConversationId(blockSub);
          if (uuid) out.add(uuid);
        } else if (blockField === 5) {
          walkStrictProtobufFields(blockSub, (stepBlockField, nestedRenderInfo) => {
            if (stepBlockField === 1) {
              collectAgentRefsFromStepRenderInfo(nestedRenderInfo, out, depth + 1);
            }
          });
        }
      });
    }
  });
}

function collectAgentRefsFromStepPayloadOrData(blob: Uint8Array, out: Set<string>): void {
  if (!blob || blob.length === 0) return;
  const beforeSize = out.size;
  collectAgentRefsFromStepRenderInfo(blob, out, 0);
  if (out.size > beforeSize) return;
  // CortexStepGeneric: field 2 (GenericStepResult) -> field 3 (StepRenderInfo)，或外层 oneof 包装
  walkStrictProtobufFields(blob, (outerField, outerSub) => {
    if (outerField === 3) {
      collectAgentRefsFromStepRenderInfo(outerSub, out, 0);
    } else if (outerField === 2 || outerField >= 10) {
      walkStrictProtobufFields(outerSub, (innerField, innerSub) => {
        if (innerField === 3) {
          collectAgentRefsFromStepRenderInfo(innerSub, out, 0);
        } else if (innerField === 2) {
          walkStrictProtobufFields(innerSub, (resField, resSub) => {
            if (resField === 3) {
              collectAgentRefsFromStepRenderInfo(resSub, out, 0);
            }
          });
        }
      });
    }
  });
}

export function parentReferences(buf: Uint8Array): Set<string> {
  const references = new Set<string>();
  const cursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    const field = tag >>> 3;
    const wire = tag & 7;
    if ((field === 5 || field === 6) && wire === 2) {
      const length = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(length) || cursor.pos + length > buf.length) break;
      if (length === 36) {
        const value = Buffer.from(buf.subarray(cursor.pos, cursor.pos + length)).toString('utf8');
        if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) references.add(value.toLowerCase());
      }
      cursor.pos += length;
    } else if (!skipProtobufField(buf, cursor, wire)) {
      break;
    }
  }
  return references;
}

/**
 * 解析单行 steps.metadata BLOB (CortexStepMetadata)：
 * - field 1: created_at (Timestamp)
 * - field 4: tool_call (ChatToolCall -> field 2: name, field 3: arguments_json)
 * - field 6: viewable_at (Timestamp)
 * - field 7: finished_generating_at (Timestamp)
 * - field 8: completed_at (Timestamp)
 * - field 9: model_usage (ModelUsageStats)
 * - field 22: last_completed_chunk_at (Timestamp)
 * - field 24: model_info (ModelInfo)
 * - field 32: started_at (Timestamp)
 */
export function parseStepMetadataBlob(
  idx: number,
  stepType: number,
  status: number,
  metadataBlob: Uint8Array | Buffer | null | undefined,
  dataBlob?: Uint8Array | Buffer | null | undefined,
  extraSubagentBlobs?: Array<Uint8Array | Buffer | null | undefined>
): ParsedConversationStep {
  const result: ParsedConversationStep = {
    idx,
    stepType,
    status,
    createdAtSeconds: null,
    startedAtSeconds: null,
    startTimeSeconds: null,
    firstTokenSeconds: null,
    finishedGeneratingSeconds: null,
    completedAtSeconds: null,
    endTimeSeconds: null,
    rawInputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cachedReadTokens: 0,
    reasoningTokens: 0,
    candidateTokens: 0,
    hasUsage: false,
    isSubagentStep: stepType === 85 || stepType === 127,
  };

  const childIds = new Set<string>();

  if (metadataBlob && metadataBlob.length > 0) {
    const buf: Uint8Array = metadataBlob;
    const cursor = { pos: 0 };
    let field1CreatedTs: number | null = null;
    let field6ViewableTs: number | null = null;
    let field7FinishedGenTs: number | null = null;
    let field8CompletedTs: number | null = null;
    let field22LastChunkTs: number | null = null;
    let field32StartedTs: number | null = null;

    while (cursor.pos < buf.length) {
      const tag = Number(decodeVarint64(buf, cursor));
      if (!tag) break;
      const fieldNum = tag >>> 3;
      const wireType = tag & 0x07;

      if (wireType === 2) {
        const len = Number(decodeVarint64(buf, cursor));
        if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
        const subBuf = buf.subarray(cursor.pos, cursor.pos + len);
        cursor.pos += len;

        if (fieldNum === 1) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field1CreatedTs = ts;
        } else if (fieldNum === 4) {
          const toolInfo = parseChatToolCallBlob(subBuf);
          if (toolInfo.name) {
            result.toolCallName = toolInfo.name;
            if (SUBAGENT_TOOL_NAMES.has(toolInfo.name)) {
              result.isSubagentStep = true;
            }
          }
          for (const cid of toolInfo.childIds) childIds.add(cid);
        } else if (fieldNum === 6 && stepType === 15) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field6ViewableTs = ts;
        } else if (fieldNum === 7) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field7FinishedGenTs = ts;
        } else if (fieldNum === 8) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field8CompletedTs = ts;
        } else if (fieldNum === 9 && stepType === 15) {
          const usage = parseModelUsageStatsField9(subBuf);
          const totalUsageTokens =
            usage.rawInputTokens +
            usage.outputTokens +
            usage.cacheWriteTokens +
            usage.cachedReadTokens;
          if (totalUsageTokens > 0) {
            result.hasUsage = true;
            result.rawInputTokens = usage.rawInputTokens;
            result.outputTokens = usage.outputTokens;
            result.cacheWriteTokens = usage.cacheWriteTokens;
            result.cachedReadTokens = usage.cachedReadTokens;
            result.reasoningTokens = usage.reasoningTokens;
            result.candidateTokens = usage.candidateTokens;
          }
        } else if (fieldNum === 12) {
          result.executionId = Buffer.from(subBuf).toString('hex');
        } else if (fieldNum === 22 && stepType === 15) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field22LastChunkTs = ts;
        } else if (fieldNum === 24) {
          const info = parseModelInfoBlob(subBuf);
          if (info.maxTokens) result.modelMaxTokens = info.maxTokens;
          if (info.modelName) result.modelName = info.modelName;
        } else if (fieldNum === 32) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field32StartedTs = ts;
        }
      } else {
        if (!skipProtobufField(buf, cursor, wireType)) break;
      }
    }

    result.createdAtSeconds = field1CreatedTs;
    result.startedAtSeconds = field32StartedTs;
    result.firstTokenSeconds = field6ViewableTs;
    result.finishedGeneratingSeconds = field7FinishedGenTs;
    result.completedAtSeconds = field8CompletedTs;

    if (stepType === 15) {
      // 模型响应步骤 (PLANNER_RESPONSE):
      // 起始时间取 created_at (field 1)；生成结束时间优先取 finished_generating_at (field 7) 或 last_completed_chunk_at (field 22)，回退 completed_at (field 8)
      result.startTimeSeconds = field1CreatedTs ?? field32StartedTs;
      result.endTimeSeconds = field7FinishedGenTs ?? field22LastChunkTs ?? field8CompletedTs;
    } else {
      // 工具调用步骤:
      // 结束时间取 completed_at (field 8) ?? finished_generating_at (field 7)
      // 起始时间若存在有效的 started_at (field 32，代表工具实际开始执行时刻，不含前置排队/审批等待)，优先采用 started_at
      const toolEnd = field8CompletedTs ?? field7FinishedGenTs;
      result.endTimeSeconds = toolEnd;
      if (
        field32StartedTs !== null &&
        (field1CreatedTs === null || field32StartedTs >= field1CreatedTs) &&
        (toolEnd === null || field32StartedTs <= toolEnd)
      ) {
        result.startTimeSeconds = field32StartedTs;
      } else {
        result.startTimeSeconds = field1CreatedTs ?? field32StartedTs;
      }
    }
  }

  // 对 step_type = 85 / 127 / 132（含并行子智能体审计团队 GENERIC 步骤）结构化提取 StepRenderInfo.AgentRef
  if (stepType === 85 || stepType === 127 || stepType === 132) {
    const agentRefIds = new Set<string>();
    if (extraSubagentBlobs && extraSubagentBlobs.length > 0) {
      for (const extra of extraSubagentBlobs) {
        if (!extra || extra.length === 0) continue;
        collectAgentRefsFromStepPayloadOrData(extra, agentRefIds);
      }
    }
    if (dataBlob && dataBlob.length > 0) {
      collectAgentRefsFromStepPayloadOrData(dataBlob, agentRefIds);
    }
    if (agentRefIds.size > 0) {
      result.isSubagentStep = true;
      for (const cid of agentRefIds) {
        childIds.add(cid);
      }
    }
  }

  if (result.isSubagentStep && dataBlob && dataBlob.length > 0) {
    for (const cid of extractUuidsFromBlob(dataBlob)) {
      childIds.add(cid);
    }
  }
  if (result.isSubagentStep && extraSubagentBlobs && extraSubagentBlobs.length > 0) {
    for (const extra of extraSubagentBlobs) {
      if (!extra || extra.length === 0) continue;
      for (const cid of extractUuidsFromBlob(extra)) {
        childIds.add(cid);
      }
    }
  }

  if (childIds.size > 0) {
    result.childConversationIds = [...childIds];
  }

  return result;
}

/**
 * 解析 gen_metadata.data 的真实模型、权威流式耗时与上下文窗口配置 (零大块拷贝，O(fields) 游标跳跃)
 * CortexStepGeneratorMetadata:
 * - field 1: chat_model (ChatModelMetadata)
 *   - field 9: chat_start_metadata -> field 10: context_window_metadata
 *     - field 1: estimated_tokens_used
 *     - field 3: token_breakdown -> field 1: groups (TopLevelTokenGroup: field 2 type, field 4 num_tokens)
 *     - field 4: max_context_tokens
 *   - field 11: time_to_first_token (google.protobuf.Duration)
 *   - field 12: streaming_duration (google.protobuf.Duration)
 *   - field 19: response_model
 *   - field 21: model_display_name
 * - field 3: planner_config (CascadePlannerConfig)
 *   - field 14: truncation_threshold_tokens
 *   - field 27: custom_model_info_override -> field 4: max_tokens
 *   - field 28: model_name
 */
export function parseLatestGenMetadataBlob(
  dataBlob: Uint8Array | Buffer | null | undefined
): ParsedGenMetadata {
  const out: ParsedGenMetadata = {};
  if (!dataBlob || dataBlob.length === 0) return out;

  const buf: Uint8Array = dataBlob;
  const decoder = UTF8_DECODER;
  const cursor = { pos: 0 };

  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;

    if (wireType === 2) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      const subBuf = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;

      if (fieldNum === 2) {
        const packed = { pos: 0 };
        out.stepIndices ??= [];
        while (packed.pos < subBuf.length && out.stepIndices.length < 10000) {
          const value = Number(decodeVarint64(subBuf, packed));
          if (Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff) {
            out.stepIndices.push(value);
          }
        }
      } else if (fieldNum === 4) {
        out.executionId = Buffer.from(subBuf).toString('hex');
      } else if (fieldNum === 1) {
        // ChatModelMetadata
        const c1 = { pos: 0 };
        while (c1.pos < subBuf.length) {
          const t1 = Number(decodeVarint64(subBuf, c1));
          if (!t1) break;
          const fn1 = t1 >>> 3;
          const wt1 = t1 & 0x07;
          if (wt1 === 0) {
            const v1 = Number(decodeVarint64(subBuf, c1));
            if (fn1 === 3 && Number.isSafeInteger(v1) && v1 > 0) {
              out.modelEnum = v1;
            }
          } else if (wt1 === 2) {
            const l1 = Number(decodeVarint64(subBuf, c1));
            if (!Number.isSafeInteger(l1) || l1 < 0 || c1.pos + l1 > subBuf.length) break;
            const fieldSlice = subBuf.subarray(c1.pos, c1.pos + l1);
            if (fn1 === 4) {
              out.usage = parseModelUsageStatsField9(fieldSlice);
              if (!out.modelEnum) {
                const cu = { pos: 0 };
                while (cu.pos < fieldSlice.length) {
                  const tu = Number(decodeVarint64(fieldSlice, cu));
                  if (!tu) break;
                  if ((tu & 0x07) === 0) {
                    const vu = Number(decodeVarint64(fieldSlice, cu));
                    if ((tu >>> 3) === 1 && Number.isSafeInteger(vu) && vu > 0) out.modelEnum = vu;
                  } else if (!skipProtobufField(fieldSlice, cu, tu & 0x07)) {
                    break;
                  }
                }
              }
            } else if ((fn1 === 19 || fn1 === 21) && l1 > 0 && l1 < 256) {
              const str = decoder.decode(fieldSlice).trim();
              if (str) {
                if (fn1 === 19) out.responseModel = str;
                else if (fn1 === 21) out.modelDisplayName = str;
              }
            } else if (fn1 === 11 && l1 <= 32) {
              // field 11: time_to_first_token (google.protobuf.Duration)
              const ttftSec = parseProtobufTimestamp(fieldSlice);
              if (ttftSec >= 0 && Number.isFinite(ttftSec)) {
                out.timeToFirstTokenSeconds = ttftSec;
              }
            } else if (fn1 === 12 && l1 <= 32) {
              // field 12: streaming_duration (google.protobuf.Duration)
              const streamSec = parseProtobufTimestamp(fieldSlice);
              if (streamSec >= 0 && Number.isFinite(streamSec)) {
                out.streamingDurationSeconds = streamSec;
              }
            } else if (fn1 === 9) {
              // ChatStartMetadata -> field 4: started_at (Timestamp), field 10: ContextWindowMetadata
              const startBuf = fieldSlice;
              const cStart = { pos: 0 };
              while (cStart.pos < startBuf.length) {
                const tS = Number(decodeVarint64(startBuf, cStart));
                if (!tS) break;
                const fnS = tS >>> 3;
                const wtS = tS & 0x07;
                if (wtS === 2 && fnS === 4) {
                  const lTs = Number(decodeVarint64(startBuf, cStart));
                  if (!Number.isSafeInteger(lTs) || lTs < 0 || cStart.pos + lTs > startBuf.length) break;
                  const tsSec = parseProtobufTimestamp(startBuf.subarray(cStart.pos, cStart.pos + lTs));
                  if (tsSec >= 946684800 && Number.isFinite(tsSec)) {
                    out.startedAtSeconds = tsSec;
                  }
                  cStart.pos += lTs;
                } else if (wtS === 2 && fnS === 10) {
                  const lS = Number(decodeVarint64(startBuf, cStart));
                  if (!Number.isSafeInteger(lS) || lS < 0 || cStart.pos + lS > startBuf.length) break;
                  const cwBuf = startBuf.subarray(cStart.pos, cStart.pos + lS);
                  cStart.pos += lS;
                  const cCw = { pos: 0 };
                  while (cCw.pos < cwBuf.length) {
                    const tCw = Number(decodeVarint64(cwBuf, cCw));
                    if (!tCw) break;
                    const fnCw = tCw >>> 3;
                    const wtCw = tCw & 0x07;
                    if (wtCw === 0) {
                      const val = Number(decodeVarint64(cwBuf, cCw));
                      if (fnCw === 1 && val > 0) out.estimatedTokensUsed = val;
                      else if (fnCw === 4 && val > 0) out.maxContextTokens = val;
                    } else {
                      if (!skipProtobufField(cwBuf, cCw, wtCw)) break;
                    }
                  }
                } else {
                  if (!skipProtobufField(startBuf, cStart, wtS)) break;
                }
              }
            }
            c1.pos += l1;
          } else {
            if (!skipProtobufField(subBuf, c1, wt1)) break;
          }
        }
      } else if (fieldNum === 3) {
        // CascadePlannerConfig
        const parsedPlanner = parseCascadePlannerConfigBlob(subBuf);
        if (parsedPlanner.planModelEnum) out.planModelEnum = parsedPlanner.planModelEnum;
        if (parsedPlanner.executionModelEnum) out.executionModelEnum = parsedPlanner.executionModelEnum;
        if (parsedPlanner.plannerModelName) out.plannerModelName = parsedPlanner.plannerModelName;
        if (parsedPlanner.maxContextTokens && !out.maxContextTokens) {
          out.maxContextTokens = parsedPlanner.maxContextTokens;
        }
      }
    } else if (fieldNum === 2 && wireType === 0) {
      const value = Number(decodeVarint64(buf, cursor));
      if (Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff) {
        (out.stepIndices ??= []).push(value);
      }
    } else {
      if (!skipProtobufField(buf, cursor, wireType)) break;
    }
  }

  return out;
}

function parseCascadePlannerConfigBlob(subBuf: Uint8Array): {
  planModelEnum?: number;
  executionModelEnum?: number;
  plannerModelName?: string;
  maxContextTokens?: number;
} {
  const out: {
    planModelEnum?: number;
    executionModelEnum?: number;
    plannerModelName?: string;
    maxContextTokens?: number;
  } = {};
  const decoder = UTF8_DECODER;
  const c3 = { pos: 0 };
  while (c3.pos < subBuf.length) {
    const t3 = Number(decodeVarint64(subBuf, c3));
    if (!t3) break;
    const fn3 = t3 >>> 3;
    const wt3 = t3 & 0x07;
    if (wt3 === 0) {
      const val = Number(decodeVarint64(subBuf, c3));
      if (fn3 === 1 && Number.isSafeInteger(val) && val > 0) {
        out.planModelEnum = val;
      } else if (fn3 === 14 && val > 0 && !out.maxContextTokens) {
        out.maxContextTokens = val;
      }
    } else if (wt3 === 2) {
      const l3 = Number(decodeVarint64(subBuf, c3));
      if (!Number.isSafeInteger(l3) || l3 < 0 || c3.pos + l3 > subBuf.length) break;
      const fieldSlice = subBuf.subarray(c3.pos, c3.pos + l3);
      if (fn3 === 28 && l3 > 0 && l3 < 256) {
        const str = decoder.decode(fieldSlice).trim();
        if (str) out.plannerModelName = str;
      } else if (fn3 === 27) {
        const info = parseModelInfoBlob(fieldSlice);
        if (info.maxTokens && !out.maxContextTokens) out.maxContextTokens = info.maxTokens;
        if (info.modelName && !out.plannerModelName) out.plannerModelName = info.modelName;
      } else if (fn3 === 60) {
        // plan_execute_config -> field 1: execution_model
        const c60 = { pos: 0 };
        while (c60.pos < fieldSlice.length) {
          const t60 = Number(decodeVarint64(fieldSlice, c60));
          if (!t60) break;
          const fn60 = t60 >>> 3;
          const wt60 = t60 & 0x07;
          if (wt60 === 0) {
            const v60 = Number(decodeVarint64(fieldSlice, c60));
            if (fn60 === 1 && Number.isSafeInteger(v60) && v60 > 0) {
              out.executionModelEnum = v60;
            }
          } else if (!skipProtobufField(fieldSlice, c60, wt60)) {
            break;
          }
        }
      }
      c3.pos += l3;
    } else {
      if (!skipProtobufField(subBuf, c3, wt3)) break;
    }
  }
  return out;
}

/**
 * 解析 executor_metadata.data 的会话级 Plan&Execute 配置与压缩阈值上限：
 * - field 10: cascade_config
 *   - field 1: planner_config (f1: plan_model, f14/f27/f28, f60.1: execution_model)
 *   - field 2: checkpoint_config (f5: max_token_limit)
 */
export function parseExecutorMetadataBlob(
  dataBlob: Uint8Array | Buffer | null | undefined
): ParsedExecutorMetadata {
  const out: ParsedExecutorMetadata = {};
  if (!dataBlob || dataBlob.length === 0) return out;
  const buf: Uint8Array = dataBlob;
  const cursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2 && fieldNum === 10) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      const ccBuf = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      const cCc = { pos: 0 };
      while (cCc.pos < ccBuf.length) {
        const tCc = Number(decodeVarint64(ccBuf, cCc));
        if (!tCc) break;
        const fnCc = tCc >>> 3;
        const wtCc = tCc & 0x07;
        if (wtCc === 2) {
          const lCc = Number(decodeVarint64(ccBuf, cCc));
          if (!Number.isSafeInteger(lCc) || lCc < 0 || cCc.pos + lCc > ccBuf.length) break;
          const sub = ccBuf.subarray(cCc.pos, cCc.pos + lCc);
          cCc.pos += lCc;
          if (fnCc === 1) {
            const planner = parseCascadePlannerConfigBlob(sub);
            if (planner.planModelEnum) out.planModelEnum = planner.planModelEnum;
            if (planner.executionModelEnum) out.executionModelEnum = planner.executionModelEnum;
            if (planner.plannerModelName) out.plannerModelName = planner.plannerModelName;
            if (planner.maxContextTokens) out.maxContextTokens = planner.maxContextTokens;
          } else if (fnCc === 2) {
            // checkpoint_config -> field 5: max_token_limit
            const cCp = { pos: 0 };
            while (cCp.pos < sub.length) {
              const tCp = Number(decodeVarint64(sub, cCp));
              if (!tCp) break;
              const fnCp = tCp >>> 3;
              const wtCp = tCp & 0x07;
              if (wtCp === 0) {
                const vCp = Number(decodeVarint64(sub, cCp));
                if (fnCp === 5 && Number.isSafeInteger(vCp) && vCp > 0) {
                  out.checkpointMaxTokenLimit = vCp;
                }
              } else if (!skipProtobufField(sub, cCp, wtCp)) {
                break;
              }
            }
          }
        } else if (!skipProtobufField(ccBuf, cCc, wtCc)) {
          break;
        }
      }
    } else if (!skipProtobufField(buf, cursor, wireType)) {
      break;
    }
  }
  return out;
}

const MAX_HISTORICAL_EXECUTOR_ITEMS = 32;

export function mergeExecutorMetadataHistory(
  latest: ParsedExecutorMetadata,
  previous: ParsedExecutorMetadata | undefined,
  rows: ReadonlyArray<ParsedExecutorMetadata>
): ParsedExecutorMetadata {
  const planEnumSet = new Set<number>();
  const plannerNameSet = new Set<string>();
  const execEnumSet = new Set<number>();

  const pushPlanEnum = (val: unknown) => {
    if (isPositiveSafeInt(val) && !planEnumSet.has(val) && planEnumSet.size < MAX_HISTORICAL_EXECUTOR_ITEMS) {
      planEnumSet.add(val);
    }
  };
  const pushPlannerName = (val: unknown) => {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (trimmed && !plannerNameSet.has(trimmed) && plannerNameSet.size < MAX_HISTORICAL_EXECUTOR_ITEMS) {
      plannerNameSet.add(trimmed);
    }
  };
  const pushExecEnum = (val: unknown) => {
    if (isPositiveSafeInt(val) && !execEnumSet.has(val) && execEnumSet.size < MAX_HISTORICAL_EXECUTOR_ITEMS) {
      execEnumSet.add(val);
    }
  };

  if (previous) {
    for (const v of previous.historicalPlanModelEnums ?? []) pushPlanEnum(v);
    for (const v of previous.historicalPlannerModelNames ?? []) pushPlannerName(v);
    for (const v of previous.historicalExecutionModelEnums ?? []) pushExecEnum(v);
  }

  const ingestRow = (row: ParsedExecutorMetadata) => {
    const plan = row.planModelEnum;
    const exec = row.executionModelEnum;
    if (isPositiveSafeInt(plan) && isPositiveSafeInt(exec) && plan !== exec) {
      pushPlanEnum(plan);
      pushPlannerName(row.plannerModelName);
    }
    if (isPositiveSafeInt(exec)) {
      pushExecEnum(exec);
    }
  };

  for (const row of rows) ingestRow(row);
  ingestRow(latest);

  return {
    ...latest,
    ...(planEnumSet.size > 0 ? { historicalPlanModelEnums: [...planEnumSet] } : {}),
    ...(plannerNameSet.size > 0 ? { historicalPlannerModelNames: [...plannerNameSet] } : {}),
    ...(execEnumSet.size > 0 ? { historicalExecutionModelEnums: [...execEnumSet] } : {}),
  };
}

/**
 * 有效输出速度：只对匹配的 Token 与完整正耗时计算，保留未舍入结果。
 */
export function computeTps(
  activeSec: number,
  totalOutputTokens: number,
  minWindow: number = 0
): {
  status: 'pending_or_fallback' | 'calculated';
  rawTps: number | null;
  outputTps: number;
  formatted: string;
} {
  if (!Number.isFinite(activeSec) || activeSec <= 0 || activeSec < minWindow || !Number.isFinite(totalOutputTokens) || totalOutputTokens < 0) {
    return {
      status: 'pending_or_fallback',
      rawTps: null,
      outputTps: 0,
      formatted: '—',
    };
  }
  const rawTps = totalOutputTokens / activeSec;
  return {
    status: 'calculated',
    rawTps,
    outputTps: rawTps,
    formatted: `${compactRate(rawTps)} tok/s`,
  };
}

/**
 * 格式化紧凑 Token 读数 (如 23196078 -> "23.2M", 226412 -> "226K", 8312 -> "8.3K", 999600 -> "1M")
 */
export function formatCompactTokenNumber(tokens: number, prefixTilde = false): string {
  return `${prefixTilde && tokens > 0 ? '~' : ''}${compactNumber(tokens)}`;
}

/**
 * 格式化千分位 Token 读数 (如 "23,196,078 tok")
 */
export function formatThousandsTokens(tokens: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(tokens) ? tokens : 0));
  return `${safe.toLocaleString('en-US')} tok`;
}

/**
 * 格式化用时 (如 1348 秒 -> "22分28秒", 360 秒 -> "6分", 3600 秒 -> "1小时", 0 秒 -> "0秒")
 */
export function formatDurationSeconds(seconds: number, lang: 'zh' | 'en' = 'zh'): string { return durationText(seconds, lang); }

/**
 * 格式化本轮用时展开卡片展示 (整数秒，省略零分/零秒；中文使用汉字时分秒，英文使用 h/m/s)
 */
export function formatTurnDurationCard(seconds: number, lang: 'zh' | 'en' = 'zh'): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  return durationText(seconds, lang);
}

/**
 * 格式化 HUD 卡片美元估算金额（0 显示 $0；微额至多 4/6 位小数去尾零；常规至多 2 位小数去尾零；>= $1000 进位）
 */
export function formatHudUsd(usd: number): string {
  return compactUsd(usd);
}



export function validSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function safeTokens(value: number | undefined): number {
  return Number.isSafeInteger(value) && value! >= 0 ? value! : 0;
}

export function isStepCompleted(step: {
  status?: number;
  generation?: ParsedGenMetadata;
  finishedGeneratingSeconds?: number | null;
  completedAtSeconds?: number | null;
  t_end?: number | null;
}): boolean {
  const rawStatus = step.status ?? 3;
  return (
    rawStatus === 3 ||
    (rawStatus === 5 &&
      (step.generation !== undefined ||
        step.finishedGeneratingSeconds != null ||
        step.completedAtSeconds != null ||
        step.t_end != null))
  );
}
