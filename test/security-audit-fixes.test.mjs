import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  BLOCKED_REVEAL_EXTENSIONS,
  isTrustedRendererUrl,
  validateRevealPath,
} from '../dist/electron/security.js';
import {
  checkForUpdateCore,
  downloadAndVerifyUpdateCore,
  installPendingUpdateCore,
  isSafeInstallerAssetName,
  resetUpdateStateForTest,
  resolveAllowedUpdateRepo,
  validateGitHubHttpsUrl,
} from '../dist/electron/update-core.js';
import {
  handleAccountExportBackup,
  handleAccountImportJson,
  handleAccountImportLocalScan,
  handleAccountScanLocal,
} from '../dist/electron/ipc-account-guards.js';
import { AccountSwitchService } from '../dist/core/account-switch.js';
import { AccountsManager } from '../dist/core/accounts.js';
import { MockKeychainAdapter, WindowsCredentialManagerAdapter } from '../dist/core/account-keychain.js';
import { clearBundleCache, inspectBundle, isTrustedGooglePublisher } from '../dist/core/discovery.js';
import { resolveBundleLayout } from '../dist/core/application-target.js';
import {
  clearLiveEndpointCache,
  probeLiveLanguageServerOnce,
  sortWin32LanguageServerCandidates,
} from '../dist/core/account-probe.js';
import { Win32HelperError } from '../dist/windows/errors.js';
import { resolvePowerShellExe, runPowerShell } from '../dist/windows/shell.js';
import {
  queryWin32ProcessIdentity,
  readWin32SafeFile,
  verifyWin32Authenticode,
} from '../dist/windows/peb-env.js';
import { isDpapiEnvelope, protectStringDpapi, unprotectStringDpapi } from '../dist/windows/dpapi.js';
import { moveToRecycleBin, normalizeRecycleBinLimit } from '../dist/windows/trash.js';
import { WindowsCredentialAdapter } from '../dist/windows/keyring.js';
import { Backend } from '../dist/electron/backend.js';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const bytes = Buffer.isBuffer(body)
    ? body
    : typeof body === 'string'
      ? Buffer.from(body, 'utf8')
      : Buffer.from(JSON.stringify(body), 'utf8');
  return new Response(bytes, { status, headers });
}

// ============================================================================
// C-01: agbox:revealPath 路径白名单、扩展名黑名单、UNC/符号链接拦截与来源帧校验
// ============================================================================
test('C-01: validateRevealPath 放行白名单内合法文件/目录并阻断越界、脚本、UNC 与符号链接', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-c01-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const allowedRoot = join(sandbox, 'allowed');
  const outsideRoot = join(sandbox, 'outside');
  await mkdir(allowedRoot, { recursive: true });
  await mkdir(outsideRoot, { recursive: true });

  const safeJson = join(allowedRoot, 'config.json');
  const evilBat = join(allowedRoot, 'evil.bat');
  const evilExe = join(allowedRoot, 'payload.exe');
  const outsideTxt = join(outsideRoot, 'secret.txt');
  await writeFile(safeJson, '{}', 'utf8');
  await writeFile(evilBat, '@echo pwned\r\n', 'utf8');
  await writeFile(evilExe, 'MZ', 'utf8');
  await writeFile(outsideTxt, 'secret', 'utf8');

  // 白名单内目录与普通文件放行
  const okDir = await validateRevealPath(allowedRoot, [allowedRoot]);
  assert.equal(okDir.ok, true);
  const okFile = await validateRevealPath(safeJson, [allowedRoot]);
  assert.equal(okFile.ok, true);

  // 白名单外路径拒绝
  const outRes = await validateRevealPath(outsideTxt, [allowedRoot]);
  assert.equal(outRes.ok, false);

  // 可执行文件/脚本/快捷方式拒绝
  assert.equal(BLOCKED_REVEAL_EXTENSIONS.has('.exe'), true);
  assert.equal(BLOCKED_REVEAL_EXTENSIONS.has('.ps1'), true);
  assert.equal(BLOCKED_REVEAL_EXTENSIONS.has('.lnk'), true);
  assert.equal((await validateRevealPath(evilBat, [allowedRoot])).ok, false);
  assert.equal((await validateRevealPath(evilExe, [allowedRoot])).ok, false);

  // UNC 与设备路径、相对路径、控制字符拒绝
  assert.equal((await validateRevealPath('\\\\attacker\\share\\evil.exe', [allowedRoot])).ok, false);
  assert.equal((await validateRevealPath('\\\\?\\C:\\Windows\\System32\\cmd.exe', [allowedRoot])).ok, false);
  assert.equal((await validateRevealPath('relative/path.txt', [allowedRoot])).ok, false);
  assert.equal((await validateRevealPath(`${safeJson}\0.txt`, [allowedRoot])).ok, false);

  // 目录联接 / 符号链接逃逸拒绝（Windows 下 junction 无需管理员权限）
  const junctionPath = join(allowedRoot, 'escape-link');
  await symlink(outsideRoot, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await validateRevealPath(junctionPath, [allowedRoot])).ok, false);
  assert.equal((await validateRevealPath(join(junctionPath, 'secret.txt'), [allowedRoot])).ok, false);

  // IPC 渲染器来源帧校验
  const rendererRoot = join(sandbox, 'renderer');
  await mkdir(rendererRoot, { recursive: true });
  const indexFile = join(rendererRoot, 'index.html');
  await writeFile(indexFile, '<html></html>', 'utf8');
  assert.equal(isTrustedRendererUrl(pathToFileURL(indexFile).href, rendererRoot), true);
  assert.equal(isTrustedRendererUrl('https://evil.example/index.html', rendererRoot), false);
  assert.equal(isTrustedRendererUrl(pathToFileURL(outsideTxt).href, rendererRoot), false);
  assert.equal(isTrustedRendererUrl(undefined, rendererRoot), false);
});

// ============================================================================
// C-02: 自动更新链路全流程加固
// ============================================================================
test('C-02: 更新仓库白名单、资产名防穿越与 HTTPS GitHub 域名校验', () => {
  assert.equal(resolveAllowedUpdateRepo('kkgace/antigravity-box'), 'kkgace/antigravity-box');
  assert.equal(resolveAllowedUpdateRepo('KKGACE/Antigravity-Box'), 'kkgace/antigravity-box');
  assert.equal(resolveAllowedUpdateRepo('evil/antigravity-box'), null);
  assert.equal(resolveAllowedUpdateRepo('kkgace/antigravity-box/../../other'), null);
  assert.equal(resolveAllowedUpdateRepo(''), null);

  assert.equal(isSafeInstallerAssetName('AntigravityBox-Setup-0.2.5-x64.exe'), true);
  assert.equal(isSafeInstallerAssetName('..\\..\\evil.exe'), false);
  assert.equal(isSafeInstallerAssetName('dir/AntigravityBox-Setup-0.2.5-x64.exe'), false);
  assert.equal(isSafeInstallerAssetName('AntigravityBox-Setup-0.2.5-x64.exe.bat'), false);

  const hosts = new Set(['github.com', 'objects.githubusercontent.com']);
  assert.doesNotThrow(() => validateGitHubHttpsUrl('https://github.com/kkgace/antigravity-box/releases', hosts));
  assert.throws(() => validateGitHubHttpsUrl('http://github.com/kkgace/antigravity-box/releases', hosts));
  assert.throws(() => validateGitHubHttpsUrl('https://evil.example/setup.exe', hosts));
  assert.throws(() => validateGitHubHttpsUrl('https://user:pass@github.com/kkgace/antigravity-box', hosts));
});

test('C-02: checkForUpdate / downloadAndVerifyUpdate / installPendingUpdate 防篡改、防重定向劫持、私有目录与签名强校验', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-c02-'));
  t.after(() => {
    resetUpdateStateForTest();
    return rm(sandbox, { recursive: true, force: true });
  });

  // 1. 非官方仓库直接拒绝（不发起任何网络请求）
  const badRepoCheck = await checkForUpdateCore('attacker/fork', '0.2.4', true, {
    fetchImpl: async () => { throw new Error('should not fetch'); },
  });
  assert.equal(badRepoCheck.status, 'no-repo');
  assert.match(badRepoCheck.notes ?? '', /官方仓库/);

  // 2. 路径穿越资产名被过滤（no-asset）
  const traversalCheck = await checkForUpdateCore('kkgace/antigravity-box', '0.2.4', true, {
    fetchImpl: async () => makeResponse({
      tag_name: 'v0.3.0',
      assets: [
        {
          name: '..\\..\\Windows\\Temp\\AntigravityBox-Setup-0.3.0-x64.exe',
          browser_download_url: 'https://github.com/kkgace/antigravity-box/releases/download/v0.3.0/evil.exe',
          size: 100,
        },
      ],
    }),
  });
  assert.equal(traversalCheck.status, 'no-asset');

  // 3. 合法 Release -> 重定向至非 GitHub 域名时阻断
  const installerBytes = Buffer.from('MZ-mock-installer-binary-content-0.3.0', 'utf8');
  const installerSha = sha256Hex(installerBytes);
  const mockReleaseBody = {
    tag_name: 'v0.3.0',
    assets: [
      {
        name: 'AntigravityBox-Setup-0.3.0-x64.exe',
        browser_download_url: 'https://github.com/kkgace/antigravity-box/releases/download/v0.3.0/AntigravityBox-Setup-0.3.0-x64.exe',
        size: installerBytes.length,
      },
      {
        name: 'AntigravityBox-Setup-0.3.0-x64.exe.sha256',
        browser_download_url: 'https://github.com/kkgace/antigravity-box/releases/download/v0.3.0/AntigravityBox-Setup-0.3.0-x64.exe.sha256',
        size: 100,
      },
    ],
  };

  const redirectRes = await downloadAndVerifyUpdateCore('kkgace/antigravity-box', {
    currentVersion: '0.2.4',
    updatesRootDir: join(sandbox, 'updates'),
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('api.github.com')) return makeResponse(mockReleaseBody);
      return new Response(null, { status: 302, headers: { location: 'https://evil.attacker/setup.exe' } });
    },
    verifySignature: async () => ({ valid: true, status: 'Valid', winVerifyTrustStatus: 0, subject: 'CN=Test', issuer: 'CN=CA', thumbprint: 'AA' }),
  });
  assert.equal(redirectRes.ok, false);
  assert.match(redirectRes.error ?? '', /拒绝非官方 GitHub 域名/);

  // 4a. 安装包带签名但被篡改/吊销/不可信（HashMismatch / Revoked / UntrustedRoot）时必须阻断并清理
  for (const badStatus of ['HashMismatch', 'Revoked', 'UntrustedRoot']) {
    const badSigRes = await downloadAndVerifyUpdateCore('kkgace/antigravity-box', {
      currentVersion: '0.2.4',
      updatesRootDir: join(sandbox, 'updates'),
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('api.github.com')) return makeResponse(mockReleaseBody);
        if (s.endsWith('.sha256')) return makeResponse(`${installerSha}  AntigravityBox-Setup-0.3.0-x64.exe\n`);
        return makeResponse(installerBytes);
      },
      verifySignature: async () => ({
        valid: false,
        status: badStatus,
        winVerifyTrustStatus: -2146869232,
        subject: 'CN=Tampered',
        issuer: 'CN=CA',
        thumbprint: 'DEADBEEF',
      }),
    });
    assert.equal(badSigRes.ok, false);
    assert.match(badSigRes.error ?? '', /数字签名校验失败/);
  }

  // 4b. 未签名（NotSigned）官方安装包在通过官方仓库白名单与严格 SHA-256 后允许安装并记录日志
  const unsignedWarnings = [];
  const unsignedAllowedRes = await downloadAndVerifyUpdateCore('kkgace/antigravity-box', {
    currentVersion: '0.2.4',
    updatesRootDir: join(sandbox, 'updates'),
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('api.github.com')) return makeResponse(mockReleaseBody);
      if (s.endsWith('.sha256')) return makeResponse(`${installerSha}  AntigravityBox-Setup-0.3.0-x64.exe\n`);
      return makeResponse(installerBytes);
    },
    verifySignature: async () => ({
      valid: false,
      status: 'NotSigned',
      winVerifyTrustStatus: -2146762496,
      subject: '',
      issuer: '',
      thumbprint: '',
    }),
    warn: (msg) => unsignedWarnings.push(msg),
  });
  assert.equal(unsignedAllowedRes.ok, true, `unsigned official installer should be allowed: ${unsignedAllowedRes.error}`);
  assert.equal(unsignedAllowedRes.sha256, installerSha);
  assert.equal(unsignedWarnings.length, 1);
  assert.match(unsignedWarnings[0], /NotSigned/);

  // 4c. 缺少官方 .sha256 校验文件时必须阻断
  const noShaRes = await downloadAndVerifyUpdateCore('kkgace/antigravity-box', {
    currentVersion: '0.2.4',
    updatesRootDir: join(sandbox, 'updates'),
    fetchImpl: async () => makeResponse({
      tag_name: 'v0.3.0',
      assets: [mockReleaseBody.assets[0]],
    }),
    verifySignature: async () => ({ valid: false, status: 'NotSigned', winVerifyTrustStatus: -2146762496, subject: '', issuer: '', thumbprint: '' }),
  });
  assert.equal(noShaRes.ok, false);
  assert.match(noShaRes.error ?? '', /SHA-256/);

  // 5. 合法签名 + 合法 GitHub 重定向下载至私有 stateDir/updates/<uuid> 子目录
  const dl = await downloadAndVerifyUpdateCore('kkgace/antigravity-box', {
    currentVersion: '0.2.4',
    updatesRootDir: join(sandbox, 'updates'),
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('api.github.com')) return makeResponse(mockReleaseBody);
      if (s.endsWith('.sha256')) return makeResponse(`${installerSha}  AntigravityBox-Setup-0.3.0-x64.exe\n`);
      if (s.startsWith('https://github.com/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/github-production-release-asset/0.3.0/setup.exe' },
        });
      }
      return makeResponse(installerBytes);
    },
    verifySignature: async () => ({ valid: true, status: 'Valid', winVerifyTrustStatus: 0, subject: 'CN=AntigravityBox', issuer: 'CN=CA', thumbprint: 'BB' }),
  });

  assert.equal(dl.ok, true, `downloadAndVerifyUpdateCore failed: ${dl.error}`);
  assert.equal(dl.sha256, installerSha);
  assert.equal(dl.installerPath.startsWith(join(sandbox, 'updates')), true);
  assert.equal(basename(dl.installerPath), 'AntigravityBox-Setup-0.3.0-x64.exe');

  // 6a. 安装前若检测到安装包签名失效（HashMismatch），必须拦截且绝不 spawn
  let spawnedBadSig = false;
  const badSigInstallRes = await installPendingUpdateCore({
    verifySignature: async () => ({
      valid: false,
      status: 'HashMismatch',
      winVerifyTrustStatus: -2146869232,
      subject: 'CN=AntigravityBox',
      issuer: 'CN=CA',
      thumbprint: 'BB',
    }),
    verifyFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false, reason: null }),
    spawnImpl: () => { spawnedBadSig = true; return { unref() {} }; },
    quitApp: () => {},
  });
  assert.equal(badSigInstallRes.ok, false);
  assert.match(badSigInstallRes.error ?? '', /数字签名校验失败/);
  assert.equal(spawnedBadSig, false);

  // 6b. 重新下载未签名官方包，随后安装前文件若遭 TOCTOU 篡改，SHA-256 二次核验必须拦截且绝不 spawn
  const dl2 = await downloadAndVerifyUpdateCore('kkgace/antigravity-box', {
    currentVersion: '0.2.4',
    updatesRootDir: join(sandbox, 'updates'),
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('api.github.com')) return makeResponse(mockReleaseBody);
      if (s.endsWith('.sha256')) return makeResponse(`${installerSha}  AntigravityBox-Setup-0.3.0-x64.exe\n`);
      return makeResponse(installerBytes);
    },
    verifySignature: async () => ({ valid: false, status: 'NotSigned', winVerifyTrustStatus: -2146762496, subject: '', issuer: '', thumbprint: '' }),
    warn: () => {},
  });
  assert.equal(dl2.ok, true);
  await writeFile(dl2.installerPath, Buffer.from('TAMPERED-PAYLOAD', 'utf8'));
  let spawned = false;
  const installRes = await installPendingUpdateCore({
    verifySignature: async () => ({ valid: false, status: 'NotSigned', winVerifyTrustStatus: -2146762496, subject: '', issuer: '', thumbprint: '' }),
    verifyFileOwner: async () => ({ ownedByCurrentUser: true, isReparsePoint: false, reason: null }),
    spawnImpl: () => { spawned = true; return { unref() {} }; },
    quitApp: () => {},
    warn: () => {},
  });
  assert.equal(installRes.ok, false);
  assert.match(installRes.error ?? '', /SHA-256|篡改|中止/);
  assert.equal(spawned, false);
});

// ============================================================================
// H-01: 账号导出/导入/扫描 IPC 禁止渲染进程直传任意路径绕过系统对话框
// ============================================================================
test('H-01: 账号 IPC 守卫拒绝渲染进程直传路径并强制走主进程对话框/内置扫描', async () => {
  const calls = [];
  const backend = {
    importAccountsFromJson: async (paths) => { calls.push(['import', paths]); return { imported: paths.length }; },
    scanLocalAccounts: async (customPaths) => { calls.push(['scan', customPaths]); return { found: true, accounts: [] }; },
    importScannedAccounts: async (customPaths) => { calls.push(['import_scan', customPaths]); return { imported: 0 }; },
    exportAccountsBackup: async (targetPath, confirmed, ids) => { calls.push(['export', targetPath, confirmed, ids]); return { count: 1 }; },
  };
  const dialogs = {
    showOpenDialog: async () => ({ canceled: false, filePaths: ['C:\\Users\\demo\\backup.json'] }),
    showSaveDialog: async () => ({ canceled: false, filePath: 'C:\\Users\\demo\\export.json' }),
  };

  // 渲染进程直传路径一律拒绝
  await assert.rejects(() => handleAccountImportJson({ paths: ['C:\\Windows\\win.ini'] }, backend, dialogs), /不允许直接传入/);
  await assert.rejects(() => handleAccountImportJson({ path: 'C:\\secret.json' }, backend, dialogs), /不允许直接传入/);
  await assert.rejects(() => handleAccountExportBackup({ path: 'C:\\Users\\Public\\stolen.json', confirmed: true }, backend, dialogs), /不允许直接传入/);
  await assert.rejects(() => handleAccountScanLocal({ paths: ['C:\\secret.json'] }, backend), /不允许/);
  await assert.rejects(() => handleAccountImportLocalScan({ files: ['C:\\secret.json'] }, backend), /不允许/);
  assert.equal(calls.length, 0);

  // 正常 UI 调用通过系统对话框与内置白名单扫描完成
  const imp = await handleAccountImportJson({}, backend, dialogs);
  assert.equal(imp.canceled, false);
  const exp = await handleAccountExportBackup({ accountIds: ['acc-1'] }, backend, dialogs);
  assert.equal(exp.canceled, false);
  assert.equal(exp.count, 1);
  await handleAccountScanLocal({}, backend);
  await handleAccountImportLocalScan({}, backend);

  assert.deepEqual(calls, [
    ['import', ['C:\\Users\\demo\\backup.json']],
    ['export', 'C:\\Users\\demo\\export.json', true, ['acc-1']],
    ['scan', undefined],
    ['import_scan', undefined],
  ]);
});

// ============================================================================
// H-02: 切号事务日志与回滚文件 DPAPI 加密与无明文 OAuth 滞留
// ============================================================================
test('H-02: Windows DPAPI 往返加密与 AccountSwitchService 事务日志/回滚文件零明文凭据', async (t) => {
  if (process.platform === 'win32') {
    const plain = 'oauth-refresh-token-中文测试-998877';
    const env = await protectStringDpapi(plain);
    assert.equal(isDpapiEnvelope(env), true);
    assert.equal(env.includes(plain), false);
    const back = await unprotectStringDpapi(env);
    assert.equal(back, plain);
  }

  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-h02-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const stateDir = join(sandbox, 'state');
  const profileDir = join(sandbox, 'profile');
  const geminiDir = join(sandbox, 'gemini');
  await mkdir(stateDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await mkdir(geminiDir, { recursive: true });

  const mgr = new AccountsManager(stateDir);
  const secretRefreshA = 'SUPER_SECRET_REFRESH_ALPHA_123456789';
  const secretAccessA = 'SUPER_SECRET_ACCESS_ALPHA_987654321';
  const secretRefreshB = 'SUPER_SECRET_REFRESH_BETA_123456789';
  const secretAccessB = 'SUPER_SECRET_ACCESS_BETA_987654321';
  await mgr.upsertAccount({ email: 'alpha@example.com', refreshToken: secretRefreshA, accessToken: secretAccessA, expiresIn: 3600 });
  const target = await mgr.upsertAccount({ email: 'beta@example.com', refreshToken: secretRefreshB, accessToken: secretAccessB, expiresIn: 3600 });

  const keychain = new MockKeychainAdapter({ payloadEncoding: 'raw' });
  await keychain.writePassword('antigravity', 'oauth', JSON.stringify({
    email: 'alpha@example.com',
    access_token: secretAccessA,
    refresh_token: secretRefreshA,
  }));

  // 使用可观测的自定义加密器验证所有落盘事务日志与回滚文件都不含明文 OAuth 令牌
  const xorProtector = {
    protect: async (plain) => `enc:v1:${Buffer.from(plain, 'utf8').reverse().toString('base64')}`,
    unprotect: async (blob) => {
      assert.equal(blob.startsWith('enc:v1:'), true);
      return Buffer.from(blob.slice('enc:v1:'.length), 'base64').reverse().toString('utf8');
    },
    hardenPath: async () => {},
  };

  const switcher = new AccountSwitchService(mgr, {
    stateDir,
    profile: profileDir,
    geminiDir,
    keychain,
    credentialProtector: xorProtector,
    isRunning: async () => false,
  });

  const switched = await switcher.switchAccount(target.id);
  assert.ok(switched && typeof switched.message === 'string');

  // 检查磁盘上的事务日志不含明文 refresh_token / access_token
  const journalRaw = await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8');
  assert.equal(journalRaw.includes(secretRefreshA), false);
  assert.equal(journalRaw.includes(secretAccessA), false);
  assert.equal(journalRaw.includes(secretRefreshB), false);
  assert.equal(journalRaw.includes(secretAccessB), false);
  assert.equal(journalRaw.includes('protectedPayload'), true);

  // 执行回滚并验证可正确解密恢复 alpha 凭据，且回滚后状态清理完毕
  const rb = await switcher.rollback();
  assert.ok(rb && typeof rb.message === 'string');
  const restoredKeychain = await keychain.readPassword('antigravity', 'oauth');
  assert.match(restoredKeychain ?? '', new RegExp(secretRefreshA));
  const afterRbJournal = await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8');
  assert.equal(afterRbJournal.includes(secretRefreshA), false);
  assert.equal(afterRbJournal.includes(secretRefreshB), false);
});

// ============================================================================
// H-03 / H-04 / H-05: PowerShell 绝对路径、PEB 安全守卫、ReadSafeFile >3MB 不截断
// ============================================================================
test('H-03/H-04/H-05: PowerShell 绝对路径、超限显式抛 OUTPUT_TRUNCATED、ReadSafeFile >3MB 完整读取', async (t) => {
  if (process.platform !== 'win32') return;

  const psExe = resolvePowerShellExe();
  assert.match(psExe, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);

  // H-05: runPowerShell 超过 maxOutputBytes 时绝不静默截断，而是抛出 Win32HelperError('OUTPUT_TRUNCATED')
  await assert.rejects(
    () => runPowerShell('[Console]::Out.Write(("A" * 65536))', { maxOutputBytes: 4096, timeoutMs: 10_000 }),
    (err) => err instanceof Win32HelperError && err.code === 'OUTPUT_TRUNCATED',
  );

  // H-05: 3.5MB 文件（Base64 约 4.67MB，超过旧版 4MB 截断阈值）必须完整无损读回
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-h05-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const bigFile = join(sandbox, 'large-3.5mb.bin');
  const payload = Buffer.alloc(3_500_000, 0x61);
  payload.write('TAIL-MARKER-END', payload.length - 16, 'utf8');
  await writeFile(bigFile, payload);

  const readRes = await readWin32SafeFile(bigFile, 4_000_000);
  assert.equal(readRes.ok, true, `readWin32SafeFile failed: ${readRes.error}`);
  const decoded = Buffer.from(readRes.contentBase64, 'base64');
  assert.equal(decoded.length, payload.length);
  assert.equal(decoded.subarray(payload.length - 16, payload.length - 1).toString('utf8'), 'TAIL-MARKER-END');

  // H-05: 拒绝 UNC 路径与符号链接
  const uncRes = await readWin32SafeFile('\\\\localhost\\c$\\Windows\\win.ini', 1024);
  assert.equal(uncRes.ok, false);
  const linkDir = join(sandbox, 'linkdir');
  const targetDir = join(sandbox, 'targetdir');
  await mkdir(targetDir, { recursive: true });
  await writeFile(join(targetDir, 'a.txt'), 'hi', 'utf8');
  await symlink(targetDir, linkDir, 'junction');
  const symRes = await readWin32SafeFile(join(linkDir, 'a.txt'), 1024);
  assert.equal(symRes.ok, false);

  // H-03 / H-11: queryWin32ProcessIdentity 精确返回当前进程同用户、exePath 与 creationTime
  const selfId = await queryWin32ProcessIdentity(process.pid);
  assert.ok(selfId);
  assert.equal(selfId.alive, true);
  assert.equal(selfId.sameUser, true);
  assert.equal(selfId.creationTime > 0, true);
  assert.equal(selfId.exePath.toLowerCase(), resolve(process.execPath).toLowerCase());
});

// ============================================================================
// H-06: windows/trash.ts 边界校验与中文/重解析点安全处理
// ============================================================================
test('H-06: recycleBin limit 规范化与中文不存在路径/重解析点同步返回 false', async (t) => {
  assert.equal(normalizeRecycleBinLimit(undefined), 50);
  assert.equal(normalizeRecycleBinLimit(-5), 50);
  assert.equal(normalizeRecycleBinLimit(1), 1);
  assert.equal(normalizeRecycleBinLimit(99999), 500);
  assert.equal(normalizeRecycleBinLimit(42.9), 42);

  if (process.platform !== 'win32') return;
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-h06-缓存-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  // 不存在的中文路径同步返回 false（不再假报 true）
  const missingZh = join(sandbox, 'GravityBox-缓存-不存在.txt');
  assert.equal(await moveToRecycleBin(missingZh), false);

  // 重解析点拒绝进入回收站（抛出 TRASH_FAILED，绝不删除链接目标）
  const realDir = join(sandbox, '真实目录');
  const juncDir = join(sandbox, '联接目录');
  await mkdir(realDir, { recursive: true });
  await symlink(realDir, juncDir, 'junction');
  await assert.rejects(
    () => moveToRecycleBin(juncDir),
    (err) => err instanceof Win32HelperError && err.code === 'TRASH_FAILED',
  );
});

// ============================================================================
// H-07: 主窗/托盘窗销毁保护与 renderer/tray.js 无自毁 window.close()
// ============================================================================
test('H-07: electron/main.ts 与 renderer/tray.js 具备窗口关闭保护，杜绝二次唤起崩溃', async () => {
  const [mainSrc, trayJs] = await Promise.all([
    readFile(new URL('../electron/main.ts', import.meta.url), 'utf8'),
    readFile(new URL('../renderer/tray.js', import.meta.url), 'utf8'),
  ]);
  assert.match(mainSrc, /getAliveMainWindow/);
  assert.match(mainSrc, /getAliveTrayWindow/);
  assert.match(mainSrc, /win\.on\('closed',\s*\(\)\s*=>\s*\{\s*if\s*\(mainWindow === win\)\s*mainWindow = null;/);
  assert.match(mainSrc, /win\.on\('close',\s*\(event\)\s*=>\s*\{[\s\S]*?!isQuitting[\s\S]*?event\.preventDefault\(\)/);
  assert.equal(trayJs.includes('window.close()'), false);
  assert.match(trayJs, /finally\s*\{\s*btn\.disabled\s*=\s*false;\s*\}/);
});

// ============================================================================
// H-08: Backend CacheMaintenance 接入 archiveDatabases、系统回收站与 Windows 浏览器检测
// ============================================================================
test('H-08: Backend 正确配置 CacheMaintenance（启用系统回收站、fallbackTrashDir 与 archiveDatabases）且锁定 updateRepo', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-h08-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const backend = new Backend({
    stateDir: join(sandbox, 'state'),
    geminiDir: join(sandbox, 'gemini'),
    target: {
      appPath: join(sandbox, 'Antigravity'),
      profile: join(sandbox, 'profile'),
      label: 'Antigravity',
    },
  });

  // H-08: 检查内部 CacheMaintenance 未被显式 trash 参数关闭系统回收站，且接入了 archiveDatabases 回调
  const maint = backend.maintenance;
  assert.equal(typeof maint.options.archiveDatabases, 'function');
  assert.equal(typeof maint.options.onMutated, 'function');
  if (process.platform === 'win32') {
    assert.equal(maint.useSystemTrash, true);
  }
  assert.match(maint.options.fallbackTrashDir, /maintenance-trash$/);

  // C-02: Backend.savePreferences 拒绝非官方 updateRepo
  await assert.rejects(() => backend.savePreferences({ updateRepo: 'attacker/evil-repo' }), /官方更新仓库/);
  const cfg = await backend.config();
  assert.equal(cfg.updateRepo, 'kkgace/antigravity-box');
});

// ============================================================================
// H-09: core/discovery.ts Windows Authenticode 校验
// ============================================================================
test('H-09: Windows inspectBundle 执行 Authenticode 签名与 Google 发布者校验', async (t) => {
  assert.equal(isTrustedGooglePublisher('CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US'), true);
  assert.equal(isTrustedGooglePublisher('CN=Google Inc, O=Google Inc, C=US'), true);
  assert.equal(isTrustedGooglePublisher('CN=Evil Corp, O=Evil Corp, C=US'), false);
  assert.equal(isTrustedGooglePublisher(''), false);

  if (process.platform !== 'win32') return;

  // 实测 WinVerifyTrust：当前 node.exe 有合法嵌入式 PE 签名；临时伪造文件无签名
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-h09-'));
  t.after(() => {
    clearBundleCache();
    return rm(sandbox, { recursive: true, force: true });
  });

  const nodeSig = await verifyWin32Authenticode(process.execPath);
  assert.equal(nodeSig.valid, true);
  assert.equal(nodeSig.status, 'Valid');

  const fakeBundle = join(sandbox, 'Antigravity');
  await mkdir(join(fakeBundle, 'resources', 'app'), { recursive: true });
  await writeFile(join(fakeBundle, 'Antigravity.exe'), 'not-a-signed-pe', 'utf8');
  // 构造最小合法 ASAR 归档（含 package.json）
  const pkgBytes = Buffer.from(JSON.stringify({ version: '2.43.1' }), 'utf8');
  const headerStr = JSON.stringify({
    files: { 'package.json': { size: pkgBytes.length, offset: '0' } },
  });
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const paddedLen = Math.ceil(headerBuf.length / 4) * 4;
  const headerPadded = Buffer.alloc(paddedLen, 0);
  headerBuf.copy(headerPadded);
  const pre = Buffer.alloc(16);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(paddedLen + 8, 4);
  pre.writeUInt32LE(paddedLen + 4, 8);
  pre.writeUInt32LE(headerBuf.length, 12);
  await writeFile(join(fakeBundle, 'resources', 'app.asar'), Buffer.concat([pre, headerPadded, pkgBytes]));

  const fakeSig = await verifyWin32Authenticode(join(fakeBundle, 'Antigravity.exe'));
  assert.equal(fakeSig.valid, false);

  // 未签名 bundle 被 inspectBundle 拒绝
  clearBundleCache();
  await assert.rejects(
    () => inspectBundle(fakeBundle),
    /TeamID|signature/i,
  );

  // 注入非 Google 签名也被拒绝
  clearBundleCache();
  await assert.rejects(
    () => inspectBundle(fakeBundle, {
      verifySignature: async () => ({
        valid: true,
        status: 'Valid',
        winVerifyTrustStatus: 0,
        subject: 'CN=Untrusted Vendor, O=Untrusted Vendor',
        issuer: 'CN=CA',
        thumbprint: '11',
      }),
    }),
    /TeamID|signature/i,
  );

  // 注入合法 Google 签名则通过
  clearBundleCache();
  const okInfo = await inspectBundle(fakeBundle, {
    verifySignature: async () => ({
      valid: true,
      status: 'Valid',
      winVerifyTrustStatus: 0,
      subject: 'CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US',
      issuer: 'CN=DigiCert',
      thumbprint: '22',
    }),
  });
  assert.equal(okInfo.version, '2.43.1');
  assert.equal(okInfo.legacyPatch, false);
});

// ============================================================================
// H-10: Windows CredMan 2560B 结构化报错、CredDelete 失败不吞错与 payloadEncoding
// ============================================================================
test('H-10: WindowsCredentialAdapter payloadEncoding、2560B 结构化超限与 CredDelete 失败上抛', async () => {
  const calls = [];
  let deleteMode = 'OK';
  const lowLevel = new WindowsCredentialAdapter({
    invokeFn: async (op, args) => {
      calls.push([op, args]);
      if (op === 'delete') return deleteMode;
      return 'OK';
    },
  });
  assert.equal(lowLevel.payloadEncoding, 'raw');

  // >2560 字节抛出 Win32HelperError('PAYLOAD_TOO_LARGE')
  const oversized = 'x'.repeat(2600);
  await assert.rejects(
    () => lowLevel.writePassword('antigravity', 'oauth', oversized),
    (err) => err instanceof Win32HelperError && err.code === 'PAYLOAD_TOO_LARGE',
  );

  // 上层 WindowsCredentialManagerAdapter 的 payloadEncoding 必须为 'raw'，且对 >2560B 抛出明确错误
  const upper = new WindowsCredentialManagerAdapter();
  assert.equal(upper.payloadEncoding, 'raw');
  await assert.rejects(() => upper.writePassword('antigravity', 'oauth', oversized), /2560|凭据|credential|payload/i);

  // CredDelete 返回 NOT_FOUND (1168) -> 幂等返回 { deleted: false } 且 deletePassword 不抛错
  deleteMode = 'NOT_FOUND';
  const missing = await lowLevel.deletePasswordWithStatus('antigravity', 'oauth');
  assert.deepEqual(missing, { deleted: false });
  await assert.doesNotReject(() => lowLevel.deletePassword('antigravity', 'oauth'));

  // CredDelete 返回 ERR:5 (Access Denied) -> 必须抛 Win32HelperError('CRED_DELETE_FAILED')，绝不吞错
  deleteMode = 'ERR:5';
  await assert.rejects(
    () => lowLevel.deletePassword('antigravity', 'oauth'),
    (err) => err instanceof Win32HelperError && err.code === 'CRED_DELETE_FAILED',
  );
});

// ============================================================================
// H-11: cachedLiveEndpoint 校验防 PID 复用/端口重绑 & 多 language_server 匹配
// ============================================================================
test('H-11: 多 language_server 优选主 UI 实例，且 PID 复用/端口重绑时绝不复用缓存 CSRF', async (t) => {
  t.after(() => clearLiveEndpointCache());

  // 1. 多实例排序：attachedToUi > creationTime > pid
  const sorted = sortWin32LanguageServerCandidates([
    { pid: 300, creationTime: 2000, attachedToUi: false },
    { pid: 100, creationTime: 1000, attachedToUi: true },
    { pid: 200, creationTime: 1500, attachedToUi: true },
  ]);
  assert.deepEqual(sorted.map(x => x.pid), [200, 100, 300]);

  if (process.platform !== 'win32') return;

  // 2. 端到端验证 cachedLiveEndpoint 校验：
  //    第一轮命中 PID 1001 (creationTime=1000, port=41234)；
  //    第二轮模拟 PID 1001 被新进程复用（creationTime 变为 9999）-> 必须失效缓存并重新发现新进程，绝不向旧端口发旧 CSRF！
  clearLiveEndpointCache();
  let phase = 1;
  const sentRequests = [];
  const fakeTarget = {
    appPath: 'C:\\Antigravity',
    profile: 'C:\\Users\\demo\\AppData\\Roaming\\Antigravity',
    label: 'Antigravity',
    dataDirectoryName: 'antigravity',
  };
  const expectedLsExe = resolveBundleLayout(fakeTarget.appPath).languageServerPath;

  const mockIdentity = async (pid) => {
    if (pid === 1001) {
      return {
        alive: true,
        sameUser: true,
        exePath: expectedLsExe,
        creationTime: phase === 1 ? 1000 : 9999, // phase 2 模拟 PID 复用
      };
    }
    if (pid === 2002) {
      return {
        alive: true,
        sameUser: true,
        exePath: expectedLsExe,
        creationTime: 5000,
      };
    }
    return null;
  };

  const mockPortOwner = async (port) => {
    if (port === 41234) return [{ pid: 1001, exePath: expectedLsExe, localAddress: '127.0.0.1', port: 41234 }];
    if (port === 45678) return [{ pid: 2002, exePath: expectedLsExe, localAddress: '127.0.0.1', port: 45678 }];
    return [];
  };

  const mockInspect = async () => {
    if (phase === 1) {
      return [{
        pid: 1001,
        ppid: 10,
        creationTime: 1000,
        attachedToUi: true,
        exePath: expectedLsExe,
        cmdLine: `${expectedLsExe} --csrf_token=TOKEN_OLD_1001`,
        csrfToken: 'TOKEN_OLD_1001',
        ports: [41234],
      }];
    }
    return [{
      pid: 2002,
      ppid: 20,
      creationTime: 5000,
      attachedToUi: true,
      exePath: expectedLsExe,
      cmdLine: `${expectedLsExe} --csrf_token=TOKEN_NEW_2002`,
      csrfToken: 'TOKEN_NEW_2002',
      ports: [45678],
    }];
  };

  const mockFetch = async (url, init) => {
    const parsed = new URL(String(url));
    const port = Number(parsed.port);
    const headers = init?.headers ?? {};
    const token = headers['X-Codeium-Csrf-Token'] ?? headers['x-codeium-csrf-token'];
    sentRequests.push({ phase, port, token });
    return makeResponse({
      userStatus: {
        email: port === 41234 ? 'old@example.com' : 'new@example.com',
        planStatus: { planInfo: { planName: 'Pro' } },
        cascadeModelConfigData: { clientModelConfigs: [] },
      },
    });
  };

  const mappers = {
    modelQuotaFromNormalized: (m) => m,
    groupToQuotaGroup: (g) => g,
  };

  // Phase 1: 建立缓存 (pid=1001, port=41234, token=TOKEN_OLD_1001)
  const res1 = await probeLiveLanguageServerOnce(
    fakeTarget,
    mockFetch,
    {
      allowCacheWithCustomFetch: true,
      lsInspectImpl: mockInspect,
      processIdentityImpl: mockIdentity,
      portOwnerImpl: mockPortOwner,
    },
    mappers,
  );
  assert.equal(res1?.email, 'old@example.com');

  // Phase 2: PID 1001 creationTime 漂移 -> 缓存校验失败，不得再向 41234 发送 TOKEN_OLD_1001
  phase = 2;
  const res2 = await probeLiveLanguageServerOnce(
    fakeTarget,
    mockFetch,
    {
      allowCacheWithCustomFetch: true,
      lsInspectImpl: mockInspect,
      processIdentityImpl: mockIdentity,
      portOwnerImpl: mockPortOwner,
    },
    mappers,
  );
  assert.equal(res2?.email, 'new@example.com');
  const phase2Reqs = sentRequests.filter(r => r.phase === 2);
  assert.equal(phase2Reqs.some(r => r.port === 41234 || r.token === 'TOKEN_OLD_1001'), false);
  assert.equal(phase2Reqs.some(r => r.port === 45678 && r.token === 'TOKEN_NEW_2002'), true);
});
