// AntigravityBox — About 页面模块（环境信息、SHA-256 校验更新器与致谢）。
import { invoke, escapeHtml } from '../common.js';
import { t } from '../i18n.js';

const updateState = { lastCheck: null, downloaded: null };

export function describeUpdateStatus(up, langIsEn) {
  if (!up || typeof up !== 'object') return '';
  if (up.status === 'available') return `${escapeHtml(t('发现新版本'))}: v${escapeHtml(up.latestVersion ?? '')}`;
  if (up.status === 'up-to-date') {
    const cur = up.currentVersion ? ` (v${escapeHtml(up.currentVersion)})` : '';
    return `${escapeHtml(t('当前已是最新版本'))}${cur}`;
  }
  if (up.status === 'no-repo') return langIsEn() ? 'Update source not configured' : '未配置更新源';
  if (up.status === 'no-asset') return langIsEn() ? 'No Windows installer in latest release' : '最新 Release 无 Windows 安装包';
  return langIsEn() ? 'Update check failed' : '检查更新失败';
}

export async function renderAboutPage({ state, el, langIsEn, runWithSpinner }) {
  const root = el('page-about');
  let boxVersion = '';
  try { boxVersion = (await invoke('box_version')).version ?? ''; } catch {}
  const cfg = state.config ?? {};
  const up = updateState.lastCheck;
  root.innerHTML = `
    <h1>${t('关于')}</h1>
    <p class="page-sub">AntigravityBox v${escapeHtml(boxVersion || up?.currentVersion || '0.3.0')}</p>
    <div class="card">
      <table>
        <tr><td>${t('检测到的 Antigravity 版本')}</td><td>${escapeHtml(state.status?.appVersion ?? t('未知'))}</td></tr>
        <tr><td>${t('应用架构')}</td><td>${escapeHtml(state.status?.appArchitecture ?? '')}</td></tr>
        <tr><td>${t('Antigravity 安装目录')}</td><td>${escapeHtml(state.status?.appPath ?? '')}</td></tr>
        <tr><td>${t('Antigravity 数据目录')}</td><td>${escapeHtml(state.status?.profile ?? '')}</td></tr>
        <tr><td>${t('会话数据目录')}</td><td>${escapeHtml(state.status?.geminiDir ?? '')}</td></tr>
        <tr><td>${t('OAuth 客户端')}</td><td>${state.status?.oauthClientConfigured ? t('已配置(支持后台静默续期)') : t('未配置(不影响日常使用)')}</td></tr>
      </table>
    </div>
    <div class="card">
      <h2>${t('检查更新')}</h2>
      <div class="setting-row" style="border-bottom:none;">
        <div class="info">
          <div class="title" id="up-status">${up ? describeUpdateStatus(up, langIsEn) : (cfg.updateRepo ? escapeHtml(t('尚未检查')) : escapeHtml(t('更新源(GitHub 仓库)')) + ': —')}</div>
          <div class="desc" id="up-notes">${up?.notes ? escapeHtml(up.notes) : escapeHtml(t('自动检查更新') + ': ' + (cfg.updateAutoCheck ? (langIsEn() ? 'on' : '开') : (langIsEn() ? 'off' : '关')))}</div>
          ${up?.assetName ? `<div class="desc" id="up-asset">${escapeHtml(up.assetName)}</div>` : ''}
          ${Array.isArray(up?.noteLines) && up.noteLines.length ? `<ul class="release-notes">${up.noteLines.map(l => `<li>${escapeHtml(l?.text ?? '')}</li>`).join('')}</ul>` : ''}
        </div>
        <div class="actions" style="display:flex;gap:8px;">
          ${updateState.downloaded?.ok ? `<button class="btn primary" id="up-install">${t('安装更新')}</button>` : ''}
          ${up?.status === 'available' && !updateState.downloaded?.ok ? `<button class="btn primary" id="up-download">${t('下载并校验…')}</button>` : ''}
          <button class="btn" id="up-check">${t('检查更新')}</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('自动检查更新')}</div><div class="desc">${t('每 24 小时静默检查一次新版本(默认关,保持零打扰)')}</div></div>
        <label class="switch"><input type="checkbox" id="cfg-upd-auto" ${cfg.updateAutoCheck ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="setting-row">
        <div class="info"><div class="title">${t('更新源(GitHub 仓库)')}</div><div class="desc">${t('已锁定官方发布仓库（严格校验 SHA-256 与签名完整性）')}</div></div>
        <input type="text" id="cfg-upd-repo" value="${escapeHtml(cfg.updateRepo ?? 'kkgace/antigravity-box')}" readonly style="width:220px;opacity:0.85;" />
      </div>
    </div>
    <div class="card">
      <h2>${t('致谢')}</h2>
      <div style="font-size:13px;color:var(--fg-muted);line-height:1.8;">
        ${langIsEn()
          ? 'This project is a port of <a href="#" data-link="https://github.com/Enzoo404/gravitybox">Enzoo404/gravitybox</a> (MIT License), reimplemented for the Windows platform. Not affiliated with Google / Antigravity.'
          : '本项目基于 <a href="#" data-link="https://github.com/Enzoo404/gravitybox">Enzoo404/gravitybox</a>(MIT License)的架构与核心逻辑移植,针对 Windows 平台重新实现桌面壳与平台适配层。与 Google / Antigravity 官方无任何从属关系。'}
      </div>
    </div>`;

  for (const a of root.querySelectorAll('[data-link]')) {
    a.onclick = e => { e.preventDefault(); window.agbox.openExternal(a.dataset.link); };
  }
  el('up-check').onclick = () => runWithSpinner('up-check', async () => {
    updateState.lastCheck = await invoke('update_check', { force: true });
    await renderAboutPage({ state, el, langIsEn, runWithSpinner });
  });
  const dl = el('up-download');
  if (dl) dl.onclick = () => runWithSpinner('up-download', async () => {
    updateState.downloaded = await invoke('update_download');
    if (!updateState.downloaded.ok) throw new Error(updateState.downloaded.error ?? 'download failed');
    await renderAboutPage({ state, el, langIsEn, runWithSpinner });
  });
  const inst = el('up-install');
  if (inst) inst.onclick = () => runWithSpinner('up-install', async () => {
    const r = await invoke('update_install');
    if (!r.ok) throw new Error(r.error ?? 'install failed');
  });
  el('cfg-upd-auto').onchange = async () => {
    await invoke('config_set', { patch: { updateAutoCheck: el('cfg-upd-auto').checked } });
    state.config = await invoke('config_get');
  };
}
