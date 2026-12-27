/**
 * AntigravityBox — Windows system notifications (Electron Notification).
 * 上游语义:智能切换开启且监测配额 ≤ 阈值时"发出换号提醒";更新静默检查发现新版本时温和提示。
 * 主进程独占 Notification;渲染层不感知。设置里 notificationsEnabled=false 时全部静默。
 */
import electron from 'electron';
import { Backend } from './backend.js';

export interface NotifyDeps {
  /** 通知点击后的跳转动作(如打开主界面)。 */
  onActivate?: () => void;
  /** 读取当前通知总开关。 */
  enabled: () => boolean;
  /** 可选自定义发送器（用于单测拦截，不依赖 Electron 运行时）。 */
  send?: (title: string, body: string) => void;
}

/** 单实例通知门面:同一事件在一次会话内不重复轰炸。 */
class NotificationGate {
  private lastFired = new Map<string, number>();
  fire(key: string, cooldownMs: number, show: () => void): boolean {
    const now = Date.now();
    const last = this.lastFired.get(key) ?? 0;
    if (now - last < cooldownMs) return false;
    this.lastFired.set(key, now);
    show();
    return true;
  }
  /** 清除某键的冷却(配额恢复健康后重新布防)。 */
  clear(key: string): void { this.lastFired.delete(key); }
  /** 清空全部冷却记录（测试用）。 */
  clearAll(): void { this.lastFired.clear(); }
}

function showNotification(deps: NotifyDeps, title: string, body: string): void {
  if (deps.send) {
    deps.send(title, body);
    return;
  }
  const NotificationCtor = (electron as unknown as { Notification?: typeof Electron.Notification })?.Notification;
  if (!NotificationCtor?.isSupported?.()) return;
  const notification = new NotificationCtor({
    title,
    body,
    silent: false,
  });
  notification.on('click', () => {
    try { deps.onActivate?.(); } catch { /* 窗口创建失败不致命 */ }
  });
  notification.show();
}

const quotaGate = new NotificationGate();
const resetGate = new NotificationGate();
const budgetGate = new NotificationGate();
const updateGate = new NotificationGate();

const quotaResetTracker = new Map<string, { remaining: number; resetTime: string | null }>();

/** 清空配额重置跟踪基线与去重闸门（仅供单元测试重置状态）。 */
export function resetQuotaResetTrackerForTests(): void {
  quotaResetTracker.clear();
  resetGate.clearAll?.();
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
    return quotaGate.fire(`low:${recommend.currentEmail}`, 30 * 60_000, () => {
      const candidate = recommend.bestCandidate
        ? `。建议切换到 ${recommend.bestCandidate.email}(${recommend.bestCandidate.remaining}%)`
        : '。没有达到准入线的备用账号';
      showNotification(
        deps,
        '配额接近阈值',
        `${recommend.currentEmail} 的监测配额仅剩 ${Math.round(remaining)}%${candidate}`,
      );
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
          quotaResetTracker.set(trackKey, { remaining: win.remaining, resetTime });
          if (!prev) continue;
          const crossedResetAt = Boolean(prev.resetTime && !Number.isNaN(Date.parse(prev.resetTime)) && Date.parse(prev.resetTime) <= nowMs);
          const resetTimeChanged = Boolean(prev.resetTime && resetTime && prev.resetTime !== resetTime);
          const bigJump = win.remaining - prev.remaining >= 0.35;
          if (prev.remaining <= 0.5 && win.remaining >= 0.85 && (bigJump || crossedResetAt || resetTimeChanged)) {
            const gateKey = `reset:${trackKey}:${resetTime || Math.floor(nowMs / 1_800_000)}`;
            const periodLabel = win.period === '5h' ? '5 小时' : '每周';
            const didFire = resetGate.fire(gateKey, 30 * 60_000, () => {
              showNotification(
                deps,
                '配额已重置恢复',
                `${email} 的 ${groupLabel}（${periodLabel}）配额已恢复至 ${Math.round(win.remaining * 100)}%。`,
              );
            });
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
  backend: Backend,
  deps: NotifyDeps,
  dailyBudgetUsd: number,
  now = new Date(),
): Promise<boolean> {
  if (!deps.enabled() || !Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0) return false;
  const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  try {
    const summary = await backend.usageSummary({ period: 'today' }) as Record<string, any>;
    const todayUsd = Number(
      summary?.periods?.today?.summary?.totals?.estimated_usd
      ?? summary?.periods?.today?.totals?.estimated_usd
      ?? summary?.selected?.summary?.totals?.estimated_usd
      ?? summary?.totals?.estimated_usd
      ?? 0,
    );
    if (!Number.isFinite(todayUsd) || todayUsd < dailyBudgetUsd) {
      budgetGate.clear(`budget:${dayKey}`);
      return false;
    }
    return budgetGate.fire(`budget:${dayKey}`, 24 * 3600_000, () => {
      showNotification(
        deps,
        '今日费用已达预算上限',
        `今日估算消费 $${todayUsd.toFixed(2)}，已达到设定阈值 $${dailyBudgetUsd.toFixed(2)}。`,
      );
    });
  } catch { /* 用量扫描暂不可用时静默 */ }
  return false;
}

/** 更新提醒:每个版本号只提醒一次。 */
export function notifyUpdateAvailable(deps: NotifyDeps, latestVersion: string): boolean {
  if (!deps.enabled()) return false;
  return updateGate.fire(`update:${latestVersion}`, Number.POSITIVE_INFINITY, () => {
    showNotification(deps, 'AntigravityBox 有新版本', `v${latestVersion} 已发布 — 可在「关于」页下载并校验后安装。`);
  });
}
