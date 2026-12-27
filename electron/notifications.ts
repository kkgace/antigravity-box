/**
 * AntigravityBox — Windows system notifications (Electron Notification).
 * 上游语义:智能切换开启且监测配额 ≤ 阈值时"发出换号提醒";更新静默检查发现新版本时温和提示。
 * 主进程独占 Notification;渲染层不感知。设置里 notificationsEnabled=false 时全部静默。
 */
import electron from 'electron';
import { generateGentleChimeWavBase64 } from '../core/agent-notifier.js';
import { runPowerShellScriptViaStdin } from '../windows/shell.js';
import { Backend } from './backend.js';

export interface NotifyDeps {
  /** 通知点击后的跳转动作(如打开主界面)。 */
  onActivate?: () => void;
  /** 读取当前通知总开关。 */
  enabled: () => boolean;
  /** 可选自定义发送器（用于单测拦截，不依赖 Electron 运行时）。 */
  send?: (title: string, body: string) => void;
  /** 可选焦点静默判定：返回 true 时抑制系统桌面通知弹窗。 */
  shouldSilenceForFocus?: () => Promise<boolean> | boolean;
  /** 焦点静默触发回调（便于记录静默日志）。 */
  onFocusSilenced?: (title: string, body: string) => void;
  /** 可选本地轻柔提示音播放钩子。 */
  playSound?: () => void;
}

const MAX_GATE_ENTRIES = 256;
const MAX_QUOTA_RESET_TRACKER_ENTRIES = 512;
const RESET_GATE_RETENTION_MS = 2 * 3600_000;

/** 单实例通知门面:同一事件在一次会话内不重复轰炸，并具备容量上限与陈旧键清理。 */
class NotificationGate {
  private lastFired = new Map<string, number>();

  constructor(private readonly maxEntries = MAX_GATE_ENTRIES) {}

  fire(key: string, cooldownMs: number, show: () => void, now = Date.now()): boolean {
    const last = this.lastFired.get(key);
    if (last !== undefined && now - last < cooldownMs) return false;
    if (this.lastFired.has(key)) {
      this.lastFired.delete(key);
    } else if (this.lastFired.size >= this.maxEntries) {
      const oldestKey = this.lastFired.keys().next().value;
      if (oldestKey !== undefined) this.lastFired.delete(oldestKey);
    }
    this.lastFired.set(key, now);
    show();
    return true;
  }

  /** 按条件裁剪过期或历史日期的冷却记录。 */
  prune(shouldRemove: (key: string, firedAt: number) => boolean): void {
    for (const [key, firedAt] of this.lastFired) {
      if (shouldRemove(key, firedAt)) {
        this.lastFired.delete(key);
      }
    }
  }

  /** 清除某键的冷却(配额恢复健康后重新布防)。 */
  clear(key: string): void { this.lastFired.delete(key); }
  /** 清空全部冷却记录（测试用）。 */
  clearAll(): void { this.lastFired.clear(); }
  /** 当前保留条目数（测试用）。 */
  get size(): number { return this.lastFired.size; }
}

function showNotification(deps: NotifyDeps, title: string, body: string, silent = false): void {
  if (deps.send) {
    deps.send(title, body);
    return;
  }
  const NotificationCtor = (electron as unknown as { Notification?: typeof Electron.Notification })?.Notification;
  if (!NotificationCtor?.isSupported?.()) return;
  const notification = new NotificationCtor({
    title,
    body,
    silent,
  });
  notification.on('click', () => {
    try { deps.onActivate?.(); } catch { /* 窗口创建失败不致命 */ }
  });
  notification.show();
}

async function isSilencedByFocus(deps: NotifyDeps): Promise<boolean> {
  if (!deps.shouldSilenceForFocus) return false;
  try {
    return Boolean(await deps.shouldSilenceForFocus());
  } catch {
    return false;
  }
}

let cachedChimeWavBase64: string | null = null;

/**
 * 播放内置零依赖轻柔双音提示音（Windows SoundPlayer 内存流，无外部音频文件，WinPS 5.1 兼容）。
 */
export function playGentleChimeWindows(): void {
  if (process.platform !== 'win32') return;
  try {
    if (!cachedChimeWavBase64) {
      cachedChimeWavBase64 = generateGentleChimeWavBase64();
    }
    const script = [
      '$b64 = $env:AGBOX_WAV_B64',
      'if ([string]::IsNullOrEmpty($b64)) { exit 0 }',
      '$bytes = [System.Convert]::FromBase64String($b64)',
      '$ms = New-Object System.IO.MemoryStream(,$bytes)',
      '$sp = New-Object System.Media.SoundPlayer($ms)',
      'try { $sp.PlaySync() } finally { $sp.Dispose(); $ms.Dispose() }',
    ].join('\n');
    void runPowerShellScriptViaStdin(script, {
      timeoutMs: 4000,
      env: { AGBOX_WAV_B64: cachedChimeWavBase64 },
    }).catch(() => {});
  } catch {
    // 提示音播放失败绝不阻断主流程
  }
}

/** 分发 Agent 状态桌面提醒（复用主进程单实例 Electron Notification 与激活回调）。 */
export function dispatchAgentNotification(
  deps: NotifyDeps,
  title: string,
  body: string,
  options?: { playSound?: boolean; silent?: boolean },
): boolean {
  if (!deps.enabled()) return false;
  showNotification(deps, title, body, options?.silent === true);
  if (options?.playSound) {
    try {
      if (deps.playSound) deps.playSound();
      else playGentleChimeWindows();
    } catch {
      // 忽略提示音异常
    }
  }
  return true;
}

const quotaGate = new NotificationGate(MAX_GATE_ENTRIES);
const resetGate = new NotificationGate(MAX_GATE_ENTRIES);
const budgetGate = new NotificationGate(32);
const projectAlertGate = new NotificationGate(128);
const updateGate = new NotificationGate(64);

const quotaResetTracker = new Map<string, { remaining: number; resetTime: string | null; updatedAt: number }>();

function setQuotaResetTrackerEntry(
  key: string,
  entry: { remaining: number; resetTime: string | null; updatedAt: number },
): void {
  if (quotaResetTracker.has(key)) {
    quotaResetTracker.delete(key);
  } else if (quotaResetTracker.size >= MAX_QUOTA_RESET_TRACKER_ENTRIES) {
    const oldestKey = quotaResetTracker.keys().next().value;
    if (oldestKey !== undefined) quotaResetTracker.delete(oldestKey);
  }
  quotaResetTracker.set(key, entry);
}

/** 清空配额重置跟踪基线与去重闸门（仅供单元测试重置状态）。 */
export function resetQuotaResetTrackerForTests(): void {
  quotaResetTracker.clear();
  resetGate.clearAll();
  budgetGate.clearAll();
  projectAlertGate.clearAll();
  quotaGate.clearAll();
  updateGate.clearAll();
}

/** 读取各通知追踪器当前条目数（仅供单元测试验证容量上限与日期清理）。 */
export function getNotificationTrackerSizesForTests(): {
  quotaResetTracker: number;
  resetGate: number;
  budgetGate: number;
  projectAlertGate: number;
  quotaGate: number;
  updateGate: number;
} {
  return {
    quotaResetTracker: quotaResetTracker.size,
    resetGate: resetGate.size,
    budgetGate: budgetGate.size,
    projectAlertGate: projectAlertGate.size,
    quotaGate: quotaGate.size,
    updateGate: updateGate.size,
  };
}

/**
 * 配额阈值提醒:复用 auto_switch_recommend 的同一套融合配额/阈值语义。
 * 每个"账号"触发一次后冷却 30 分钟;恢复到阈值以上时清除冷却重新布防。
 */
export async function checkQuotaThresholdNotification(backend: Backend, deps: NotifyDeps): Promise<boolean> {
  if (!deps.enabled()) return false;
  try {
    const recommend = await backend.autoSwitchRecommend();
    if (!recommend.enabled || !Number.isFinite(recommend.currentRemaining)) return false;
    const cfg = await backend.accountsManager.getAutoSwitchConfig();
    const remaining = recommend.currentRemaining as number;
    const threshold = cfg.reserve_percentage;
    if (remaining > threshold) {
      // 健康:清掉该账号的冷却,下次跌落立即提醒
      quotaGate.clear(`low:${recommend.currentEmail}`);
      return false;
    }
    // 同一下跌周期内最多提醒一次(30 分钟冷却)
    const candidate = recommend.bestCandidate
      ? `。建议切换到 ${recommend.bestCandidate.email}(${recommend.bestCandidate.remaining}%)`
      : '。没有达到准入线的备用账号';
    const title = '配额接近阈值';
    const body = `${recommend.currentEmail} 的监测配额仅剩 ${Math.round(remaining)}%${candidate}`;
    if (await isSilencedByFocus(deps)) {
      deps.onFocusSilenced?.(title, body);
      return false;
    }
    return quotaGate.fire(`low:${recommend.currentEmail}`, 30 * 60_000, () => {
      showNotification(deps, title, body);
    });
  } catch { /* 推荐服务暂不可用:静默,下轮再试 */ }
  return false;
}

/**
 * 配额重置恢复提醒：
 * 首次采样仅建立基线不误报；当此前 ≤50% 的 5h/周配额恢复至 ≥85% 且伴随显著抬升或重置时间推进时发送一次通知。
 */
export async function checkQuotaResetNotification(
  backend: Pick<Backend, 'accountList'>,
  deps: NotifyDeps,
  resetNotifyEnabled = true,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!deps.enabled() || !resetNotifyEnabled) return false;
  let fired = false;
  resetGate.prune((_key, firedAt) => nowMs - firedAt > RESET_GATE_RETENTION_MS);
  try {
    const list = await backend.accountList({ forceLive: false }) as { accounts?: Array<Record<string, any>> };
    const accounts = Array.isArray(list?.accounts) ? list.accounts : [];
    for (const acct of accounts) {
      const email = typeof acct?.email === 'string' ? acct.email.trim() : '';
      if (!email) continue;
      const groups = Array.isArray(acct?.quotaGroups) ? acct.quotaGroups : [];
      for (const group of groups) {
        const groupKey = String(group?.key || group?.displayName || 'pool');
        const groupLabel = String(group?.displayName || groupKey);
        const windows = Array.isArray(group?.windows) ? group.windows : [];
        for (const win of windows) {
          if (win?.period !== '5h' && win?.period !== 'weekly') continue;
          if (win?.known === false || typeof win?.remaining !== 'number' || !Number.isFinite(win.remaining)) continue;
          if (win.remaining < 0 || win.remaining > 1) continue;
          const resetTime = typeof win.resetTime === 'string' && win.resetTime.trim() ? win.resetTime : null;
          const trackKey = `${email.toLowerCase()}|${groupKey}|${win.period}`;
          const prev = quotaResetTracker.get(trackKey);
          setQuotaResetTrackerEntry(trackKey, { remaining: win.remaining, resetTime, updatedAt: nowMs });
          if (!prev) continue;
          const crossedResetAt = Boolean(prev.resetTime && !Number.isNaN(Date.parse(prev.resetTime)) && Date.parse(prev.resetTime) <= nowMs);
          const resetTimeChanged = Boolean(prev.resetTime && resetTime && prev.resetTime !== resetTime);
          const bigJump = win.remaining - prev.remaining >= 0.35;
          if (prev.remaining <= 0.5 && win.remaining >= 0.85 && (bigJump || crossedResetAt || resetTimeChanged)) {
            const gateKey = `reset:${trackKey}:${resetTime || Math.floor(nowMs / 1_800_000)}`;
            const periodLabel = win.period === '5h' ? '5 小时' : '每周';
            const title = '配额已重置恢复';
            const body = `${email} 的 ${groupLabel}（${periodLabel}）配额已恢复至 ${Math.round(win.remaining * 100)}%。`;
            if (await isSilencedByFocus(deps)) {
              deps.onFocusSilenced?.(title, body);
              continue;
            }
            const didFire = resetGate.fire(gateKey, 30 * 60_000, () => {
              showNotification(deps, title, body);
            }, nowMs);
            if (didFire) fired = true;
          }
        }
      }
    }
  } catch { /* 配额读取暂不可用时静默，下轮再试 */ }
  return fired;
}

/** 每日费用预算预警：当日估算 USD 达到设定上限时每个自然日最多提醒一次。 */
export async function checkDailyBudgetNotification(
  backend: Pick<Backend, 'usageSummary'>,
  deps: NotifyDeps,
  dailyBudgetUsd: number,
  now = new Date(),
): Promise<boolean> {
  if (!deps.enabled() || !Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0) return false;
  const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const gateKey = `budget:${dayKey}`;
  // 自然日切换时自动清理历史日期的预算门控键，防止长期运行累积。
  budgetGate.prune((key) => key !== gateKey);
  try {
    const summary = await backend.usageSummary({ period: 'today' }) as Record<string, any> | null | undefined;
    if (!summary || typeof summary !== 'object') return false;
    const hasError = Boolean(
      summary.hasError ||
      summary.has_error ||
      summary.periods?.today?.hasError ||
      summary.periods?.today?.summary?.hasError ||
      summary.selected?.hasError ||
      summary.selected?.summary?.hasError,
    );
    const rawUsd =
      summary.periods?.today?.summary?.totals?.estimated_usd
      ?? summary.periods?.today?.totals?.estimated_usd
      ?? summary.selected?.summary?.totals?.estimated_usd
      ?? summary.totals?.estimated_usd;
    if (hasError || rawUsd === undefined || rawUsd === null) {
      // L-05: 瞬时查询失败或数据不完整时保持原冷却门控，不清除当日已触发记录。
      return false;
    }
    const todayUsd = Number(rawUsd);
    if (!Number.isFinite(todayUsd) || todayUsd <= 0 || todayUsd < dailyBudgetUsd) {
      // 同日内消费仅单调递增，瞬时返回 0 或低于阈值时不清除当日门控，杜绝重复弹框。
      return false;
    }
    const title = '今日费用已达预算上限';
    const body = `今日估算消费 $${todayUsd.toFixed(2)}，已达到设定阈值 $${dailyBudgetUsd.toFixed(2)}。`;
    if (await isSilencedByFocus(deps)) {
      deps.onFocusSilenced?.(title, body);
      return false;
    }
    return budgetGate.fire(gateKey, 24 * 3600_000, () => {
      showNotification(deps, title, body);
    }, now.getTime());
  } catch { /* 用量扫描暂不可用时静默，保持原门控不清除 */ }
  return false;
}

/** 计算 ISO 周键（YYYY-Www），用于单项目周预算/占比提醒按周去重。 */
function isoWeekKey(now: Date): string {
  const d = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export interface ProjectWeeklyAlertOptions {
  projectWeeklyShareAlertPct?: number;
  projectWeeklyUsdAlert?: number;
  privacyMasked?: boolean;
}

/**
 * 单项目周占比 / 周费用预算预警：
 * 按 ISO 周 + 项目 ID + 阈值类型冷却去重，每个自然周内同项目同维度最多提醒一次；
 * 开启隐私脱敏模式时自动展示 Project #N / Remote #N，不泄露真实目录名或主机名。
 */
export async function checkProjectWeeklyAlertNotification(
  backend: Pick<Backend, 'usageProjectAttribution'>,
  deps: NotifyDeps,
  options: ProjectWeeklyAlertOptions,
  now = new Date(),
): Promise<boolean> {
  if (!deps.enabled()) return false;
  const sharePct = typeof options.projectWeeklyShareAlertPct === 'number' && Number.isFinite(options.projectWeeklyShareAlertPct)
    ? Math.max(0, Math.min(100, Math.round(options.projectWeeklyShareAlertPct)))
    : 0;
  const usdAlert = typeof options.projectWeeklyUsdAlert === 'number' && Number.isFinite(options.projectWeeklyUsdAlert)
    ? Math.max(0, Math.round(options.projectWeeklyUsdAlert * 100) / 100)
    : 0;
  if (sharePct <= 0 && usdAlert <= 0) return false;

  const weekKey = isoWeekKey(now);
  const weekPrefix = `proj:${weekKey}:`;
  projectAlertGate.prune((key) => !key.startsWith(weekPrefix));

  let fired = false;
  try {
    const res = await backend.usageProjectAttribution({
      period: 'week',
      mergeWorktrees: true,
      privacyMasked: options.privacyMasked === true,
      projectWeeklyShareAlertPct: sharePct,
      projectWeeklyUsdAlert: usdAlert,
    }) as { report?: { alerts?: Array<{ project_id: string; project_name: string; host_label: string; kind: 'share' | 'usd'; actualValue: number; thresholdValue: number; cost_share_pct: number; estimated_usd: number }> } } | null;
    const alerts = Array.isArray(res?.report?.alerts) ? res.report.alerts : [];
    for (const alert of alerts) {
      if (!alert || !alert.project_id) continue;
      const gateKey = `${weekPrefix}${alert.project_id}:${alert.kind}`;
      const hostSuffix = alert.host_label && alert.host_label !== 'local' ? ` (${alert.host_label})` : '';
      const title = alert.kind === 'share' ? '单项目周占比已达预警线' : '单项目周费用已达预算上限';
      const body = alert.kind === 'share'
        ? `项目「${alert.project_name}」${hostSuffix}本周消耗占比达 ${alert.cost_share_pct.toFixed(1)}%（阈值 ${alert.thresholdValue}%），估算费用 $${alert.estimated_usd.toFixed(2)}。`
        : `项目「${alert.project_name}」${hostSuffix}本周估算费用达 $${alert.estimated_usd.toFixed(2)}（阈值 $${alert.thresholdValue.toFixed(2)}，占比 ${alert.cost_share_pct.toFixed(1)}%）。`;
      if (await isSilencedByFocus(deps)) {
        deps.onFocusSilenced?.(title, body);
        continue;
      }
      const didFire = projectAlertGate.fire(gateKey, 7 * 24 * 3600_000, () => {
        showNotification(deps, title, body);
      }, now.getTime());
      if (didFire) fired = true;
    }
  } catch { /* 项目归因暂不可用时静默，保持原门控不清除 */ }
  return fired;
}

/** 更新提醒:每个版本号只提醒一次。 */
export function notifyUpdateAvailable(deps: NotifyDeps, latestVersion: string): boolean {
  if (!deps.enabled()) return false;
  return updateGate.fire(`update:${latestVersion}`, Number.POSITIVE_INFINITY, () => {
    showNotification(deps, 'AntigravityBox 有新版本', `v${latestVersion} 已发布 — 可在「关于」页下载并校验后安装。`);
  });
}
