/**
 * AntigravityBox — 更新检查与校验安装模块（Electron 入口薄封装）。
 * 核心逻辑与安全校验（仓库白名单、路径穿越防护、HTTPS 域白名单、体积上限、私有目录、
 * 安装前二次严格 SHA-256 与 Windows Authenticode 完整性校验）均由 `update-core.ts` 实现。
 * 说明：未签名官方包（NotSigned）在通过仓库白名单与双重 SHA-256 后允许安装；签名无效/被篡改/吊销一律阻断。
 */
import { app } from 'electron';
import {
  autoCheckIfDueCore,
  checkForUpdateCore,
  downloadAndVerifyUpdateCore,
  formatReleaseNoteLines,
  installPendingUpdateCore,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  type DownloadedUpdate,
  type ReleaseNoteLine,
  type UpdateCheckResult,
} from './update-core.js';

export {
  formatReleaseNoteLines,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  type DownloadedUpdate,
  type ReleaseNoteLine,
  type UpdateCheckResult,
};

export async function checkForUpdate(repo: string, currentVersion: string, force = false): Promise<UpdateCheckResult> {
  return checkForUpdateCore(repo, currentVersion, force);
}

/** 下载安装包和 .sha256 校验文件并核对摘要与签名，保存到私有状态子目录等待安装。 */
export async function downloadAndVerifyUpdate(repo: string): Promise<DownloadedUpdate> {
  return downloadAndVerifyUpdateCore(repo, { currentVersion: app.getVersion() });
}

/** 复核 SHA-256 与签名后以分离进程启动已校验的安装程序并退出当前应用以便 NSIS 替换文件。 */
export async function installPendingUpdate(): Promise<{ ok: boolean; error?: string }> {
  return installPendingUpdateCore({
    quitApp: () => {
      setTimeout(() => app.quit(), 500);
    },
  });
}

/** 自动检查更新入口（24 小时周期，仅在用户开启时触发）。 */
export async function autoCheckIfDue(repo: string, currentVersion: string, enabled: boolean): Promise<UpdateCheckResult | null> {
  return autoCheckIfDueCore(repo, currentVersion, enabled);
}
