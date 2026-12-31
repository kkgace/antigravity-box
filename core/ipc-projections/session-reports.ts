/**
 * IPC 投影 — 会话诊断 / 使用洞察 / 项目归因报告的脱敏投影（Zero-PII 边界）。
 *
 * 拆分自原 `core/ipc-projections.ts`（按职责拆分，详见 core/ipc-projections.ts 顶部门面说明）。
 */

import {
  INSIGHTS_ESTIMATE_DISCLAIMER_ZH,
  normalizeInsightsPeriod,
  sanitizeZeroPiiModelText,
  type InsightsReport,
} from '../insights.js';
import {
  applyPrivacyMaskToAttributionReport,
  type ProjectAttributionReport,
} from '../project-attribution.js';
import { cleanHostLabel } from '../ssh-context.js';
import {
  sanitizeSessionFileName,
  type UsageSessionDiagnosticsReport,
} from '../usage-diagnostics.js';

/**
 * 脱敏投影会话级用量诊断结果，确保跨 IPC 边界零路径、零正文、零凭证泄露。
 */
export function projectUsageSessionDiagnostics(
  report: UsageSessionDiagnosticsReport,
): UsageSessionDiagnosticsReport {
  return {
    period: String(report.period || 'all'),
    generated_at: Number.isFinite(report.generated_at) ? report.generated_at : Math.floor(Date.now() / 1000),
    sort_by: report.sort_by,
    tag_filter: report.tag_filter,
    query: String(report.query ?? '').slice(0, 128),
    thresholds: { ...report.thresholds },
    overview: { ...report.overview },
    sessions: report.sessions.map((s) => {
      const safeFile = sanitizeSessionFileName(s.db_file);
      const safeId = (sanitizeSessionFileName(s.session_id) ?? s.session_id)
        .replace(/[\\/]+/g, '')
        .slice(0, 96);
      const safeLabel = String(s.session_label || safeId)
        .replace(/[\\/]+/g, '')
        .slice(0, 48);
      const safeEnvLabel = s.environment_label
        ? s.environment_label
            .split(',')
            .map((part) => cleanHostLabel(part.trim()) || part.trim())
            .filter(Boolean)
            .join(', ')
        : '';
      return {
        ...s,
        session_id: safeId || 'unknown-session',
        session_label: safeLabel || 'unknown-session',
        db_file: safeFile,
        environment_label: safeEnvLabel,
        models: [...s.models],
        culprit_tags: [...s.culprit_tags],
        effort_distribution: s.effort_distribution.map((item) => ({ ...item })),
        compaction_events: s.compaction_events.map((item) => ({ ...item })),
        cache_bust_turns: s.cache_bust_turns.map((item) => ({ ...item })),
        anomaly_turns: s.anomaly_turns.map((item) => ({ ...item })),
      };
    }),
  };
}

function safeFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeNullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function safeDateString(value: unknown): string {
  const s = typeof value === 'string' ? value.trim() : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

/**
 * 严格 Zero-PII 投影个人使用洞察报告（P1-3）：
 * 白名单映射所有聚合数值与受净化模型标签，确保跨 IPC 边界绝不携带邮箱、用户名、本机路径或会话内容。
 */
export function projectInsightsReport(report: InsightsReport): InsightsReport {
  const safePeriod = normalizeInsightsPeriod(report.period);
  const safePeakHour = report.rhythm?.peakHour
    ? {
        hour: Math.max(0, Math.min(23, Math.floor(safeFiniteNumber(report.rhythm.peakHour.hour, 0)))),
        label: `${String(Math.max(0, Math.min(23, Math.floor(safeFiniteNumber(report.rhythm.peakHour.hour, 0))))).padStart(2, '0')}:00-${String((Math.max(0, Math.min(23, Math.floor(safeFiniteNumber(report.rhythm.peakHour.hour, 0)))) + 1) % 24).padStart(2, '0')}:00`,
        requestCount: Math.max(0, Math.round(safeFiniteNumber(report.rhythm.peakHour.requestCount, 0))),
        totalTokens: Math.max(0, Math.round(safeFiniteNumber(report.rhythm.peakHour.totalTokens, 0))),
      }
    : null;

  const safeBusiestDay = report.rhythm?.busiestDay
    ? {
        date: safeDateString(report.rhythm.busiestDay.date),
        requestCount: Math.max(0, Math.round(safeFiniteNumber(report.rhythm.busiestDay.requestCount, 0))),
        totalTokens: Math.max(0, Math.round(safeFiniteNumber(report.rhythm.busiestDay.totalTokens, 0))),
        estimatedUsd: Math.max(0, safeFiniteNumber(report.rhythm.busiestDay.estimatedUsd, 0)),
      }
    : null;

  return {
    schemaVersion: 1,
    zeroPii: true,
    period: safePeriod,
    periodDays: Math.max(1, Math.round(safeFiniteNumber(report.periodDays, 30))),
    rangeStartDate: safeDateString(report.rangeStartDate),
    rangeEndDate: safeDateString(report.rangeEndDate),
    generatedAt: Math.max(0, Math.floor(safeFiniteNumber(report.generatedAt, Math.floor(Date.now() / 1000)))),
    cacheHit: report.cacheHit === true,
    value: {
      estimatedUsd: Math.max(0, safeFiniteNumber(report.value?.estimatedUsd, 0)),
      cacheSavingsUsd: Math.max(0, safeFiniteNumber(report.value?.cacheSavingsUsd, 0)),
      cacheHitRatePct: Math.max(0, Math.min(100, safeFiniteNumber(report.value?.cacheHitRatePct, 0))),
      totalTokens: Math.max(0, Math.round(safeFiniteNumber(report.value?.totalTokens, 0))),
      inputTokens: Math.max(0, Math.round(safeFiniteNumber(report.value?.inputTokens, 0))),
      cachedTokens: Math.max(0, Math.round(safeFiniteNumber(report.value?.cachedTokens, 0))),
      cacheWriteTokens: Math.max(0, Math.round(safeFiniteNumber(report.value?.cacheWriteTokens, 0))),
      outputTokens: Math.max(0, Math.round(safeFiniteNumber(report.value?.outputTokens, 0))),
      requestCount: Math.max(0, Math.round(safeFiniteNumber(report.value?.requestCount, 0))),
      subscriptionMonthlyUsd: Math.max(0, safeFiniteNumber(report.value?.subscriptionMonthlyUsd, 0)),
      periodSubscriptionUsd: Math.max(0, safeFiniteNumber(report.value?.periodSubscriptionUsd, 0)),
      leverageMultiple: safeNullableFiniteNumber(report.value?.leverageMultiple),
      netValueUsd: safeNullableFiniteNumber(report.value?.netValueUsd),
      pricedRequests: Math.max(0, Math.round(safeFiniteNumber(report.value?.pricedRequests, 0))),
      unpricedRequests: Math.max(0, Math.round(safeFiniteNumber(report.value?.unpricedRequests, 0))),
      disclaimerKey: 'insights.estimate_disclaimer',
      disclaimerText: INSIGHTS_ESTIMATE_DISCLAIMER_ZH,
    },
    efficiency: {
      overallAvgOutputTps: safeNullableFiniteNumber(report.efficiency?.overallAvgOutputTps),
      overallSpeedSampleCount: Math.max(0, Math.round(safeFiniteNumber(report.efficiency?.overallSpeedSampleCount, 0))),
      avgTokensPerTurn: Math.max(0, Math.round(safeFiniteNumber(report.efficiency?.avgTokensPerTurn, 0))),
      avgUsdPerTurn: Math.max(0, safeFiniteNumber(report.efficiency?.avgUsdPerTurn, 0)),
      models: Array.isArray(report.efficiency?.models)
        ? report.efficiency.models.map((m) => ({
            model: sanitizeZeroPiiModelText(m.model, 'unknown-model'),
            displayName: sanitizeZeroPiiModelText(m.displayName, 'Unknown Model'),
            requestCount: Math.max(0, Math.round(safeFiniteNumber(m.requestCount, 0))),
            totalTokens: Math.max(0, Math.round(safeFiniteNumber(m.totalTokens, 0))),
            inputTokens: Math.max(0, Math.round(safeFiniteNumber(m.inputTokens, 0))),
            cachedTokens: Math.max(0, Math.round(safeFiniteNumber(m.cachedTokens, 0))),
            cacheWriteTokens: Math.max(0, Math.round(safeFiniteNumber(m.cacheWriteTokens, 0))),
            outputTokens: Math.max(0, Math.round(safeFiniteNumber(m.outputTokens, 0))),
            tokenSharePct: Math.max(0, Math.min(100, safeFiniteNumber(m.tokenSharePct, 0))),
            estimatedUsd: Math.max(0, safeFiniteNumber(m.estimatedUsd, 0)),
            costSharePct: Math.max(0, Math.min(100, safeFiniteNumber(m.costSharePct, 0))),
            cacheSavingsUsd: Math.max(0, safeFiniteNumber(m.cacheSavingsUsd, 0)),
            cacheHitRatePct: Math.max(0, Math.min(100, safeFiniteNumber(m.cacheHitRatePct, 0))),
            avgOutputTps: safeNullableFiniteNumber(m.avgOutputTps),
            speedSampleCount: Math.max(0, Math.round(safeFiniteNumber(m.speedSampleCount, 0))),
            avgTokensPerTurn: Math.max(0, Math.round(safeFiniteNumber(m.avgTokensPerTurn, 0))),
            avgUsdPerTurn: Math.max(0, safeFiniteNumber(m.avgUsdPerTurn, 0)),
            priced: m.priced === true,
          }))
        : [],
      efforts: Array.isArray(report.efficiency?.efforts)
        ? report.efficiency.efforts.map((e) => ({
            effort: sanitizeZeroPiiModelText(e.effort, 'default').slice(0, 24),
            label: sanitizeZeroPiiModelText(e.label, 'Default').slice(0, 24),
            requestCount: Math.max(0, Math.round(safeFiniteNumber(e.requestCount, 0))),
            requestSharePct: Math.max(0, Math.min(100, safeFiniteNumber(e.requestSharePct, 0))),
            totalTokens: Math.max(0, Math.round(safeFiniteNumber(e.totalTokens, 0))),
            tokenSharePct: Math.max(0, Math.min(100, safeFiniteNumber(e.tokenSharePct, 0))),
            estimatedUsd: Math.max(0, safeFiniteNumber(e.estimatedUsd, 0)),
            costSharePct: Math.max(0, Math.min(100, safeFiniteNumber(e.costSharePct, 0))),
            avgOutputTps: safeNullableFiniteNumber(e.avgOutputTps),
          }))
        : [],
    },
    rhythm: {
      heatmap90d: Array.isArray(report.rhythm?.heatmap90d)
        ? report.rhythm.heatmap90d.map((d) => {
            const lvl = Math.max(0, Math.min(4, Math.floor(safeFiniteNumber(d.level, 0)))) as 0 | 1 | 2 | 3 | 4;
            return {
              date: safeDateString(d.date),
              weekday: Math.max(0, Math.min(6, Math.floor(safeFiniteNumber(d.weekday, 0)))),
              requestCount: Math.max(0, Math.round(safeFiniteNumber(d.requestCount, 0))),
              totalTokens: Math.max(0, Math.round(safeFiniteNumber(d.totalTokens, 0))),
              estimatedUsd: Math.max(0, safeFiniteNumber(d.estimatedUsd, 0)),
              level: lvl,
            };
          })
        : [],
      longestStreakDays: Math.max(0, Math.round(safeFiniteNumber(report.rhythm?.longestStreakDays, 0))),
      currentStreakDays: Math.max(0, Math.round(safeFiniteNumber(report.rhythm?.currentStreakDays, 0))),
      activeDays90d: Math.max(0, Math.round(safeFiniteNumber(report.rhythm?.activeDays90d, 0))),
      activeDaysInPeriod: Math.max(0, Math.round(safeFiniteNumber(report.rhythm?.activeDaysInPeriod, 0))),
      busiestDay: safeBusiestDay && safeBusiestDay.date ? safeBusiestDay : null,
      hourly24: Array.isArray(report.rhythm?.hourly24)
        ? report.rhythm.hourly24.slice(0, 24).map((h, idx) => ({
            hour: Math.max(0, Math.min(23, Math.floor(safeFiniteNumber(h.hour, idx)))),
            requestCount: Math.max(0, Math.round(safeFiniteNumber(h.requestCount, 0))),
            totalTokens: Math.max(0, Math.round(safeFiniteNumber(h.totalTokens, 0))),
            sharePct: Math.max(0, Math.min(100, safeFiniteNumber(h.sharePct, 0))),
          }))
        : [],
      peakHour: safePeakHour,
    },
    sessionQuota: {
      totalSessions: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.totalSessions, 0))),
      avgTurnsPerSession: Math.max(0, safeFiniteNumber(report.sessionQuota?.avgTurnsPerSession, 0)),
      maxTurnsInSession: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.maxTurnsInSession, 0))),
      avgTurnDurationSec: safeNullableFiniteNumber(report.sessionQuota?.avgTurnDurationSec),
      medianTurnDurationSec: safeNullableFiniteNumber(report.sessionQuota?.medianTurnDurationSec),
      durationSampleCount: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.durationSampleCount, 0))),
      highWatermarkTurns: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.highWatermarkTurns, 0))),
      highWatermarkTurnSharePct: Math.max(0, Math.min(100, safeFiniteNumber(report.sessionQuota?.highWatermarkTurnSharePct, 0))),
      highWatermarkThresholdPct: Math.max(1, Math.min(100, Math.round(safeFiniteNumber(report.sessionQuota?.highWatermarkThresholdPct, 75)))),
      fiveHourCapHits: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.fiveHourCapHits, 0))),
      fiveHourLowWarnings: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.fiveHourLowWarnings, 0))),
      lowestFiveHourPct: safeNullableFiniteNumber(report.sessionQuota?.lowestFiveHourPct),
      quotaSampleCount: Math.max(0, Math.round(safeFiniteNumber(report.sessionQuota?.quotaSampleCount, 0))),
      quotaLowThresholdPct: Math.max(0, Math.min(100, Math.round(safeFiniteNumber(report.sessionQuota?.quotaLowThresholdPct, 20)))),
      quotaCapThresholdPct: Math.max(0, Math.min(100, Math.round(safeFiniteNumber(report.sessionQuota?.quotaCapThresholdPct, 1)))),
    },
  };
}

/**
 * 投影 P2-3 项目 / 环境成本归因与周配额续航报告：
 * 严格约束字段类型与范围，开启全局隐私脱敏模式时强制应用确定性 Project #N / Remote #N 掩码。
 */
export function projectProjectAttributionReport(
  report: ProjectAttributionReport,
  options?: { privacyMasked?: boolean },
): ProjectAttributionReport {
  const effective = options?.privacyMasked === true
    ? applyPrivacyMaskToAttributionReport(report, true)
    : report;

  const cleanText = (v: unknown, fallback = '', maxLen = 256): string => {
    if (typeof v !== 'string') return fallback;
    return v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen) || fallback;
  };

  return {
    schemaVersion: 1,
    period: effective.period === 'month' || effective.period === 'all' ? effective.period : 'week',
    mergeWorktrees: effective.mergeWorktrees !== false,
    sortBy: effective.sortBy,
    privacyMasked: effective.privacyMasked === true,
    generatedAt: Math.max(0, Math.round(safeFiniteNumber(effective.generatedAt, Math.floor(Date.now() / 1000)))),
    thresholds: {
      projectWeeklyShareAlertPct: Math.max(0, Math.min(100, Math.round(safeFiniteNumber(effective.thresholds?.projectWeeklyShareAlertPct, 0)))),
      projectWeeklyUsdAlert: Math.max(0, safeFiniteNumber(effective.thresholds?.projectWeeklyUsdAlert, 0)),
    },
    totals: {
      project_count: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.project_count, 0))),
      host_count: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.host_count, 0))),
      turns: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.turns, 0))),
      input_tokens: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.input_tokens, 0))),
      output_tokens: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.output_tokens, 0))),
      cached_tokens: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.cached_tokens, 0))),
      cache_write_tokens: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.cache_write_tokens, 0))),
      total_tokens: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.total_tokens, 0))),
      cache_hit_rate_pct: Math.max(0, Math.min(100, safeFiniteNumber(effective.totals?.cache_hit_rate_pct, 0))),
      estimated_usd: Math.max(0, safeFiniteNumber(effective.totals?.estimated_usd, 0)),
      unassigned_turns: Math.max(0, Math.round(safeFiniteNumber(effective.totals?.unassigned_turns, 0))),
      unassigned_usd: Math.max(0, safeFiniteNumber(effective.totals?.unassigned_usd, 0)),
    },
    projects: (Array.isArray(effective.projects) ? effective.projects : []).slice(0, 500).map((p) => ({
      project_id: cleanText(p.project_id, '', 64),
      project_key: cleanText(p.project_key, '__unassigned__', 512),
      project_name: cleanText(p.project_name, '未归属 / CLI', 160),
      project_path: effective.privacyMasked ? cleanText(p.project_path, '', 64) : cleanText(p.project_path, '', 512),
      is_unassigned: p.is_unassigned === true,
      host_label: cleanText(p.host_label, 'local', 120),
      environment_kind: p.environment_kind === 'ssh' ? 'ssh' : 'local',
      turns: Math.max(0, Math.round(safeFiniteNumber(p.turns, 0))),
      input_tokens: Math.max(0, Math.round(safeFiniteNumber(p.input_tokens, 0))),
      output_tokens: Math.max(0, Math.round(safeFiniteNumber(p.output_tokens, 0))),
      cached_tokens: Math.max(0, Math.round(safeFiniteNumber(p.cached_tokens, 0))),
      cache_write_tokens: Math.max(0, Math.round(safeFiniteNumber(p.cache_write_tokens, 0))),
      total_tokens: Math.max(0, Math.round(safeFiniteNumber(p.total_tokens, 0))),
      cache_hit_rate_pct: Math.max(0, Math.min(100, safeFiniteNumber(p.cache_hit_rate_pct, 0))),
      estimated_usd: Math.max(0, safeFiniteNumber(p.estimated_usd, 0)),
      cost_share_pct: Math.max(0, Math.min(100, safeFiniteNumber(p.cost_share_pct, 0))),
      token_share_pct: Math.max(0, Math.min(100, safeFiniteNumber(p.token_share_pct, 0))),
      worktree_count: Math.max(0, Math.round(safeFiniteNumber(p.worktree_count, 0))),
      worktrees: (Array.isArray(p.worktrees) ? p.worktrees : []).slice(0, 64).map((w) => ({
        workspace_key: cleanText(w.workspace_key, '__unassigned__', 512),
        label: cleanText(w.label, '', 160),
        turns: Math.max(0, Math.round(safeFiniteNumber(w.turns, 0))),
        total_tokens: Math.max(0, Math.round(safeFiniteNumber(w.total_tokens, 0))),
        estimated_usd: Math.max(0, safeFiniteNumber(w.estimated_usd, 0)),
        share_pct: Math.max(0, Math.min(100, safeFiniteNumber(w.share_pct, 0))),
        last_active_at: Math.max(0, Math.round(safeFiniteNumber(w.last_active_at, 0))),
      })),
      models: (Array.isArray(p.models) ? p.models : []).slice(0, 8).map((m) => cleanText(m, '', 120)).filter(Boolean),
      last_active_at: Math.max(0, Math.round(safeFiniteNumber(p.last_active_at, 0))),
      ...(p.exceeds_share_alert ? { exceeds_share_alert: true } : {}),
      ...(p.exceeds_usd_alert ? { exceeds_usd_alert: true } : {}),
    })),
    hosts: (Array.isArray(effective.hosts) ? effective.hosts : []).slice(0, 100).map((h) => ({
      host_label: cleanText(h.host_label, 'local', 120),
      environment_kind: h.environment_kind === 'ssh' ? 'ssh' : 'local',
      project_count: Math.max(0, Math.round(safeFiniteNumber(h.project_count, 0))),
      turns: Math.max(0, Math.round(safeFiniteNumber(h.turns, 0))),
      input_tokens: Math.max(0, Math.round(safeFiniteNumber(h.input_tokens, 0))),
      output_tokens: Math.max(0, Math.round(safeFiniteNumber(h.output_tokens, 0))),
      cached_tokens: Math.max(0, Math.round(safeFiniteNumber(h.cached_tokens, 0))),
      cache_write_tokens: Math.max(0, Math.round(safeFiniteNumber(h.cache_write_tokens, 0))),
      total_tokens: Math.max(0, Math.round(safeFiniteNumber(h.total_tokens, 0))),
      cache_hit_rate_pct: Math.max(0, Math.min(100, safeFiniteNumber(h.cache_hit_rate_pct, 0))),
      estimated_usd: Math.max(0, safeFiniteNumber(h.estimated_usd, 0)),
      cost_share_pct: Math.max(0, Math.min(100, safeFiniteNumber(h.cost_share_pct, 0))),
      token_share_pct: Math.max(0, Math.min(100, safeFiniteNumber(h.token_share_pct, 0))),
      last_active_at: Math.max(0, Math.round(safeFiniteNumber(h.last_active_at, 0))),
    })),
    runway: {
      status:
        effective.runway?.status === 'safe' ||
        effective.runway?.status === 'tight' ||
        effective.runway?.status === 'critical'
          ? effective.runway.status
          : 'insufficient_data',
      dailyBurnPct: safeNullableFiniteNumber(effective.runway?.dailyBurnPct),
      dailyBurnUsd: safeNullableFiniteNumber(effective.runway?.dailyBurnUsd),
      burn3dUsdPerDay: safeNullableFiniteNumber(effective.runway?.burn3dUsdPerDay),
      burn7dUsdPerDay: safeNullableFiniteNumber(effective.runway?.burn7dUsdPerDay),
      currentWeeklyRemainingPct: safeNullableFiniteNumber(effective.runway?.currentWeeklyRemainingPct),
      weeklyResetTime: effective.runway?.weeklyResetTime ? cleanText(effective.runway.weeklyResetTime, '', 64) : null,
      hoursUntilReset: safeNullableFiniteNumber(effective.runway?.hoursUntilReset),
      projectedExhaustAt: safeNullableFiniteNumber(effective.runway?.projectedExhaustAt),
      projectedExhaustAtIso: effective.runway?.projectedExhaustAtIso ? cleanText(effective.runway.projectedExhaustAtIso, '', 64) : null,
      hoursBeforeReset: safeNullableFiniteNumber(effective.runway?.hoursBeforeReset),
      projectedRemainingAtResetPct: safeNullableFiniteNumber(effective.runway?.projectedRemainingAtResetPct),
      rateSource:
        effective.runway?.rateSource === 'quota_history' ||
        effective.runway?.rateSource === 'equivalence' ||
        effective.runway?.rateSource === 'cycle_elapsed'
          ? effective.runway.rateSource
          : 'none',
      sampleCount: Math.max(0, Math.round(safeFiniteNumber(effective.runway?.sampleCount, 0))),
      recommendationKey: cleanText(effective.runway?.recommendationKey, 'runway.rec.insufficient_data', 64),
      recommendationText: cleanText(effective.runway?.recommendationText, '', 280),
      recommendationTextEn: cleanText(effective.runway?.recommendationTextEn, '', 280),
    },
    alerts: (Array.isArray(effective.alerts) ? effective.alerts : []).slice(0, 64).map((a) => ({
      project_id: cleanText(a.project_id, '', 64),
      project_key: cleanText(a.project_key, '__unassigned__', 512),
      project_name: cleanText(a.project_name, '', 160),
      host_label: cleanText(a.host_label, 'local', 120),
      kind: a.kind === 'share' ? 'share' : 'usd',
      actualValue: Math.max(0, safeFiniteNumber(a.actualValue, 0)),
      thresholdValue: Math.max(0, safeFiniteNumber(a.thresholdValue, 0)),
      cost_share_pct: Math.max(0, Math.min(100, safeFiniteNumber(a.cost_share_pct, 0))),
      estimated_usd: Math.max(0, safeFiniteNumber(a.estimated_usd, 0)),
    })),
  };
}
