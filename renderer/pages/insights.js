// AntigravityBox — P1-3 个人使用洞察仪表盘（Insights）与 Zero-PII 离线高清复盘出图。
// 零第三方运行时依赖：全部图表采用纯原生 SVG，高清复盘战报采用浏览器 <canvas> 2x 离线绘制。
import {
  invoke,
  fmtTokens,
  fmtUsd,
  fmtTps,
  escapeHtml,
} from '../common.js';
import { t } from '../i18n.js';
import { mountSubtabs } from '../subtabs.js';
import { mountWorkSummarySubtab } from './work-summary.js';

const PERIOD_OPTIONS = [
  { key: 'week', zh: '本周', en: '7D' },
  { key: 'month', zh: '本月', en: '30D' },
  { key: '90d', zh: '近 90 天', en: '90D' },
  { key: 'year', zh: '年度', en: '1Y' },
];

const SUBSCRIPTION_PRESETS = [
  { value: 0, labelKey: 'Free ($0/月)' },
  { value: 20, labelKey: 'Pro ($20/月)' },
  { value: 100, labelKey: 'Max ($100/月)' },
  { value: 250, labelKey: 'Ultra ($250/月)' },
];

const EFFORT_COLORS = {
  max: '#a855f7',
  xhigh: '#8b5cf6',
  high: '#4285f4',
  medium: '#1a9a5c',
  low: '#0f8b8d',
  extra_low: '#64748b',
  minimal: '#94a3b8',
  thinking: '#e2a336',
  default: '#9aa1ad',
};

const insightsView = {
  loading: false,
  error: '',
  report: null,
  toast: '',
  toastIsErr: false,
  toastTimer: null,
  reqSeq: 0,
};

function fmtDurationSec(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const r = Math.round(sec % 60);
  return r > 0 ? `${m}m ${r}s` : `${m}m`;
}

function fmtCompactUsdPlain(n) {
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function periodLabel(period, isEn) {
  if (period === 'week') return isEn ? 'Last 7 Days' : '近 7 天';
  if (period === 'month') return isEn ? 'Last 30 Days' : '近 30 天';
  if (period === '90d') return isEn ? 'Last 90 Days' : '近 90 天';
  return isEn ? 'Last 365 Days' : '近 365 天';
}

function effortDisplayLabel(effort, fallbackLabel) {
  if (effort === 'default') return t('默认');
  return fallbackLabel || effort;
}

function cacheRingSvg(hitRatePct) {
  const pct = Math.max(0, Math.min(100, Number(hitRatePct) || 0));
  const r = 24;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct / 100);
  return `
    <svg class="insights-ring" viewBox="0 0 64 64" width="60" height="60" aria-hidden="true">
      <circle class="ring-track" cx="32" cy="32" r="${r}" />
      <circle class="ring-fill" cx="32" cy="32" r="${r}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 32 32)" />
      <text class="ring-text" x="32" y="36" text-anchor="middle">${escapeHtml(String(Math.round(pct)))}%</text>
    </svg>`;
}

function modelDualBarSvg(costPct, tokenPct, tpsRatio) {
  const cW = Math.max(costPct > 0 ? 3 : 0, Math.min(100, Number(costPct) || 0));
  const tW = Math.max(tokenPct > 0 ? 3 : 0, Math.min(100, Number(tokenPct) || 0));
  const sW = Math.max(tpsRatio > 0 ? 3 : 0, Math.min(100, Number(tpsRatio) || 0));
  return `
    <svg class="insights-dual-bar" viewBox="0 0 200 22" preserveAspectRatio="none" aria-hidden="true">
      <rect class="bar-track" x="0" y="1" width="200" height="6" rx="3" />
      <rect class="bar-cost" x="0" y="1" width="${(cW * 2).toFixed(1)}" height="6" rx="3" />
      <rect class="bar-track" x="0" y="9" width="200" height="5" rx="2.5" />
      <rect class="bar-token" x="0" y="9" width="${(tW * 2).toFixed(1)}" height="5" rx="2.5" />
      <rect class="bar-track" x="0" y="16" width="200" height="4" rx="2" />
      <rect class="bar-speed" x="0" y="16" width="${(sW * 2).toFixed(1)}" height="4" rx="2" />
    </svg>`;
}

function effortStackedBarSvg(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return '';
  let x = 0;
  const totalWidth = 300;
  const rects = efforts.map((e) => {
    const w = Math.max(0, (Number(e.requestSharePct) || 0) / 100 * totalWidth);
    const color = EFFORT_COLORS[e.effort] || '#64748b';
    const rect = `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(w, 0).toFixed(1)}" height="14" fill="${color}"><title>${escapeHtml(effortDisplayLabel(e.effort, e.label))}: ${escapeHtml(String(e.requestSharePct))}%</title></rect>`;
    x += w;
    return rect;
  });
  return `
    <svg class="insights-stacked-bar" viewBox="0 0 300 14" preserveAspectRatio="none" aria-hidden="true">
      <clipPath id="insights-effort-clip"><rect x="0" y="0" width="300" height="14" rx="7" /></clipPath>
      <g clip-path="url(#insights-effort-clip)">
        <rect x="0" y="0" width="300" height="14" class="bar-track" />
        ${rects.join('')}
      </g>
    </svg>`;
}

function buildHeatmapSvg(heatmap90d, isEn) {
  if (!Array.isArray(heatmap90d) || heatmap90d.length === 0) {
    return `<div class="empty">${t('暂无活跃记录')}</div>`;
  }
  const firstWeekday = Number(heatmap90d[0]?.weekday ?? 0);
  const cellSize = 13;
  const gap = 3;
  const step = cellSize + gap;
  const leftPad = 26;
  const topPad = 18;
  const totalSlots = firstWeekday + heatmap90d.length;
  const cols = Math.ceil(totalSlots / 7);
  const svgW = leftPad + cols * step + 4;
  const svgH = topPad + 7 * step + 4;

  const monthLabels = [];
  let lastMonth = '';
  const rects = [];
  for (let i = 0; i < heatmap90d.length; i += 1) {
    const day = heatmap90d[i];
    const slot = firstWeekday + i;
    const col = Math.floor(slot / 7);
    const row = slot % 7;
    const x = leftPad + col * step;
    const y = topPad + row * step;
    const monthPart = String(day.date || '').slice(0, 7);
    if (monthPart && monthPart !== lastMonth) {
      lastMonth = monthPart;
      const mNum = Number(monthPart.slice(5, 7));
      const mText = isEn
        ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][mNum - 1] || monthPart.slice(5)
        : `${mNum}月`;
      monthLabels.push(`<text class="heat-label" x="${x}" y="11">${escapeHtml(mText)}</text>`);
    }
    const tip = `${day.date} · ${day.requestCount} ${t('次请求')} · ${fmtTokens(day.totalTokens)} Token`;
    rects.push(
      `<rect class="heat-cell heat-l${day.level}" x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" rx="3" data-date="${escapeHtml(day.date)}" data-req="${day.requestCount}" data-tok="${day.totalTokens}"><title>${escapeHtml(tip)}</title></rect>`,
    );
  }

  const dayMarks = isEn
    ? [[1, 'Mon'], [3, 'Wed'], [5, 'Fri']]
    : [[1, '一'], [3, '三'], [5, '五']];
  const dayLabels = dayMarks.map(([r, lbl]) =>
    `<text class="heat-label" x="0" y="${topPad + r * step + 10}">${escapeHtml(lbl)}</text>`,
  );

  return `
    <div class="insights-heat-wrap">
      <svg class="insights-heatmap-svg" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="${escapeHtml(t('近 90 天编码节律热力图'))}">
        ${monthLabels.join('')}
        ${dayLabels.join('')}
        ${rects.join('')}
      </svg>
    </div>`;
}

function buildHourlySvg(hourly24, peakHour) {
  const list = Array.isArray(hourly24) && hourly24.length === 24
    ? hourly24
    : Array.from({ length: 24 }, (_, hour) => ({ hour, requestCount: 0, totalTokens: 0, sharePct: 0 }));
  const maxReq = Math.max(1, ...list.map(h => h.requestCount || 0));
  const svgW = 480;
  const svgH = 148;
  const padL = 8;
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const barGap = 4;
  const barW = (plotW - barGap * 23) / 24;

  const gridLines = [0, 0.5, 1].map((frac) => {
    const y = (padT + plotH * (1 - frac)).toFixed(1);
    return `<line class="qh-grid" x1="${padL}" y1="${y}" x2="${svgW - padR}" y2="${y}" />`;
  });

  const bars = list.map((h, idx) => {
    const ratio = h.requestCount / maxReq;
    const hPx = h.requestCount > 0 ? Math.max(4, ratio * plotH) : 2;
    const x = padL + idx * (barW + barGap);
    const y = padT + plotH - hPx;
    const isPeak = peakHour && peakHour.hour === h.hour && h.requestCount > 0;
    const cls = isPeak ? 'hour-bar peak' : (h.requestCount > 0 ? 'hour-bar' : 'hour-bar empty');
    const hLabel = `${String(h.hour).padStart(2, '0')}:00`;
    const tip = `${hLabel} · ${h.requestCount} ${t('次请求')} · ${fmtTokens(h.totalTokens)} Token (${h.sharePct}%)`;
    return `<rect class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${hPx.toFixed(1)}" rx="3"><title>${escapeHtml(tip)}</title></rect>`;
  });

  const ticks = [0, 4, 8, 12, 16, 20, 23].map((hr) => {
    const x = padL + hr * (barW + barGap) + barW / 2;
    return `<text class="heat-label" x="${x.toFixed(1)}" y="${svgH - 5}" text-anchor="middle">${String(hr).padStart(2, '0')}</text>`;
  });

  return `
    <svg class="insights-hourly-svg" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="${escapeHtml(t('24 小时活跃分布'))}">
      ${gridLines.join('')}
      ${bars.join('')}
      ${ticks.join('')}
    </svg>`;
}

/* ---------------- Zero-PII 离线高清战报 Canvas 渲染 (1600x1000) ---------------- */

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function truncateCanvasText(ctx, text, maxWidth) {
  const s = String(text ?? '');
  if (ctx.measureText(s).width <= maxWidth) return s;
  let out = s;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

export function renderInsightsPosterDataUrl(report, { isDark = false, isEn = false } = {}) {
  const W = 1600;
  const H = 1000;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const theme = isDark
    ? {
        bg: '#14171f',
        bgGlow: 'rgba(106, 166, 248, 0.14)',
        bgGlow2: 'rgba(52, 192, 124, 0.10)',
        card: '#1d212c',
        cardAlt: '#242936',
        border: '#2f3545',
        fg: '#eef1f6',
        muted: '#9aa3b2',
        faint: '#6b7385',
        accent: '#6aa6f8',
        accentSoft: 'rgba(106, 166, 248, 0.18)',
        good: '#34c07c',
        goodSoft: 'rgba(52, 192, 124, 0.18)',
        teal: '#36b5b7',
        warn: '#eebb55',
        purple: '#a78bfa',
        heat: ['#282d3b', '#1b4a3a', '#1f7053', '#299c6e', '#34c07c'],
      }
    : {
        bg: '#f2f5fb',
        bgGlow: 'rgba(66, 133, 244, 0.12)',
        bgGlow2: 'rgba(26, 154, 92, 0.08)',
        card: '#ffffff',
        cardAlt: '#f6f8fc',
        border: '#dfe5f0',
        fg: '#181d27',
        muted: '#5c6473',
        faint: '#8c95a6',
        accent: '#3b7df0',
        accentSoft: 'rgba(59, 125, 240, 0.12)',
        good: '#179558',
        goodSoft: 'rgba(23, 149, 88, 0.12)',
        teal: '#0f8b8d',
        warn: '#d99322',
        purple: '#8b5cf6',
        heat: ['#e8edf5', '#b9e5ce', '#72cb9e', '#32ab72', '#178752'],
      };

  const fontSans = '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif';
  const fontMono = '"Cascadia Mono", Consolas, monospace';

  // Background + subtle ambient aura
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, W, H);
  const g1 = ctx.createRadialGradient(260, 80, 40, 260, 80, 760);
  g1.addColorStop(0, theme.bgGlow);
  g1.addColorStop(1, 'transparent');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);
  const g2 = ctx.createRadialGradient(1360, 920, 40, 1360, 920, 680);
  g2.addColorStop(0, theme.bgGlow2);
  g2.addColorStop(1, 'transparent');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);

  const drawCard = (x, y, w, h, fill = theme.card) => {
    roundRectPath(ctx, x, y, w, h, 20);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = theme.border;
    ctx.stroke();
  };

  // --- Header ---
  const padX = 56;
  ctx.fillStyle = theme.accent;
  roundRectPath(ctx, padX, 42, 44, 44, 12);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = `700 22px ${fontSans}`;
  ctx.textAlign = 'center';
  ctx.fillText('AG', padX + 22, 72);
  ctx.textAlign = 'left';

  ctx.fillStyle = theme.fg;
  ctx.font = `700 30px ${fontSans}`;
  ctx.fillText(isEn ? 'AntigravityBox · Usage Insights' : 'AntigravityBox · 个人使用洞察战报', padX + 60, 68);

  const rangeText = `${periodLabel(report.period, isEn)} · ${report.rangeStartDate} – ${report.rangeEndDate}`;
  ctx.fillStyle = theme.muted;
  ctx.font = `500 16px ${fontSans}`;
  ctx.fillText(rangeText, padX + 60, 94);

  // Zero-PII Pill on top right
  const pillText = isEn ? 'Zero-PII · Local Offline Report' : 'Zero-PII · 无隐私本地离线战报';
  ctx.font = `600 15px ${fontSans}`;
  const pillW = ctx.measureText(pillText).width + 32;
  roundRectPath(ctx, W - padX - pillW, 48, pillW, 34, 17);
  ctx.fillStyle = theme.goodSoft;
  ctx.fill();
  ctx.fillStyle = theme.good;
  ctx.fillText(pillText, W - padX - pillW + 16, 70);

  // --- Row 1: 4 Hero KPI Cards ---
  const v = report.value;
  const eff = report.efficiency;
  const sq = report.sessionQuota;
  const row1Y = 122;
  const row1H = 166;
  const cardGap = 20;
  const kpiW = (W - padX * 2 - cardGap * 3) / 4;

  const kpis = [
    {
      label: isEn ? 'EST. EQUIVALENT API VALUE' : '估算等效 API 价值',
      value: fmtCompactUsdPlain(v.estimatedUsd),
      sub: `${fmtTokens(v.requestCount)} ${isEn ? 'requests' : '次请求'} · ${fmtTokens(v.totalTokens)} Token`,
      accent: theme.accent,
    },
    {
      label: isEn ? 'SUBSCRIPTION LEVERAGE' : '订阅回本杠杆倍数',
      value: v.leverageMultiple !== null ? `${v.leverageMultiple}x` : '—',
      sub: v.subscriptionMonthlyUsd > 0
        ? (isEn
            ? `vs $${v.subscriptionMonthlyUsd}/mo ($${v.periodSubscriptionUsd.toFixed(2)} period)`
            : `相对 $${v.subscriptionMonthlyUsd}/月（本期 $${v.periodSubscriptionUsd.toFixed(2)}）`)
        : (isEn ? 'Free / no subscription set' : 'Free 档 / 未设订阅月费'),
      accent: theme.good,
    },
    {
      label: isEn ? 'PROMPT CACHE SAVINGS' : 'Prompt Cache 净节省',
      value: fmtCompactUsdPlain(v.cacheSavingsUsd),
      sub: `${isEn ? 'Cache hit rate' : '综合缓存命中率'} ${v.cacheHitRatePct}%`,
      accent: theme.teal,
    },
    {
      label: isEn ? 'THROUGHPUT & EFFICIENCY' : '输出吞吐与单轮均耗',
      value: eff.overallAvgOutputTps ? `${eff.overallAvgOutputTps} tok/s` : '—',
      sub: `${fmtTokens(eff.avgTokensPerTurn)} Tok/${isEn ? 'turn' : '轮'} · ${fmtCompactUsdPlain(eff.avgUsdPerTurn)}/${isEn ? 'turn' : '轮'}`,
      accent: theme.purple,
    },
  ];

  kpis.forEach((k, idx) => {
    const x = padX + idx * (kpiW + cardGap);
    drawCard(x, row1Y, kpiW, row1H);
    // Top accent strip
    roundRectPath(ctx, x + 20, row1Y + 18, 42, 5, 2.5);
    ctx.fillStyle = k.accent;
    ctx.fill();

    ctx.fillStyle = theme.muted;
    ctx.font = `600 13px ${fontSans}`;
    ctx.fillText(k.label, x + 20, row1Y + 48);

    ctx.fillStyle = theme.fg;
    ctx.font = `700 42px ${fontSans}`;
    ctx.fillText(truncateCanvasText(ctx, k.value, kpiW - 40), x + 20, row1Y + 104);

    ctx.fillStyle = theme.muted;
    ctx.font = `500 14px ${fontSans}`;
    ctx.fillText(truncateCanvasText(ctx, k.sub, kpiW - 40), x + 20, row1Y + 140);
  });

  // --- Row 2: Top Models (Left) + Session Depth & Quota Profile (Right) ---
  const row2Y = 308;
  const row2H = 310;
  const leftW = 860;
  const rightW = W - padX * 2 - leftW - cardGap;
  drawCard(padX, row2Y, leftW, row2H);
  drawCard(padX + leftW + cardGap, row2Y, rightW, row2H);

  ctx.fillStyle = theme.fg;
  ctx.font = `700 19px ${fontSans}`;
  ctx.fillText(isEn ? 'Top Models & Efficiency' : 'Top 模型占比与输出效率', padX + 24, row2Y + 38);

  const topModels = (eff.models || []).slice(0, 5);
  if (topModels.length === 0) {
    ctx.fillStyle = theme.muted;
    ctx.font = `500 15px ${fontSans}`;
    ctx.fillText(isEn ? 'No model usage in this period' : '本周期暂无模型调用记录', padX + 24, row2Y + 90);
  } else {
    topModels.forEach((m, idx) => {
      const my = row2Y + 66 + idx * 46;
      const barX = padX + 24;
      const barW = leftW - 48;
      ctx.fillStyle = theme.fg;
      ctx.font = `600 15px ${fontSans}`;
      ctx.fillText(truncateCanvasText(ctx, m.displayName || m.model, 320), barX, my);

      const meta = `${fmtTokens(m.requestCount)} ${isEn ? 'req' : '次'} · ${m.avgOutputTps ? `${m.avgOutputTps} tok/s` : '—'} · ${fmtCompactUsdPlain(m.estimatedUsd)} (${m.costSharePct}%)`;
      ctx.fillStyle = theme.muted;
      ctx.font = `500 14px ${fontMono}`;
      ctx.textAlign = 'right';
      ctx.fillText(meta, barX + barW, my);
      ctx.textAlign = 'left';

      // Cost share bar
      roundRectPath(ctx, barX, my + 10, barW, 10, 5);
      ctx.fillStyle = theme.cardAlt;
      ctx.fill();
      const fillW = Math.max(m.costSharePct > 0 ? 8 : 0, (m.costSharePct / 100) * barW);
      if (fillW > 0) {
        roundRectPath(ctx, barX, my + 10, fillW, 10, 5);
        ctx.fillStyle = idx === 0 ? theme.accent : idx === 1 ? theme.good : idx === 2 ? theme.teal : theme.purple;
        ctx.fill();
      }
    });
  }

  // Right card: Session Depth & 5h Quota + Thinking Effort
  const rx = padX + leftW + cardGap;
  ctx.fillStyle = theme.fg;
  ctx.font = `700 19px ${fontSans}`;
  ctx.fillText(isEn ? 'Session Depth & 5h Quota' : '会话深度与 5h 配额画像', rx + 24, row2Y + 38);

  const statTiles = [
    [isEn ? 'Sessions' : '总会话数', String(sq.totalSessions), `${sq.avgTurnsPerSession} ${isEn ? 'turns/sess' : '轮/会话'}`],
    [isEn ? 'Median Turn' : '中位单轮耗时', fmtDurationSec(sq.medianTurnDurationSec), `${isEn ? 'Avg' : '均值'} ${fmtDurationSec(sq.avgTurnDurationSec)}`],
    [isEn ? `>=${sq.highWatermarkThresholdPct}% Context` : `>=${sq.highWatermarkThresholdPct}% 高水位占比`, `${sq.highWatermarkTurnSharePct}%`, `${sq.highWatermarkTurns} ${isEn ? 'turns' : '轮'}`],
    [isEn ? '5h Cap / Low' : '5h 触顶 / 低额', `${sq.fiveHourCapHits} / ${sq.fiveHourLowWarnings}`, sq.lowestFiveHourPct !== null ? `${isEn ? 'Min' : '最低'} ${sq.lowestFiveHourPct}%` : (isEn ? 'No samples' : '暂无采样')],
  ];
  const tileW = (rightW - 48 - 14) / 2;
  const tileH = 82;
  statTiles.forEach((st, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const tx = rx + 24 + col * (tileW + 14);
    const ty = row2Y + 56 + row * (tileH + 12);
    drawCard(tx, ty, tileW, tileH, theme.cardAlt);
    ctx.fillStyle = theme.muted;
    ctx.font = `600 12px ${fontSans}`;
    ctx.fillText(st[0], tx + 14, ty + 24);
    ctx.fillStyle = theme.fg;
    ctx.font = `700 24px ${fontSans}`;
    ctx.fillText(st[1], tx + 14, ty + 54);
    ctx.fillStyle = theme.faint;
    ctx.font = `500 12px ${fontSans}`;
    ctx.fillText(truncateCanvasText(ctx, st[2], tileW - 28), tx + 14, ty + 73);
  });

  // Effort mini stacked bar at bottom of right card
  const effBarY = row2Y + 252;
  const effBarW = rightW - 48;
  ctx.fillStyle = theme.muted;
  ctx.font = `600 12px ${fontSans}`;
  ctx.fillText(isEn ? 'THINKING EFFORT MIX' : '思考档位分布', rx + 24, effBarY - 6);
  roundRectPath(ctx, rx + 24, effBarY + 2, effBarW, 12, 6);
  ctx.fillStyle = theme.cardAlt;
  ctx.fill();
  let ex = rx + 24;
  (eff.efforts || []).forEach((e) => {
    const segW = (e.requestSharePct / 100) * effBarW;
    if (segW > 0.5) {
      ctx.fillStyle = EFFORT_COLORS[e.effort] || theme.muted;
      ctx.fillRect(ex, effBarY + 2, segW, 12);
      ex += segW;
    }
  });
  const topEffortsText = (eff.efforts || []).slice(0, 4).map(e => `${e.label} ${e.requestSharePct}%`).join('  ·  ');
  ctx.fillStyle = theme.muted;
  ctx.font = `500 12px ${fontSans}`;
  ctx.fillText(truncateCanvasText(ctx, topEffortsText || '—', effBarW), rx + 24, effBarY + 34);

  // --- Row 3: 90d Heatmap Thumbnail (Left) + 24h Rhythm Bars/Curve (Right) ---
  const row3Y = 638;
  const row3H = 294;
  drawCard(padX, row3Y, leftW, row3H);
  drawCard(rx, row3Y, rightW, row3H);

  const rhy = report.rhythm;
  ctx.fillStyle = theme.fg;
  ctx.font = `700 19px ${fontSans}`;
  ctx.fillText(isEn ? '90-Day Coding Rhythm' : '近 90 天编码节律热力图', padX + 24, row3Y + 38);

  const streakStr = isEn
    ? `Longest streak: ${rhy.longestStreakDays}d  ·  Active: ${rhy.activeDays90d}/90d${rhy.busiestDay ? `  ·  Peak: ${rhy.busiestDay.date}` : ''}`
    : `最长连续 ${rhy.longestStreakDays} 天  ·  活跃 ${rhy.activeDays90d}/90 天${rhy.busiestDay ? `  ·  最忙 ${rhy.busiestDay.date}` : ''}`;
  ctx.fillStyle = theme.muted;
  ctx.font = `500 14px ${fontSans}`;
  ctx.fillText(streakStr, padX + 24, row3Y + 66);

  // Draw 90-day grid
  const hDays = rhy.heatmap90d || [];
  if (hDays.length > 0) {
    const firstWd = Number(hDays[0].weekday || 0);
    const totalCols = Math.ceil((firstWd + hDays.length) / 7);
    const hCell = 22;
    const hGap = 5;
    const hStep = hCell + hGap;
    const gridW = totalCols * hStep - hGap;
    const startX = padX + Math.max(24, Math.floor((leftW - gridW) / 2));
    const startY = row3Y + 86;
    for (let i = 0; i < hDays.length; i += 1) {
      const slot = firstWd + i;
      const c = Math.floor(slot / 7);
      const r = slot % 7;
      const lvl = Math.max(0, Math.min(4, hDays[i].level || 0));
      roundRectPath(ctx, startX + c * hStep, startY + r * hStep, hCell, hCell, 5);
      ctx.fillStyle = theme.heat[lvl];
      ctx.fill();
    }
  }

  // Right: 24h bar + curve chart
  ctx.fillStyle = theme.fg;
  ctx.font = `700 19px ${fontSans}`;
  ctx.fillText(isEn ? '24-Hour Activity Curve' : '24 小时活跃节律', rx + 24, row3Y + 38);
  const peakText = rhy.peakHour
    ? (isEn ? `Peak: ${rhy.peakHour.label} (${rhy.peakHour.requestCount} req)` : `高峰时段 ${rhy.peakHour.label}（${rhy.peakHour.requestCount} 次）`)
    : (isEn ? 'No activity yet' : '暂无活跃数据');
  ctx.fillStyle = theme.accent;
  ctx.font = `600 14px ${fontSans}`;
  ctx.fillText(peakText, rx + 24, row3Y + 66);

  const hours = rhy.hourly24 || [];
  const maxHrReq = Math.max(1, ...hours.map(h => h.requestCount || 0));
  const chartX = rx + 24;
  const chartY = row3Y + 90;
  const chartW = rightW - 48;
  const chartH = 158;
  const hBarGap = 5;
  const hBarW = (chartW - hBarGap * 23) / 24;

  // Baseline grid
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  for (let g = 0; g <= 2; g += 1) {
    const gy = chartY + (chartH / 2) * g;
    ctx.beginPath();
    ctx.moveTo(chartX, gy);
    ctx.lineTo(chartX + chartW, gy);
    ctx.stroke();
  }

  const curvePts = [];
  for (let hr = 0; hr < 24; hr += 1) {
    const item = hours[hr] || { hour: hr, requestCount: 0 };
    const ratio = item.requestCount / maxHrReq;
    const bh = item.requestCount > 0 ? Math.max(6, ratio * chartH) : 3;
    const bx = chartX + hr * (hBarW + hBarGap);
    const by = chartY + chartH - bh;
    const isPeak = rhy.peakHour && rhy.peakHour.hour === hr && item.requestCount > 0;
    roundRectPath(ctx, bx, by, hBarW, bh, 4);
    ctx.fillStyle = isPeak ? theme.accent : (item.requestCount > 0 ? theme.accentSoft : theme.cardAlt);
    ctx.fill();
    curvePts.push([bx + hBarW / 2, by]);
  }
  if (curvePts.length === 24 && hours.some(h => h.requestCount > 0)) {
    ctx.beginPath();
    curvePts.forEach(([px, py], i) => {
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  ctx.fillStyle = theme.faint;
  ctx.font = `500 12px ${fontMono}`;
  ctx.textAlign = 'center';
  for (const hr of [0, 4, 8, 12, 16, 20, 23]) {
    const tx = chartX + hr * (hBarW + hBarGap) + hBarW / 2;
    ctx.fillText(String(hr).padStart(2, '0'), tx, chartY + chartH + 22);
  }
  ctx.textAlign = 'left';

  // --- Footer Disclaimer ---
  ctx.fillStyle = theme.faint;
  ctx.font = `500 13px ${fontSans}`;
  ctx.fillText(
    isEn
      ? 'Estimated from public API list prices; not an official invoice · Zero-PII (no emails, paths, or prompts included)'
      : '基于公开定价表估算，非官方实际账单 · Zero-PII 安全出图（不含任何邮箱、本机路径或对话内容）',
    padX,
    H - 28,
  );
  ctx.textAlign = 'right';
  ctx.fillText('AntigravityBox · Local-First', W - padX, H - 28);
  ctx.textAlign = 'left';

  return canvas.toDataURL('image/png');
}

/* ---------------- Insights 页面主渲染 ---------------- */

export async function renderInsightsPage({ state, el, langIsEn }) {
  const root = el('page-insights');
  if (!root) return;

  const isEn = langIsEn();
  const period = state.insightsPeriod || 'month';
  const subUsd = state.insightsSubscriptionUsd !== null && state.insightsSubscriptionUsd !== undefined
    ? state.insightsSubscriptionUsd
    : (typeof state.config?.insightsSubscriptionMonthlyUsd === 'number' ? state.config.insightsSubscriptionMonthlyUsd : 20);
  state.insightsSubscriptionUsd = subUsd;

  const setToast = (msg, isErr = false) => {
    insightsView.toast = msg;
    insightsView.toastIsErr = isErr;
    const node = el('insights-toast');
    if (node) {
      node.textContent = msg;
      node.className = isErr ? 'conv-toast err' : 'conv-toast';
    }
    if (insightsView.toastTimer) clearTimeout(insightsView.toastTimer);
    insightsView.toastTimer = setTimeout(() => {
      insightsView.toast = '';
      const n = el('insights-toast');
      if (n) n.textContent = '';
    }, 5000);
  };

  root.innerHTML = `
    <div class="page-head-row" style="margin-bottom:10px;">
      <div>
        <h1>${t('洞察')}</h1>
        <p class="page-sub">${t('个人使用深度洞察、Zero-PII 周期复盘与纯本地零 LLM 工作日报')}</p>
      </div>
    </div>
    <div id="insights-subtabs-host"></div>`;

  const subtabsHost = el('insights-subtabs-host');
  let overviewPanel = null;

  const renderContent = () => {
    if (!overviewPanel) return;
    const r = insightsView.report;
    const v = r?.value;
    const eff = r?.efficiency;
    const rhy = r?.rhythm;
    const sq = r?.sessionQuota;

    const maxModelTps = eff?.models?.length
      ? Math.max(1, ...eff.models.map(m => Number(m.avgOutputTps) || 0))
      : 1;

    const isPresetSub = SUBSCRIPTION_PRESETS.some(p => p.value === subUsd);

    overviewPanel.innerHTML = `
      <div class="insights-head-actions" style="justify-content:flex-end;margin-bottom:10px;">
        <button class="btn small" id="insights-reload" ${insightsView.loading ? 'disabled' : ''}>${t('刷新')}</button>
        <button class="btn small" id="insights-copy-png" ${!r || insightsView.loading ? 'disabled' : ''}>${t('复制复盘战报 PNG')}</button>
        <button class="btn small primary" id="insights-save-png" ${!r || insightsView.loading ? 'disabled' : ''}>${t('保存复盘战报 PNG')}</button>
      </div>

      <div class="insights-toolbar">
        <div class="tabs" style="margin-bottom:0">
          ${PERIOD_OPTIONS.map(p => `<button data-ins-period="${p.key}" class="${period === p.key ? 'active' : ''}">${isEn ? escapeHtml(p.en) : escapeHtml(t(p.zh))}</button>`).join('')}
        </div>
        <div class="insights-sub-picker">
          <label for="insights-sub-select">${t('订阅月费基准')}</label>
          <select id="insights-sub-select" aria-label="${t('订阅月费基准')}">
            ${SUBSCRIPTION_PRESETS.map(p => `<option value="${p.value}" ${subUsd === p.value ? 'selected' : ''}>${escapeHtml(t(p.labelKey))}</option>`).join('')}
            ${!isPresetSub ? `<option value="${escapeHtml(String(subUsd))}" selected>$${escapeHtml(String(subUsd))}/${isEn ? 'mo' : '月'}</option>` : ''}
          </select>
          <input type="number" id="insights-sub-custom" min="0" max="100000" step="1" value="${escapeHtml(String(subUsd))}" aria-label="${t('自定义月费 (USD)')}" title="${t('自定义月费 (USD)')}" />
          <span class="insights-sub-unit">USD/${isEn ? 'mo' : '月'}</span>
          <span class="${insightsView.toastIsErr ? 'conv-toast err' : 'conv-toast'}" id="insights-toast">${escapeHtml(insightsView.toast)}</span>
        </div>
      </div>

      ${insightsView.error ? `<div class="error-box">${escapeHtml(insightsView.error)}</div>` : ''}
      ${insightsView.loading && !r ? `<div class="card"><div class="loading">${t('正在聚合本地使用洞察…')}</div></div>` : ''}

      ${r ? `
        <!-- Bento 1: 算力价值与回本杠杆大字卡 -->
        <div class="card insights-hero-card">
          <div class="insights-hero-top">
            <div class="insights-hero-main">
              <div class="insights-kicker">
                <span>${t('算力价值与回本杠杆')}</span>
                <span class="badge teal">Zero-PII</span>
                <span class="badge free">${escapeHtml(r.rangeStartDate)} ~ ${escapeHtml(r.rangeEndDate)}</span>
              </div>
              <div class="insights-hero-grid">
                <div class="insights-hero-stat">
                  <div class="label">${t('估算等效 API 价值')}</div>
                  <div class="big-val">${fmtUsd(v.estimatedUsd)}</div>
                  <div class="hint">${fmtTokens(v.requestCount)} ${t('次请求')} · ${fmtTokens(v.totalTokens)} Token</div>
                </div>
                <div class="insights-hero-stat">
                  <div class="label">${t('订阅回本杠杆')}</div>
                  <div class="big-val accent">${v.leverageMultiple !== null ? `${escapeHtml(String(v.leverageMultiple))}x` : '—'}</div>
                  <div class="hint">
                    ${v.subscriptionMonthlyUsd > 0
                      ? `${t('本周期折算订阅费')} $${escapeHtml(v.periodSubscriptionUsd.toFixed(2))}${v.netValueUsd !== null ? ` · ${v.netValueUsd >= 0 ? '+' : '-'}$${escapeHtml(Math.abs(v.netValueUsd).toFixed(2))}` : ''}`
                      : t('已设为 Free ($0/月)，不计回本倍数')}
                  </div>
                </div>
                <div class="insights-hero-stat cache-stat">
                  <div>
                    <div class="label">${t('Prompt Cache 净节省')}</div>
                    <div class="big-val good">${fmtUsd(v.cacheSavingsUsd)}</div>
                    <div class="hint">${t('综合缓存命中率')} ${escapeHtml(String(v.cacheHitRatePct))}%</div>
                  </div>
                  ${cacheRingSvg(v.cacheHitRatePct)}
                </div>
              </div>
            </div>
          </div>
          <div class="insights-disclaimer">
            <span>ⓘ ${t('基于公开定价表估算，非官方实际账单')}</span>
            <span class="insights-disclaimer-right">${t('整体输出速度')}：${fmtTps(eff.overallAvgOutputTps)} · ${t('单轮均耗')}：${fmtTokens(eff.avgTokensPerTurn)} Token / ${fmtUsd(eff.avgUsdPerTurn)}</span>
          </div>
        </div>

        <!-- Bento 2: 模型与思考档效率矩阵 -->
        <div class="insights-bento-row">
          <div class="card insights-bento-wide">
            <div class="card-head-row">
              <h2>${t('模型效率矩阵')}</h2>
              <div class="insights-bar-legend">
                <span><i class="dot-cost"></i>${t('费用占比')}</span>
                <span><i class="dot-token"></i>${t('Token 占比')}</span>
                <span><i class="dot-speed"></i>${t('输出速度')}</span>
              </div>
            </div>
            ${eff.models.length === 0
              ? `<div class="empty">${t('本周期暂无模型调用记录')}</div>`
              : `<div class="insights-model-list">
                  ${eff.models.slice(0, 10).map((m) => {
                    const tpsRatio = m.avgOutputTps ? Math.min(100, (m.avgOutputTps / maxModelTps) * 100) : 0;
                    return `
                      <div class="insights-model-row">
                        <div class="insights-model-head">
                          <div class="insights-model-name">
                            <span class="mono">${escapeHtml(m.displayName || m.model)}</span>
                            ${m.priced ? '' : `<span class="badge free">${t('未计价')}</span>`}
                          </div>
                          <div class="insights-model-nums">
                            <span class="badge">${fmtTps(m.avgOutputTps)}</span>
                            <strong>${fmtUsd(m.estimatedUsd)}</strong>
                            <span class="muted">(${escapeHtml(String(m.costSharePct))}%)</span>
                          </div>
                        </div>
                        ${modelDualBarSvg(m.costSharePct, m.tokenSharePct, tpsRatio)}
                        <div class="insights-model-meta">
                          <span>${fmtTokens(m.requestCount)} ${t('次请求')}</span>
                          <span>${t('Token 占比')} ${escapeHtml(String(m.tokenSharePct))}% (${fmtTokens(m.totalTokens)})</span>
                          <span>${t('单轮均耗')} ${fmtTokens(m.avgTokensPerTurn)} / ${fmtUsd(m.avgUsdPerTurn)}</span>
                          <span>${t('缓存命中')} ${escapeHtml(String(m.cacheHitRatePct))}%</span>
                        </div>
                      </div>`;
                  }).join('')}
                </div>`}
          </div>

          <div class="card insights-bento-side">
            <h2>${t('思考档位分布')}</h2>
            ${eff.efforts.length === 0
              ? `<div class="empty">${t('暂无思考档位数据')}</div>`
              : `${effortStackedBarSvg(eff.efforts)}
                <div class="insights-effort-list">
                  ${eff.efforts.map((e) => {
                    const color = EFFORT_COLORS[e.effort] || '#64748b';
                    return `
                      <div class="insights-effort-row">
                        <span class="insights-effort-dot" style="background:${color}"></span>
                        <span class="insights-effort-name">${escapeHtml(effortDisplayLabel(e.effort, e.label))}</span>
                        <span class="insights-effort-req">${fmtTokens(e.requestCount)} (${escapeHtml(String(e.requestSharePct))}%)</span>
                        <span class="insights-effort-tps">${fmtTps(e.avgOutputTps)}</span>
                        <span class="insights-effort-cost">${escapeHtml(String(e.costSharePct))}%</span>
                      </div>`;
                  }).join('')}
                </div>`}
          </div>
        </div>

        <!-- Bento 3: 编码节律热力图 & 24 小时活跃柱状图 -->
        <div class="insights-bento-row">
          <div class="card insights-bento-wide">
            <div class="card-head-row">
              <h2>${t('近 90 天编码节律热力图')}</h2>
              <div class="insights-heat-legend">
                <span>${t('少')}</span>
                <i class="heat-swatch heat-l0"></i>
                <i class="heat-swatch heat-l1"></i>
                <i class="heat-swatch heat-l2"></i>
                <i class="heat-swatch heat-l3"></i>
                <i class="heat-swatch heat-l4"></i>
                <span>${t('多')}</span>
              </div>
            </div>
            <div class="insights-rhythm-kpis">
              <div class="diag-kpi"><span class="label">${t('最长连续活跃')}</span><span class="val">${rhy.longestStreakDays} ${t('天')}</span></div>
              <div class="diag-kpi"><span class="label">${t('当前连续活跃')}</span><span class="val">${rhy.currentStreakDays} ${t('天')}</span></div>
              <div class="diag-kpi"><span class="label">${t('90 天活跃天数')}</span><span class="val">${rhy.activeDays90d} / 90</span></div>
              <div class="diag-kpi"><span class="label">${t('最忙的一天')}</span><span class="val">${rhy.busiestDay ? escapeHtml(rhy.busiestDay.date) : '—'}</span></div>
            </div>
            ${buildHeatmapSvg(rhy.heatmap90d, isEn)}
            <div class="insights-heat-hover" id="insights-heat-hover">${rhy.busiestDay ? `${t('最忙的一天')}：${escapeHtml(rhy.busiestDay.date)} · ${rhy.busiestDay.requestCount} ${t('次请求')} · ${fmtTokens(rhy.busiestDay.totalTokens)} Token` : t('悬停任意日期方格查看当日节律（Zero-PII）')}</div>
          </div>

          <div class="card insights-bento-side">
            <div class="card-head-row">
              <h2>${t('24 小时活跃分布')}</h2>
              ${rhy.peakHour ? `<span class="badge">${t('高峰')} ${escapeHtml(rhy.peakHour.label)}</span>` : ''}
            </div>
            ${buildHourlySvg(rhy.hourly24, rhy.peakHour)}
            <div class="insights-hourly-foot">
              ${rhy.peakHour
                ? `${t('高峰时段')}：<strong>${escapeHtml(rhy.peakHour.label)}</strong> · ${rhy.peakHour.requestCount} ${t('次请求')} · ${fmtTokens(rhy.peakHour.totalTokens)} Token`
                : t('本周期暂无时段活跃分布')}
            </div>
          </div>
        </div>

        <!-- Bento 4: 会话深度与 5h 配额画像 -->
        <div class="card">
          <div class="card-head-row">
            <h2>${t('会话深度与 5h 配额画像')}</h2>
            <span class="badge free">${t('高水位阈值')} >=${sq.highWatermarkThresholdPct}%</span>
          </div>
          <div class="insights-profile-grid">
            <div class="diag-kpi">
              <span class="label">${t('总会话数')}</span>
              <span class="val">${fmtTokens(sq.totalSessions)}</span>
              <span class="sub-hint">${t('最长会话')} ${sq.maxTurnsInSession} ${t('轮')}</span>
            </div>
            <div class="diag-kpi">
              <span class="label">${t('平均每会话轮次')}</span>
              <span class="val">${escapeHtml(String(sq.avgTurnsPerSession))} ${t('轮')}</span>
              <span class="sub-hint">${t('总请求')} ${fmtTokens(v.requestCount)}</span>
            </div>
            <div class="diag-kpi">
              <span class="label">${t('中位 / 平均单轮耗时')}</span>
              <span class="val">${fmtDurationSec(sq.medianTurnDurationSec)}</span>
              <span class="sub-hint">${t('均值')} ${fmtDurationSec(sq.avgTurnDurationSec)} (${sq.durationSampleCount})</span>
            </div>
            <div class="diag-kpi ${sq.highWatermarkTurnSharePct >= 35 ? 'is-danger' : sq.highWatermarkTurnSharePct >= 15 ? 'is-warn' : ''}">
              <span class="label">${t('高水位上下文轮次占比')}</span>
              <span class="val">${escapeHtml(String(sq.highWatermarkTurnSharePct))}%</span>
              <span class="sub-hint">${sq.highWatermarkTurns} / ${v.requestCount} ${t('轮')}</span>
            </div>
            <div class="diag-kpi ${sq.fiveHourCapHits > 0 ? 'is-danger' : ''}">
              <span class="label">${t('5h 配额触顶次数')}</span>
              <span class="val">${sq.fiveHourCapHits}</span>
              <span class="sub-hint">${t('余量')} <=${sq.quotaCapThresholdPct}%</span>
            </div>
            <div class="diag-kpi ${sq.fiveHourLowWarnings > 0 ? 'is-warn' : ''}">
              <span class="label">${t('5h 低额预警次数')}</span>
              <span class="val">${sq.fiveHourLowWarnings}</span>
              <span class="sub-hint">${sq.lowestFiveHourPct !== null ? `${t('周期最低')} ${sq.lowestFiveHourPct}% (${sq.quotaSampleCount})` : t('暂无配额采样')}</span>
            </div>
          </div>
        </div>
      ` : ''}
    `;

    // Bind period tabs
    for (const btn of root.querySelectorAll('[data-ins-period]')) {
      btn.onclick = () => {
        const nextPeriod = btn.dataset.insPeriod;
        if (nextPeriod && nextPeriod !== state.insightsPeriod) {
          state.insightsPeriod = nextPeriod;
          void loadReport(false);
        }
      };
    }

    // Bind subscription select & custom input
    const subSel = el('insights-sub-select');
    const subCustom = el('insights-sub-custom');
    const applySubscriptionUsd = async (rawVal) => {
      const parsed = Math.max(0, Math.min(100_000, Math.round((Number(rawVal) || 0) * 100) / 100));
      state.insightsSubscriptionUsd = parsed;
      void invoke('config_set', { patch: { insightsSubscriptionMonthlyUsd: parsed } }).then((cfg) => {
        if (cfg) state.config = cfg;
      }).catch(() => {});
      await loadReport(false);
    };
    if (subSel) {
      subSel.onchange = () => {
        if (subCustom) subCustom.value = subSel.value;
        void applySubscriptionUsd(subSel.value);
      };
    }
    if (subCustom) {
      subCustom.onchange = () => {
        void applySubscriptionUsd(subCustom.value);
      };
    }

    const reloadBtn = el('insights-reload');
    if (reloadBtn) {
      reloadBtn.onclick = () => { void loadReport(true); };
    }

    // Heatmap hover inspector
    const hoverBox = el('insights-heat-hover');
    if (hoverBox) {
      for (const cell of root.querySelectorAll('.heat-cell')) {
        cell.onmouseenter = () => {
          const d = cell.getAttribute('data-date') || '';
          const req = Number(cell.getAttribute('data-req') || 0);
          const tok = Number(cell.getAttribute('data-tok') || 0);
          hoverBox.textContent = `${d} · ${req} ${t('次请求')} · ${fmtTokens(tok)} Token`;
        };
      }
    }

    // Copy Zero-PII PNG to clipboard
    const copyBtn = el('insights-copy-png');
    if (copyBtn && r) {
      copyBtn.onclick = async () => {
        copyBtn.disabled = true;
        try {
          const isDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
          const dataUrl = renderInsightsPosterDataUrl(r, { isDark, isEn });
          await invoke('insights_copy_png', {
            dataUrl,
            suggestedName: `antigravity-insights-${r.period}-${r.rangeEndDate}.png`,
          });
          setToast(t('已复制高清复盘战报 PNG 到剪贴板'));
        } catch (err) {
          setToast(`${t('复制失败:')}${err.message}`, true);
        } finally {
          copyBtn.disabled = false;
        }
      };
    }

    // Save Zero-PII PNG via native save dialog
    const saveBtn = el('insights-save-png');
    if (saveBtn && r) {
      saveBtn.onclick = async () => {
        saveBtn.disabled = true;
        try {
          const isDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
          const dataUrl = renderInsightsPosterDataUrl(r, { isDark, isEn });
          const res = await invoke('insights_save_png', {
            dataUrl,
            suggestedName: `antigravity-insights-${r.period}-${r.rangeEndDate}.png`,
          });
          if (res?.saved) {
            setToast(t('已保存复盘战报 PNG'));
          }
        } catch (err) {
          setToast(`${t('保存失败:')}${err.message}`, true);
        } finally {
          saveBtn.disabled = false;
        }
      };
    }
  };

  const loadReport = async (force = false) => {
    const seq = ++insightsView.reqSeq;
    insightsView.loading = true;
    insightsView.error = '';
    renderContent();
    try {
      const res = await invoke('insights_report', {
        period: state.insightsPeriod || 'month',
        subscriptionMonthlyUsd: state.insightsSubscriptionUsd,
        force,
      });
      if (seq !== insightsView.reqSeq) return;
      insightsView.report = res.report ?? null;
    } catch (err) {
      if (seq !== insightsView.reqSeq) return;
      insightsView.error = `${t('加载洞察报告失败:')}${err.message}`;
    } finally {
      if (seq === insightsView.reqSeq) {
        insightsView.loading = false;
        renderContent();
      }
    }
  };

  mountSubtabs({
    container: subtabsHost,
    storageKey: 'agbox.subtab.insights',
    defaultTab: 'overview',
    ariaLabel: t('洞察'),
    tabs: [
      {
        id: 'overview',
        label: t('使用洞察'),
        render: async (panel) => {
          overviewPanel = panel;
          await loadReport(false);
          return () => {
            if (overviewPanel === panel) overviewPanel = null;
          };
        },
        onShow: () => {
          if (overviewPanel && insightsView.report) renderContent();
        },
      },
      {
        id: 'work-summary',
        label: t('工作日报'),
        render: (panel) => mountWorkSummarySubtab(panel, { state, invokeFn: invoke }),
      },
    ],
  });
}
