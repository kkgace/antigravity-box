import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  AccountSwitchService,
  PERSONAL_EMAIL_DOMAINS,
  classifyAccountKind,
  isPersonalEmailDomain,
  nextRows,
} from '../dist/core/account-switch.js';
import { AccountsManager } from '../dist/core/accounts.js';
import {
  ANTIGRAVITY_VSCDB_KEYS,
  decodeOauthTokenTopicPayload,
} from '../dist/core/upstream/state-vscdb-schema.js';
import {
  SafeLocalFileReadError,
  importAccountsFromJsonWithHost,
  mapWin32SafeReadErrorCode,
  readSafeLocalFile,
  setWindowsFileOwnerCheckerForTest,
  setWindowsSafeFileReaderForTest,
} from '../dist/core/account-backup.js';
import { Win32HelperError } from '../dist/core/platform/index.js';
import {
  acquireProcessLease,
  isLockOwnerMismatch,
  setProcessIdentityQueryForTest,
} from '../dist/core/process-lock.js';
import {
  GOOGLE_THEME_PLUGIN_DIR,
  getGoogleThemePluginStatus,
  installGoogleThemePlugin,
  uninstallGoogleThemePlugin,
} from '../dist/core/skin-plugin.js';
import { Controller } from '../dist/core/controller.js';
import {
  CacheMaintenance,
  setMaintenanceDirectoryOwnerCheckerForTest,
} from '../dist/core/maintenance.js';
import { movePathPreferSameVolume } from '../dist/core/maintenance-journal.js';
import {
  assertAllowedPricingFeedUrl,
  executeRemotePricingSync,
} from '../dist/core/usage-pricing.js';
import { DEFAULT_PRICING_FEED_URLS } from '../dist/core/pricing.js';
import {
  clearLiveEndpointCache,
  extractCsrfTokenFromCommand,
  probeLiveLanguageServerOnce,
} from '../dist/core/account-probe.js';
import { applicationTarget, resolveBundleLayout } from '../dist/core/application-target.js';
import { groupToQuotaGroup, modelQuotaFromNormalized } from '../dist/core/account-quota.js';
import { bt } from '../dist/core/i18n.js';

function makeFakeAccount(email, overrides = {}) {
  const token = {
    access_token: 'ya29.access-token',
    refresh_token: '1//0g-refresh-token',
    expires_in: 3600,
    expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
    token_type: 'Bearer',
    email,
    project_id: null,
    oauth_client_key: null,
    is_gcp_tos: false,
    id_token: null,
    ...(overrides.token ?? {}),
  };
  return {
    id: overrides.id ?? 'acc-test-1',
    email,
    name: overrides.name ?? 'Test User',
    token,
    device_profile: { machine_id: 'm1', mac_machine_id: 'm2', dev_device_id: 'd1', sqm_id: 's1' },
    quota: null,
    disabled: false,
    protected_models: [],
    validation_blocked: false,
    created_at: 1700000000,
    last_used: 1700000000,
    custom_label: null,
  };
}

test('L-06: 个人邮箱域白名单扩充且优先以 is_gcp_tos 元数据为准', () => {
  for (const domain of [
    'icloud.com',
    'proton.me',
    'protonmail.com',
    'foxmail.com',
    '126.com',
    'yahoo.com',
    'live.com',
    'me.com',
    'yeah.net',
    'sina.com',
    'gmail.com',
    'outlook.com',
    'hotmail.com',
    'qq.com',
    '163.com',
  ]) {
    assert.equal(PERSONAL_EMAIL_DOMAINS.has(domain), true, `${domain} 应在个人邮箱域名白名单内`);
    assert.equal(isPersonalEmailDomain(`Alice@${domain.toUpperCase()}`), true);
  }
  assert.equal(isPersonalEmailDomain('alice@acme-enterprise.io'), false);

  // 元数据 is_gcp_tos 显式布尔值优先于邮箱域名
  assert.equal(
    classifyAccountKind({ email: 'corp-on-gmail@gmail.com', token: { is_gcp_tos: true } }),
    'organization',
  );
  assert.equal(
    classifyAccountKind({ email: 'personal-on-custom@my-domain.dev', token: { is_gcp_tos: false } }),
    'personal',
  );

  // 缺失 is_gcp_tos 元数据时回退至个人域名白名单
  assert.equal(
    classifyAccountKind({ email: 'user@icloud.com', token: {} }),
    'personal',
  );
  assert.equal(
    classifyAccountKind({ email: 'user@proton.me', token: {} }),
    'personal',
  );
  assert.equal(
    classifyAccountKind({ email: 'user@foxmail.com', token: {} }),
    'personal',
  );
  assert.equal(
    classifyAccountKind({ email: 'user@acme-enterprise.io', token: {} }),
    'organization',
  );

  // nextRows 编码的 OAuth Topic 行遵循上述分类
  const orgOnGmail = makeFakeAccount('corp@gmail.com', { token: { is_gcp_tos: true } });
  const orgRows = nextRows({}, orgOnGmail);
  const decodedOrg = decodeOauthTokenTopicPayload(orgRows[ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN]);
  assert.equal(decodedOrg?.isGcpTos, true);

  const personalOnIcloud = makeFakeAccount('me@icloud.com', { token: { is_gcp_tos: undefined } });
  const personalRows = nextRows({}, personalOnIcloud);
  const decodedPersonal = decodeOauthTokenTopicPayload(personalRows[ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN]);
  assert.equal(decodedPersonal?.isGcpTos, false);
});

test('M-03: 切号/回滚收窄 BEGIN IMMEDIATE 写锁窗口、防并发重入，且宿主刷新凭据时转为 recovery-required 并可安全清除', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'agbox-m03-switch-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const stateDir = join(baseDir, 'state');
  const profileDir = join(baseDir, 'profile');
  const dbDir = join(profileDir, 'User', 'globalStorage');
  await mkdir(dbDir, { recursive: true });
  const dbPath = join(dbDir, 'state.vscdb');
  await writeFile(dbPath, 'mock-sqlite-file', 'utf8');

  const manager = new AccountsManager(stateDir);
  await manager.init();
  const accA = await manager.upsertAccount({
    email: 'alpha@icloud.com',
    name: 'Alpha',
    accessToken: 'ya29.alpha',
    refreshToken: '1//0g-alpha-refresh',
    expiresIn: 3600,
    isGcpTos: false,
  });
  const accB = await manager.upsertAccount({
    email: 'beta@proton.me',
    name: 'Beta',
    accessToken: 'ya29.beta',
    refreshToken: '1//0g-beta-refresh',
    expiresIn: 3600,
    isGcpTos: false,
  });

  // 1) 验证写锁窗口内无 keychain/guardStopped 外部调用
  const events = [];
  let inWriteTx = false;
  let storeRows = {};
  let storedKeychain = null;

  const mockKeychain = {
    payloadEncoding: 'raw',
    async readPassword() {
      events.push({ op: 'keychain.read', inWriteTx });
      return storedKeychain;
    },
    async writePassword(_s, _a, value) {
      events.push({ op: 'keychain.write', inWriteTx });
      storedKeychain = value;
    },
    async deletePassword() {
      events.push({ op: 'keychain.delete', inWriteTx });
      storedKeychain = null;
    },
  };

  const mockDatabaseFactory = () => {
    let staged = null;
    return {
      async readRows() {
        events.push({ op: 'db.readRows', inWriteTx });
        return { ...storeRows };
      },
      async begin() {
        inWriteTx = true;
        staged = { ...storeRows };
        events.push({ op: 'db.begin', inWriteTx });
      },
      async rows() {
        return { ...(staged ?? storeRows) };
      },
      async replace(next) {
        events.push({ op: 'db.replace', inWriteTx });
        staged = { ...next };
      },
      async finish(commit) {
        events.push({ op: commit ? 'db.commit' : 'db.rollback', inWriteTx });
        if (commit && staged) storeRows = { ...staged };
        inWriteTx = false;
      },
      async close() {
        inWriteTx = false;
      },
    };
  };

  let runningGate = null;
  const switcher = new AccountSwitchService(manager, {
    stateDir,
    profile: profileDir,
    keychain: mockKeychain,
    credentialProtector: null,
    isRunning: async () => {
      events.push({ op: 'guardStopped', inWriteTx });
      if (runningGate) await runningGate;
      return false;
    },
    databaseFactory: mockDatabaseFactory,
  });

  const switched = await switcher.switchAccount(accB.id);
  assert.equal(switched.switchedTo, 'beta@proton.me');
  assert.equal(
    events.some(e => (e.op.startsWith('keychain.') || e.op === 'guardStopped') && e.inWriteTx),
    false,
    'BEGIN IMMEDIATE 写锁持有期间不得调用钥匙串或进程检查',
  );

  // 2) 防并发重入保护
  let releaseGate;
  runningGate = new Promise(r => { releaseGate = r; });
  const firstSwitch = switcher.switchAccount(accA.id);
  await assert.rejects(() => switcher.switchAccount(accB.id), new RegExp(bt('switch.err.busy')));
  releaseGate();
  runningGate = null;
  await firstSwitch;

  // 3) 回滚期宿主重启并刷新凭据：转为 recovery-required + 清晰指引，并允许用户显式清除恢复记录解除卡死
  let isRunningCall = 0;
  const raceSwitcher = new AccountSwitchService(manager, {
    stateDir,
    profile: profileDir,
    keychain: mockKeychain,
    credentialProtector: null,
    isRunning: async () => {
      isRunningCall += 1;
      // 第 1 次（入口）与第 2 次（写钥匙串前）未运行；第 3 次（写完钥匙串与文件后）模拟宿主突然拉起并刷新凭据
      if (isRunningCall >= 3) {
        storedKeychain = JSON.stringify({ refreshedByRestartedHost: true });
        return true;
      }
      return false;
    },
    databaseFactory: mockDatabaseFactory,
  });

  await assert.rejects(
    () => raceSwitcher.switchAccount(accB.id),
    /重启并刷新了本地凭据|recovery-required/,
  );

  const info = await raceSwitcher.recoveryInfo();
  assert.equal(info.available, true);
  assert.equal(info.status, 'recovery-required');
  assert.equal(info.recoveryRequired, true);
  assert.equal(info.recoveryReason, 'host_credential_refresh');
  assert.ok(typeof info.recoveryGuidance === 'string' && info.recoveryGuidance.includes('Antigravity'));

  // 允许在确认 digest 后清除 recovery-required 记录，避免永久死锁
  const cleared = await raceSwitcher.clearRecovery(info.digest);
  assert.equal(cleared.message, bt('switch.msg.recovery_cleared'));
  const afterClear = await raceSwitcher.recoveryInfo();
  assert.equal(afterClear.available, false);
});

test('M-04: Windows 安全读取错误码统一映射为 unsafe_file，且批量导入不重复触发单文件属主校验', async (t) => {
  for (const code of ['UNSAFE_FILE', 'REPARSE_POINT', 'NOT_REGULAR_FILE', 'OWNER_MISMATCH', 'OWNER_CHECK_FAILED']) {
    assert.equal(mapWin32SafeReadErrorCode(code), 'unsafe_file');
  }
  assert.equal(mapWin32SafeReadErrorCode('FILE_TOO_LARGE'), 'file_too_large');
  assert.equal(mapWin32SafeReadErrorCode('OPEN_FAILED'), 'unreadable');

  t.after(() => {
    setWindowsSafeFileReaderForTest(null);
    setWindowsFileOwnerCheckerForTest(null);
  });

  for (const code of ['REPARSE_POINT', 'NOT_REGULAR_FILE', 'OWNER_MISMATCH', 'OWNER_CHECK_FAILED']) {
    setWindowsSafeFileReaderForTest(async () => {
      throw new Win32HelperError(code, `simulated ${code}`);
    });
    await assert.rejects(
      () => readSafeLocalFile('C:\\fake\\sample.json', 1024),
      err => err instanceof SafeLocalFileReadError && err.reasonCode === 'unsafe_file',
      `${code} 必须映射为 SafeLocalFileReadError('unsafe_file')`,
    );
  }

  // 批量目录导入：对目录仅做一次目录级属主校验，对 3 个候选 JSON 文件各仅调用一次安全文件读取（避免 N×2 进程风暴）
  const tempRoot = await mkdtemp(join(tmpdir(), 'agbox-m04-backup-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const stateDir = join(tempRoot, 'state');
  const importDir = join(tempRoot, 'imports');
  await mkdir(importDir, { recursive: true });

  const fileA = join(importDir, 'a.json');
  const fileB = join(importDir, 'b.json');
  const fileBad = join(importDir, 'c-reparse.json');
  await writeFile(fileA, JSON.stringify({ email: 'a@icloud.com', refresh_token: '1//0g-a' }), 'utf8');
  await writeFile(fileB, JSON.stringify({ email: 'b@proton.me', refresh_token: '1//0g-b' }), 'utf8');
  await writeFile(fileBad, JSON.stringify({ email: 'bad@icloud.com', refresh_token: '1//0g-bad' }), 'utf8');

  const ownerCheckCalls = [];
  const safeReadCalls = [];
  setWindowsFileOwnerCheckerForTest(async p => {
    ownerCheckCalls.push(p);
    return true;
  });
  setWindowsSafeFileReaderForTest(async p => {
    safeReadCalls.push(p);
    if (p === fileBad) {
      throw new Win32HelperError('REPARSE_POINT', 'ancestor_reparse');
    }
    return readFile(p);
  });

  const manager = new AccountsManager(stateDir);
  await manager.init();
  const res = await importAccountsFromJsonWithHost(manager.createBackupHost(), [importDir]);
  assert.equal(res.imported, 2);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].source, fileBad);
  assert.equal(res.skipped[0].reason, bt('accounts.import.err.unsafe_file'));
  assert.deepEqual(ownerCheckCalls, [importDir], '仅目录本身需前置属主校验，候选文件不重复调用 verifyWindowsEntryOwned');
  assert.deepEqual(safeReadCalls.sort(), [fileA, fileB, fileBad].sort());
});

test('M-05: 进程锁记录 execPath 与 processStartTime，Windows PID 复用时安全自动回收', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agbox-m05-lock-'));
  t.after(() => {
    setProcessIdentityQueryForTest(null);
    return rm(dir, { recursive: true, force: true });
  });

  assert.equal(
    isLockOwnerMismatch(
      { execPath: 'C:\\App\\AntigravityBox.exe', processStartTime: 1000 },
      { alive: true, sameUser: true, exePath: 'C:\\App\\AntigravityBox.exe', creationTime: 1000 },
    ),
    false,
  );
  assert.equal(
    isLockOwnerMismatch(
      { execPath: 'C:\\App\\AntigravityBox.exe', processStartTime: 1000 },
      { alive: true, sameUser: true, exePath: 'C:\\App\\AntigravityBox.exe', creationTime: 2000 },
    ),
    true,
  );
  assert.equal(
    isLockOwnerMismatch(
      { execPath: 'C:\\App\\AntigravityBox.exe', processStartTime: 1000 },
      { alive: true, sameUser: true, exePath: 'C:\\Windows\\System32\\svchost.exe', creationTime: 1000 },
    ),
    true,
  );
  assert.equal(
    isLockOwnerMismatch(
      { execPath: 'C:\\App\\AntigravityBox.exe', processStartTime: 1000 },
      { alive: true, sameUser: false, exePath: '', creationTime: null },
    ),
    true,
  );

  // 1) 正常加锁写入 processStartTime 与 execPath
  const SELF_START_TIME = 133800000000000000;
  setProcessIdentityQueryForTest(async pid => ({
    alive: pid === process.pid,
    sameUser: true,
    exePath: process.execPath,
    creationTime: SELF_START_TIME,
  }));

  const lockPath = join(dir, 'test.lock');
  const lease = await acquireProcessLease(lockPath, 1000);
  try {
    const payload = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.equal(payload.pid, process.pid);
    assert.equal(payload.execPath, process.execPath);
    assert.equal(payload.processStartTime, SELF_START_TIME);

    // 同一活跃进程持锁（身份匹配但 nonce 不同）时绝不误抢
    await assert.rejects(() => acquireProcessLease(lockPath, 120, 'LOCK_BUSY'), /LOCK_BUSY/);
  } finally {
    await lease.release();
  }

  // 2) 模拟崩溃遗留锁：PID 恰好被当前存活进程复用，但启动时间已不同 -> 自动回收陈旧锁
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      nonce: 'crashed-old-nonce',
      execPath: process.execPath,
      processStartTime: SELF_START_TIME - 99999,
    }),
    'utf8',
  );
  const reclaimedLease = await acquireProcessLease(lockPath, 1000, 'LOCK_BUSY');
  try {
    const afterReclaim = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.notEqual(afterReclaim.nonce, 'crashed-old-nonce');
    assert.equal(afterReclaim.processStartTime, SELF_START_TIME);
  } finally {
    await reclaimedLease.release();
  }

  // 3) 模拟崩溃遗留锁：PID 被无关可执行程序复用 -> 自动回收陈旧锁
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      nonce: 'crashed-other-exe',
      execPath: 'C:\\Program Files\\OtherApp\\other.exe',
      processStartTime: SELF_START_TIME,
    }),
    'utf8',
  );
  const reclaimedExeLease = await acquireProcessLease(lockPath, 1000, 'LOCK_BUSY');
  await reclaimedExeLease.release();
});

test('M-11: skin-plugin 校验 geminiDir 根目录重解析点，Controller 不再静默吞掉 skinRuntime 加载失败', async (t) => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'agbox-m11-skin-'));
  t.after(() => rm(rootTmp, { recursive: true, force: true }));

  // 1) geminiDir 自身为目录联接（Junction / Symlink）时必须拒绝安装/卸载且状态返回未安装
  const realGemini = join(rootTmp, 'real-gemini');
  const linkGemini = join(rootTmp, 'link-gemini');
  await mkdir(realGemini, { recursive: true });
  await installGoogleThemePlugin(realGemini);
  const sentinelPath = join(realGemini, 'config', 'plugins', GOOGLE_THEME_PLUGIN_DIR, 'plugin.json');
  const beforeSentinel = await readFile(sentinelPath, 'utf8');
  await symlink(realGemini, linkGemini, 'junction');

  const statusViaLink = await getGoogleThemePluginStatus(linkGemini);
  assert.equal(statusViaLink.installed, false, '根目录为重解析点时状态检测必须拒绝并返回 installed=false');
  await assert.rejects(() => installGoogleThemePlugin(linkGemini), /符号链接/);
  await assert.rejects(() => uninstallGoogleThemePlugin(linkGemini), /符号链接/);
  assert.equal(await readFile(sentinelPath, 'utf8'), beforeSentinel, '拒绝卸载后真实目标文件必须完好无损');

  // 2) Controller.loadSkinRuntime 失败时记录结构化警告并在状态快照暴露降级原因
  const warnings = [];
  const published = [];
  const controller = new Controller({
    appPath: '/unused',
    profile: '/unused',
    geminiDir: realGemini,
    hudEnabled: false,
    skinEnabled: false,
    readSkinRuntime: async () => {
      throw new Error('ENOENT: missing dist/core/skin.js');
    },
    onWarning: w => warnings.push(w),
    onStatus: st => published.push(st),
  });

  await controller.configureSkin(true);
  const snap = controller.snapshot();
  assert.equal(snap.skinEnabled, true);
  assert.equal(snap.skinDegraded, true);
  assert.match(snap.skinRuntimeError ?? '', /missing dist\/core\/skin\.js/);
  assert.ok(snap.errors.some(e => e.startsWith('skin_runtime_degraded:')));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'SKIN_RUNTIME_LOAD_FAILED');
  assert.ok(published.some(st => st.skinDegraded === true));

  // 关闭皮肤增强后清除降级错误状态
  await controller.configureSkin(false);
  const clearedSnap = controller.snapshot();
  assert.equal(clearedSnap.skinEnabled, false);
  assert.equal(clearedSnap.skinDegraded, false);
  assert.equal(clearedSnap.skinRuntimeError, null);
  assert.equal(clearedSnap.errors.some(e => e.startsWith('skin_runtime_degraded:')), false);
});

test('M-14: maintenance restore 拒绝非目录父路径与非法属主，且 movePathPreferSameVolume 优先同卷原子重命名并阻断跨卷符号链接', async (t) => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'agbox-m14-maint-'));
  t.after(() => {
    setMaintenanceDirectoryOwnerCheckerForTest(null);
    return rm(rootTmp, { recursive: true, force: true });
  });

  const profile = join(rootTmp, 'profile');
  const trash = join(rootTmp, 'trash');
  const partCache = join(profile, 'Partitions', 'tenant-a', 'Cache', 'Cache_Data');
  await mkdir(partCache, { recursive: true });
  await writeFile(join(partCache, 'chunk.bin'), 'cached-bytes', 'utf8');

  const maint = new CacheMaintenance(profile, trash, async () => false, {
    browserRunning: async () => false,
  });

  const scanned = await maint.scan();
  const cleared = await maint.clear(scanned.token, ['PartitionsCache']);
  assert.equal(cleared.moved, 1);
  const snapshotId = basename(cleared.restorePath);

  // 1) 将父目录段 tenant-a 替换为普通文件（非目录、非符号链接） -> restore 预检必须拒绝
  const tenantParent = join(profile, 'Partitions', 'tenant-a');
  await rm(tenantParent, { recursive: true, force: true });
  await writeFile(tenantParent, 'i-am-a-regular-file-not-a-dir', 'utf8');
  await assert.rejects(
    () => maint.restore(snapshotId),
    new RegExp(bt('maintenance.err.tx_parent_mismatch')),
  );

  // 2) 还原正常父目录，但模拟 Windows 属主校验不通过 -> restore 预检必须拒绝
  await rm(tenantParent, { force: true });
  await mkdir(tenantParent, { recursive: true });
  setMaintenanceDirectoryOwnerCheckerForTest(async () => false);
  await assert.rejects(
    () => maint.restore(snapshotId),
    new RegExp(`${bt('maintenance.err.tx_root_mismatch')}|${bt('maintenance.err.tx_parent_mismatch')}`),
  );
  setMaintenanceDirectoryOwnerCheckerForTest(null);

  // 3) 恢复正常条件后 restore 成功
  const restored = await maint.restore(snapshotId);
  assert.equal(restored.ok, true);
  assert.equal(await readFile(join(partCache, 'chunk.bin'), 'utf8'), 'cached-bytes');

  // 4) movePathPreferSameVolume: 同卷走单次原子 rename，不触发 cp/rm
  const sameSrc = join(rootTmp, 'same-src.txt');
  const sameDst = join(rootTmp, 'same-dst.txt');
  await writeFile(sameSrc, 'hello', 'utf8');
  let cpCalls = 0;
  let rmCalls = 0;
  await movePathPreferSameVolume(sameSrc, sameDst, {
    cpFn: () => { cpCalls += 1; },
    rmFn: () => { rmCalls += 1; },
  });
  assert.equal(cpCalls, 0);
  assert.equal(rmCalls, 0);
  assert.equal(await readFile(sameDst, 'utf8'), 'hello');

  // 5) 模拟跨卷 EXDEV 时若源目录内夹带符号链接/联接，必须拒绝复制且目的路径干净
  const xdevSrc = join(rootTmp, 'xdev-src');
  const outsideDir = join(rootTmp, 'outside');
  const xdevDst = join(rootTmp, 'xdev-dst');
  await mkdir(xdevSrc, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'secret.txt'), 'do-not-copy', 'utf8');
  await symlink(outsideDir, join(xdevSrc, 'evil-link'), 'junction');

  await assert.rejects(
    () =>
      movePathPreferSameVolume(xdevSrc, xdevDst, {
        renameFn: () => {
          const err = new Error('EXDEV');
          err.code = 'EXDEV';
          throw err;
        },
      }),
    new RegExp(bt('maintenance.journal.err.symlink')),
  );
});

test('L-03: assertAllowedPricingFeedUrl 与 executeRemotePricingSync 默认拒绝 loopback HTTP，仅显式 allowLoopback=true 放行', async (t) => {
  // 默认配置拒绝本地回环 HTTP/HTTPS
  assert.throws(
    () => assertAllowedPricingFeedUrl('http://127.0.0.1:8787/pricing.json'),
    new RegExp(bt('pricing.err.https_trusted_only')),
  );
  assert.throws(
    () => assertAllowedPricingFeedUrl('http://localhost:8787/pricing.json'),
    new RegExp(bt('pricing.err.https_trusted_only')),
  );
  assert.throws(
    () => assertAllowedPricingFeedUrl('https://127.0.0.1:8787/pricing.json'),
    new RegExp(bt('pricing.err.https_trusted_only')),
  );

  // 官方 HTTPS 仓库源默认放行
  assert.equal(assertAllowedPricingFeedUrl(DEFAULT_PRICING_FEED_URLS[0]), DEFAULT_PRICING_FEED_URLS[0]);

  // 显式 allowLoopback: true 放行测试用回环源
  assert.equal(
    assertAllowedPricingFeedUrl('http://127.0.0.1:8787/pricing.json', { allowLoopback: true }),
    'http://127.0.0.1:8787/pricing.json',
  );

  // executeRemotePricingSync 默认拒绝回环源，不发起请求
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2026-12-27', prices: {} }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tempDir = await mkdtemp(join(tmpdir(), 'agbox-l03-pricing-'));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(tempDir, { recursive: true, force: true });
  });

  const state = {
    lastRemoteSyncAt: 0,
    lastSyncSuccess: false,
    lastCheckAt: 0,
    lastCheckSuccess: false,
    nextAutoSyncAt: 0,
    lastSyncError: null,
    lastSyncedSourceUrl: '',
    lastSyncedVersion: '',
  };
  const blockedRes = await executeRemotePricingSync({
    candidateUrls: [`http://127.0.0.1:${port}/feed.json`],
    remotePricingCachePath: join(tempDir, 'remote.json'),
    pricingSyncStatePath: join(tempDir, 'sync.json'),
    state,
    now: Date.now(),
    force: true,
  });
  assert.equal(blockedRes.synced, false);
  assert.equal(hits, 0, '默认 allowLoopback=false 时绝不向本地回环 HTTP 发起请求');

  const allowedRes = await executeRemotePricingSync({
    candidateUrls: [`http://127.0.0.1:${port}/feed.json`],
    remotePricingCachePath: join(tempDir, 'remote.json'),
    pricingSyncStatePath: join(tempDir, 'sync.json'),
    state,
    now: Date.now(),
    force: true,
    allowLoopback: true,
  });
  assert.equal(allowedRes.synced, true);
  assert.equal(hits, 1);
});

test('L-04: extractCsrfTokenFromCommand 正确解包双引号/单引号，且本机探测透传 quotaSummaryError', async () => {
  assert.equal(extractCsrfTokenFromCommand('language_server.exe --csrf_token="tok-dq-123" --port 1234'), 'tok-dq-123');
  assert.equal(extractCsrfTokenFromCommand('language_server.exe --csrf_token "tok-dq-space"'), 'tok-dq-space');
  assert.equal(extractCsrfTokenFromCommand("language_server.exe --csrf_token='tok-sq-456'"), 'tok-sq-456');
  assert.equal(extractCsrfTokenFromCommand('language_server.exe "--csrf_token=tok-wrapped-789"'), 'tok-wrapped-789');
  assert.equal(extractCsrfTokenFromCommand('language_server.exe --csrf_token=plain-000'), 'plain-000');
  assert.equal(extractCsrfTokenFromCommand('language_server.exe --csrf_token=""'), null);
  assert.equal(extractCsrfTokenFromCommand('language_server.exe --other_csrf_token="nope"'), null);

  clearLiveEndpointCache();
  const target = applicationTarget('stable', 'C:\\Program Files\\Antigravity');
  const expectedLsExe = resolveBundleLayout(target.appPath).languageServerPath;
  const fakeLs = [
    {
      pid: 4242,
      exePath: expectedLsExe,
      cmdLine: `"${expectedLsExe}" --csrf_token="tok-live-1"`,
      ports: [51234],
      csrfToken: null,
      creationTime: 100,
      attachedToUi: true,
    },
  ];
  const mappers = { modelQuotaFromNormalized, groupToQuotaGroup };

  // 1) RetrieveUserQuotaSummary 返回 HTTP 503 -> 透传至 refresh_state.error
  const resHttpErr = await probeLiveLanguageServerOnce(
    target,
    async (url) => {
      if (String(url).includes('GetUserStatus')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ userStatus: { email: 'probe@icloud.com', name: 'Probe User' } }),
        };
      }
      return { ok: false, status: 503, json: async () => ({}) };
    },
    { forceRefresh: true, lsInspectImpl: async () => fakeLs },
    mappers,
  );
  assert.ok(resHttpErr);
  assert.equal(resHttpErr.email, 'probe@icloud.com');
  assert.equal(resHttpErr.quota.refresh_state.error, 'HTTP 503');

  // 2) RetrieveUserQuotaSummary 超时抛出 -> 透传 timeout
  const resTimeout = await probeLiveLanguageServerOnce(
    target,
    async (url) => {
      if (String(url).includes('GetUserStatus')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ userStatus: { email: 'probe@icloud.com', name: 'Probe User' } }),
        };
      }
      throw new Error('RPC timeout after 2200ms');
    },
    { forceRefresh: true, lsInspectImpl: async () => fakeLs },
    mappers,
  );
  assert.ok(resTimeout);
  assert.equal(resTimeout.quota.refresh_state.error, 'timeout');

  // 3) RetrieveUserQuotaSummary 成功 -> refresh_state.error 不存在
  const resOk = await probeLiveLanguageServerOnce(
    target,
    async (url) => {
      if (String(url).includes('GetUserStatus')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ userStatus: { email: 'probe@icloud.com', name: 'Probe User' } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ groups: [] }) };
    },
    { forceRefresh: true, lsInspectImpl: async () => fakeLs },
    mappers,
  );
  assert.ok(resOk);
  assert.equal(resOk.quota.refresh_state.error, undefined);
});
