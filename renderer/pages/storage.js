// AntigravityBox — Storage 页面模块（无损快照清理与回收仓恢复）。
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

export async function renderStoragePage({ el, langIsEn, runWithSpinner }) {
  const root = el('page-storage');
  root.innerHTML = `
    <h1>${t('存储')}</h1>
    <p class="page-sub">${t('可撤回的无损清理 · 快照 + 回收仓,绝不直接抹除')}</p>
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
