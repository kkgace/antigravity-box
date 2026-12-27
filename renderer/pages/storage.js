// AntigravityBox — Storage 页面模块（无损快照清理、回收仓恢复与 P0-4 安全备份迁移）。
import { invoke, fmtTokens, fmtTime, fmtBytes, escapeHtml } from '../common.js';
import { t } from '../i18n.js';

function stSnapshotBadge(s) {
  if (s.restoredAt) return `<span class="badge free">${t('已恢复')}</span>`;
  if (s.interrupted) return `<span class="badge free">${t('中断待处理')}</span>`;
  return s.restorable ? `<span class="badge pro">${t('可恢复')}</span>` : `<span class="badge free">${t('不可恢复')}</span>`;
}

function stSnapshotTable(snapshots) {
  if (!snapshots.length) return `<div class="empty">${t('暂无清理快照')}</div>`;
  return `<table><thead><tr><th>${t('快照')}</th><th>${t('时间')}</th><th>${t('大小')}</th><th>${t('文件')}</th><th>${t('状态')}</th><th></th></tr></thead><tbody>
    ${snapshots.map(s => `<tr>
      <td>${escapeHtml(s.id)}</td>
      <td>${fmtTime(s.at ?? s.timestamp)}</td>
      <td>${fmtBytes(s.totalBytes)}</td>
      <td>${fmtTokens(s.fileCount)}</td>
      <td>${stSnapshotBadge(s)}</td>
      <td>${s.restorable ? `<button class="btn small st-restore" data-id="${escapeHtml(s.id)}">${t('恢复')}</button>` : ''}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

function backupScopeLabel(scope) {
  if (scope === 'conversations') return t('对话历史');
  if (scope === 'global_config') return t('全局配置');
  if (scope === 'box_data') return t('总账与偏好');
  return escapeHtml(scope);
}

function backupStatusBadge(status) {
  if (status === 'new') return `<span class="badge pro">${t('新增')}</span>`;
  if (status === 'conflict') return `<span class="badge warn">${t('冲突')}</span>`;
  return `<span class="badge free">${t('跳过')}</span>`;
}

function renderPreviewDiffSection(state) {
  if (!state) return '';
  const { archiveName, preview } = state;
  const counts = preview?.counts ?? { total: 0, newCount: 0, conflictCount: 0, skipCount: 0 };
  const manifest = preview?.manifest ?? {};
  const allRows = [
    ...(Array.isArray(preview?.conflictItems) ? preview.conflictItems : []),
    ...(Array.isArray(preview?.newItems) ? preview.newItems : []),
    ...(Array.isArray(preview?.skipItems) ? preview.skipItems : []),
  ];
  const maxShown = 80;
  const shownRows = allRows.slice(0, maxShown);
  const moreCount = Math.max(0, allRows.length - shownRows.length);

  return `
    <div style="margin-top:14px;padding:12px 14px;border:1px solid var(--border);border-radius:10px;background:var(--bg-card-2);">
      <div class="card-head-row" style="margin-bottom:8px;">
        <div style="font-weight:600;">${t('导入差异预览')} · <span class="mono">${escapeHtml(archiveName)}</span></div>
        <span class="badge pro">${t('SHA-256 校验通过')}</span>
      </div>
      <div style="font-size:12px;color:var(--fg-muted);margin-bottom:10px;">
        ${t('创建时间:')}${escapeHtml(fmtTime(manifest.createdAt))} ·
        ${t('共')} ${fmtTokens(counts.total)} ${t('项')} (${fmtBytes(preview.totalBytes ?? 0)}) ·
        ${manifest.mcpSecretMode === 'full_local' ? t('MCP 本机完整保留') : t('MCP 密钥已脱敏')}
      </div>
      ${preview.requiresAntigravityStopped && preview.antigravityRunning
        ? `<div class="error-box" style="margin-bottom:10px;">${t('Antigravity 正在运行 — 涉及官方对话或配置的恢复将被安全拒绝，请先退出 Antigravity。')}</div>`
        : ''}
      ${preview.requiresAntigravityStopped && preview.processProbeUnknown
        ? `<div class="error-box" style="margin-bottom:10px;">${t('无法确认 Antigravity 是否已完全退出，涉及官方对话或配置的恢复将被安全拦截。')}</div>`
        : ''}
      <div class="grid cols-3" style="margin-bottom:10px;">
        <div class="card metric" style="margin-bottom:0;padding:10px 12px;"><div class="label">${t('新增')}</div><div class="value">${fmtTokens(counts.newCount)}</div></div>
        <div class="card metric" style="margin-bottom:0;padding:10px 12px;"><div class="label">${t('冲突')}</div><div class="value">${fmtTokens(counts.conflictCount)}</div></div>
        <div class="card metric" style="margin-bottom:0;padding:10px 12px;"><div class="label">${t('跳过')}</div><div class="value">${fmtTokens(counts.skipCount)}</div></div>
      </div>
      ${shownRows.length > 0 ? `
        <div style="max-height:220px;overflow-y:auto;border:1px solid var(--border);border-radius:8px;background:var(--bg-card);">
          <table>
            <thead><tr><th>${t('状态')}</th><th>${t('模块')}</th><th>${t('目标路径')}</th><th>${t('大小')}</th></tr></thead>
            <tbody>
              ${shownRows.map(item => `<tr>
                <td>${backupStatusBadge(item.status)}</td>
                <td>${backupScopeLabel(item.scope)}</td>
                <td class="mono" style="font-size:12px;word-break:break-all;">${escapeHtml(item.relativeTargetPath)}${item.redacted ? ` <span class="badge free">${t('已脱敏')}</span>` : ''}</td>
                <td>${fmtBytes(item.sizeBytes)}${item.status === 'conflict' && item.existingSizeBytes !== null ? ` <span style="font-size:11px;color:var(--fg-faint);">(${t('现')}${fmtBytes(item.existingSizeBytes)})</span>` : ''}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
        ${moreCount > 0 ? `<div style="font-size:11px;color:var(--fg-faint);margin-top:6px;">${t('另有更多条目已折叠显示：')}${fmtTokens(moreCount)}</div>` : ''}
      ` : `<div class="empty">${t('备份归档内暂无可恢复条目')}</div>`}
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px;">
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--fg-muted);">
          <span>${t('冲突处理策略')}</span>
          <select id="bk-conflict-strategy">
            <option value="skip">${t('跳过已有文件')}</option>
            <option value="keep_copy">${t('保留副本（不覆盖原文件）')}</option>
            <option value="overwrite">${t('覆盖（旧文件自动送入回收站快照）')}</option>
          </select>
        </label>
        <button class="btn primary" id="bk-restore-confirm" ${counts.newCount + counts.conflictCount === 0 ? 'disabled' : ''}>${t('确认执行恢复')}</button>
        <button class="btn" id="bk-restore-cancel">${t('取消预览')}</button>
      </div>
    </div>`;
}

export async function renderStoragePage({ el, langIsEn, runWithSpinner }) {
  const root = el('page-storage');
  let activePreviewState = null;

  root.innerHTML = `
    <h1>${t('存储')}</h1>
    <p class="page-sub">${t('可撤回的无损清理 · 快照 + 回收仓,绝不直接抹除')}</p>

    <div class="card" id="bk-card">
      <div class="card-head-row">
        <h2>${t('安全备份与迁移')}</h2>
        <span class="badge teal">${t('零凭据 · 一致性快照')}</span>
      </div>
      <p style="margin:0 0 12px;font-size:12px;color:var(--fg-muted);">${t('支持对话 SQLite 一致性快照与本地配置打包换机；严禁包含 Google 登录凭据、OAuth token 与 state.vscdb。')}</p>

      <div class="grid cols-2" style="gap:14px;">
        <div style="padding:12px;border:1px solid var(--border);border-radius:10px;background:var(--bg-card-2);">
          <div style="font-weight:600;margin-bottom:8px;">${t('1. 打包本地备份 (.zip)')}</div>
          <div style="display:flex;flex-direction:column;gap:6px;font-size:13px;">
            <label style="display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="bk-scope-conversations" checked />
              <span>${t('对话历史（SQLite VACUUM INTO 一致性导出）')}</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="bk-scope-global" checked />
              <span>${t('全局配置（Rules / Skills / Agents / Hooks / mcp_config.json / agy）')}</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="bk-scope-box" checked />
              <span>${t('AntigravityBox 用量总账与偏好（不含明文凭据）')}</span>
            </label>
          </div>

          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:12px;">
            <label style="display:flex;align-items:center;gap:6px;color:var(--fg-muted);">
              <span>${t('对话时间范围')}</span>
              <select id="bk-time-range">
                <option value="all">${t('全部时间')}</option>
                <option value="7d">${t('近 7 天')}</option>
                <option value="30d">${t('近 30 天')}</option>
                <option value="90d">${t('近 90 天')}</option>
                <option value="custom">${t('自定义起止日期')}</option>
              </select>
            </label>
            <span id="bk-custom-dates" style="display:none;gap:6px;align-items:center;">
              <input type="date" id="bk-date-from" />
              <span>~</span>
              <input type="date" id="bk-date-to" />
            </span>
          </div>

          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:12px;">
            <label style="display:flex;align-items:center;gap:6px;color:var(--fg-muted);">
              <span>${t('MCP 密钥模式')}</span>
              <select id="bk-mcp-mode">
                <option value="redacted_template">${t('密钥脱敏模板（默认，推荐）')}</option>
                <option value="full_local">${t('本机完整保留（需二次确认）')}</option>
              </select>
            </label>
          </div>

          <div style="margin-top:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
            <button class="btn primary" id="bk-create-btn">${t('一键打包备份…')}</button>
            <span style="font-size:11px;color:var(--fg-faint);">${t('目标路径不可位于 ~/.gemini 目录内')}</span>
          </div>
        </div>

        <div style="padding:12px;border:1px solid var(--border);border-radius:10px;background:var(--bg-card-2);display:flex;flex-direction:column;justify-content:space-between;">
          <div>
            <div style="font-weight:600;margin-bottom:8px;">${t('2. 校验并恢复备份 (.zip)')}</div>
            <p style="margin:0 0 10px;font-size:12px;color:var(--fg-muted);line-height:1.6;">
              ${t('导入前自动校验 ZIP 完整性、manifest.json 与全部文件 SHA-256；可先预览新增/冲突/跳过差异，再按策略安全恢复。覆盖前旧文件自动送入回收站快照可撤回。')}
            </p>
          </div>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
            <button class="btn" id="bk-preview-btn">${t('选择备份包预览差异…')}</button>
          </div>
        </div>
      </div>

      <div id="bk-status"></div>
      <div id="bk-preview-area"></div>
    </div>

    <div class="card">
      <div style="display:flex;gap:10px;">
        <button class="btn primary" id="st-scan">${t('重新扫描')}</button>
        <button class="btn" id="st-history">${t('清理历史')}</button>
      </div>
      <div id="st-result" style="margin-top:14px;"></div>
    </div>`;

  function stFlash(text) {
    const box = document.createElement('div');
    box.className = 'success-box';
    box.textContent = text;
    el('page-storage').prepend(box);
    setTimeout(() => box.remove(), 15000);
  }

  function showBackupStatus(kind, message) {
    const box = el('bk-status');
    if (!box) return;
    if (!message) { box.innerHTML = ''; return; }
    const cls = kind === 'error' ? 'error-box' : 'success-box';
    box.innerHTML = `<div class="${cls}" style="margin-top:12px;">${escapeHtml(message)}</div>`;
  }

  function syncTimeRangeVisibility() {
    const convChecked = el('bk-scope-conversations')?.checked !== false;
    const rangeSel = el('bk-time-range');
    const customSpan = el('bk-custom-dates');
    if (rangeSel) rangeSel.disabled = !convChecked;
    if (customSpan) {
      customSpan.style.display = convChecked && rangeSel?.value === 'custom' ? 'inline-flex' : 'none';
    }
  }

  function resolveConversationTimeBounds() {
    const range = el('bk-time-range')?.value ?? 'all';
    const now = Date.now();
    if (range === '7d') return { conversationSinceMs: now - 7 * 86400_000, conversationUntilMs: null };
    if (range === '30d') return { conversationSinceMs: now - 30 * 86400_000, conversationUntilMs: null };
    if (range === '90d') return { conversationSinceMs: now - 90 * 86400_000, conversationUntilMs: null };
    if (range === 'custom') {
      const fromVal = el('bk-date-from')?.value || '';
      const toVal = el('bk-date-to')?.value || '';
      const sinceMs = fromVal ? Date.parse(`${fromVal}T00:00:00`) : null;
      const untilMs = toVal ? Date.parse(`${toVal}T23:59:59.999`) : null;
      return {
        conversationSinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
        conversationUntilMs: Number.isFinite(untilMs) ? untilMs : null,
      };
    }
    return { conversationSinceMs: null, conversationUntilMs: null };
  }

  function renderPreviewArea() {
    const area = el('bk-preview-area');
    if (!area) return;
    area.innerHTML = renderPreviewDiffSection(activePreviewState);
    if (!activePreviewState) return;

    const cancelBtn = el('bk-restore-cancel');
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        activePreviewState = null;
        renderPreviewArea();
      };
    }

    const confirmBtn = el('bk-restore-confirm');
    if (confirmBtn) {
      confirmBtn.onclick = () => runWithSpinner('bk-restore-confirm', async () => {
        if (!activePreviewState) return;
        const strategy = el('bk-conflict-strategy')?.value || 'skip';
        if (strategy === 'overwrite') {
          const ok = window.confirm(
            t('确认使用「覆盖」策略恢复备份？\n所有将被覆盖的旧文件会自动移入回收站快照以备撤回。如涉及官方对话或配置，请确认已退出 Antigravity。'),
          );
          if (!ok) return;
        }
        try {
          const res = await invoke('backup_execute_restore', {
            previewToken: activePreviewState.previewToken,
            conflictStrategy: strategy,
          });
          const trashNote = res.trashSnapshotId
            ? (res.movedToSystemTrash
              ? t('（旧文件快照已送入系统回收站）')
              : t('（旧文件快照已保存在本地回退目录）'))
            : '';
          const msg = langIsEn()
            ? `Restore complete: ${res.writtenCount} written (${res.newCount} new, ${res.overwrittenCount} overwritten, ${res.copiedCount} copies), ${res.skippedCount} skipped. ${trashNote}`
            : `恢复完成：写入 ${res.writtenCount} 项（新增 ${res.newCount}、覆盖 ${res.overwrittenCount}、保留副本 ${res.copiedCount}），跳过 ${res.skippedCount} 项${trashNote}`;
          activePreviewState = null;
          renderPreviewArea();
          showBackupStatus('success', msg);
          stFlash(msg);
          await renderStorageScan();
        } catch (err) {
          showBackupStatus('error', err instanceof Error ? err.message : String(err));
        }
      });
    }
  }

  el('bk-scope-conversations').onchange = syncTimeRangeVisibility;
  el('bk-time-range').onchange = syncTimeRangeVisibility;
  syncTimeRangeVisibility();

  el('bk-create-btn').onclick = () => runWithSpinner('bk-create-btn', async () => {
    showBackupStatus('', '');
    const scopes = [];
    if (el('bk-scope-conversations')?.checked) scopes.push('conversations');
    if (el('bk-scope-global')?.checked) scopes.push('global_config');
    if (el('bk-scope-box')?.checked) scopes.push('box_data');
    if (!scopes.length) {
      showBackupStatus('error', t('请至少勾选一个需要备份的模块'));
      return;
    }

    const mcpSecretMode = el('bk-mcp-mode')?.value === 'full_local' ? 'full_local' : 'redacted_template';
    let confirmFullMcpSecrets = false;
    if (mcpSecretMode === 'full_local') {
      confirmFullMcpSecrets = window.confirm(
        t('二次确认：您选择了「本机完整保留」MCP 密钥模式。\n导出的 .zip 将包含 mcp_config.json 中的真实 headers / env 密钥（仍不含任何 Google 登录凭据）。请勿分享给他人或上传至公开位置。确认继续？'),
      );
      if (!confirmFullMcpSecrets) return;
    }

    const timeBounds = scopes.includes('conversations')
      ? resolveConversationTimeBounds()
      : { conversationSinceMs: null, conversationUntilMs: null };

    try {
      const res = await invoke('backup_create', {
        scopes,
        mcpSecretMode,
        confirmFullMcpSecrets,
        ...timeBounds,
      });
      if (res.canceled) return;
      const redactHint = res.mcpSecretMode === 'redacted_template' && res.redactedMcpFieldCount > 0
        ? (langIsEn() ? `, redacted ${res.redactedMcpFieldCount} MCP secret field(s)` : `，已脱敏 ${res.redactedMcpFieldCount} 处 MCP 密钥`)
        : '';
      const msg = langIsEn()
        ? `Backup created: ${res.archiveName} · ${res.entryCount} file(s), ${fmtBytes(res.zipBytes)}${redactHint}`
        : `备份已完成：${res.archiveName} · 共 ${res.entryCount} 个文件，归档体积 ${fmtBytes(res.zipBytes)}${redactHint}`;
      showBackupStatus('success', msg);
      stFlash(msg);
    } catch (err) {
      showBackupStatus('error', err instanceof Error ? err.message : String(err));
    }
  });

  el('bk-preview-btn').onclick = () => runWithSpinner('bk-preview-btn', async () => {
    showBackupStatus('', '');
    try {
      const res = await invoke('backup_preview_restore', {});
      if (res.canceled) return;
      activePreviewState = {
        previewToken: res.previewToken,
        archiveName: res.archiveName,
        preview: res.preview,
      };
      renderPreviewArea();
    } catch (err) {
      activePreviewState = null;
      renderPreviewArea();
      showBackupStatus('error', err instanceof Error ? err.message : String(err));
    }
  });

  function bindRestoreButtons(onAfterRestore) {
    for (const btn of root.querySelectorAll('.st-restore')) {
      btn.onclick = () => runWithSpinner(btn, async () => {
        if (!window.confirm(t('将把该快照中的缓存原样放回 Antigravity 数据目录。\n请确认已退出 Antigravity。继续?'))) return;
        const r = await invoke('maintenance_restore', { snapshotId: btn.dataset.id });
        stFlash(r.message || `${langIsEn() ? 'Restored snapshot ' : '已恢复快照 '}${btn.dataset.id}`);
        await onAfterRestore();
      });
    }
  }

  async function renderStorageHistory() {
    const { history } = await invoke('maintenance_history');
    el('st-result').innerHTML = `<h2 style="margin-top:6px;">${t('清理快照')}</h2>${stSnapshotTable(Array.isArray(history) ? history : [])}`;
    bindRestoreButtons(renderStorageHistory);
  }

  async function renderStorageScan() {
    const scan = await invoke('maintenance_scan');
    const entries = Array.isArray(scan.entries) ? scan.entries : [];
    const snapshots = Array.isArray(scan.snapshots) ? scan.snapshots : [];
    const rc = scan.buckets?.runtimeCache ?? {};
    const hl = scan.buckets?.historyLogs ?? {};
    const canPick = e => e.clearable !== false && e.bytes > 0;
    el('st-result').innerHTML = `
      ${scan.running ? `<div class="error-box">${t('Antigravity 正在运行 — 清理与恢复会被安全拒绝;请先退出 Antigravity 再操作。')}</div>` : ''}
      ${scan.runningUnknown ? `<div class="error-box">${langIsEn() ? 'Process check indeterminate — writes paused as a safety precaution.' : '无法确认 Antigravity 是否已完全退出，出于安全保护暂不允许清理。'}</div>` : ''}
      <div class="grid cols-2">
        <div class="card metric"><div class="label">${t('运行缓存(安全)')}</div><div class="value">${fmtBytes(rc.clearableBytes ?? 0)}</div><div class="hint">${fmtTokens(rc.fileCount ?? 0)} ${t('个文件 · 重启自动重建')}</div></div>
        <div class="card metric"><div class="label">${t('历史日志(可瘦身)')}</div><div class="value">${fmtBytes(hl.clearableBytes ?? 0)}</div><div class="hint">${fmtTokens(hl.fileCount ?? 0)} ${t('个文件 · 保留最近')} ${hl.retentionDays ?? '—'} ${t('天')}</div></div>
      </div>
      <table><thead><tr><th></th><th>${t('项目')}</th><th>${t('类别')}</th><th>${t('大小')}</th><th>${t('文件')}</th></tr></thead><tbody>
        ${entries.map(e => `<tr>
          <td><input type="checkbox" class="st-item" data-name="${escapeHtml(e.name)}" ${canPick(e) && e.defaultSelected !== false ? 'checked' : ''} ${canPick(e) ? '' : 'disabled'} /></td>
          <td>${escapeHtml(e.name)}</td>
          <td>${e.category === 'safe' ? t('安全缓存') : e.category === 'stateful' ? t('历史日志') : escapeHtml(e.category)}</td>
          <td>${fmtBytes(e.bytes)}</td>
          <td>${fmtTokens(e.fileCount)}</td>
        </tr>`).join('')}
      </tbody></table>
      <div style="display:flex;gap:12px;align-items:center;margin-top:12px;">
        <button class="btn primary" id="st-clear">${t('清理所选')}</button>
        <span style="font-size:12px;color:var(--fg-muted);">${t('回收仓:')}${escapeHtml(scan.trashDir ?? '')}${scan.usingFallbackTrash ? ' · ' + (langIsEn() ? 'fallback local' : '已回退本地') : ''}</span>
      </div>
      ${snapshots.length ? `<h2 style="margin-top:20px;">${t('清理快照')}</h2>${stSnapshotTable(snapshots)}` : ''}`;
    const clearBtn = el('st-clear');
    if (clearBtn) clearBtn.onclick = () => runWithSpinner('st-clear', async () => {
      const names = [...root.querySelectorAll('.st-item:checked')].map(c => c.dataset.name);
      if (!names.length) throw new Error(t('请至少勾选一个要清理的项目'));
      const totalBytes = entries.filter(e => names.includes(e.name)).reduce((n, e) => n + (e.bytes ?? 0), 0);
      if (!window.confirm(`${t('将把')}${names.length} ${t('个项目(共')}${fmtBytes(totalBytes)}${t(')移入回收仓快照,随时可恢复。\n请确认已退出 Antigravity。继续?')}`)) return;
      const result = await invoke('maintenance_clear', { token: scan.token, names });
      stFlash(`${langIsEn() ? 'Cleaned' : '已清理'} ${fmtBytes(result.clearedBytes)} · ${result.moved} ${langIsEn() ? 'item(s) · snapshot ' : '个项目 · 快照 '}${result.snapshotId || '—'}${langIsEn() ? ' (restorable below)' : '(可在下方恢复)'}`);
      await renderStorageScan();
    });
    bindRestoreButtons(renderStorageScan);
  }

  el('st-scan').onclick = () => runWithSpinner('st-scan', renderStorageScan);
  el('st-history').onclick = () => runWithSpinner('st-history', renderStorageHistory);
  await renderStorageScan();
}
