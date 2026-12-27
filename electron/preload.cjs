const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agbox', {
  invoke: (command, payload) => ipcRenderer.invoke('agbox:invoke', command, payload),
  openExternal: (url) => ipcRenderer.invoke('agbox:openExternal', url),
  revealPath: (p) => ipcRenderer.invoke('agbox:revealPath', p),
  theme: () => ipcRenderer.invoke('agbox:theme'),
  getAutostart: () => ipcRenderer.invoke('agbox:getAutostart'),
  setAutostart: (enabled) => ipcRenderer.invoke('agbox:setAutostart', enabled),
  openMainWindow: () => ipcRenderer.invoke('agbox:openMainWindow'),
  quitApp: () => ipcRenderer.invoke('agbox:quitApp'),
  // 文件导出（JSON/CSV/Markdown）：主进程弹系统保存对话框后落盘，支持透传文件筛选器。
  exportJson: (defaultName, content, filter) => ipcRenderer.invoke('agbox:exportJson', defaultName, content, filter),
  // HUD 引擎状态推送（主进程 → 渲染层单向广播）。
  onHudStatus: (callback) => {
    const listener = (_event, status) => { try { callback(status); } catch { /* 渲染层异常不回流主进程 */ } };
    ipcRenderer.on('agbox:hud-status', listener);
    return () => ipcRenderer.removeListener('agbox:hud-status', listener);
  },
  // 全局隐私脱敏状态推送（Ctrl+Shift+M 或任意窗口切换后同步到所有窗口）。
  onPrivacyMask: (callback) => {
    const listener = (_event, enabled) => { try { callback(Boolean(enabled)); } catch { /* 渲染层异常不回流主进程 */ } };
    ipcRenderer.on('agbox:privacy-mask', listener);
    return () => ipcRenderer.removeListener('agbox:privacy-mask', listener);
  },
  // 一键安全切号重连流阶段进度推送（主进程 → 渲染层单向广播）。
  onSwitchFlowStatus: (callback) => {
    const listener = (_event, status) => { try { callback(status); } catch { /* 渲染层异常不回流主进程 */ } };
    ipcRenderer.on('agbox:switch-flow-status', listener);
    return () => ipcRenderer.removeListener('agbox:switch-flow-status', listener);
  },
  // Agent 智能提醒推送（主进程 → 渲染层单向广播，仅含脱敏元信息）。
  onAgentAlert: (callback) => {
    const listener = (_event, alert) => { try { callback(alert); } catch { /* 渲染层异常不回流主进程 */ } };
    ipcRenderer.on('agbox:agent-alert', listener);
    return () => ipcRenderer.removeListener('agbox:agent-alert', listener);
  },
  // 快捷 Prompt 片段浮窗唤起事件（主进程 → 浮窗渲染层单向通知）。
  onPromptPickerOpen: (callback) => {
    const listener = (_event, ctx) => { try { callback(ctx || {}); } catch { /* 渲染层异常不回流主进程 */ } };
    ipcRenderer.on('agbox:prompt-picker-open', listener);
    return () => ipcRenderer.removeListener('agbox:prompt-picker-open', listener);
  },
});
