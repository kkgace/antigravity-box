/**
 * GravityBox Conversation Status HUD 底部胶囊栏与响应式容器查询样式片段。
 * 由 runtime/hud-styles.js 拼装为完整 HUD_STYLES_CSS。
 */

export const HUD_STYLES_BAR_CSS = `
@keyframes hud-shimmer {
  0% { background-position: -200% 0; }
  100% { background-position: 200% 0; }
}

@keyframes hud-breathe-dot {
  0%, 100% {
    transform: scale(1.08);
    opacity: 1;
    box-shadow: 0 0 0 0 var(--hud-breathe-glow, rgba(49, 134, 255, 0.55));
  }
  50% {
    transform: scale(0.82);
    opacity: 0.28;
    box-shadow: 0 0 0 3.5px var(--hud-breathe-glow-end, rgba(49, 134, 255, 0));
  }
}

/* Antigravity 原生一体化分段遥测底座 */
.hud-container {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 0;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: 24px;
  overflow: hidden;
  box-sizing: border-box;
  container-type: inline-size;
  container-name: hud;
}

.hud-dock-surface {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 2px;
  max-width: 100%;
  min-width: 0;
  height: 24px;
  padding: 2px 3px;
  border-radius: 8px;
  background-color: var(--hud-dock-bg);
  border: 1px solid var(--hud-dock-border);
  box-shadow: var(--hud-dock-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-sizing: border-box;
  overflow: hidden;
  pointer-events: auto;
}

.hud-seg-sep {
  width: 1px;
  height: 11px;
  background-color: var(--hud-divider);
  flex-shrink: 0;
  margin: 0 1px;
  pointer-events: none;
}

.capsule {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 5.5px;
  background-color: var(--hud-bg);
  border: 1px solid var(--hud-border);
  color: var(--hud-text-secondary);
  font-family: "Google Sans Text", "Google Sans", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: -0.005em;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  outline: none;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  box-sizing: border-box;
  overflow: hidden;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 120ms ease, transform 90ms ease;
}

.capsule:hover,
.capsule.is-active {
  background-color: var(--hud-bg-hover);
  border-color: var(--hud-border-hover);
  color: var(--hud-text-primary);
  box-shadow: var(--hud-seg-shadow-hover);
}

.capsule:focus-visible {
  background-color: var(--hud-bg-hover);
  border-color: var(--hud-accent-blue);
  color: var(--hud-text-primary);
  box-shadow: 0 0 0 1.5px var(--hud-accent-blue), var(--hud-seg-shadow-hover);
}

.capsule:active {
  background-color: var(--hud-bg-active);
  transform: scale(0.985);
}

.capsule.is-skeleton {
  pointer-events: none;
  background: linear-gradient(
    90deg,
    var(--hud-skeleton-base) 25%,
    var(--hud-skeleton-highlight) 50%,
    var(--hud-skeleton-base) 75%
  );
  background-size: 200% 100%;
  animation: hud-shimmer 1.2s infinite linear;
}

.capsule.is-skeleton .capsule-text,
.capsule.is-skeleton .capsule-icon,
.capsule.is-skeleton .capsule-donut,
.capsule.is-skeleton .hud-status-dot,
.capsule.is-skeleton .hud-compaction-badge,
.capsule.is-skeleton .hud-cache-bust-badge,
.capsule.is-skeleton .hud-cache-ttl-badge,
.capsule.is-skeleton .hud-ttft-badge,
.capsule.is-skeleton .hud-failure-badge,
.capsule.is-skeleton .hud-ctx-model-tag,
.capsule.is-skeleton .hud-subagent-tag {
  opacity: 0.35;
}

/* Antigravity 原生状态指示点 (替代秒表图标) */
.hud-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background-color: var(--hud-text-muted);
  flex-shrink: 0;
  margin-right: 5px;
  transition: background-color 150ms ease, box-shadow 150ms ease, opacity 150ms ease;
}

.capsule.is-streaming .hud-status-dot,
.hud-popover.is-streaming .hud-status-dot,
.capsule.is-generating .hud-status-dot,
.hud-popover.is-generating .hud-status-dot {
  background-color: var(--hud-accent-blue);
  opacity: 1;
  animation: none;
}

.capsule.is-executing .hud-status-dot,
.hud-popover.is-executing .hud-status-dot {
  background-color: var(--hud-accent-blue);
  animation: hud-breathe-dot 1.5s ease-in-out infinite;
}

.capsule-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  margin-right: 4px;
  color: var(--hud-accent-blue);
  opacity: 0.85;
}

.hud-action-btn.hud-export-btn,
.hud-action-btn.hud-snippets-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
  padding: 0 6px;
  border-radius: 5.5px;
  background-color: var(--hud-bg);
  border: 1px solid var(--hud-border);
  color: var(--hud-text-secondary);
  font-family: "Google Sans Text", "Google Sans", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  outline: none;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  flex-shrink: 0;
  box-sizing: border-box;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, transform 90ms ease;
}

.hud-action-btn.hud-snippets-btn {
  margin-right: 4px;
}

.hud-action-btn.hud-export-btn:hover,
.hud-action-btn.hud-snippets-btn:hover {
  background-color: var(--hud-bg-hover);
  border-color: var(--hud-border-hover);
  color: var(--hud-text-primary);
}

.hud-action-btn.hud-export-btn:active,
.hud-action-btn.hud-snippets-btn:active {
  background-color: var(--hud-bg-active);
  transform: scale(0.97);
}

.hud-action-btn.hud-export-btn.is-busy {
  opacity: 0.7;
  cursor: progress;
}

.hud-action-btn.hud-export-btn.is-copied {
  color: var(--hud-accent-green, #34a853);
  border-color: var(--hud-accent-green, #34a853);
}

.hud-action-btn.hud-export-btn.is-failed {
  color: var(--hud-accent-red, #ea4335);
  border-color: var(--hud-accent-red, #ea4335);
}

.hud-export-icon,
.hud-snippets-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  opacity: 0.85;
}

@container hud (max-width: 460px) {
  .hud-export-text,
  .hud-snippets-text {
    display: none;
  }
  .hud-action-btn.hud-export-btn,
  .hud-action-btn.hud-snippets-btn {
    padding: 0 5px;
  }
}

/* 上下文常驻胶囊左侧压缩次数徽章 (0 次隐藏，1 实心品牌蓝 / 2 实心琥珀 / 3+ 实心正红，数字统一纯白) */
.hud-compaction-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 12px;
  height: 12px;
  padding: 0 3px;
  margin-right: 5.5px;
  border-radius: 9999px;
  border: 1px solid var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  box-sizing: border-box;
  box-shadow: var(--hud-compaction-low-shadow);
  transition: background 180ms ease, color 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}

.hud-compaction-badge.is-compaction-low {
  border-color: var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  box-shadow: var(--hud-compaction-low-shadow);
}

.hud-compaction-badge.is-compaction-warn {
  border-color: var(--hud-compaction-warn-border);
  background: var(--hud-compaction-warn-bg);
  color: var(--hud-compaction-warn-fg);
  box-shadow: var(--hud-compaction-warn-shadow);
}

.hud-compaction-badge.is-compaction-danger {
  border-color: var(--hud-compaction-danger-border);
  background: var(--hud-compaction-danger-bg);
  color: var(--hud-compaction-danger-fg);
  box-shadow: var(--hud-compaction-danger-shadow);
}

.hud-compaction-badge[hidden] {
  display: none !important;
}

/* Token 胶囊异常缓存击穿轻提示徽章（仅同模型 TTL 内连续击穿时显示） */
.hud-cache-bust-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 12px;
  padding: 0 4px;
  margin-left: 5px;
  border-radius: 9999px;
  border: 1px solid var(--hud-compaction-danger-border);
  background: var(--hud-compaction-danger-bg);
  color: var(--hud-compaction-danger-fg);
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  flex-shrink: 0;
  box-sizing: border-box;
  box-shadow: var(--hud-compaction-danger-shadow);
  transition: background 180ms ease, color 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}

.hud-cache-bust-badge[hidden] {
  display: none !important;
}

.capsule-tokens.has-cache-bust {
  border-color: rgba(220, 38, 38, 0.45);
}

/* v0.4.0 P0-2: KV-Cache 5 分钟 TTL 倒计时胶囊徽标（绿 hot / 黄 cooling / 红 expiring / 灰 expired） */
.hud-cache-ttl-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 12.5px;
  padding: 0 4.5px;
  margin-left: 5px;
  border-radius: 9999px;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  box-sizing: border-box;
  border: 1px solid transparent;
  transition: background-color 180ms ease, color 180ms ease, border-color 180ms ease;
}

.hud-cache-ttl-badge[hidden] {
  display: none !important;
}

.hud-cache-ttl-badge.is-ttl-hot {
  background-color: rgba(34, 197, 94, 0.14);
  border-color: rgba(34, 197, 94, 0.38);
  color: #16a34a;
}

.hud-cache-ttl-badge.is-ttl-cooling {
  background-color: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.45);
  color: #d97706;
}

.hud-cache-ttl-badge.is-ttl-expiring {
  background-color: rgba(239, 68, 68, 0.18);
  border-color: rgba(239, 68, 68, 0.52);
  color: #dc2626;
}

.hud-cache-ttl-badge.is-ttl-expired {
  background-color: var(--hud-badge-bg);
  border-color: var(--hud-divider);
  color: var(--hud-text-muted);
}

/* v0.4.0 P0-2: TTFT 慢等待与失败分类胶囊徽标 */
.hud-ttft-badge,
.hud-failure-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 12.5px;
  padding: 0 4.5px;
  margin-left: 5px;
  border-radius: 9999px;
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  box-sizing: border-box;
  border: 1px solid transparent;
  transition: background-color 180ms ease, color 180ms ease, border-color 180ms ease;
}

.hud-ttft-badge[hidden],
.hud-failure-badge[hidden] {
  display: none !important;
}

.hud-ttft-badge.is-ttft-slow,
.hud-failure-badge.is-failure-warn {
  background-color: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.46);
  color: #d97706;
}

.hud-ttft-badge.is-ttft-stalled,
.hud-failure-badge.is-failure-error {
  background-color: rgba(239, 68, 68, 0.18);
  border-color: rgba(239, 68, 68, 0.52);
  color: #dc2626;
}

.capsule-session.has-failure-alert {
  border-color: rgba(239, 68, 68, 0.45);
}

/* 常驻上下文胶囊模型归属短标 (仅 Orchestrator 双阶段或多模型切换时显示) */
.hud-ctx-model-tag {
  display: inline-flex;
  align-items: center;
  margin-right: 5.5px;
  color: var(--hud-text-primary);
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: -0.01em;
  line-height: 1;
  flex-shrink: 0;
}

.hud-ctx-model-tag[hidden] {
  display: none !important;
}

.hud-ctx-model-full {
  display: inline-block;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}

.hud-ctx-model-short {
  display: none;
}

/* Antigravity 原生横向微缩计量条 (单色渐深蓝平滑填充) */
.capsule-donut {
  width: 46px;
  height: 8px;
  flex-shrink: 0;
  margin-right: 5.5px;
  transition: width 150ms ease, margin-right 150ms ease;
}

#hud-meter-fill {
  transition: width 350ms cubic-bezier(0.22, 1, 0.36, 1), fill 220ms ease;
}

.capsule-context.has-compaction .capsule-donut,
.capsule-context.has-model-tag .capsule-donut {
  width: 40px;
  margin-right: 5.5px;
}

.capsule-context.has-compaction.has-model-tag .capsule-donut {
  width: 36px;
  margin-right: 5px;
}

.capsule-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  font-variant-numeric: tabular-nums;
}

#hud-txt-session {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  min-width: 0;
  white-space: nowrap;
}

.hud-turns {
  flex: 0 0 auto;
  flex-shrink: 0;
  white-space: pre;
}

.hud-turn-dot {
  white-space: pre;
}

.hud-speed {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: pre;
}

#hud-txt-tokens {
  display: inline-flex;
  align-items: baseline;
  max-width: 100%;
  min-width: 0;
  white-space: nowrap;
}

#hud-txt-context {
  flex-shrink: 0;
}

.hud-tok-total {
  flex: 0 0 auto;
  flex-shrink: 0;
  white-space: nowrap;
}

.hud-tok-cache {
  display: inline-block;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: baseline;
}

.hud-cache-dot,
.hud-cache-label,
.hud-cache-space {
  white-space: pre;
  flex-shrink: 0;
}

.hud-cache-prefix,
.hud-cache-val {
  flex-shrink: 0;
}

/* ==================== 弹性收缩权重阶梯与保底尺寸 ==================== */
.capsule-context {
  flex-shrink: 0;
  min-width: 0;
  justify-content: flex-start;
  padding: 0 7px;
  transition: border-color 0.2s ease, background-color 0.2s ease;
}

.capsule-context.is-ctx-warn {
  border-color: rgba(245, 158, 11, 0.58) !important;
  background: rgba(245, 158, 11, 0.14) !important;
}

.capsule-context.is-ctx-danger {
  border-color: rgba(239, 68, 68, 0.72) !important;
  background: rgba(239, 68, 68, 0.18) !important;
}

.capsule-session {
  flex-shrink: 2;
  min-width: 28px;
  max-width: 320px;
}

.hud-turn-dur {
  color: inherit;
  font-feature-settings: 'tnum';
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
  flex-shrink: 0;
  white-space: nowrap;
}

.hud-subagent-tag {
  display: inline-flex;
  align-items: center;
  gap: 1.5px;
  flex: 0 0 auto;
  flex-shrink: 0;
  color: var(--hud-subagent-fg, var(--hud-accent-blue));
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  vertical-align: -1px;
}

.hud-subagent-tag[hidden] {
  display: none !important;
}

.hud-subagent-sep {
  color: var(--hud-text-muted);
  font-weight: 400;
  white-space: pre;
}

.hud-subagent-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  display: inline-block;
}

.hud-subagent-count {
  font-size: 10.5px;
  line-height: 1;
}

.hud-subagent-count:empty {
  display: none;
}

.capsule-tokens {
  flex-shrink: 1;
  min-width: 28px;
  max-width: 260px;
}

/* 状态 0：中窄过渡 (441px ~ 510px) - 优先折叠 "命中"/"Hit" 冗余词，保住总量与缓存百分比 */
.hud-container.is-mid-compact .hud-cache-label {
  display: none;
}

@container hud (max-width: 510px) {
  .hud-cache-label {
    display: none;
  }
}

/* 状态 1：标准紧凑 (360px ~ 440px) - 隐藏次要缓存命中段，模型短标缩为单字母徽标，按比例收窄上下文胶囊 */
.hud-container.is-compact .hud-cache-label,
.hud-container.is-compact .hud-tok-cache {
  display: none !important;
}

.hud-container.is-compact .capsule-tokens,
.hud-container.is-ultra-compact .capsule-tokens {
  flex-shrink: 0;
}

.hud-container.is-compact .hud-ctx-model-tag {
  margin-right: 4.5px;
}

.hud-container.is-compact .hud-ctx-model-full {
  display: none;
}

.hud-container.is-compact .hud-ctx-model-short {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 13px;
  padding: 0 3.5px;
  border-radius: 3.5px;
  background-color: var(--hud-badge-bg);
  font-size: 9.5px;
  font-weight: 600;
}

.hud-container.is-compact .capsule-context {
  min-width: 0;
  padding-inline: 6.5px;
}

.hud-container.is-compact .capsule-donut {
  width: 38px;
  margin-right: 5px;
}

.hud-container.is-compact .capsule-context.has-compaction {
  padding-inline: 6.5px;
}

.hud-container.is-compact .capsule-context.has-compaction .capsule-donut,
.hud-container.is-compact .capsule-context.has-model-tag .capsule-donut {
  width: 32px;
  margin-right: 5px;
}

.hud-container.is-compact .capsule-context.has-compaction.has-model-tag .capsule-donut {
  width: 28px;
  margin-right: 4.5px;
}

.hud-container.is-compact .hud-compaction-badge {
  margin-right: 5px;
}

@container hud (max-width: 440px) {
  .hud-cache-label,
  .hud-tok-cache {
    display: none !important;
  }
  .capsule-tokens {
    flex-shrink: 0;
  }
  .hud-ctx-model-tag {
    margin-right: 4.5px;
  }
  .hud-ctx-model-full {
    display: none;
  }
  .hud-ctx-model-short {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 13px;
    padding: 0 3.5px;
    border-radius: 3.5px;
    background-color: var(--hud-badge-bg);
    font-size: 9.5px;
    font-weight: 600;
  }
  .capsule-context {
    min-width: 0;
    padding-inline: 6.5px;
  }
  .capsule-donut {
    width: 38px;
    margin-right: 5px;
  }
  .capsule-context.has-compaction {
    padding-inline: 6.5px;
  }
  .capsule-context.has-compaction .capsule-donut,
  .capsule-context.has-model-tag .capsule-donut {
    width: 32px;
    margin-right: 5px;
  }
  .capsule-context.has-compaction.has-model-tag .capsule-donut {
    width: 28px;
    margin-right: 4.5px;
  }
  .hud-compaction-badge {
    margin-right: 5px;
  }
}

/* 状态 2：极限紧凑 (< 360px) - 仅保留核心步数、总量与上下文读数，收窄上下文胶囊与进度条 */
.hud-container.is-ultra-compact .hud-ctx-model-tag {
  margin-right: 4px;
}

.hud-container.is-ultra-compact .hud-ctx-model-full {
  display: none;
}

.hud-container.is-ultra-compact .hud-ctx-model-short {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 12.5px;
  padding: 0 3px;
  border-radius: 3.5px;
  background-color: var(--hud-badge-bg);
  font-size: 9px;
  font-weight: 600;
}

.hud-container.is-ultra-compact .capsule-context {
  flex-shrink: 1;
  min-width: 0;
  padding-inline: 5.5px;
}

.hud-container.is-ultra-compact .capsule {
  padding-inline: 5.5px;
}

.hud-container.is-ultra-compact .capsule-donut {
  width: 26px;
  margin-right: 4px;
}

.hud-container.is-ultra-compact .capsule-context.has-compaction {
  padding-inline: 5.5px;
}

.hud-container.is-ultra-compact .hud-compaction-badge {
  min-width: 11.5px;
  height: 11.5px;
  padding: 0 2.5px;
  font-size: 8.5px;
  margin-right: 4px;
}

.hud-container.is-ultra-compact .capsule-context.has-compaction .capsule-donut,
.hud-container.is-ultra-compact .capsule-context.has-model-tag .capsule-donut {
  width: 22px;
  margin-right: 3.5px;
}

.hud-container.is-ultra-compact .capsule-context.has-compaction.has-model-tag .capsule-donut {
  width: 20px;
  margin-right: 3px;
}

.hud-container.is-ultra-compact .hud-turns,
.hud-container.is-ultra-compact .hud-turn-dot,
.hud-container.is-ultra-compact .hud-speed,
.hud-container.is-ultra-compact .hud-tok-cache,
.hud-container.is-ultra-compact .hud-cache-ttl-badge,
.hud-container.is-ultra-compact .hud-ttft-badge {
  display: none !important;
}

.hud-container.is-micro-compact .capsule-donut,
.hud-container.is-micro-compact .hud-subagent-sep,
.hud-container.is-micro-compact .hud-ctx-model-tag,
.hud-container.is-micro-compact .hud-failure-badge {
  display: none !important;
}

.hud-container.is-micro-compact .capsule-context {
  flex-shrink: 0;
}

.hud-container.is-micro-compact .hud-turn-dur {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hud-container.is-micro-compact .hud-subagent-tag {
  margin-left: 3px;
}

@container hud (max-width: 359.98px) {
  .hud-ctx-model-tag {
    margin-right: 4px;
  }
  .hud-ctx-model-short {
    height: 12.5px;
    padding: 0 3px;
    font-size: 9px;
  }
  .capsule {
    padding-inline: 5.5px;
  }
  .capsule-context {
    flex-shrink: 1;
    min-width: 0;
    padding-inline: 5.5px;
  }
  .capsule-donut {
    width: 26px;
    margin-right: 4px;
  }
  .capsule-context.has-compaction {
    padding-inline: 5.5px;
  }
  .hud-compaction-badge {
    min-width: 11.5px;
    height: 11.5px;
    padding: 0 2.5px;
    font-size: 8.5px;
    margin-right: 4px;
  }
  .capsule-context.has-compaction .capsule-donut,
  .capsule-context.has-model-tag .capsule-donut {
    width: 22px;
    margin-right: 3.5px;
  }
  .capsule-context.has-compaction.has-model-tag .capsule-donut {
    width: 20px;
    margin-right: 3px;
  }
  .hud-turns,
  .hud-turn-dot,
  .hud-speed,
  .hud-tok-cache {
    display: none !important;
  }
}

@container hud (max-width: 259.98px) {
  .capsule-donut,
  .hud-subagent-sep,
  .hud-ctx-model-tag {
    display: none !important;
  }
  .capsule-context {
    flex-shrink: 0;
  }
  .hud-turn-dur {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hud-subagent-tag {
    margin-left: 3px;
  }
}
`;
