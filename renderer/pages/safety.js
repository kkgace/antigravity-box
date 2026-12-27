// AntigravityBox — P1-1「安全护栏」独立子标签挂载组件（原生 ESM，零第三方依赖）。
// 复用全局 CSS 变量与 t() 双语风格，自带清晰中文/英文默认回退文案（严禁修改全局 i18n 文件）。
import { invoke as defaultInvoke, fmtTokens, fmtTime, escapeHtml } from '../common.js';
import { t, getLanguage } from '../i18n.js';

const SAFETY_STYLE_ID = 'agbox-safety-subtab-styles';

const SAFETY_CSS = `
.ags-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ags-profile-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-top: 12px;
}
@media (max-width: 860px) {
  .ags-profile-grid {
    grid-template-columns: 1fr;
  }
}
.ags-profile-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border, #e3e6ec);
  background: var(--bg-card-2, #f7f8fb);
  text-align: left;
  cursor: pointer;
  color: inherit;
  font: inherit;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.ags-profile-card:hover:not(:disabled) {
  background: var(--bg-hover, #eef1f6);
}
.ags-profile-card.active {
  border-color: var(--accent, #4285f4);
  background: var(--accent-soft, rgba(66, 133, 244, 0.1));
}
.ags-profile-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ags-profile-desc {
  font-size: 12px;
  color: var(--fg-muted, #5f6673);
  line-height: 1.45;
}
.ags-meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  font-size: 12px;
  color: var(--fg-muted, #5f6673);
  margin-top: 10px;
}
.ags-ws-block {
  border: 1px solid var(--border, #e3e6ec);
  border-radius: 10px;
  padding: 12px;
  margin-top: 10px;
  background: var(--bg-card, #ffffff);
}
.ags-ws-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.ags-suggest-box {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px dashed var(--border, #d0d5dd);
  background: var(--bg-card-2, #f7f8fb);
}
.ags-pattern-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 8px 0;
}
.ags-pattern-chip {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--border, #d0d5dd);
  background: var(--bg-card, #ffffff);
  font-size: 12px;
}
.ags-timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}
.ags-timeline-item {
  border: 1px solid var(--border, #e3e6ec);
  border-left: 3px solid var(--border, #e3e6ec);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--bg-card-2, #f7f8fb);
}
.ags-timeline-item.act-block {
  border-left-color: var(--bad, #d93025);
}
.ags-timeline-item.act-audit {
  border-left-color: var(--warn, #e37400);
}
.ags-timeline-item.act-degraded {
  border-left-color: var(--fg-muted, #5f6673);
}
.ags-timeline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}
.ags-timeline-summary {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg-card, #ffffff);
  border: 1px solid var(--border, #e3e6ec);
  font-size: 12px;
  word-break: break-all;
}
`;

function isEnLocale(overrideLang) {
  if (overrideLang === 'en') return true;
  if (overrideLang === 'zh-Hans') return false;
  return getLanguage() === 'en';
}

/** 双语文案辅助：优先复用全局 t()，英文下未收录时自动回退到本模块内联英文文案。 */
export function st(zhKey, enFallback, vars, overrideLang) {
  const en = isEnLocale(overrideLang);
  let template;
  if (!en) {
    template = zhKey;
  } else {
    const fromGlobal = getLanguage() === 'en' ? t(zhKey) : zhKey;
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

function ensureSafetyStyles(doc) {
  if (!doc || typeof doc.createElement !== 'function') return;
  if (typeof doc.getElementById === 'function' && doc.getElementById(SAFETY_STYLE_ID)) return;
  const head = doc.head || doc.documentElement;
  if (!head || typeof head.appendChild !== 'function') return;
  const style = doc.createElement('style');
  style.id = SAFETY_STYLE_ID;
  style.textContent = SAFETY_CSS;
  head.appendChild(style);
}

function profileMeta(profile, lang) {
  if (profile === 'strict') {
    return {
      title: st('严格 (Strict)', 'Strict', null, lang),
      badge: st('高安全', 'High Security', null, lang),
      desc: st(
        '除高危破坏命令与密钥外传外，额外拦截 --force-with-lease、git branch -D、git checkout -- .、无 -f 递归删除、env 全量导出与系统路径写入。',
        'Blocks all balanced rules plus --force-with-lease, git branch -D, git checkout -- ., recursive deletes without -f, env dumps, and system-path writes.',
        null,
        lang,
      ),
    };
  }
  if (profile === 'audit_only') {
    return {
      title: st('仅审计 (Audit Only)', 'Audit Only', null, lang),
      badge: st('不阻断', 'Non-blocking', null, lang),
      desc: st(
        '按平衡规则检测并在本地写入脱敏 JSONL 审计日志，但始终放行执行，适合试运行观察误报。',
        'Evaluates balanced rules and writes sanitized local JSONL audit logs without blocking commands — ideal for dry-run verification.',
        null,
        lang,
      ),
    };
  }
  return {
    title: st('平衡 (Balanced)', 'Balanced', null, lang),
    badge: st('推荐', 'Recommended', null, lang),
    desc: st(
      '拦截 rm -rf / Remove-Item -Recurse -Force / del /f/s/q、git push --force / reset --hard / clean -fdx、磁盘擦除、curl|bash / iex(irm) 与读取/外传 .env/私钥，放行常规开发命令。',
      'Blocks rm -rf / Remove-Item -Recurse -Force / del /f/s/q, git push --force / reset --hard / clean -fdx, disk wipes, curl|bash / iex(irm), and reading/exfiltrating secrets while allowing routine dev commands.',
      null,
      lang,
    ),
  };
}

function categoryLabel(category, lang) {
  switch (category) {
    case 'env':
      return st('环境变量 (.env)', 'Env (.env)', null, lang);
    case 'private_key':
      return st('私钥', 'Private Key', null, lang);
    case 'certificate':
      return st('证书密钥包', 'Certificate', null, lang);
    case 'cloud_credential':
      return st('云/OAuth 凭据', 'Cloud Credential', null, lang);
    case 'package_auth':
      return st('包管理认证', 'Package Auth', null, lang);
    case 'secret_config':
      return st('密钥配置', 'Secret Config', null, lang);
    default:
      return String(category || '');
  }
}

function exposureBadgeHtml(status, lang) {
  if (status === 'exposed') {
    return `<span class="badge culprit-bust">${escapeHtml(st('高危暴露', 'Exposed', null, lang))}</span>`;
  }
  if (status === 'gitignore_only') {
    return `<span class="badge warn">${escapeHtml(st('仅 .gitignore（缺 .aiexclude）', '.gitignore only (no .aiexclude)', null, lang))}</span>`;
  }
  return `<span class="badge pro">${escapeHtml(st('已受 .aiexclude 保护', 'Protected (.aiexclude)', null, lang))}</span>`;
}

function auditActionBadgeHtml(action, lang) {
  if (action === 'block') {
    return `<span class="badge culprit-bust">${escapeHtml(st('已拦截', 'Blocked', null, lang))}</span>`;
  }
  if (action === 'audit') {
    return `<span class="badge warn">${escapeHtml(st('仅审计', 'Audited', null, lang))}</span>`;
  }
  if (action === 'degraded') {
    return `<span class="badge free">${escapeHtml(st('Fail-Safe 降级', 'Fail-Safe Degraded', null, lang))}</span>`;
  }
  return `<span class="badge pro">${escapeHtml(st('已放行', 'Allowed', null, lang))}</span>`;
}

/**
 * 挂载独立的「安全护栏」子标签页至指定容器。
 *
 * @param {HTMLElement} container 目标面板容器元素
 * @param {object} [ctx] 可选上下文（`invoke`、`runWithSpinner`、`workspaceId`、`onStatusChange`、`lang`）
 * @returns {{ refresh: () => Promise<void>, destroy: () => void, getState: () => object }}
 */
export function mountSafetySubtab(container, ctx = {}) {
  if (!container || typeof container !== 'object') {
    throw new TypeError('mountSafetySubtab requires a valid container element');
  }

  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
  ensureSafetyStyles(doc);

  const invokeFn = typeof ctx.invoke === 'function' ? ctx.invoke : defaultInvoke;
  const lang = ctx.lang;
  let destroyed = false;

  const state = {
    loading: true,
    busy: false,
    flash: null, // { kind: 'success' | 'error', text: string } | null
    hookStatus: null,
    workspaces: [],
    reports: [],
    selectedWorkspaceId: typeof ctx.workspaceId === 'string' && ctx.workspaceId.trim() ? ctx.workspaceId.trim() : 'all',
    audit: {
      entries: [],
      totalMatched: 0,
      totalEntries: 0,
      blockedCount: 0,
      auditedCount: 0,
      degradedCount: 0,
    },
    auditFilter: 'all', // 'all' | 'block' | 'audit' | 'degraded'
  };

  function setFlash(kind, text) {
    state.flash = text ? { kind, text } : null;
  }

  function notifyHostBadge() {
    if (typeof ctx.onStatusChange !== 'function') return;
    const exposedTotal = state.reports.reduce(
      (sum, r) => sum + Number(r?.summary?.exposedCount ?? 0) + Number(r?.summary?.gitignoreOnlyCount ?? 0),
      0,
    );
    try {
      ctx.onStatusChange({
        hookInstalled: Boolean(state.hookStatus?.installed),
        hookEnabled: Boolean(state.hookStatus?.enabled),
        profile: state.hookStatus?.profile ?? 'balanced',
        exposedCount: exposedTotal,
        blockedCount: Number(state.audit?.blockedCount ?? 0),
      });
    } catch {
      /* ignore host callback error */
    }
  }

  async function refreshAll() {
    state.loading = true;
    render();
    try {
      const [hookRes, scanRes, auditRes] = await Promise.all([
        invokeFn('safety_hook_status', {}),
        invokeFn('safety_secret_scan', {}),
        invokeFn('safety_audit_logs', {
          limit: 100,
          action: state.auditFilter,
        }),
      ]);
      if (destroyed) return;
      state.hookStatus = hookRes?.status ?? null;
      state.workspaces = Array.isArray(scanRes?.workspaces) ? scanRes.workspaces : [];
      state.reports = Array.isArray(scanRes?.reports) ? scanRes.reports : [];
      if (
        state.selectedWorkspaceId !== 'all' &&
        !state.workspaces.some((w) => w.id === state.selectedWorkspaceId)
      ) {
        state.selectedWorkspaceId = 'all';
      }
      if (auditRes?.audit) {
        state.audit = auditRes.audit;
      }
      notifyHostBadge();
    } catch (err) {
      if (destroyed) return;
      setFlash('error', `${st('加载安全护栏状态失败：', 'Failed to load safety guardrails: ', null, lang)}${err?.message ?? String(err)}`);
    } finally {
      if (!destroyed) {
        state.loading = false;
        render();
      }
    }
  }

  async function refreshAuditOnly() {
    try {
      const res = await invokeFn('safety_audit_logs', {
        limit: 100,
        action: state.auditFilter,
      });
      if (destroyed) return;
      if (res?.audit) state.audit = res.audit;
      notifyHostBadge();
      render();
    } catch (err) {
      if (destroyed) return;
      setFlash('error', `${st('刷新审计日志失败：', 'Failed to refresh audit logs: ', null, lang)}${err?.message ?? String(err)}`);
      render();
    }
  }

  async function runAction(fn) {
    if (state.busy || destroyed) return;
    state.busy = true;
    setFlash(null, null);
    render();
    try {
      await fn();
    } catch (err) {
      if (!destroyed) {
        setFlash('error', `${st('操作失败：', 'Action failed: ', null, lang)}${err?.message ?? String(err)}`);
      }
    } finally {
      if (!destroyed) {
        state.busy = false;
        notifyHostBadge();
        render();
      }
    }
  }

  function renderHookSection() {
    const hs = state.hookStatus;
    const installed = Boolean(hs?.installed);
    const activeProfile = hs?.profile ?? 'balanced';
    const backupCount = Number(hs?.backupCount ?? 0);
    const otherCount = Number(hs?.otherPreToolUseCount ?? 0);

    const statusBadge = installed
      ? `<span class="badge pro">${escapeHtml(st('已启用', 'Enabled', null, lang))} · ${escapeHtml(profileMeta(activeProfile, lang).title)}</span>`
      : `<span class="badge free">${escapeHtml(st('默认关闭', 'Off by default', null, lang))}</span>`;

    const profileCards = ['balanced', 'strict', 'audit_only'].map((p) => {
      const meta = profileMeta(p, lang);
      const isSelected = activeProfile === p;
      return `
        <button type="button"
          class="ags-profile-card ${isSelected ? 'active' : ''}"
          data-ags-profile="${escapeHtml(p)}"
          ${state.busy ? 'disabled' : ''}>
          <div class="ags-profile-head">
            <strong>${escapeHtml(meta.title)}</strong>
            <span class="badge ${p === 'balanced' ? 'pro' : p === 'strict' ? 'warn' : 'teal'}">${escapeHtml(meta.badge)}</span>
          </div>
          <div class="ags-profile-desc">${escapeHtml(meta.desc)}</div>
        </button>`;
    }).join('');

    return `
      <div class="card">
        <div class="card-head-row">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <h2>${escapeHtml(st('本地 PreToolUse 安全网 Hook', 'Local PreToolUse Safety Net Hook', null, lang))}</h2>
            ${statusBadge}
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <label class="switch" title="${escapeHtml(st('启用或关闭本地 PreToolUse 安全网 Hook', 'Enable or disable local PreToolUse Safety Net Hook', null, lang))}">
              <input type="checkbox" data-ags-hook-toggle="1" ${installed ? 'checked' : ''} ${state.busy ? 'disabled' : ''} />
              <span class="slider"></span>
            </label>
            ${installed
              ? `<button type="button" class="btn small" data-ags-hook-uninstall="1" ${state.busy ? 'disabled' : ''}>${escapeHtml(st('一键卸载', 'Uninstall', null, lang))}</button>`
              : `<button type="button" class="btn small primary" data-ags-hook-install="1" ${state.busy ? 'disabled' : ''}>${escapeHtml(st('安装并启用', 'Install & Enable', null, lang))}</button>`}
            ${backupCount > 0
              ? `<button type="button" class="btn small" data-ags-hook-rollback="1" ${state.busy ? 'disabled' : ''}>${escapeHtml(st('撤回 hooks.json 修改', 'Rollback hooks.json', null, lang))}</button>`
              : ''}
          </div>
        </div>

        <div class="info-box" style="margin-top:8px;">
          <span>${escapeHtml(st(
            '零第三方依赖、纯本地运行、默认严格关闭。启用时仅在 ~/.gemini/config/hooks.json 中稀疏写入带 AntigravityBox 标记的 PreToolUse 条目，完整保留用户其他钩子与未知字段；配置异常时自动 fail-safe 降级绝不崩溃宿主。',
            'Zero dependencies, local-only, and strictly off by default. When enabled, sparsely adds only an AntigravityBox-managed PreToolUse entry to ~/.gemini/config/hooks.json while preserving all other user hooks & unknown fields. Malformed config/stdin fails safe without crashing the host.',
            null,
            lang,
          ))}</span>
        </div>

        <div class="ags-profile-grid">${profileCards}</div>

        <div class="ags-meta-row">
          <span>${escapeHtml(st('目标配置：', 'Target config: ', null, lang))}<code class="mono">${escapeHtml(hs?.displayPath ?? '~/.gemini/config/hooks.json')}</code></span>
          <span>${escapeHtml(st('其他用户 PreToolUse 钩子：', 'Other user PreToolUse hooks: ', null, lang))}<strong>${fmtTokens(otherCount)}</strong></span>
          <span>${escapeHtml(st('可撤回备份：', 'Reversible backups: ', null, lang))}<strong>${fmtTokens(backupCount)}</strong></span>
        </div>

        ${Array.isArray(hs?.warnings) && hs.warnings.length > 0
          ? `<div class="error-box" style="margin-top:10px;">${hs.warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>`
          : ''}
      </div>`;
  }

  function renderSecretShieldSection() {
    const visibleReports = state.selectedWorkspaceId === 'all'
      ? state.reports
      : state.reports.filter((r) => r.workspaceId === state.selectedWorkspaceId);

    const workspaceChips = `
      <div class="cust-scope-strip" style="margin:8px 0 10px;">
        <button type="button" class="diag-chip ${state.selectedWorkspaceId === 'all' ? 'active' : ''}" data-ags-ws="all">
          <span>${escapeHtml(st('全部工作区', 'All workspaces', null, lang))}</span>
          <span class="chip-count">${state.workspaces.length}</span>
        </button>
        ${state.workspaces.map((ws) => `
          <button type="button" class="diag-chip ${state.selectedWorkspaceId === ws.id ? 'active' : ''}" data-ags-ws="${escapeHtml(ws.id)}">
            <span>${escapeHtml(ws.label)}</span>
          </button>`).join('')}
      </div>`;

    const reportBlocks = visibleReports.length === 0
      ? `<div class="empty">${escapeHtml(st(
          '当前尚无已登记工作区，请先在「规则与 MCP」页添加工作区或打开本地项目后再刷新体检。',
          'No registered workspaces yet — add a workspace in Rules & MCP or open a local project, then rescan.',
          null,
          lang,
        ))}</div>`
      : visibleReports.map((rep) => {
          const sum = rep.summary ?? {};
          const findings = Array.isArray(rep.findings) ? rep.findings : [];
          const missing = Array.isArray(rep.missingPatterns) ? rep.missingPatterns : [];
          const wsId = rep.workspaceId ?? '';
          return `
            <div class="ags-ws-block">
              <div class="ags-ws-head">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <strong>${escapeHtml(rep.workspaceLabel || wsId)}</strong>
                  <span class="badge ${rep.aiExcludeExists ? 'pro' : 'warn'}">.aiexclude ${escapeHtml(rep.aiExcludeExists ? st('已存在', 'Present', null, lang) : st('缺失', 'Missing', null, lang))}</span>
                  <span class="badge ${rep.gitIgnoreExists ? 'teal' : 'free'}">.gitignore ${escapeHtml(rep.gitIgnoreExists ? st('已存在', 'Present', null, lang) : st('缺失', 'Missing', null, lang))}</span>
                  <span class="sub-hint">${escapeHtml(st('已静态扫描 {n} 个文件', 'Statically scanned {n} file(s)', { n: fmtTokens(sum.scannedFiles ?? 0) }, lang))}</span>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  ${missing.length > 0 && wsId
                    ? `<button type="button" class="btn small primary" data-ags-apply-aiexclude="${escapeHtml(wsId)}" ${state.busy ? 'disabled' : ''}>${escapeHtml(st('一键安全补全 .aiexclude', 'Apply .aiexclude Shield', null, lang))}</button>`
                    : ''}
                  ${Number(rep.backupCount ?? 0) > 0 && wsId
                    ? `<button type="button" class="btn small" data-ags-rollback-aiexclude="${escapeHtml(wsId)}" ${state.busy ? 'disabled' : ''}>${escapeHtml(st('撤回 .aiexclude 修改', 'Rollback .aiexclude', null, lang))}</button>`
                    : ''}
                </div>
              </div>

              ${Array.isArray(rep.warnings) && rep.warnings.length > 0
                ? `<div class="error-box" style="margin-bottom:8px;">${rep.warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>`
                : ''}

              ${findings.length === 0
                ? `<div class="sub-hint" style="color:var(--good);">${escapeHtml(st('未发现暴露或未受保护的敏感密钥文件。', 'No sensitive secret files detected in this workspace.', null, lang))}</div>`
                : `<table>
                    <thead>
                      <tr>
                        <th>${escapeHtml(st('相对路径（仅路径，绝不读内容）', 'Relative path (path-only, never read)', null, lang))}</th>
                        <th>${escapeHtml(st('敏感类别', 'Category', null, lang))}</th>
                        <th>.gitignore</th>
                        <th>.aiexclude</th>
                        <th>${escapeHtml(st('覆盖状态', 'Coverage', null, lang))}</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${findings.map((f) => `
                        <tr>
                          <td class="mono" style="font-size:12px;">${escapeHtml(f.relPath)}</td>
                          <td><span class="badge free">${escapeHtml(categoryLabel(f.category, lang))}</span></td>
                          <td>${f.coveredByGitIgnore ? `<span class="badge pro">${escapeHtml(st('已忽略', 'Ignored', null, lang))}</span>` : `<span class="badge warn">${escapeHtml(st('未覆盖', 'Uncovered', null, lang))}</span>`}</td>
                          <td>${f.coveredByAiExclude ? `<span class="badge pro">${escapeHtml(st('已保护', 'Protected', null, lang))}</span>` : `<span class="badge culprit-bust">${escapeHtml(st('缺口', 'Gap', null, lang))}</span>`}</td>
                          <td>${exposureBadgeHtml(f.exposureStatus, lang)}</td>
                        </tr>`).join('')}
                    </tbody>
                  </table>`}

              ${missing.length > 0
                ? `<div class="ags-suggest-box">
                    <div style="font-size:12px;font-weight:600;">${escapeHtml(st('建议追加至 .aiexclude 的保护规则（写前自动生成可撤回快照）：', 'Suggested .aiexclude rules to add (reversible snapshot saved before write):', null, lang))}</div>
                    <div class="ags-pattern-chips">
                      ${missing.map((pat) => `<code class="ags-pattern-chip mono">${escapeHtml(pat)}</code>`).join('')}
                    </div>
                  </div>`
                : ''}
            </div>`;
        }).join('');

    return `
      <div class="card">
        <div class="card-head-row">
          <div>
            <h2>${escapeHtml(st('工作区敏感密钥与 .aiexclude 防泄露体检', 'Workspace Secret & .aiexclude Shield', null, lang))}</h2>
            <div class="sub-hint">${escapeHtml(st('纯静态文件名与忽略规则比对 · 严禁读取或回显任何密钥文件内容', 'Pure static filename & ignore-rule check · strictly never reads or echoes secret contents', null, lang))}</div>
          </div>
          <button type="button" class="btn small" data-ags-refresh="1" ${state.busy ? 'disabled' : ''}>${escapeHtml(st('重新扫描', 'Rescan', null, lang))}</button>
        </div>
        ${workspaceChips}
        ${reportBlocks}
      </div>`;
  }

  function renderAuditTimelineSection() {
    const entries = Array.isArray(state.audit?.entries) ? state.audit.entries : [];
    return `
      <div class="card">
        <div class="card-head-row">
          <div>
            <h2>${escapeHtml(st('脱敏拦截审计时间线', 'Sanitized Interception Audit Timeline', null, lang))}</h2>
            <div class="sub-hint">${escapeHtml(st('仅本地 JSONL 轮转存储 · 所有路径、邮箱与令牌均已强制脱敏', 'Local rotated JSONL log · all paths, emails, and tokens strictly redacted', null, lang))}</div>
          </div>
          <div class="diag-filter-chips">
            <button type="button" class="diag-chip ${state.auditFilter === 'all' ? 'active' : ''}" data-ags-audit-filter="all">
              <span>${escapeHtml(st('全部', 'All', null, lang))}</span>
              <span class="chip-count">${fmtTokens(state.audit?.totalEntries ?? 0)}</span>
            </button>
            <button type="button" class="diag-chip ${state.auditFilter === 'block' ? 'active' : ''}" data-ags-audit-filter="block">
              <span>${escapeHtml(st('已拦截', 'Blocked', null, lang))}</span>
              <span class="chip-count">${fmtTokens(state.audit?.blockedCount ?? 0)}</span>
            </button>
            <button type="button" class="diag-chip ${state.auditFilter === 'audit' ? 'active' : ''}" data-ags-audit-filter="audit">
              <span>${escapeHtml(st('仅审计', 'Audited', null, lang))}</span>
              <span class="chip-count">${fmtTokens(state.audit?.auditedCount ?? 0)}</span>
            </button>
            <button type="button" class="diag-chip ${state.auditFilter === 'degraded' ? 'active' : ''}" data-ags-audit-filter="degraded">
              <span>${escapeHtml(st('降级', 'Degraded', null, lang))}</span>
              <span class="chip-count">${fmtTokens(state.audit?.degradedCount ?? 0)}</span>
            </button>
          </div>
        </div>

        ${entries.length === 0
          ? `<div class="empty" style="padding:18px 0;">${escapeHtml(st('当前筛选下暂无拦截或审计记录。', 'No interception or audit events match the current filter.', null, lang))}</div>`
          : `<div class="ags-timeline">${entries.map((entry) => `
              <div class="ags-timeline-item act-${escapeHtml(entry.action || 'allow')}">
                <div class="ags-timeline-head">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    ${auditActionBadgeHtml(entry.action, lang)}
                    <span class="badge free mono">${escapeHtml(entry.profile || 'balanced')}</span>
                    ${entry.ruleId ? `<span class="badge free mono">${escapeHtml(entry.ruleId)}</span>` : ''}
                    ${entry.toolName ? `<span class="sub-hint mono">${escapeHtml(entry.toolName)}</span>` : ''}
                  </div>
                  <span class="sub-hint mono">${escapeHtml(fmtTime(entry.timestamp))}</span>
                </div>
                <div style="font-size:13px;">${escapeHtml(entry.reason || '')}</div>
                ${entry.summary ? `<div class="ags-timeline-summary mono">${escapeHtml(entry.summary)}</div>` : ''}
              </div>`).join('')}</div>`}
      </div>`;
  }

  function render() {
    if (destroyed) return;
    if (state.loading && !state.hookStatus) {
      container.innerHTML = `<div class="loading">${escapeHtml(st('正在加载安全护栏状态与密钥体检…', 'Loading safety guardrails & secret shield…', null, lang))}</div>`;
      return;
    }

    const totalExposed = state.reports.reduce((s, r) => s + Number(r?.summary?.exposedCount ?? 0), 0);
    const totalGitOnly = state.reports.reduce((s, r) => s + Number(r?.summary?.gitignoreOnlyCount ?? 0), 0);
    const totalProtected = state.reports.reduce((s, r) => s + Number(r?.summary?.protectedCount ?? 0), 0);
    const gapCount = totalExposed + totalGitOnly;
    const hookInstalled = Boolean(state.hookStatus?.installed);
    const hookProfile = state.hookStatus?.profile ?? 'balanced';

    container.innerHTML = `
      <div class="ags-root">
        ${state.flash
          ? `<div class="${state.flash.kind === 'error' ? 'error-box' : 'success-box'}">${escapeHtml(state.flash.text)}</div>`
          : ''}

        <div class="grid cols-4">
          <div class="card metric" style="margin-bottom:0;">
            <div class="label">${escapeHtml(st('PreToolUse 安全网', 'PreToolUse Safety Net', null, lang))}</div>
            <div class="value">${escapeHtml(hookInstalled ? st('已启用', 'Active', null, lang) : st('默认关闭', 'Off', null, lang))}</div>
            <div class="hint">${escapeHtml(profileMeta(hookProfile, lang).title)}</div>
          </div>
          <div class="card metric ${gapCount > 0 ? 'cust-kpi-danger' : ''}" style="margin-bottom:0;">
            <div class="label">${escapeHtml(st('未受 .aiexclude 保护', 'Uncovered by .aiexclude', null, lang))}</div>
            <div class="value">${fmtTokens(gapCount)}</div>
            <div class="hint">${escapeHtml(st('高危暴露 {a} · 仅 .gitignore {b}', 'Exposed {a} · .gitignore only {b}', { a: totalExposed, b: totalGitOnly }, lang))}</div>
          </div>
          <div class="card metric" style="margin-bottom:0;">
            <div class="label">${escapeHtml(st('已保护敏感文件', 'Protected Secret Files', null, lang))}</div>
            <div class="value">${fmtTokens(totalProtected)}</div>
            <div class="hint">${escapeHtml(st('已纳入 .aiexclude 屏蔽', 'Covered by .aiexclude', null, lang))}</div>
          </div>
          <div class="card metric" style="margin-bottom:0;">
            <div class="label">${escapeHtml(st('脱敏审计事件', 'Sanitized Audit Events', null, lang))}</div>
            <div class="value">${fmtTokens(state.audit?.totalEntries ?? 0)}</div>
            <div class="hint">${escapeHtml(st('拦截 {a} · 仅审计 {b}', 'Blocked {a} · Audited {b}', { a: state.audit?.blockedCount ?? 0, b: state.audit?.auditedCount ?? 0 }, lang))}</div>
          </div>
        </div>

        ${renderHookSection()}
        ${renderSecretShieldSection()}
        ${renderAuditTimelineSection()}
      </div>`;
  }

  function handleClick(event) {
    if (destroyed) return;
    const target = event?.target?.closest ? event.target.closest('button') : null;
    if (!target || !container.contains(target)) return;

    if (target.dataset.agsRefresh === '1') {
      void refreshAll();
      return;
    }

    if (target.dataset.agsHookInstall === '1') {
      const profile = state.hookStatus?.profile ?? 'balanced';
      void runAction(async () => {
        const res = await invokeFn('safety_hook_install', { profile });
        state.hookStatus = res.status;
        setFlash('success', res.message || st('已安装并启用 PreToolUse 安全网 Hook', 'Installed and enabled PreToolUse Safety Net Hook', null, lang));
      });
      return;
    }

    if (target.dataset.agsHookUninstall === '1') {
      void runAction(async () => {
        const res = await invokeFn('safety_hook_uninstall', {});
        state.hookStatus = res.status;
        setFlash('success', res.message || st('已安全卸载 PreToolUse 安全网 Hook', 'Uninstalled PreToolUse Safety Net Hook', null, lang));
      });
      return;
    }

    if (target.dataset.agsHookRollback === '1') {
      void runAction(async () => {
        const res = await invokeFn('safety_hook_rollback', {});
        state.hookStatus = res.status;
        setFlash('success', res.message || st('已撤回 hooks.json 修改', 'Rolled back hooks.json changes', null, lang));
      });
      return;
    }

    if (target.dataset.agsProfile) {
      const nextProfile = target.dataset.agsProfile;
      void runAction(async () => {
        const res = await invokeFn('safety_hook_update_profile', { profile: nextProfile });
        state.hookStatus = res.status;
        setFlash('success', res.message || st('已切换安全网策略档位', 'Updated safety net profile', null, lang));
      });
      return;
    }

    if (target.dataset.agsWs) {
      state.selectedWorkspaceId = target.dataset.agsWs;
      render();
      return;
    }

    if (target.dataset.agsApplyAiexclude) {
      const workspaceId = target.dataset.agsApplyAiexclude;
      void runAction(async () => {
        const res = await invokeFn('safety_aiexclude_apply', { workspaceId });
        if (res.report) {
          state.reports = state.reports.map((r) => (r.workspaceId === workspaceId ? res.report : r));
        }
        setFlash('success', res.message || st('已安全补全 .aiexclude 并创建可撤回备份', 'Applied .aiexclude rules with reversible backup', null, lang));
      });
      return;
    }

    if (target.dataset.agsRollbackAiexclude) {
      const workspaceId = target.dataset.agsRollbackAiexclude;
      void runAction(async () => {
        const res = await invokeFn('safety_aiexclude_rollback', { workspaceId });
        if (res.report) {
          state.reports = state.reports.map((r) => (r.workspaceId === workspaceId ? res.report : r));
        }
        setFlash('success', res.message || st('已撤回 .aiexclude 修改', 'Rolled back .aiexclude changes', null, lang));
      });
      return;
    }

    if (target.dataset.agsAuditFilter) {
      state.auditFilter = target.dataset.agsAuditFilter;
      void refreshAuditOnly();
    }
  }

  function handleChange(event) {
    if (destroyed) return;
    const target = event?.target;
    if (!target || target.dataset?.agsHookToggle !== '1') return;
    const shouldEnable = Boolean(target.checked);
    const profile = state.hookStatus?.profile ?? 'balanced';
    void runAction(async () => {
      if (shouldEnable) {
        const res = await invokeFn('safety_hook_install', { profile });
        state.hookStatus = res.status;
        setFlash('success', res.message || st('已启用 PreToolUse 安全网 Hook', 'Enabled PreToolUse Safety Net Hook', null, lang));
      } else {
        const res = await invokeFn('safety_hook_uninstall', {});
        state.hookStatus = res.status;
        setFlash('success', res.message || st('已关闭并卸载 PreToolUse 安全网 Hook', 'Disabled and uninstalled PreToolUse Safety Net Hook', null, lang));
      }
    });
  }

  if (typeof container.addEventListener === 'function') {
    container.addEventListener('click', handleClick);
    container.addEventListener('change', handleChange);
  }

  void refreshAll();

  return {
    refresh: refreshAll,
    getState: () => ({
      hookStatus: state.hookStatus,
      selectedWorkspaceId: state.selectedWorkspaceId,
      auditFilter: state.auditFilter,
      reportCount: state.reports.length,
    }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (typeof container.removeEventListener === 'function') {
        container.removeEventListener('click', handleClick);
        container.removeEventListener('change', handleChange);
      }
      container.innerHTML = '';
    },
  };
}
