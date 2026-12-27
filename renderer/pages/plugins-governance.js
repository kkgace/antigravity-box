// AntigravityBox — P1-2「插件与场景」独立子标签组件：
// 1. 场景预设一键切换条与差异确认弹窗（支持新建/编辑/删除与一键回滚）；
// 2. 社区插件静态安全能力 X-Ray 列表与风险标签（20K 规则预算占比 / 外部域名 / 敏感变量名零明文）；
// 3. Windows NTFS Junction / Symlink 技能体检卡片与非破坏修复指引；
// 4. 跨 IDE 规则比对导入向导（CLAUDE.md / .cursorrules / .cursor/rules/*.mdc / AGENTS.md / copilot-instructions.md）。
// 复用全局 CSS 变量与 t() 双语风格，内置默认回退文案，不改动全局 i18n。
import { invoke, fmtTokens, escapeHtml } from '../common.js';
import { t, getLanguage } from '../i18n.js';

const STYLE_ID = 'agbox-plugin-governance-styles';

/** 双语回退文案：优先查全局 t()，英文下未收录时平滑回退内联英文文案。 */
export function gt(zhKey, enFallback, vars) {
  const isEn = getLanguage() === 'en';
  let template;
  if (!isEn) {
    template = zhKey;
  } else {
    const fromGlobal = t(zhKey);
    template = fromGlobal !== zhKey ? fromGlobal : (enFallback || zhKey);
  }
  let out = template;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{${k}}`).join(String(v));
    }
  }
  return out;
}

const CAPABILITY_META = {
  hooks_exec: { zh: '生命周期 Hook 执行', en: 'Hooks Exec', cls: 'culprit-bust' },
  mcp_remote: { zh: '远端 MCP 网络', en: 'Remote MCP', cls: 'warn' },
  mcp_stdio: { zh: '本地 Stdio MCP', en: 'Stdio MCP', cls: 'teal' },
  sidecar_ui: { zh: 'Sidecar 面板', en: 'Sidecar UI', cls: 'ultra' },
  rules_budget_heavy: { zh: '规则高占比', en: 'Heavy Rules', cls: 'warn' },
  readonly_skills: { zh: '只读技能/规则', en: 'Read-only Skills', cls: 'pro' },
};

function renderCapabilityBadge(tag) {
  const meta = CAPABILITY_META[tag];
  if (!meta) {
    return `<span class="badge free mono">${escapeHtml(tag)}</span>`;
  }
  return `<span class="badge ${meta.cls}">${escapeHtml(gt(meta.zh, meta.en))}</span>`;
}

function renderRiskBadge(risk) {
  if (risk === 'high') {
    return `<span class="badge culprit-bust">${escapeHtml(gt('高风险能力', 'High Risk'))}</span>`;
  }
  if (risk === 'medium') {
    return `<span class="badge warn">${escapeHtml(gt('中风险能力', 'Medium Risk'))}</span>`;
  }
  return `<span class="badge pro">${escapeHtml(gt('低风险 / 只读', 'Low Risk / Read-only'))}</span>`;
}

function renderJunctionKindBadge(kind) {
  if (kind === 'broken_link') {
    return `<span class="badge culprit-bust">${escapeHtml(gt('失效死链', 'Broken Link'))}</span>`;
  }
  if (kind === 'ntfs_junction') {
    return `<span class="badge warn">NTFS Junction</span>`;
  }
  if (kind === 'symlink_dir') {
    return `<span class="badge warn">${escapeHtml(gt('目录符号链接', 'Dir Symlink'))}</span>`;
  }
  return `<span class="badge warn">${escapeHtml(gt('文件符号链接', 'File Symlink'))}</span>`;
}

function renderRuleDiffStatusBadge(status) {
  if (status === 'new') {
    return `<span class="badge pro">${escapeHtml(gt('新建', 'New'))}</span>`;
  }
  if (status === 'overwrite') {
    return `<span class="badge warn">${escapeHtml(gt('覆盖更新', 'Overwrite'))}</span>`;
  }
  return `<span class="badge free">${escapeHtml(gt('已一致', 'Identical'))}</span>`;
}

function ensureStyles(doc) {
  if (!doc || !doc.head) return;
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.pgov-root { display: flex; flex-direction: column; gap: 16px; }
.pgov-bar-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.pgov-preset-strip { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.pgov-preset-chip {
  display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px;
  border-radius: 10px; border: 1px solid var(--border); background: var(--bg-card-2);
  font-size: 12.5px; color: var(--fg);
}
.pgov-preset-chip.active { border-color: var(--accent); background: var(--accent-soft, rgba(66,133,244,0.12)); }
.pgov-preset-chip-btn {
  border: none; background: transparent; color: inherit; font: inherit; font-weight: 600;
  cursor: pointer; padding: 0; display: inline-flex; align-items: center; gap: 6px;
}
.pgov-preset-del {
  border: none; background: transparent; color: var(--fg-muted); cursor: pointer;
  font-size: 14px; line-height: 1; padding: 0 2px;
}
.pgov-preset-del:hover { color: var(--bad); }
.pgov-plugin-list { display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
.pgov-plugin-card {
  border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px;
  background: var(--bg-card-2); display: flex; flex-direction: column; gap: 8px;
}
.pgov-plugin-card.risk-high { border-left: 3px solid var(--bad); }
.pgov-plugin-card.risk-medium { border-left: 3px solid var(--warn); }
.pgov-plugin-card.risk-low { border-left: 3px solid var(--good); }
.pgov-plugin-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.pgov-plugin-meta { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; color: var(--fg-muted); }
.pgov-plugin-meta code { font-size: 11.5px; color: var(--fg); }
.pgov-budget-line { display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--fg-muted); }
.pgov-budget-track { flex: 1; min-width: 120px; max-width: 260px; height: 7px; border-radius: 999px; background: var(--bg-hover); overflow: hidden; }
.pgov-budget-fill { height: 100%; border-radius: 999px; background: var(--good); }
.pgov-budget-fill.warn { background: var(--warn); }
.pgov-budget-fill.bad { background: var(--bad); }
.pgov-finding-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.pgov-finding-card {
  border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
  background: var(--bg-card-2); display: flex; flex-direction: column; gap: 6px;
}
.pgov-finding-card.sev-error { border-left: 3px solid var(--bad); }
.pgov-finding-card.sev-warning { border-left: 3px solid var(--warn); }
.pgov-code-hint {
  margin: 4px 0 0; padding: 8px 10px; border-radius: 6px; font-size: 11.5px;
  background: var(--bg-card); border: 1px solid var(--border); color: var(--fg);
  font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; white-space: pre-wrap; word-break: break-all;
}
.pgov-steps { margin: 4px 0 0 18px; padding: 0; font-size: 12px; color: var(--fg-muted); }
.pgov-steps li { margin-bottom: 3px; }
.pgov-diff-box {
  margin-top: 6px; padding: 8px 10px; border-radius: 6px; font-size: 11.5px;
  max-height: 220px; overflow: auto; background: var(--bg-card); border: 1px solid var(--border);
  font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; white-space: pre-wrap;
}
.pgov-modal-mask {
  position: fixed; inset: 0; background: rgba(12, 16, 24, 0.5); z-index: 1250;
  display: flex; align-items: center; justify-content: center; padding: 16px;
}
.pgov-modal {
  width: min(620px, 95vw); max-height: 88vh; overflow-y: auto;
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px;
  box-shadow: var(--shadow); padding: 16px 18px; display: flex; flex-direction: column; gap: 12px;
}
.pgov-field { display: flex; flex-direction: column; gap: 5px; font-size: 12.5px; }
.pgov-field input, .pgov-field textarea, .pgov-select {
  border: 1px solid var(--border); border-radius: 7px; padding: 6px 9px;
  background: var(--bg-card-2); color: var(--fg); font: inherit;
}
.pgov-check-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 6px; }
.pgov-check-item {
  display: flex; align-items: center; gap: 6px; font-size: 12px; padding: 5px 8px;
  border-radius: 6px; border: 1px solid var(--border); background: var(--bg-card-2);
}
.pgov-diff-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.pgov-diff-table th, .pgov-diff-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
.pgov-warnings { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--warn); }
`;
  doc.head.appendChild(style);
}

/**
 * 挂载独立「插件与场景」子标签组件。
 * @param {HTMLElement} container 目标挂载容器
 * @param {object} [ctx] 可选上下文（invoke / selectedWorkspaceId / onMutated）
 */
export function mountPluginGovernanceSubtab(container, ctx = {}) {
  if (!container || typeof container !== 'object') {
    throw new TypeError('mountPluginGovernanceSubtab requires a valid container element');
  }

  const invokeFn = typeof ctx.invoke === 'function' ? ctx.invoke : invoke;
  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
  ensureStyles(doc);

  const state = {
    loading: true,
    busy: false,
    destroyed: false,
    flash: null, // { kind: 'success' | 'error', text: string }
    pluginReport: null,
    workspaces: [],
    riskFilter: 'all', // 'all' | 'high' | 'medium' | 'low'
    // 场景预设状态
    presets: [],
    activePresetId: null,
    presetRollback: { available: false, count: 0, latest: null },
    previewModal: null, // { presetId, preview }
    editorModal: null,  // { id?, name, description, enabledPlugins: Set, disabledMcpServers: Set }
    // 跨 IDE 规则同步状态
    selectedWorkspaceId: ctx.selectedWorkspaceId || '',
    rulesSyncReport: null,
    rulesSyncLoading: false,
    selectedRuleIds: new Set(),
    expandedRuleIds: new Set(),
    confirmImportOpen: false,
    knownMcpServers: [],
  };

  function setFlash(kind, text) {
    state.flash = { kind, text };
  }

  function extractKnownMcpServers(pluginReport) {
    const names = new Set();
    for (const p of pluginReport?.plugins ?? []) {
      for (const s of p.mcp?.servers ?? []) {
        if (s?.name) names.add(s.name);
      }
    }
    return [...names].sort();
  }

  async function loadAll({ silent = false } = {}) {
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const [pluginRes, presetsRes] = await Promise.all([
        invokeFn('governance_plugins_scan', { includeSkillJunctionAudit: true }),
        invokeFn('governance_presets_list', {}),
      ]);
      if (state.destroyed) return;
      state.pluginReport = pluginRes?.report ?? null;
      state.workspaces = Array.isArray(pluginRes?.workspaces) ? pluginRes.workspaces : [];
      state.knownMcpServers = extractKnownMcpServers(state.pluginReport);

      state.presets = Array.isArray(presetsRes?.presets) ? presetsRes.presets : [];
      state.activePresetId = presetsRes?.activePresetId ?? null;
      state.presetRollback = presetsRes?.rollback ?? { available: false, count: 0, latest: null };

      if (
        !state.selectedWorkspaceId ||
        !state.workspaces.some((w) => w.id === state.selectedWorkspaceId)
      ) {
        state.selectedWorkspaceId = state.workspaces[0]?.id ?? '';
      }

      if (state.selectedWorkspaceId) {
        await loadRulesSync(state.selectedWorkspaceId, { silent: true });
      } else {
        state.rulesSyncReport = null;
        state.selectedRuleIds.clear();
      }
    } catch (err) {
      if (!state.destroyed) {
        setFlash('error', err?.message || String(err));
      }
    } finally {
      if (!state.destroyed) {
        state.loading = false;
        render();
      }
    }
  }

  async function loadRulesSync(workspaceId, { silent = false } = {}) {
    if (!workspaceId) {
      state.rulesSyncReport = null;
      state.selectedRuleIds.clear();
      if (!silent) render();
      return;
    }
    state.rulesSyncLoading = true;
    if (!silent) render();
    try {
      const res = await invokeFn('governance_rules_sync_scan', { workspaceId });
      if (state.destroyed) return;
      state.rulesSyncReport = res?.report ?? null;
      state.selectedRuleIds.clear();
      for (const item of state.rulesSyncReport?.items ?? []) {
        if (item.status !== 'identical') {
          state.selectedRuleIds.add(item.id);
        }
      }
    } catch (err) {
      if (!state.destroyed) {
        state.rulesSyncReport = null;
        setFlash('error', err?.message || String(err));
      }
    } finally {
      if (!state.destroyed) {
        state.rulesSyncLoading = false;
        if (!silent) render();
      }
    }
  }

  function renderPresetsSection() {
    const rb = state.presetRollback;
    return `
      <div class="card">
        <div class="pgov-bar-row">
          <div>
            <h2 style="margin:0;">${escapeHtml(gt('场景预设一键切换', 'Scene Presets Quick Switch'))}</h2>
            <div class="sub-hint">${escapeHtml(gt('按开发场景成组切换插件启停与 MCP disabled 状态 · 切换前预览差异 · 稀疏保留未知字段与一键回滚', 'Toggle plugin sets & MCP disabled state per workflow · Diff preview before apply · Sparse unknown-field preservation & one-click rollback'))}</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn small" data-pgov-action="new-preset">${escapeHtml(gt('+ 新建场景预设', '+ New Preset'))}</button>
            ${rb?.available
              ? `<button type="button" class="btn small" data-pgov-action="rollback-preset" title="${escapeHtml(rb.latest ? `${rb.latest.presetName} (${rb.latest.fileCount})` : '')}">${escapeHtml(gt('撤回上次场景切换', 'Rollback Last Switch'))}</button>`
              : ''}
          </div>
        </div>
        <div class="pgov-preset-strip">
          ${state.presets.length === 0
            ? `<span class="sub-hint">${escapeHtml(gt('暂无场景预设', 'No scene presets yet'))}</span>`
            : state.presets.map((preset) => {
                const isActive = state.activePresetId === preset.id;
                return `
                  <div class="pgov-preset-chip ${isActive ? 'active' : ''}">
                    <button type="button" class="pgov-preset-chip-btn" data-pgov-preview-preset="${escapeHtml(preset.id)}" title="${escapeHtml(preset.description || '')}">
                      <span>${escapeHtml(preset.name)}</span>
                      ${isActive ? `<span class="badge pro">${escapeHtml(gt('当前', 'Active'))}</span>` : ''}
                    </button>
                    <button type="button" class="btn small" data-pgov-edit-preset="${escapeHtml(preset.id)}" style="padding:2px 6px;font-size:11px;">${escapeHtml(gt('编辑', 'Edit'))}</button>
                    ${preset.builtin ? '' : `<button type="button" class="pgov-preset-del" data-pgov-delete-preset="${escapeHtml(preset.id)}" title="${escapeHtml(gt('删除预设', 'Delete preset'))}">×</button>`}
                  </div>`;
              }).join('')}
        </div>
      </div>`;
  }

  function renderPluginXRaySection() {
    const rep = state.pluginReport;
    const summary = rep?.summary ?? {};
    const allPlugins = Array.isArray(rep?.plugins) ? rep.plugins : [];
    const filtered = allPlugins.filter((p) =>
      state.riskFilter === 'all' ? true : p.riskLevel === state.riskFilter,
    );

    return `
      <div class="card">
        <div class="pgov-bar-row">
          <div>
            <h2 style="margin:0;">${escapeHtml(gt('社区插件安全能力 X-Ray', 'Community Plugin Security X-Ray'))}</h2>
            <div class="sub-hint">${escapeHtml(gt('纯静态审计 plugin.json / hooks.json / mcp_config.json / rules / sidecars / skills · 零执行 · 绝不回显密钥值', 'Pure static audit of plugin.json, hooks.json, mcp_config.json, rules, sidecars & skills · Zero execution · Never echoes secret values'))}</div>
          </div>
          <div class="diag-filter-chips">
            <button type="button" class="diag-chip ${state.riskFilter === 'all' ? 'active' : ''}" data-pgov-risk="all">
              <span>${escapeHtml(gt('全部', 'All'))}</span><span class="chip-count">${allPlugins.length}</span>
            </button>
            <button type="button" class="diag-chip ${state.riskFilter === 'high' ? 'active' : ''}" data-pgov-risk="high">
              <span>${escapeHtml(gt('高风险', 'High'))}</span><span class="chip-count">${summary.highRiskCount ?? 0}</span>
            </button>
            <button type="button" class="diag-chip ${state.riskFilter === 'medium' ? 'active' : ''}" data-pgov-risk="medium">
              <span>${escapeHtml(gt('中风险', 'Medium'))}</span><span class="chip-count">${summary.mediumRiskCount ?? 0}</span>
            </button>
            <button type="button" class="diag-chip ${state.riskFilter === 'low' ? 'active' : ''}" data-pgov-risk="low">
              <span>${escapeHtml(gt('低风险/只读', 'Low / Read-only'))}</span><span class="chip-count">${summary.lowRiskCount ?? 0}</span>
            </button>
          </div>
        </div>

        <div class="grid cols-4" style="margin:12px 0;">
          <div class="card metric" style="margin-bottom:0;">
            <div class="label">${escapeHtml(gt('已扫描插件', 'Scanned Plugins'))}</div>
            <div class="value">${fmtTokens(summary.totalPlugins ?? 0)}</div>
            <div class="hint">${summary.enabledPlugins ?? 0} ${escapeHtml(gt('已启用', 'enabled'))} · ${summary.disabledPlugins ?? 0} ${escapeHtml(gt('已禁用', 'disabled'))}</div>
          </div>
          <div class="card metric ${(summary.highRiskCount ?? 0) > 0 ? 'cust-kpi-danger' : ''}" style="margin-bottom:0;">
            <div class="label">${escapeHtml(gt('高风险能力插件', 'High-Risk Plugins'))}</div>
            <div class="value">${fmtTokens(summary.highRiskCount ?? 0)}</div>
            <div class="hint">${escapeHtml(gt('含 Hooks 执行或远程+本地混合能力', 'Hooks exec or combined remote+stdio'))}</div>
          </div>
          <div class="card metric" style="margin-bottom:0;">
            <div class="label">${escapeHtml(gt('插件规则占 20K 预算', 'Plugin Rules vs 20K'))}</div>
            <div class="value">${Number(summary.totalRuleBudgetSharePct ?? 0)}%</div>
            <div class="hint">~${fmtTokens(summary.totalRuleTokens ?? 0)} Tokens (${fmtTokens(summary.totalRuleChars ?? 0)} ${escapeHtml(gt('字符', 'chars'))})</div>
          </div>
          <div class="card metric" style="margin-bottom:0;">
            <div class="label">${escapeHtml(gt('外部 MCP 域名', 'External MCP Hosts'))}</div>
            <div class="value">${(summary.uniqueExternalDomains ?? []).length}</div>
            <div class="hint">${escapeHtml(gt('已剥离凭据与查询参数', 'Credentials & query stripped'))}</div>
          </div>
        </div>

        ${filtered.length === 0
          ? `<div class="empty" style="padding:18px 0;">${escapeHtml(gt('当前筛选条件下未发现插件', 'No plugins found for the current filter'))}</div>`
          : `<div class="pgov-plugin-list">${filtered.map((p) => {
              const barPct = Math.min(100, Math.round(Number(p.rules?.budgetSharePct ?? 0)));
              const barCls = p.rules?.budgetSharePct >= 25 ? 'bad' : p.rules?.heavy ? 'warn' : '';
              return `
                <div class="pgov-plugin-card risk-${escapeHtml(p.riskLevel)}">
                  <div class="pgov-plugin-head">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <strong style="font-size:14px;">${escapeHtml(p.displayName)}</strong>
                      ${p.version ? `<span class="badge free mono">v${escapeHtml(p.version)}</span>` : ''}
                      <span class="badge ${p.scope === 'global' ? 'teal' : 'free'}">${escapeHtml(p.scope === 'global' ? gt('全局', 'Global') : (p.workspaceName || gt('工作区', 'Workspace')))}</span>
                      ${p.enabled ? `<span class="badge pro">${escapeHtml(gt('已启用', 'Enabled'))}</span>` : `<span class="badge free">${escapeHtml(gt('已禁用', 'Disabled'))}</span>`}
                      ${renderRiskBadge(p.riskLevel)}
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      ${(p.capabilities ?? []).map(renderCapabilityBadge).join('')}
                    </div>
                  </div>
                  ${p.description ? `<div class="sub-hint">${escapeHtml(p.description)}</div>` : ''}
                  <div class="pgov-budget-line">
                    <span>${escapeHtml(gt('规则预算占比', 'Rule budget share'))}: <strong>~${fmtTokens(p.rules?.estimatedTokens ?? 0)}</strong> Tokens (${Number(p.rules?.budgetSharePct ?? 0)}% / 20K)</span>
                    <div class="pgov-budget-track"><div class="pgov-budget-fill ${barCls}" style="width:${barPct}%"></div></div>
                    <span class="mono" style="font-size:11.5px;">${escapeHtml(p.displayPath)}</span>
                  </div>
                  <div class="pgov-plugin-meta">
                    ${p.hooks?.hookEvents?.length ? `<span>Hooks: <code>${p.hooks.hookEvents.map(escapeHtml).join(', ')}</code></span>` : ''}
                    ${p.mcp?.localCommands?.length ? `<span>${escapeHtml(gt('本地命令', 'Local Cmds'))}: <code>${p.mcp.localCommands.map(escapeHtml).join(', ')}</code></span>` : ''}
                    ${p.mcp?.externalDomains?.length ? `<span>${escapeHtml(gt('外部域名', 'External Hosts'))}: <code>${p.mcp.externalDomains.map(escapeHtml).join(', ')}</code></span>` : ''}
                    ${p.mcp?.sensitiveEnvKeys?.length ? `<span>${escapeHtml(gt('敏感环境变量名（未读值）', 'Sensitive Env Names (keys only)'))}: <code>${p.mcp.sensitiveEnvKeys.map(escapeHtml).join(', ')}</code></span>` : ''}
                    ${p.sidecars?.sidecarFileCount || p.sidecars?.declaredAuxPane ? `<span>Sidecar: <code>${p.sidecars.sidecarFileCount} ${escapeHtml(gt('文件', 'files'))}${p.sidecars.uiSchemes?.length ? ` · ${p.sidecars.uiSchemes.map(escapeHtml).join(', ')}` : ''}</code></span>` : ''}
                    <span>Skills: <code>${p.skills?.skillFileCount ?? 0}</code></span>
                  </div>
                  ${p.warnings?.length
                    ? `<div class="pgov-warnings">${p.warnings.map((w) => `<span>⚠ ${escapeHtml(w)}</span>`).join('')}</div>`
                    : ''}
                </div>`;
            }).join('')}</div>`}
      </div>`;
  }

  function renderSkillJunctionCard() {
    const audit = state.pluginReport?.skillJunctionAudit;
    const findings = Array.isArray(audit?.findings) ? audit.findings : [];
    const healthy = !audit || audit.healthy;

    return `
      <div class="card">
        <div class="pgov-bar-row">
          <div>
            <h2 style="margin:0;">${escapeHtml(gt('Windows NTFS Junction / 符号链接技能体检', 'Windows NTFS Junction / Symlink Skill Audit'))}</h2>
            <div class="sub-hint">${escapeHtml(gt('专项检测 ~/.gemini/skills、.agents/skills 与插件 skills/ 中的重解析点与死链（防止 Windows 下 Go 后端静默跳过技能）', 'Audits ~/.gemini/skills, .agents/skills & plugin skills/ for NTFS junctions, symlinks & dead links that Go backends silently skip on Windows'))}</div>
          </div>
          ${healthy
            ? `<span class="badge pro">${escapeHtml(gt('全部健康（未发现重解析点）', 'Healthy (No reparse points)'))}</span>`
            : `<span class="badge warn">${escapeHtml(gt('发现 {n} 项风险', '{n} issue(s) found', { n: findings.length }))}</span>`}
        </div>
        ${healthy
          ? `<div class="empty" style="padding:14px 0;color:var(--good);">${escapeHtml(gt('已检查 {n} 个技能根目录，均未检测到 NTFS Junction、符号链接或失效死链。', 'Checked {n} skill root(s) — no NTFS junctions, symlinks, or broken links detected.', { n: audit?.checkedRoots ?? 0 }))}</div>`
          : `<div class="pgov-finding-list">${findings.map((f) => `
              <div class="pgov-finding-card sev-${escapeHtml(f.severity)}">
                <div class="pgov-bar-row">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    ${renderJunctionKindBadge(f.kind)}
                    <strong class="mono" style="font-size:12.5px;">${escapeHtml(f.displayPath)}</strong>
                    ${f.pluginName ? `<span class="badge free">${escapeHtml(f.pluginName)}</span>` : ''}
                  </div>
                  <span class="badge ${f.targetExists ? 'free' : 'culprit-bust'}">${escapeHtml(f.targetExists ? gt('目标存在但可能被跳过', 'Target exists (may be skipped)') : gt('目标缺失（死链）', 'Target missing'))}</span>
                </div>
                <div class="sub-hint">${escapeHtml(f.reason)}</div>
                <details>
                  <summary style="cursor:pointer;font-size:12px;color:var(--accent);">${escapeHtml(gt('查看安全非破坏修复指南：', 'View safe non-destructive remediation: '))}${escapeHtml(f.remediation?.title || '')}</summary>
                  <div style="margin-top:6px;">
                    <div class="sub-hint">${escapeHtml(f.remediation?.summary || '')}</div>
                    ${Array.isArray(f.remediation?.steps)
                      ? `<ol class="pgov-steps">${f.remediation.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>`
                      : ''}
                    ${f.remediation?.powerShellHint
                      ? `<pre class="pgov-code-hint">${escapeHtml(f.remediation.powerShellHint)}</pre>`
                      : ''}
                  </div>
                </details>
              </div>`).join('')}</div>`}
      </div>`;
  }

  function renderCrossIdeRulesSection() {
    const rep = state.rulesSyncReport;
    const items = Array.isArray(rep?.items) ? rep.items : [];
    const budget = rep?.budget;
    const selectedDelta = items
      .filter((it) => state.selectedRuleIds.has(it.id) && it.status !== 'identical')
      .reduce((sum, it) => sum + Number(it.deltaTokens ?? 0), 0);
    const projectedTokens = Math.max(0, Number(budget?.currentTotalTokens ?? 0) + selectedDelta);
    const projectedPct = Math.round((projectedTokens / Number(budget?.limit ?? 20000)) * 1000) / 10;
    const projectedCls = projectedTokens > 20000 ? 'bad' : projectedTokens >= 16000 ? 'warn' : '';
    const actionableSelected = items.filter(
      (it) => state.selectedRuleIds.has(it.id) && it.status !== 'identical',
    );

    return `
      <div class="card">
        <div class="pgov-bar-row">
          <div>
            <h2 style="margin:0;">${escapeHtml(gt('跨 IDE 规则比对导入向导', 'Cross-IDE Rules Sync & Import Wizard'))}</h2>
            <div class="sub-hint">${escapeHtml(gt('只读扫描 CLAUDE.md / .cursorrules / .cursor/rules/*.mdc / AGENTS.md / copilot-instructions.md，自动生成合法 Antigravity frontmatter 并经确认后原子写入 .agents/rules/', 'Read-only scan of CLAUDE.md, .cursorrules, .cursor/rules/*.mdc, AGENTS.md & copilot-instructions.md; generates valid Antigravity frontmatter and writes atomically after confirmation'))}</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            ${state.workspaces.length > 0
              ? `<select class="pgov-select" id="pgov-ws-select">
                  ${state.workspaces.map((ws) => `<option value="${escapeHtml(ws.id)}" ${ws.id === state.selectedWorkspaceId ? 'selected' : ''}>${escapeHtml(ws.label)}</option>`).join('')}
                </select>`
              : ''}
            <button type="button" class="btn small" data-pgov-action="scan-rules" ${!state.selectedWorkspaceId ? 'disabled' : ''}>${escapeHtml(gt('重新比对', 'Rescan'))}</button>
            ${rep?.rollback?.available
              ? `<button type="button" class="btn small" data-pgov-action="rollback-rules">${escapeHtml(gt('撤回上次规则导入', 'Rollback Last Import'))}</button>`
              : ''}
          </div>
        </div>

        ${state.workspaces.length === 0
          ? `<div class="empty" style="padding:16px 0;">${escapeHtml(gt('暂无已发现的工作区，请先在「静态体检」中添加工作区目录。', 'No workspaces discovered yet — add a workspace in Static Diagnostics first.'))}</div>`
          : state.rulesSyncLoading
            ? `<div class="empty" style="padding:16px 0;">${escapeHtml(gt('正在只读扫描工作区跨 IDE 规则…', 'Scanning workspace cross-IDE rules (read-only)…'))}</div>`
            : !rep || items.length === 0
              ? `<div class="empty" style="padding:16px 0;">${escapeHtml(gt('该工作区未检测到 CLAUDE.md / .cursorrules / .cursor/rules/*.mdc / AGENTS.md / copilot-instructions.md。', 'No CLAUDE.md, .cursorrules, .cursor/rules/*.mdc, AGENTS.md, or copilot-instructions.md found in this workspace.'))}</div>`
              : `
                <div class="pgov-budget-line" style="margin:10px 0;">
                  <span>${escapeHtml(gt('导入后 20K 规则预算预估', 'Projected 20K Rule Budget'))}: <strong>${fmtTokens(projectedTokens)} / 20,000</strong> Tokens (${projectedPct}%, ${selectedDelta >= 0 ? '+' : ''}${fmtTokens(selectedDelta)})</span>
                  <div class="pgov-budget-track"><div class="pgov-budget-fill ${projectedCls}" style="width:${Math.min(100, Math.round(projectedPct))}%"></div></div>
                </div>
                <table class="pgov-diff-table">
                  <thead>
                    <tr>
                      <th style="width:28px;"></th>
                      <th>${escapeHtml(gt('源规则文件', 'Source File'))}</th>
                      <th>${escapeHtml(gt('目标 (.agents/rules/)', 'Target (.agents/rules/)'))}</th>
                      <th>Trigger</th>
                      <th>${escapeHtml(gt('比对状态', 'Status'))}</th>
                      <th>${escapeHtml(gt('预算增量', 'Budget Δ'))}</th>
                      <th>${escapeHtml(gt('预览', 'Preview'))}</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${items.map((it) => {
                      const checked = state.selectedRuleIds.has(it.id);
                      const expanded = state.expandedRuleIds.has(it.id);
                      return `
                        <tr>
                          <td>
                            <input type="checkbox"
                              data-pgov-rule-check="${escapeHtml(it.id)}"
                              ${checked ? 'checked' : ''}
                              ${it.status === 'identical' ? 'disabled' : ''} />
                          </td>
                          <td>
                            <div class="mono" style="font-size:12px;font-weight:500;">${escapeHtml(it.sourceDisplayPath)}</div>
                            <div class="sub-hint">${escapeHtml(it.sourceLabel)}</div>
                          </td>
                          <td class="mono" style="font-size:12px;">${escapeHtml(it.targetFileName)}</td>
                          <td><span class="badge pro mono">${escapeHtml(it.draft.trigger)}</span></td>
                          <td>${renderRuleDiffStatusBadge(it.status)}</td>
                          <td class="mono" style="font-size:12px;">${it.deltaTokens >= 0 ? '+' : ''}${fmtTokens(it.deltaTokens)}</td>
                          <td>
                            <button type="button" class="btn small" data-pgov-rule-toggle="${escapeHtml(it.id)}">
                              ${escapeHtml(expanded ? gt('收起', 'Hide') : gt('差异/草案', 'Diff / Draft'))}
                            </button>
                          </td>
                        </tr>
                        ${expanded
                          ? `<tr><td colspan="7">
                              <div class="sub-hint">${escapeHtml(gt('目标路径', 'Target'))}: <code class="mono">${escapeHtml(it.targetDisplayPath)}</code> · ${escapeHtml(gt('变更行数', 'Changed lines'))}: +${it.addedLines} / -${it.removedLines}</div>
                              <pre class="pgov-diff-box">${escapeHtml(it.diffPreview || it.draft.content)}</pre>
                            </td></tr>`
                          : ''}`;
                    }).join('')}
                  </tbody>
                </table>
                ${rep.warnings?.length
                  ? `<div class="pgov-warnings" style="margin-top:8px;">${rep.warnings.map((w) => `<span>⚠ ${escapeHtml(w)}</span>`).join('')}</div>`
                  : ''}
                <div class="pgov-bar-row" style="margin-top:12px;">
                  <span class="sub-hint">${escapeHtml(gt('已勾选 {n} 项待导入规则（原子写入，自动生成回滚快照）', '{n} rule(s) selected for atomic import (with automatic rollback snapshot)', { n: actionableSelected.length }))}</span>
                  ${state.confirmImportOpen
                    ? `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <span style="font-size:12px;color:var(--warn);font-weight:600;">${escapeHtml(gt('确认写入 {n} 个文件到 .agents/rules/？', 'Confirm writing {n} file(s) to .agents/rules/?', { n: actionableSelected.length }))}</span>
                        <button type="button" class="btn small primary" data-pgov-action="confirm-import-rules" ${state.busy ? 'disabled' : ''}>${escapeHtml(gt('确认原子导入', 'Confirm Atomic Import'))}</button>
                        <button type="button" class="btn small" data-pgov-action="cancel-import-rules">${escapeHtml(gt('取消', 'Cancel'))}</button>
                      </div>`
                    : `<button type="button" class="btn small primary" data-pgov-action="open-confirm-import" ${actionableSelected.length === 0 ? 'disabled' : ''}>${escapeHtml(gt('导入所选规则到 .agents/rules/', 'Import Selected to .agents/rules/'))}</button>`}
                </div>`}
      </div>`;
  }

  function renderPreviewModal() {
    if (!state.previewModal) return '';
    const { preview } = state.previewModal;
    const pluginDiffs = (preview?.pluginChanges ?? []).filter((c) => c.changed);
    const mcpDiffs = (preview?.mcpChanges ?? []).filter((c) => c.changed);
    return `
      <div class="pgov-modal-mask" data-pgov-modal-backdrop="preview">
        <div class="pgov-modal" role="dialog" aria-modal="true">
          <div class="pgov-bar-row">
            <h3 style="margin:0;">${escapeHtml(gt('确认切换场景预设：', 'Confirm Scene Preset Switch: '))}${escapeHtml(preview.preset.name)}</h3>
            <button type="button" class="btn small" data-pgov-action="close-modals">${escapeHtml(gt('关闭', 'Close'))}</button>
          </div>
          ${preview.preset.description ? `<div class="sub-hint">${escapeHtml(preview.preset.description)}</div>` : ''}
          ${preview.totalChanges === 0
            ? `<div class="empty" style="padding:14px 0;">${escapeHtml(gt('当前插件与 MCP 状态已与该场景一致，无需改写配置文件。', 'Current plugin & MCP state already matches this preset — no config writes needed.'))}</div>`
            : `
              ${pluginDiffs.length > 0
                ? `<div>
                    <strong style="font-size:12.5px;">${escapeHtml(gt('插件开关变更', 'Plugin Changes'))} (${pluginDiffs.length})</strong>
                    <table class="pgov-diff-table">
                      <thead><tr><th>${escapeHtml(gt('插件', 'Plugin'))}</th><th>${escapeHtml(gt('当前', 'From'))}</th><th>${escapeHtml(gt('切换后', 'To'))}</th></tr></thead>
                      <tbody>
                        ${pluginDiffs.map((c) => `<tr><td class="mono">${escapeHtml(c.pluginName)}</td><td>${c.fromEnabled ? gt('启用', 'On') : gt('禁用', 'Off')}</td><td><strong>${c.toEnabled ? gt('启用', 'On') : gt('禁用', 'Off')}</strong></td></tr>`).join('')}
                      </tbody>
                    </table>
                  </div>`
                : ''}
              ${mcpDiffs.length > 0
                ? `<div>
                    <strong style="font-size:12.5px;">${escapeHtml(gt('MCP 服务变更（仅稀疏修改 disabled 字段）', 'MCP Server Changes (sparse disabled field only)'))} (${mcpDiffs.length})</strong>
                    <table class="pgov-diff-table">
                      <thead><tr><th>MCP</th><th>${escapeHtml(gt('当前', 'From'))}</th><th>${escapeHtml(gt('切换后', 'To'))}</th></tr></thead>
                      <tbody>
                        ${mcpDiffs.map((c) => `<tr><td class="mono">${escapeHtml(c.serverName)}</td><td>${c.fromDisabled ? gt('禁用', 'Disabled') : gt('启用', 'Enabled')}</td><td><strong>${c.toDisabled ? gt('禁用', 'Disabled') : gt('启用', 'Enabled')}</strong></td></tr>`).join('')}
                      </tbody>
                    </table>
                  </div>`
                : ''}`}
          ${preview.warnings?.length
            ? `<div class="pgov-warnings">${preview.warnings.map((w) => `<span>⚠ ${escapeHtml(w)}</span>`).join('')}</div>`
            : ''}
          <div class="pgov-bar-row" style="margin-top:4px;">
            <span class="sub-hint">${escapeHtml(gt('切换前自动校验重解析点并生成可撤回快照', 'Reparse-point verified with automatic rollback snapshot'))}</span>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn small" data-pgov-action="close-modals">${escapeHtml(gt('取消', 'Cancel'))}</button>
              <button type="button" class="btn small primary" data-pgov-action="apply-preset" ${state.busy ? 'disabled' : ''}>${escapeHtml(gt('确认应用该场景', 'Apply Scene Preset'))}</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  function renderEditorModal() {
    if (!state.editorModal) return '';
    const ed = state.editorModal;
    const allPluginNames = [
      ...new Set([
        ...(state.pluginReport?.plugins ?? []).map((p) => p.dirName),
        ...ed.enabledPlugins,
      ]),
    ].sort();
    const allMcpNames = [
      ...new Set([...state.knownMcpServers, ...ed.disabledMcpServers]),
    ].sort();

    return `
      <div class="pgov-modal-mask" data-pgov-modal-backdrop="editor">
        <div class="pgov-modal" role="dialog" aria-modal="true">
          <div class="pgov-bar-row">
            <h3 style="margin:0;">${escapeHtml(ed.id ? gt('编辑场景预设', 'Edit Scene Preset') : gt('新建场景预设', 'New Scene Preset'))}</h3>
            <button type="button" class="btn small" data-pgov-action="close-modals">${escapeHtml(gt('关闭', 'Close'))}</button>
          </div>
          <label class="pgov-field">
            <span>${escapeHtml(gt('场景名称', 'Preset Name'))}</span>
            <input type="text" id="pgov-ed-name" value="${escapeHtml(ed.name)}" placeholder="${escapeHtml(gt('例如：日常轻量编码', 'e.g. Lightweight Coding'))}" />
          </label>
          <label class="pgov-field">
            <span>${escapeHtml(gt('场景说明', 'Description'))}</span>
            <input type="text" id="pgov-ed-desc" value="${escapeHtml(ed.description)}" placeholder="${escapeHtml(gt('简要描述此场景启用的能力组合', 'Briefly describe this workflow preset'))}" />
          </label>
          <div class="pgov-field">
            <span>${escapeHtml(gt('启用的插件（未勾选的已安装插件将在切换时禁用）', 'Enabled Plugins (unchecked installed plugins will be disabled on switch)'))}</span>
            <div class="pgov-check-grid">
              ${allPluginNames.length === 0
                ? `<span class="sub-hint">${escapeHtml(gt('暂未扫描到插件', 'No plugins detected'))}</span>`
                : allPluginNames.map((name) => `
                    <label class="pgov-check-item mono">
                      <input type="checkbox" data-pgov-ed-plugin="${escapeHtml(name)}" ${ed.enabledPlugins.has(name) ? 'checked' : ''} />
                      <span>${escapeHtml(name)}</span>
                    </label>`).join('')}
            </div>
          </div>
          <div class="pgov-field">
            <span>${escapeHtml(gt('要禁用的 MCP 服务（支持逗号补充自定义服务名）', 'Disabled MCP Servers (comma-separated)'))}</span>
            <input type="text" id="pgov-ed-mcp" value="${escapeHtml([...ed.disabledMcpServers].join(', '))}" placeholder="${escapeHtml(allMcpNames.length ? allMcpNames.join(', ') : 'server-a, server-b')}" />
          </div>
          <div class="pgov-bar-row" style="margin-top:4px;">
            <span></span>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn small" data-pgov-action="close-modals">${escapeHtml(gt('取消', 'Cancel'))}</button>
              <button type="button" class="btn small primary" data-pgov-action="save-preset" ${state.busy ? 'disabled' : ''}>${escapeHtml(gt('保存场景预设', 'Save Preset'))}</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  function render() {
    if (state.destroyed) return;
    if (state.loading && !state.pluginReport) {
      container.innerHTML = `<div class="loading">${escapeHtml(gt('正在静态扫描社区插件与场景预设…', 'Scanning community plugins & scene presets…'))}</div>`;
      return;
    }

    container.innerHTML = `
      <div class="pgov-root">
        <div class="pgov-bar-row">
          <div>
            <strong style="font-size:15px;">${escapeHtml(gt('社区插件治理与跨 IDE 规则中心', 'Community Plugin Governance & Cross-IDE Rules'))}</strong>
          </div>
          <button type="button" class="btn small primary" data-pgov-action="refresh-all" ${state.busy ? 'disabled' : ''}>${escapeHtml(gt('刷新扫描', 'Refresh Scan'))}</button>
        </div>

        ${state.flash
          ? `<div class="${state.flash.kind === 'error' ? 'error-box' : 'success-box'}">${escapeHtml(state.flash.text)}</div>`
          : ''}

        ${renderPresetsSection()}
        ${renderPluginXRaySection()}
        ${renderSkillJunctionCard()}
        ${renderCrossIdeRulesSection()}
        ${renderPreviewModal()}
        ${renderEditorModal()}
      </div>`;

    bindEvents();
  }

  function bindEvents() {
    const on = (selector, eventName, handler) => {
      for (const el of container.querySelectorAll(selector)) {
        el.addEventListener(eventName, handler);
      }
    };

    on('[data-pgov-action="refresh-all"]', 'click', () => {
      state.flash = null;
      void loadAll();
    });

    on('[data-pgov-risk]', 'click', (e) => {
      state.riskFilter = e.currentTarget.dataset.pgovRisk || 'all';
      render();
    });

    on('[data-pgov-action="new-preset"]', 'click', () => {
      const enabledNow = (state.pluginReport?.plugins ?? [])
        .filter((p) => p.enabled)
        .map((p) => p.dirName);
      state.editorModal = {
        id: undefined,
        name: '',
        description: '',
        enabledPlugins: new Set(enabledNow),
        disabledMcpServers: new Set(),
      };
      render();
    });

    on('[data-pgov-edit-preset]', 'click', (e) => {
      const id = e.currentTarget.dataset.pgovEditPreset;
      const preset = state.presets.find((p) => p.id === id);
      if (!preset) return;
      state.editorModal = {
        id: preset.id,
        name: preset.name,
        description: preset.description || '',
        enabledPlugins: new Set(preset.enabledPlugins || []),
        disabledMcpServers: new Set(preset.disabledMcpServers || []),
      };
      render();
    });

    on('[data-pgov-delete-preset]', 'click', async (e) => {
      const id = e.currentTarget.dataset.pgovDeletePreset;
      if (!id || state.busy) return;
      state.busy = true;
      render();
      try {
        const res = await invokeFn('governance_preset_delete', { presetId: id });
        state.presets = res.presets ?? state.presets;
        state.activePresetId = res.activePresetId ?? null;
        state.presetRollback = res.rollback ?? state.presetRollback;
        setFlash('success', gt('已删除场景预设', 'Scene preset deleted'));
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });

    on('[data-pgov-preview-preset]', 'click', async (e) => {
      const presetId = e.currentTarget.dataset.pgovPreviewPreset;
      if (!presetId || state.busy) return;
      state.busy = true;
      state.flash = null;
      render();
      try {
        const res = await invokeFn('governance_preset_preview', { presetId });
        state.previewModal = { presetId, preview: res.preview };
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });

    on('[data-pgov-action="apply-preset"]', 'click', async () => {
      if (!state.previewModal || state.busy) return;
      const { presetId } = state.previewModal;
      state.busy = true;
      render();
      try {
        const res = await invokeFn('governance_preset_apply', { presetId });
        state.previewModal = null;
        state.presets = res.presets ?? state.presets;
        state.activePresetId = res.activePresetId ?? null;
        state.presetRollback = res.rollback ?? state.presetRollback;
        setFlash(
          'success',
          gt('已切换场景预设：{name}（变更 {n} 项，已生成可撤回快照）', 'Applied preset: {name} ({n} change(s), rollback snapshot saved)', {
            name: res.result?.presetName ?? presetId,
            n: res.result?.totalChanges ?? 0,
          }),
        );
        await loadAll({ silent: true });
        ctx.onMutated?.('preset_apply');
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });

    on('[data-pgov-action="rollback-preset"]', 'click', async () => {
      if (state.busy) return;
      state.busy = true;
      render();
      try {
        const res = await invokeFn('governance_preset_rollback', {});
        state.presets = res.presets ?? state.presets;
        state.activePresetId = res.activePresetId ?? null;
        state.presetRollback = res.rollback ?? state.presetRollback;
        setFlash('success', gt('已一键回滚最近一次场景预设切换', 'Rolled back the last scene preset switch'));
        await loadAll({ silent: true });
        ctx.onMutated?.('preset_rollback');
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });

    on('[data-pgov-action="save-preset"]', 'click', async () => {
      if (!state.editorModal || state.busy) return;
      const name = String(container.querySelector('#pgov-ed-name')?.value ?? '').trim();
      const description = String(container.querySelector('#pgov-ed-desc')?.value ?? '').trim();
      const rawMcp = String(container.querySelector('#pgov-ed-mcp')?.value ?? '');
      const disabledMcpServers = rawMcp
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const enabledPlugins = [];
      for (const cb of container.querySelectorAll('[data-pgov-ed-plugin]')) {
        if (cb.checked && cb.dataset.pgovEdPlugin) {
          enabledPlugins.push(cb.dataset.pgovEdPlugin);
        }
      }
      if (!name) {
        setFlash('error', gt('请输入场景预设名称', 'Please enter a preset name'));
        render();
        return;
      }
      state.busy = true;
      render();
      try {
        const res = await invokeFn('governance_preset_save', {
          ...(state.editorModal.id ? { id: state.editorModal.id } : {}),
          name,
          description,
          enabledPlugins,
          disabledMcpServers,
        });
        state.editorModal = null;
        state.presets = res.presets ?? state.presets;
        state.activePresetId = res.activePresetId ?? null;
        state.presetRollback = res.rollback ?? state.presetRollback;
        setFlash('success', gt('场景预设已保存', 'Scene preset saved'));
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });

    on('[data-pgov-action="close-modals"]', 'click', () => {
      state.previewModal = null;
      state.editorModal = null;
      render();
    });

    on('[data-pgov-modal-backdrop]', 'click', (e) => {
      if (e.target === e.currentTarget) {
        state.previewModal = null;
        state.editorModal = null;
        render();
      }
    });

    const wsSelect = container.querySelector('#pgov-ws-select');
    if (wsSelect) {
      wsSelect.addEventListener('change', () => {
        state.selectedWorkspaceId = wsSelect.value;
        state.confirmImportOpen = false;
        state.expandedRuleIds.clear();
        void loadRulesSync(state.selectedWorkspaceId);
      });
    }

    on('[data-pgov-action="scan-rules"]', 'click', () => {
      state.confirmImportOpen = false;
      void loadRulesSync(state.selectedWorkspaceId);
    });

    on('[data-pgov-rule-check]', 'change', (e) => {
      const id = e.currentTarget.dataset.pgovRuleCheck;
      if (!id) return;
      if (e.currentTarget.checked) state.selectedRuleIds.add(id);
      else state.selectedRuleIds.delete(id);
      state.confirmImportOpen = false;
      render();
    });

    on('[data-pgov-rule-toggle]', 'click', (e) => {
      const id = e.currentTarget.dataset.pgovRuleToggle;
      if (!id) return;
      if (state.expandedRuleIds.has(id)) state.expandedRuleIds.delete(id);
      else state.expandedRuleIds.add(id);
      render();
    });

    on('[data-pgov-action="open-confirm-import"]', 'click', () => {
      state.confirmImportOpen = true;
      render();
    });

    on('[data-pgov-action="cancel-import-rules"]', 'click', () => {
      state.confirmImportOpen = false;
      render();
    });

    on('[data-pgov-action="confirm-import-rules"]', 'click', async () => {
      if (!state.selectedWorkspaceId || state.busy) return;
      const sourceIds = [...state.selectedRuleIds];
      if (sourceIds.length === 0) return;
      state.busy = true;
      render();
      try {
        const res = await invokeFn('governance_rules_sync_import', {
          workspaceId: state.selectedWorkspaceId,
          sourceIds,
          confirmed: true,
        });
        state.confirmImportOpen = false;
        state.rulesSyncReport = res.report ?? state.rulesSyncReport;
        state.selectedRuleIds.clear();
        setFlash(
          'success',
          gt('已原子导入 {n} 条规则到 .agents/rules/（已创建可撤回快照）', 'Atomically imported {n} rule(s) to .agents/rules/ (rollback snapshot saved)', {
            n: res.result?.totalWritten ?? 0,
          }),
        );
        ctx.onMutated?.('rules_import');
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });

    on('[data-pgov-action="rollback-rules"]', 'click', async () => {
      if (!state.selectedWorkspaceId || state.busy) return;
      state.busy = true;
      render();
      try {
        const res = await invokeFn('governance_rules_sync_rollback', {
          workspaceId: state.selectedWorkspaceId,
        });
        state.rulesSyncReport = res.report ?? state.rulesSyncReport;
        state.confirmImportOpen = false;
        setFlash('success', gt('已撤回最近一次跨 IDE 规则导入', 'Rolled back the last cross-IDE rule import'));
        ctx.onMutated?.('rules_rollback');
      } catch (err) {
        setFlash('error', err?.message || String(err));
      } finally {
        state.busy = false;
        render();
      }
    });
  }

  void loadAll();

  return {
    refresh: () => loadAll(),
    setWorkspace(workspaceId) {
      if (typeof workspaceId === 'string' && workspaceId !== state.selectedWorkspaceId) {
        state.selectedWorkspaceId = workspaceId;
        state.confirmImportOpen = false;
        void loadRulesSync(workspaceId);
      }
    },
    destroy() {
      state.destroyed = true;
      container.innerHTML = '';
    },
  };
}
