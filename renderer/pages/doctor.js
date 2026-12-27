// AntigravityBox — P2-1 Windows 环境深度体检与安全修复向导页面（纯原生 ESM，零框架依赖）。
import { invoke, fmtBytes, fmtTime, escapeHtml } from '../common.js';
import { t } from '../i18n.js';

const doctorViewState = {
  report: null,
  loading: false,
  flash: null, // { kind: 'success' | 'error', text: string } | null
};

function severityBadge(status) {
  if (status === 'ok') return `<span class="badge pro">${t('正常')}</span>`;
  if (status === 'warn') return `<span class="badge warn">${t('警告')}</span>`;
  return `<span class="badge culprit-bust">${t('异常')}</span>`;
}

function severityDotClass(status) {
  if (status === 'ok') return 'good';
  if (status === 'warn') return 'warn';
  return 'bad';
}

function proxySourceLabel(source) {
  if (source === 'system') return t('Windows 系统代理');
  if (source === 'env') return t('当前进程环境变量代理');
  if (source === 'peb') return t('Antigravity 进程 PEB 实况代理');
  if (source === 'loopback') return t('本机回环可达性探测');
  return escapeHtml(source);
}

function processRoleLabel(role) {
  if (role === 'ui') return t('主界面 UI');
  if (role === 'detached_daemon') return t('残留孤儿进程');
  if (role === 'crashpad') return 'Crashpad';
  return t('其他');
}

function checkTitleLocalized(check) {
  const map = {
    install_adaptation: '安装版本与指纹适配',
    debug_port: '调试端口挂载状态',
    proxy_matrix: '代理一致性矩阵',
    process_port_health: '进程与端口健康度',
    toolchain_path: '开发工具链 PATH 可见性',
    ps_worker: '常驻 PowerShell Worker 状态',
    hud_dom_probe: 'HUD DOM 选择器自检',
  };
  return t(map[check.id] ?? check.title ?? check.id);
}

function renderSummaryStrip(report) {
  const counts = report?.counts ?? { ok: 0, warn: 0, error: 0 };
  const overall = report?.overallStatus ?? 'ok';
  const overallLabel =
    overall === 'ok'
      ? t('全部体检指标健康')
      : overall === 'warn'
        ? t('发现可优化项或环境差异')
        : t('发现需要处理的环境异常');
  return `
    <div class="doctor-summary-strip doctor-status-${escapeHtml(overall)}">
      <div class="doctor-summary-main">
        <span class="dot ${severityDotClass(overall)}"></span>
        <strong>${escapeHtml(overallLabel)}</strong>
        <span class="doctor-summary-meta">
          ${t('检测时间：')}${escapeHtml(fmtTime(report?.checkedAt))} ·
          ${escapeHtml(report?.platform ?? '')} (${escapeHtml(report?.arch ?? '')})
        </span>
      </div>
      <div class="doctor-summary-pills">
        <span class="badge pro">${t('正常')} ${escapeHtml(String(counts.ok))}</span>
        <span class="badge warn">${t('警告')} ${escapeHtml(String(counts.warn))}</span>
        <span class="badge culprit-bust">${t('异常')} ${escapeHtml(String(counts.error))}</span>
      </div>
    </div>`;
}

function renderCheckCards(checks) {
  const list = Array.isArray(checks) ? checks : [];
  if (!list.length) {
    return `<div class="empty">${t('暂无体检数据 — 点击「重新体检」开始检测')}</div>`;
  }
  return `
    <div class="grid cols-2 doctor-cards-grid">
      ${list.map((check) => {
        const status = check.status || 'warn';
        const details = Array.isArray(check.details) ? check.details : [];
        return `
        <div class="card doctor-check-card doctor-status-${escapeHtml(status)}">
          <div class="card-head-row" style="margin-bottom:6px;">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              <span class="dot ${severityDotClass(status)}"></span>
              <h2 style="margin:0;font-size:14px;">${escapeHtml(checkTitleLocalized(check))}</h2>
            </div>
            ${severityBadge(status)}
          </div>
          <div class="doctor-check-summary">${escapeHtml(check.summary || '')}</div>
          ${details.length ? `
            <ul class="doctor-detail-list">
              ${details.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}
            </ul>` : ''}
          ${check.advice ? `<div class="doctor-advice">${t('建议：')}${escapeHtml(check.advice)}</div>` : ''}
        </div>`;
      }).join('')}
    </div>`;
}

function renderProxyMatrixCard(matrix) {
  if (!matrix) return '';
  const rows = Array.isArray(matrix.rows) ? matrix.rows : [];
  const conflicts = Array.isArray(matrix.conflicts) ? matrix.conflicts : [];
  return `
    <div class="card">
      <div class="card-head-row">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <h2 style="margin:0;">${t('代理四方一致性对照表')}</h2>
          ${severityBadge(matrix.status)}
          <span class="badge free">${t('配置模式：')}${escapeHtml(matrix.configuredMode || 'off')}</span>
        </div>
        <span class="muted" style="font-size:12px;">${t('所有代理账号密码已严格脱敏')}</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>${t('检测来源')}</th>
            <th>${t('状态')}</th>
            <th>${t('生效地址（已脱敏）')}</th>
            <th>${t('说明')}</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              <td><strong>${proxySourceLabel(r.source)}</strong></td>
              <td>${severityBadge(r.status)}</td>
              <td class="mono">${escapeHtml(r.effectiveUrl || t('直连'))}</td>
              <td>${escapeHtml(r.note || '')}</td>
            </tr>`).join('')}
        </tbody>
      </table>
      ${conflicts.length ? `
        <div class="doctor-conflict-box">
          <div style="font-weight:600;margin-bottom:6px;">${t('检测到代理不一致或冲突项')}</div>
          <ul class="doctor-detail-list">
            ${conflicts.map((c) => `<li>${severityBadge(c.severity)} <span class="mono">${escapeHtml(c.code)}</span> — ${escapeHtml(c.message)}</li>`).join('')}
          </ul>
        </div>` : `<div style="margin-top:8px;font-size:12px;color:var(--ok);">${t('四方代理状态完全一致，未发现冲突。')}</div>`}
    </div>`;
}

function renderToolchainCard(toolchain) {
  const items = Array.isArray(toolchain?.items) ? toolchain.items : [];
  return `
    <div class="card">
      <div class="card-head-row">
        <div style="display:flex;align-items:center;gap:8px;">
          <h2 style="margin:0;">${t('开发工具链 PATH 可见性')}</h2>
          ${severityBadge(toolchain?.status || 'warn')}
        </div>
        <span class="muted" style="font-size:12px;">${t('纯静态 fs.access 探测，零子进程启动')}</span>
      </div>
      <div class="doctor-chip-row">
        ${items.map((item) => `
          <div class="doctor-tool-chip ${item.found ? 'found' : 'missing'}" title="${escapeHtml(item.resolvedPath || t('未在 PATH 中找到'))}">
            <span class="dot ${item.found ? 'good' : 'muted'}"></span>
            <span class="mono" style="font-weight:600;">${escapeHtml(item.name)}</span>
            <span class="doctor-tool-state">${item.found ? t('已就绪') : t('缺失')}</span>
          </div>`).join('')}
      </div>
      ${items.some((i) => i.found && i.resolvedPath) ? `
        <div class="doctor-tool-paths">
          ${items.filter((i) => i.found && i.resolvedPath).map((i) => `
            <div class="doctor-tool-path-row">
              <span class="mono" style="min-width:64px;font-weight:600;">${escapeHtml(i.name)}</span>
              <span class="mono muted" style="word-break:break-all;">${escapeHtml(i.resolvedPath)}</span>
            </div>`).join('')}
        </div>` : ''}
    </div>`;
}

function renderProcessHealthCard(procHealth) {
  const items = Array.isArray(procHealth?.items) ? procHealth.items : [];
  return `
    <div class="card">
      <div class="card-head-row">
        <div style="display:flex;align-items:center;gap:8px;">
          <h2 style="margin:0;">${t('进程与端口健康度')}</h2>
          ${severityBadge(procHealth?.status || 'ok')}
        </div>
        <span class="muted" style="font-size:12px;">${t('只读诊断，绝不自动强杀任何进程')}</span>
      </div>
      ${procHealth?.advice ? `<div class="doctor-advice" style="margin-bottom:10px;">${escapeHtml(procHealth.advice)}</div>` : ''}
      ${items.length ? `
        <table>
          <thead>
            <tr>
              <th>PID</th>
              <th>${t('进程名')}</th>
              <th>${t('角色')}</th>
              <th>${t('内存占用')}</th>
              <th>${t('回环端口')}</th>
              <th>${t('状态与建议')}</th>
            </tr>
          </thead>
          <tbody>
            ${items.map((it) => `
              <tr>
                <td class="mono">${escapeHtml(String(it.pid))}</td>
                <td class="mono">${escapeHtml(it.name)}</td>
                <td><span class="badge ${it.isOrphanSidecar ? 'warn' : 'free'}">${processRoleLabel(it.role)}</span></td>
                <td class="mono">${escapeHtml(fmtBytes(it.workingSetBytes))}</td>
                <td class="mono">${escapeHtml((it.ports ?? []).join(', ') || '—')}</td>
                <td>
                  ${it.isOrphanSidecar ? `<span class="badge warn">${t('孤儿残留')}</span> ` : ''}
                  ${it.isHighMemory ? `<span class="badge culprit-bust">${t('高内存')}</span> ` : ''}
                  <span>${escapeHtml(it.advice || t('运行正常'))}</span>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>` : `<div class="empty">${t('当前未检测到运行中的 Antigravity 或 language_server 进程')}</div>`}
    </div>`;
}

function renderShortcutAndWorkerSection(psWorker) {
  const modules = Array.isArray(psWorker?.compiledModules) ? psWorker.compiledModules : [];
  return `
    <div class="grid cols-2">
      <div class="card">
        <div class="card-head-row" style="margin-bottom:6px;">
          <h2 style="margin:0;">${t('引导式创建调试快捷方式')}</h2>
          <span class="badge teal">${t('零侵入 · 不改官方文件')}</span>
        </div>
        <p style="margin:0 0 12px;font-size:12px;color:var(--fg-muted);line-height:1.6;">
          ${t('仅在您的用户桌面或开始菜单创建独立的 Antigravity (Debug).lnk 快捷方式，指向已通过 Google 签名校验的官方 Antigravity.exe 并附加 --remote-debugging-port=0；绝不修改官方安装目录、原有快捷方式或系统注册表。')}
        </p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn primary small" id="doc-shortcut-desktop">${t('生成桌面调试快捷方式')}</button>
          <button class="btn small" id="doc-shortcut-startmenu">${t('生成开始菜单调试快捷方式')}</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head-row" style="margin-bottom:6px;">
          <h2 style="margin:0;">${t('常驻 PowerShell Worker 底座')}</h2>
          ${severityBadge(psWorker?.status || 'ok')}
        </div>
        <div class="doctor-worker-metrics">
          <div><span class="muted">${t('状态')}：</span><strong>${psWorker?.running ? t('常驻运行中') : t('按需待命')}</strong></div>
          <div><span class="muted">PID：</span><span class="mono">${escapeHtml(psWorker?.pid ? String(psWorker.pid) : '—')}</span></div>
          <div><span class="muted">${t('复用请求次数')}：</span><span class="mono">${escapeHtml(String(psWorker?.requestCount ?? 0))}</span></div>
          <div><span class="muted">${t('重启次数')}：</span><span class="mono">${escapeHtml(String(psWorker?.restartCount ?? 0))}</span></div>
        </div>
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span class="muted" style="font-size:12px;">${t('已编译缓存模块：')}</span>
          ${modules.length
            ? modules.map((m) => `<span class="badge pro mono">${escapeHtml(m)}</span>`).join('')
            : `<span class="badge free">${t('尚未触发编译')}</span>`}
        </div>
      </div>
    </div>`;
}

export async function renderDoctorPage({ el, runWithSpinner }) {
  const root = el('page-doctor');
  if (!root) return;

  if (!doctorViewState.report && !doctorViewState.loading) {
    doctorViewState.loading = true;
    root.innerHTML = `
      <h1>${t('环境诊断')}</h1>
      <p class="page-sub">${t('Windows 深度体检 · 代理四方矩阵 · 工具链静态探测 · 零侵入安全引导')}</p>
      <div class="card"><div class="loading">${t('正在执行 Windows 环境深度体检…')}</div></div>`;
    try {
      const res = await invoke('doctor_run');
      doctorViewState.report = res.report ?? null;
    } catch (err) {
      doctorViewState.flash = { kind: 'error', text: `${t('体检执行失败：')}${err.message}` };
    } finally {
      doctorViewState.loading = false;
    }
  }

  const report = doctorViewState.report;
  const flashHtml = doctorViewState.flash
    ? `<div class="${doctorViewState.flash.kind === 'error' ? 'error-box' : 'success-box'}" style="margin-bottom:12px;">${escapeHtml(doctorViewState.flash.text)}</div>`
    : '';

  root.innerHTML = `
    <div class="card-head-row" style="margin-bottom:6px;flex-wrap:wrap;gap:10px;">
      <div>
        <h1 style="margin-bottom:2px;">${t('环境诊断')}</h1>
        <p class="page-sub" style="margin:0;">${t('Windows 深度体检 · 代理四方矩阵 · 工具链静态探测 · 零侵入安全引导')}</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn primary small" id="doc-rerun">${t('重新体检')}</button>
        <button class="btn small" id="doc-copy-report">${t('一键复制脱敏诊断报告')}</button>
      </div>
    </div>
    ${flashHtml}
    ${report ? renderSummaryStrip(report) : ''}
    ${report ? renderCheckCards(report.checks) : `<div class="card"><div class="empty">${t('暂无体检数据 — 点击「重新体检」开始检测')}</div></div>`}
    ${report ? renderProxyMatrixCard(report.proxyMatrix) : ''}
    ${report ? renderToolchainCard(report.toolchain) : ''}
    ${report ? renderProcessHealthCard(report.processHealth) : ''}
    ${report ? renderShortcutAndWorkerSection(report.psWorker) : ''}`;

  const rerunBtn = el('doc-rerun');
  if (rerunBtn) {
    rerunBtn.onclick = () => runWithSpinner('doc-rerun', async () => {
      doctorViewState.flash = null;
      const res = await invoke('doctor_run');
      doctorViewState.report = res.report ?? null;
      await renderDoctorPage({ el, runWithSpinner });
    });
  }

  const copyBtn = el('doc-copy-report');
  if (copyBtn) {
    copyBtn.onclick = () => runWithSpinner('doc-copy-report', async () => {
      const res = await invoke('doctor_copy_report');
      doctorViewState.flash = {
        kind: 'success',
        text: `${t('已复制 Zero-PII 脱敏诊断报告到剪贴板')} (${fmtBytes(res.bytes ?? 0)})`,
      };
      await renderDoctorPage({ el, runWithSpinner });
    });
  }

  const bindShortcut = (btnId, target) => {
    const btn = el(btnId);
    if (!btn) return;
    btn.onclick = () => runWithSpinner(btnId, async () => {
      const res = await invoke('doctor_create_shortcut', { target });
      doctorViewState.flash = {
        kind: 'success',
        text: `${t('已创建独立调试快捷方式：')}${res.displayLocation || res.shortcutName || 'Antigravity (Debug).lnk'}`,
      };
      await renderDoctorPage({ el, runWithSpinner });
    });
  };
  bindShortcut('doc-shortcut-desktop', 'desktop');
  bindShortcut('doc-shortcut-startmenu', 'start_menu');
}
