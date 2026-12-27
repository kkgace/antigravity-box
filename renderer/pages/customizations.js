// AntigravityBox — P1-1 Rules / Skills / Agents / Hooks / MCP 统一静态体检与可视化配置中心页面。
import { invoke, fmtTokens, fmtBytes, escapeHtml } from '../common.js';
import { t } from '../i18n.js';
import { mountSubtabs } from '../subtabs.js';
import { mountPluginGovernanceSubtab } from './plugins-governance.js';
import { mountSafetySubtab } from './safety.js';

const viewState = {
  report: null,
  selectedScope: 'all', // 'all' | 'global' | workspaceId
  activeTab: 'mcp',     // 'mcp' | 'rules' | 'skills' | 'agents' | 'hooks'
  issueFilter: 'all',   // 'all' | 'error' | 'warning'
  draftDisabledTools: new Map(), // key: `${configId}::${serverName}` -> string[]
  flashMessage: null,   // { kind: 'success' | 'error', text: string } | null
};

function matchesScope(itemScope, itemWorkspaceId, selectedScope) {
  if (selectedScope === 'all') return true;
  if (selectedScope === 'global') return itemScope === 'global';
  return itemScope === 'workspace' && itemWorkspaceId === selectedScope;
}

function serverDraftKey(configId, serverName) {
  return `${configId}::${serverName}`;
}

function getDraftTools(configId, server) {
  const key = serverDraftKey(configId, server.name);
  if (viewState.draftDisabledTools.has(key)) {
    return viewState.draftDisabledTools.get(key);
  }
  return Array.isArray(server.disabledTools) ? [...server.disabledTools] : [];
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function scopeBadge(scope, workspaceName) {
  if (scope === 'global') {
    return `<span class="badge teal">${t('全局')}</span>`;
  }
  return `<span class="badge free">${escapeHtml(workspaceName || t('工作区'))}</span>`;
}

function categoryBadge(cat) {
  if (cat === 'rule') return `<span class="badge">${t('规则')}</span>`;
  if (cat === 'skill') return `<span class="badge pro">${t('技能')}</span>`;
  if (cat === 'agent') return `<span class="badge ultra">${t('代理')}</span>`;
  if (cat === 'hook') return `<span class="badge warn">${t('钩子')}</span>`;
  if (cat === 'mcp') return `<span class="badge teal">MCP</span>`;
  return `<span class="badge free">${escapeHtml(cat)}</span>`;
}

function severityBadge(sev) {
  if (sev === 'error') return `<span class="badge culprit-bust">${t('错误')}</span>`;
  return `<span class="badge warn">${t('警告')}</span>`;
}

function ruleTriggerCell(rule) {
  if (rule.sourceKind === 'root_doc') {
    return `<span class="badge free">${t('根文档')}</span>`;
  }
  if (!rule.hasFrontmatter) {
    return `<span class="badge warn">${t('缺失 frontmatter')}</span>`;
  }
  if (!rule.frontmatterValid) {
    return `<span class="badge culprit-bust">${t('YAML 损坏')}</span>`;
  }
  if (!rule.trigger) {
    return `<span class="badge warn">${t('未声明')}</span>`;
  }
  if (!rule.triggerValid) {
    return `<span class="badge culprit-bust mono">${escapeHtml(rule.trigger)}</span>`;
  }
  return `<span class="badge pro mono">${escapeHtml(rule.trigger)}</span>`;
}

function ruleStatusCell(rule) {
  if (rule.isNested) {
    return `<span class="badge culprit-bust">${t('嵌套目录未生效')}</span>`;
  }
  if (!rule.effective) {
    return `<span class="badge culprit-bust">${t('静默丢弃风险')}</span>`;
  }
  return `<span class="badge pro">${t('已生效')}</span>`;
}

function renderBudgetCard(report) {
  const tb = report?.tokenBudget;
  if (!tb) return '';
  let budget = tb.selected ?? tb.global;
  if (viewState.selectedScope === 'global') {
    budget = tb.global;
  } else if (viewState.selectedScope !== 'all') {
    budget = (tb.byWorkspace ?? []).find(b => b.scopeId === viewState.selectedScope) ?? tb.global;
  }
  const pct = Math.max(0, Number(budget?.utilizationPct ?? 0));
  const barWidth = Math.min(100, Math.round(pct));
  const barCls = budget?.status === 'exceeded' ? 'bad' : budget?.status === 'warning' ? 'warn' : 'good';
  const statusBadge = budget?.status === 'exceeded'
    ? `<span class="badge culprit-bust">${t('已超 20K 上限')}</span>`
    : budget?.status === 'warning'
      ? `<span class="badge warn">${t('接近预算上限')}</span>`
      : `<span class="badge pro">${t('预算健康')}</span>`;

  return `
    <div class="card">
      <div class="card-head-row" style="margin-bottom:6px;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <h2>${t('规则 Token 预算审计')}</h2>
          <span class="badge free">${escapeHtml(budget?.label ?? '')}</span>
          ${statusBadge}
        </div>
        <span class="mono" style="font-size:13px;font-weight:600;">
          ${fmtTokens(budget?.totalTokens ?? 0)} / ${fmtTokens(tb.limit ?? 20000)} Tokens (${pct}%)
        </span>
      </div>
      <div class="bar" style="height:10px;margin:8px 0;">
        <div class="${barCls}" style="width:${barWidth}%"></div>
      </div>
      <div class="cust-budget-meta">
        <span>${t('全局生效规则')}: <strong>${fmtTokens(budget?.globalTokens ?? 0)}</strong> Tokens (${fmtTokens(budget?.globalChars ?? 0)} ${t('字符')})</span>
        <span>${t('项目生效规则')}: <strong>${fmtTokens(budget?.workspaceTokens ?? 0)}</strong> Tokens (${fmtTokens(budget?.workspaceChars ?? 0)} ${t('字符')})</span>
        <span>${t('预算上限')}: <strong>20,000</strong> Tokens</span>
      </div>
      ${budget?.status === 'exceeded'
        ? `<div class="error-box" style="margin:10px 0 0;">${t('生效规则已超过 20,000 Token 上限，可能导致部分规则在对话中被官方截断，建议精简正文或切换为 glob / model_decision 触发。')}</div>`
        : budget?.status === 'warning'
          ? `<div class="diag-advice-banner">${t('生效规则已占用超过 80% 预算，建议检查重复规则或拆分按需规则。')}</div>`
          : ''}
    </div>`;
}

function renderWorkspaceStrip(report) {
  const workspaces = Array.isArray(report?.workspaces) ? report.workspaces : [];
  return `
    <div class="cust-scope-strip">
      <button class="diag-chip ${viewState.selectedScope === 'all' ? 'active' : ''}" data-scope="all">
        <span>${t('全部范围')}</span>
      </button>
      <button class="diag-chip ${viewState.selectedScope === 'global' ? 'active' : ''}" data-scope="global">
        <span>${t('仅全局 (~/.gemini)')}</span>
      </button>
      ${workspaces.map(ws => {
        const active = viewState.selectedScope === ws.id;
        const srcTag = ws.source === 'ledger' ? t('账本') : t('手动');
        return `
          <span class="cust-ws-chip ${active ? 'active' : ''}">
            <button class="cust-ws-select" data-scope="${escapeHtml(ws.id)}" title="${escapeHtml(ws.label)}">
              <span>${escapeHtml(ws.label)}</span>
              <span class="chip-count">${escapeHtml(srcTag)}</span>
              ${ws.exists ? '' : `<span class="badge warn" style="margin-left:2px;">${t('缺失')}</span>`}
            </button>
            ${ws.source === 'custom'
              ? `<button class="cust-ws-remove" data-remove-ws="${escapeHtml(ws.id)}" title="${t('移除自定义工作区')}" aria-label="${t('移除自定义工作区')}">×</button>`
              : ''}
          </span>`;
      }).join('')}
    </div>`;
}

function renderIssuesCard(report, itemLookup) {
  const allIssues = (Array.isArray(report?.issues) ? report.issues : []).filter(iss =>
    matchesScope(iss.scope, iss.workspaceId, viewState.selectedScope),
  );
  const errCount = allIssues.filter(i => i.severity === 'error').length;
  const warnCount = allIssues.filter(i => i.severity === 'warning').length;
  const filtered = allIssues.filter(i =>
    viewState.issueFilter === 'all' ? true : i.severity === viewState.issueFilter,
  );

  return `
    <div class="card">
      <div class="card-head-row">
        <h2>${t('静态体检问题')}</h2>
        <div class="diag-filter-chips">
          <button class="diag-chip ${viewState.issueFilter === 'all' ? 'active' : ''}" data-issue-filter="all">
            <span>${t('全部')}</span><span class="chip-count">${allIssues.length}</span>
          </button>
          <button class="diag-chip ${viewState.issueFilter === 'error' ? 'active' : ''}" data-issue-filter="error">
            <span>${t('错误')}</span><span class="chip-count">${errCount}</span>
          </button>
          <button class="diag-chip ${viewState.issueFilter === 'warning' ? 'active' : ''}" data-issue-filter="warning">
            <span>${t('警告')}</span><span class="chip-count">${warnCount}</span>
          </button>
        </div>
      </div>
      ${filtered.length === 0
        ? `<div class="empty" style="padding:20px 0;color:var(--good);">${t('当前范围内静态体检全部通过，未发现配置错误或告警')}</div>`
        : `<div class="cust-issue-list">${filtered.map(iss => {
            const targetItem = iss.itemId ? itemLookup.get(iss.itemId) : null;
            const canEdit = Boolean(targetItem?.canOpenInEditor);
            const canRev = Boolean(targetItem?.canReveal);
            return `
              <div class="cust-issue-row sev-${escapeHtml(iss.severity)}">
                <div class="cust-issue-main">
                  <div class="cust-issue-head">
                    ${severityBadge(iss.severity)}
                    ${categoryBadge(iss.category)}
                    ${scopeBadge(iss.scope, iss.workspaceName)}
                    <strong class="cust-issue-title">${escapeHtml(iss.title)}</strong>
                    ${iss.line ? `<span class="badge free mono">L${Number(iss.line)}${iss.column ? `:${Number(iss.column)}` : ''}</span>` : ''}
                  </div>
                  <div class="cust-issue-msg">${escapeHtml(iss.message)}</div>
                  ${iss.suggestion ? `<div class="cust-issue-sug">${t('建议：')}${escapeHtml(iss.suggestion)}</div>` : ''}
                  ${iss.displayPath ? `<div class="cust-issue-path mono">${escapeHtml(iss.displayPath)}${iss.relatedDisplayPath ? ` ↔ ${escapeHtml(iss.relatedDisplayPath)}` : ''}</div>` : ''}
                </div>
                <div class="cust-issue-actions">
                  ${canEdit ? `<button class="btn small" data-open-item="${escapeHtml(iss.itemId)}" data-open-mode="editor">${t('打开文件')}</button>` : ''}
                  ${canRev ? `<button class="btn small" data-open-item="${escapeHtml(iss.itemId)}" data-open-mode="reveal">${t('定位')}</button>` : ''}
                </div>
              </div>`;
          }).join('')}</div>`}
    </div>`;
}

function renderMcpTab(configs) {
  if (!configs.length) {
    return `<div class="empty">${t('当前范围内未发现 mcp_config.json 或 .agents/mcp.json 配置文件')}</div>`;
  }
  return configs.map(cfg => {
    const serverCards = cfg.servers.map(srv => {
      const draftTools = getDraftTools(cfg.id, srv);
      const dirty = !arraysEqual(draftTools, srv.disabledTools ?? []);
      const cmdBadge = srv.transport === 'stdio'
        ? (srv.commandStatus === 'ok'
            ? `<span class="badge pro">${t('命令可用')}</span>`
            : srv.commandStatus === 'missing'
              ? `<span class="badge culprit-bust">${t('缺少命令')}</span>`
              : `<span class="badge culprit-bust">${t('PATH 未找到')}</span>`)
        : srv.transport === 'remote'
          ? (srv.urlValid
              ? `<span class="badge teal">${t('远端服务')}</span>`
              : `<span class="badge culprit-bust">${t('URL 无效')}</span>`)
          : `<span class="badge free">${t('未知传输')}</span>`;

      const draftKey = serverDraftKey(cfg.id, srv.name);
      return `
        <div class="cust-mcp-server ${srv.disabled ? 'is-disabled' : ''}">
          <div class="cust-mcp-server-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
              <strong class="mono" style="font-size:14px;">${escapeHtml(srv.name)}</strong>
              <span class="badge free mono">${escapeHtml(srv.transport)}</span>
              ${cmdBadge}
              ${srv.disabled ? `<span class="badge warn">${t('已禁用')}</span>` : `<span class="badge pro">${t('已启用')}</span>`}
              ${srv.hasUnknownFields ? `<span class="badge free" title="${t('稀疏写回将完整保留其他未知配置字段')}">${t('含扩展字段')}</span>` : ''}
            </div>
            <label class="switch" title="${t('切换 MCP 服务启用/禁用')}">
              <input type="checkbox"
                data-mcp-toggle="1"
                data-config-id="${escapeHtml(cfg.id)}"
                data-server-name="${escapeHtml(srv.name)}"
                ${srv.disabled ? '' : 'checked'} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="cust-mcp-meta">
            ${srv.command ? `<span>${t('命令')}: <code class="mono">${escapeHtml(srv.command)}</code>${srv.argsCount > 0 ? ` (${srv.argsCount} ${t('个参数')})` : ''}</span>` : ''}
            ${srv.urlHost ? `<span>${t('远端主机')}: <code class="mono">${escapeHtml(srv.urlHost)}</code></span>` : ''}
            ${srv.envKeys.length ? `<span>Env: <code class="mono">${srv.envKeys.map(escapeHtml).join(', ')}</code></span>` : ''}
            ${srv.headerKeys.length ? `<span>Headers: <code class="mono">${srv.headerKeys.map(escapeHtml).join(', ')}</code></span>` : ''}
          </div>
          <div class="cust-tools-editor">
            <div class="cust-tools-label">
              <span>${t('屏蔽工具 (disabledTools)')}</span>
              <span class="sub-hint">${t('添加不需要的工具名称以瘦身上下文 Token，仅稀疏修改此字段')}</span>
            </div>
            <div class="cust-tool-chips">
              ${draftTools.length
                ? draftTools.map(tool => `
                    <span class="cust-tool-chip mono">
                      <span>${escapeHtml(tool)}</span>
                      <button type="button"
                        data-tool-remove="1"
                        data-draft-key="${escapeHtml(draftKey)}"
                        data-tool-name="${escapeHtml(tool)}"
                        aria-label="${t('移除工具')}">×</button>
                    </span>`).join('')
                : `<span class="sub-hint">${t('未屏蔽任何工具')}</span>`}
            </div>
            <div class="cust-tool-input-row">
              <input type="text"
                data-tool-input="${escapeHtml(draftKey)}"
                placeholder="${t('输入工具名（支持逗号分隔多个），如 read_file, write_file')}" />
              <button type="button" class="btn small" data-tool-add="${escapeHtml(draftKey)}">${t('添加')}</button>
              <button type="button" class="btn small ${dirty ? 'primary' : ''}"
                data-tool-save="1"
                data-config-id="${escapeHtml(cfg.id)}"
                data-server-name="${escapeHtml(srv.name)}"
                ${dirty ? '' : 'disabled'}>${t('保存屏蔽列表')}</button>
            </div>
          </div>
        </div>`;
    }).join('');

    return `
      <div class="cust-mcp-file-block">
        <div class="cust-mcp-file-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${scopeBadge(cfg.scope, cfg.workspaceName)}
            <span class="mono" style="font-weight:600;font-size:13px;">${escapeHtml(cfg.displayPath)}</span>
            <span class="badge free">${cfg.enabledServerCount} / ${cfg.totalServerCount} ${t('已启用')}</span>
          </div>
          <div style="display:flex;gap:6px;">
            ${cfg.canOpenInEditor ? `<button class="btn small" data-open-item="${escapeHtml(cfg.id)}" data-open-mode="editor">${t('打开文件')}</button>` : ''}
            ${cfg.canReveal ? `<button class="btn small" data-open-item="${escapeHtml(cfg.id)}" data-open-mode="reveal">${t('定位')}</button>` : ''}
          </div>
        </div>
        ${cfg.validJson
          ? (serverCards || `<div class="empty" style="padding:18px 0;">${t('该配置文件内暂无 MCP 服务条目')}</div>`)
          : `<div class="error-box" style="margin:10px 0 0;">${t('JSON 语法错误：')}${escapeHtml(cfg.parseError || '')}${cfg.parseErrorLine ? ` (L${cfg.parseErrorLine}${cfg.parseErrorColumn ? `:${cfg.parseErrorColumn}` : ''})` : ''}</div>`}
      </div>`;
  }).join('');
}

function renderRulesTab(rules) {
  if (!rules.length) {
    return `<div class="empty">${t('当前范围内未发现规则文件')}</div>`;
  }
  return `
    <table>
      <thead>
        <tr>
          <th>${t('规则文件')}</th>
          <th>${t('范围')}</th>
          <th>Trigger</th>
          <th>${t('状态')}</th>
          <th>${t('字符 / 估算 Token')}</th>
          <th>${t('操作')}</th>
        </tr>
      </thead>
      <tbody>
        ${rules.map(r => `
          <tr>
            <td>
              <div class="mono" style="font-size:12px;font-weight:500;">${escapeHtml(r.displayPath)}</div>
              ${r.description ? `<div class="sub-hint">${escapeHtml(r.description)}</div>` : ''}
            </td>
            <td>${scopeBadge(r.scope, r.workspaceName)}</td>
            <td>${ruleTriggerCell(r)}</td>
            <td>${ruleStatusCell(r)}</td>
            <td class="mono" style="font-size:12px;">${fmtTokens(r.chars)} / ~${fmtTokens(r.estimatedTokens)}</td>
            <td>
              <div class="conv-actions">
                ${r.canOpenInEditor ? `<button class="btn small" data-open-item="${escapeHtml(r.id)}" data-open-mode="editor">${t('打开')}</button>` : ''}
                ${r.canReveal ? `<button class="btn small" data-open-item="${escapeHtml(r.id)}" data-open-mode="reveal">${t('定位')}</button>` : ''}
              </div>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

function renderAssetsTab(items, category) {
  if (!items.length) {
    const emptyMsg = category === 'skill'
      ? t('当前范围内未发现 Skills 配置')
      : category === 'agent'
        ? t('当前范围内未发现 Agents 配置')
        : t('当前范围内未发现 Hooks 配置');
    return `<div class="empty">${emptyMsg}</div>`;
  }
  return `
    ${category === 'hook' ? `<div class="info-box" style="margin-bottom:10px;"><span>${t('Workspace Trust 安全边界：AntigravityBox 仅对 Hooks 做纯静态清单展示，绝不执行或通过关联程序运行任何脚本文件。')}</span></div>` : ''}
    <table>
      <thead>
        <tr>
          <th>${t('文件')}</th>
          <th>${t('范围')}</th>
          <th>${t('大小')}</th>
          <th>${t('安全属性')}</th>
          <th>${t('操作')}</th>
        </tr>
      </thead>
      <tbody>
        ${items.map(item => `
          <tr>
            <td class="mono" style="font-size:12px;">${escapeHtml(item.displayPath)}</td>
            <td>${scopeBadge(item.scope, item.workspaceName)}</td>
            <td class="mono" style="font-size:12px;">${fmtBytes(item.sizeBytes)}</td>
            <td>${item.isScript
              ? `<span class="badge warn">${t('脚本只读（禁止直接执行）')}</span>`
              : `<span class="badge pro">${t('文本配置')}</span>`}</td>
            <td>
              <div class="conv-actions">
                ${item.canOpenInEditor ? `<button class="btn small" data-open-item="${escapeHtml(item.id)}" data-open-mode="editor">${t('打开')}</button>` : ''}
                ${item.canReveal ? `<button class="btn small" data-open-item="${escapeHtml(item.id)}" data-open-mode="reveal">${t('定位')}</button>` : ''}
              </div>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

export async function renderCustomizationsPage({ el, langIsEn, runWithSpinner }) {
  const root = el('page-customizations');
  if (!root) return;

  root.innerHTML = `
    <div class="page-head-row" style="margin-bottom:10px;">
      <div>
        <h1>${t('规则与 MCP')}</h1>
        <p class="page-sub">${t('统一静态体检 Rules / Skills / Agents / Hooks 与 MCP 配置、社区插件治理与安全护栏')}</p>
      </div>
    </div>
    <div id="cust-subtabs-host"></div>`;

  const subtabsHost = el('cust-subtabs-host');
  let auditPanel = null;

  async function refreshReport(selectedWorkspaceId = viewState.selectedScope) {
    const res = await invoke('customizations_scan', {
      selectedWorkspaceId: selectedWorkspaceId === 'all' || selectedWorkspaceId === 'global'
        ? null
        : selectedWorkspaceId,
    });
    viewState.report = res.report;
    // Sync draft tools for servers that haven't been locally modified
    const validKeys = new Set();
    for (const cfg of viewState.report?.mcpConfigs ?? []) {
      for (const srv of cfg.servers ?? []) {
        validKeys.add(serverDraftKey(cfg.id, srv.name));
      }
    }
    for (const key of [...viewState.draftDisabledTools.keys()]) {
      if (!validKeys.has(key)) viewState.draftDisabledTools.delete(key);
    }
    if (
      viewState.selectedScope !== 'all' &&
      viewState.selectedScope !== 'global' &&
      !(viewState.report?.workspaces ?? []).some(w => w.id === viewState.selectedScope)
    ) {
      viewState.selectedScope = 'all';
    }
  }

  function setFlash(kind, text) {
    viewState.flashMessage = { kind, text };
  }

  function render() {
    if (!auditPanel) return;
    const report = viewState.report;
    if (!report) {
      auditPanel.innerHTML = `<div class="loading">${t('正在扫描规则与 MCP 配置…')}</div>`;
      return;
    }

    const itemLookup = new Map();
    for (const item of [
      ...(report.rules ?? []),
      ...(report.skills ?? []),
      ...(report.agents ?? []),
      ...(report.hooks ?? []),
      ...(report.mcpConfigs ?? []),
    ]) {
      itemLookup.set(item.id, item);
    }

    const filteredRules = (report.rules ?? []).filter(r => matchesScope(r.scope, r.workspaceId, viewState.selectedScope));
    const filteredSkills = (report.skills ?? []).filter(x => matchesScope(x.scope, x.workspaceId, viewState.selectedScope));
    const filteredAgents = (report.agents ?? []).filter(x => matchesScope(x.scope, x.workspaceId, viewState.selectedScope));
    const filteredHooks = (report.hooks ?? []).filter(x => matchesScope(x.scope, x.workspaceId, viewState.selectedScope));
    const filteredMcps = (report.mcpConfigs ?? []).filter(x => matchesScope(x.scope, x.workspaceId, viewState.selectedScope));

    const scopedIssues = (report.issues ?? []).filter(i => matchesScope(i.scope, i.workspaceId, viewState.selectedScope));
    const scopedErrors = scopedIssues.filter(i => i.severity === 'error').length;
    const scopedWarnings = scopedIssues.filter(i => i.severity === 'warning').length;
    const scopedMcpServers = filteredMcps.reduce((s, c) => s + c.totalServerCount, 0);
    const scopedMcpEnabled = filteredMcps.reduce((s, c) => s + c.enabledServerCount, 0);
    const totalAssets = filteredRules.length + filteredSkills.length + filteredAgents.length + filteredHooks.length;

    const rollbackAvail = Boolean(report.rollback?.available);
    const rollbackLatest = report.rollback?.latest;

    let tabBody = '';
    if (viewState.activeTab === 'mcp') tabBody = renderMcpTab(filteredMcps);
    else if (viewState.activeTab === 'rules') tabBody = renderRulesTab(filteredRules);
    else if (viewState.activeTab === 'skills') tabBody = renderAssetsTab(filteredSkills, 'skill');
    else if (viewState.activeTab === 'agents') tabBody = renderAssetsTab(filteredAgents, 'agent');
    else tabBody = renderAssetsTab(filteredHooks, 'hook');

    auditPanel.innerHTML = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:flex-end;margin-bottom:10px;">
        <button class="btn primary" id="cust-refresh">${t('刷新体检')}</button>
        <button class="btn" id="cust-add-ws">${t('添加工作区…')}</button>
        ${rollbackAvail ? `<button class="btn" id="cust-rollback" title="${escapeHtml(rollbackLatest ? `${rollbackLatest.displayPath} (${rollbackLatest.serverName})` : '')}">${t('撤回上次 MCP 修改')}</button>` : ''}
      </div>

      ${viewState.flashMessage
        ? `<div class="${viewState.flashMessage.kind === 'error' ? 'error-box' : 'success-box'}">${escapeHtml(viewState.flashMessage.text)}</div>`
        : ''}

      ${renderWorkspaceStrip(report)}

      <div class="grid cols-4" style="margin-bottom:16px;">
        <div class="card metric ${scopedErrors > 0 ? 'cust-kpi-danger' : ''}" style="margin-bottom:0;">
          <div class="label">${t('体检错误')}</div>
          <div class="value">${fmtTokens(scopedErrors)}</div>
          <div class="hint">${scopedErrors > 0 ? t('可能导致官方静默丢弃或启动失败') : t('无阻断性错误')}</div>
        </div>
        <div class="card metric ${scopedWarnings > 0 ? 'cust-kpi-warn' : ''}" style="margin-bottom:0;">
          <div class="label">${t('体检警告')}</div>
          <div class="value">${fmtTokens(scopedWarnings)}</div>
          <div class="hint">${t('含重复规则、缺省字段与预算预警')}</div>
        </div>
        <div class="card metric" style="margin-bottom:0;">
          <div class="label">${t('规则与扩展资产')}</div>
          <div class="value">${fmtTokens(totalAssets)}</div>
          <div class="hint">${filteredRules.length} Rules · ${filteredSkills.length} Skills · ${filteredAgents.length} Agents · ${filteredHooks.length} Hooks</div>
        </div>
        <div class="card metric" style="margin-bottom:0;">
          <div class="label">${t('已启用 MCP 服务')}</div>
          <div class="value">${scopedMcpEnabled} / ${scopedMcpServers}</div>
          <div class="hint">${filteredMcps.length} ${t('份 MCP 配置文件')}</div>
        </div>
      </div>

      ${renderBudgetCard(report)}
      ${renderIssuesCard(report, itemLookup)}

      <div class="card">
        <div class="tabs" style="margin-bottom:12px;">
          <button data-cust-tab="mcp" class="${viewState.activeTab === 'mcp' ? 'active' : ''}">${t('MCP 服务')} (${scopedMcpServers})</button>
          <button data-cust-tab="rules" class="${viewState.activeTab === 'rules' ? 'active' : ''}">${t('规则 (Rules)')} (${filteredRules.length})</button>
          <button data-cust-tab="skills" class="${viewState.activeTab === 'skills' ? 'active' : ''}">Skills (${filteredSkills.length})</button>
          <button data-cust-tab="agents" class="${viewState.activeTab === 'agents' ? 'active' : ''}">Agents (${filteredAgents.length})</button>
          <button data-cust-tab="hooks" class="${viewState.activeTab === 'hooks' ? 'active' : ''}">Hooks (${filteredHooks.length})</button>
        </div>
        <div id="cust-tab-body">${tabBody}</div>
      </div>`;

    bindEvents();
  }

  function bindEvents() {
    const refreshBtn = el('cust-refresh');
    if (refreshBtn) {
      refreshBtn.onclick = () => runWithSpinner('cust-refresh', async () => {
        viewState.flashMessage = null;
        await refreshReport();
        render();
      });
    }

    const addWsBtn = el('cust-add-ws');
    if (addWsBtn) {
      addWsBtn.onclick = () => runWithSpinner('cust-add-ws', async () => {
        viewState.flashMessage = null;
        const res = await invoke('customizations_workspace_add');
        if (res.canceled) return;
        viewState.report = res.report;
        if (res.workspace?.id) {
          viewState.selectedScope = res.workspace.id;
        }
        setFlash('success', res.added ? t('已添加自定义工作区并完成静态体检') : t('该工作区已在扫描列表中'));
        render();
      });
    }

    const rollbackBtn = el('cust-rollback');
    if (rollbackBtn) {
      rollbackBtn.onclick = () => runWithSpinner('cust-rollback', async () => {
        viewState.flashMessage = null;
        const res = await invoke('customizations_mcp_rollback');
        viewState.draftDisabledTools.clear();
        viewState.report = res.report;
        setFlash('success', `${t('已撤回最近一次 MCP 配置修改：')}${res.displayPath} (${res.serverName})`);
        render();
      });
    }

    for (const btn of root.querySelectorAll('[data-scope]')) {
      btn.onclick = () => {
        viewState.selectedScope = btn.dataset.scope || 'all';
        viewState.flashMessage = null;
        render();
      };
    }

    for (const btn of root.querySelectorAll('[data-remove-ws]')) {
      btn.onclick = (e) => {
        e.stopPropagation();
        const wsId = btn.dataset.removeWs;
        if (!wsId) return;
        void runWithSpinner(btn, async () => {
          const res = await invoke('customizations_workspace_remove', { workspaceId: wsId });
          viewState.report = res.report;
          if (viewState.selectedScope === wsId) viewState.selectedScope = 'all';
          setFlash('success', t('已移除自定义工作区'));
          render();
        });
      };
    }

    for (const btn of root.querySelectorAll('[data-issue-filter]')) {
      btn.onclick = () => {
        viewState.issueFilter = btn.dataset.issueFilter || 'all';
        render();
      };
    }

    for (const btn of root.querySelectorAll('[data-cust-tab]')) {
      btn.onclick = () => {
        viewState.activeTab = btn.dataset.custTab || 'mcp';
        render();
      };
    }

    for (const btn of root.querySelectorAll('[data-open-item]')) {
      btn.onclick = () => runWithSpinner(btn, async () => {
        const itemId = btn.dataset.openItem;
        const mode = btn.dataset.openMode === 'reveal' ? 'reveal' : 'editor';
        await invoke('customizations_open_item', { itemId, mode });
      });
    }

    for (const sw of root.querySelectorAll('[data-mcp-toggle]')) {
      sw.onchange = async () => {
        const configId = sw.dataset.configId;
        const serverName = sw.dataset.serverName;
        const nextDisabled = !sw.checked;
        sw.disabled = true;
        try {
          const res = await invoke('customizations_mcp_update', {
            configId,
            serverName,
            disabled: nextDisabled,
          });
          viewState.report = res.report;
          setFlash('success', `${t('已更新 MCP 服务状态（已生成可撤回快照）：')}${serverName}`);
          render();
        } catch (error) {
          sw.checked = !sw.checked;
          sw.disabled = false;
          setFlash('error', `${t('保存失败：')}${error.message}`);
          render();
        }
      };
    }

    for (const btn of root.querySelectorAll('[data-tool-remove]')) {
      btn.onclick = () => {
        const key = btn.dataset.draftKey;
        const toolName = btn.dataset.toolName;
        if (!key || !toolName) return;
        const [configId, ...rest] = key.split('::');
        const serverName = rest.join('::');
        const cfg = (viewState.report?.mcpConfigs ?? []).find(c => c.id === configId);
        const srv = (cfg?.servers ?? []).find(s => s.name === serverName);
        if (!srv) return;
        const cur = getDraftTools(configId, srv).filter(item => item !== toolName);
        viewState.draftDisabledTools.set(key, cur);
        render();
      };
    }

    const addDraftToolFromInput = (key) => {
      const input = root.querySelector(`[data-tool-input="${CSS.escape(key)}"]`);
      if (!input) return;
      const raw = String(input.value ?? '').trim();
      if (!raw) return;
      const [configId, ...rest] = key.split('::');
      const serverName = rest.join('::');
      const cfg = (viewState.report?.mcpConfigs ?? []).find(c => c.id === configId);
      const srv = (cfg?.servers ?? []).find(s => s.name === serverName);
      if (!srv) return;
      const additions = raw.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
      const merged = [...new Set([...getDraftTools(configId, srv), ...additions])];
      viewState.draftDisabledTools.set(key, merged);
      render();
    };

    for (const btn of root.querySelectorAll('[data-tool-add]')) {
      btn.onclick = () => {
        const key = btn.dataset.toolAdd;
        if (key) addDraftToolFromInput(key);
      };
    }

    for (const input of root.querySelectorAll('[data-tool-input]')) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const key = input.dataset.toolInput;
          if (key) addDraftToolFromInput(key);
        }
      });
    }

    for (const btn of root.querySelectorAll('[data-tool-save]')) {
      btn.onclick = () => runWithSpinner(btn, async () => {
        const configId = btn.dataset.configId;
        const serverName = btn.dataset.serverName;
        const key = serverDraftKey(configId, serverName);
        const cfg = (viewState.report?.mcpConfigs ?? []).find(c => c.id === configId);
        const srv = (cfg?.servers ?? []).find(s => s.name === serverName);
        if (!srv) return;
        const disabledTools = getDraftTools(configId, srv);
        const res = await invoke('customizations_mcp_update', {
          configId,
          serverName,
          disabledTools,
        });
        viewState.draftDisabledTools.delete(key);
        viewState.report = res.report;
        setFlash('success', `${t('已保存屏蔽工具列表（已生成可撤回快照）：')}${serverName}`);
        render();
      });
    }
  }

  let subtabsCtrl = null;
  subtabsCtrl = mountSubtabs({
    container: subtabsHost,
    storageKey: 'agbox.subtab.customizations',
    defaultTab: 'audit',
    ariaLabel: t('规则与 MCP'),
    tabs: [
      {
        id: 'audit',
        label: t('静态体检'),
        render: async (panel) => {
          auditPanel = panel;
          if (!viewState.report) {
            render();
            try {
              await refreshReport();
            } catch (error) {
              panel.innerHTML = `<div class="error-box">${escapeHtml(error.message)}</div>`;
              return;
            }
          }
          render();
          return () => {
            if (auditPanel === panel) auditPanel = null;
          };
        },
        onShow: () => {
          if (auditPanel && viewState.report) render();
        },
      },
      {
        id: 'governance',
        label: t('插件与场景'),
        render: (panel) => {
          const wsId = viewState.selectedScope !== 'all' && viewState.selectedScope !== 'global'
            ? viewState.selectedScope
            : '';
          const ctrl = mountPluginGovernanceSubtab(panel, {
            invoke,
            selectedWorkspaceId: wsId,
            onMutated: () => {
              viewState.report = null;
            },
          });
          return () => ctrl.destroy();
        },
      },
      {
        id: 'safety',
        label: t('安全护栏'),
        render: (panel) => {
          const wsId = viewState.selectedScope !== 'all' && viewState.selectedScope !== 'global'
            ? viewState.selectedScope
            : 'all';
          const ctrl = mountSafetySubtab(panel, {
            invoke,
            runWithSpinner,
            workspaceId: wsId,
            lang: langIsEn?.() ? 'en' : 'zh-Hans',
            onStatusChange: (st) => {
              if (subtabsCtrl) {
                subtabsCtrl.setBadge('safety', st?.exposedCount > 0 ? st.exposedCount : '');
              }
            },
          });
          return () => ctrl.destroy();
        },
      },
    ],
  });
}
