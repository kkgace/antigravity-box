import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  probeAgyCliTargets,
  syncAgyCliCredentials,
  rollbackAgyCliSync,
  encodeAgyCliKeychainPayload,
  verifySafeCliTargetPath,
} from '../dist/core/agy-cli-sync.js';
import {
  AccountSwitchFlowOrchestrator,
  isBlockingAntigravityProcess,
} from '../dist/core/account-switch-flow.js';
import {
  computeStandbyCooldownEstimate,
  formatCooldownDuration,
  scoreStandbyCandidate,
  compareStandbyCandidateScores,
} from '../dist/core/account-policy.js';
import { AccountsManager, MockKeychainAdapter } from '../dist/core/accounts.js';
import { AccountSwitchService } from '../dist/core/account-switch.js';
import {
  ConfigStore,
  sanitizeRuntimePreferencesPatch,
  ALLOWED_RUNTIME_PREFERENCE_KEYS,
} from '../dist/electron/config-store.js';
import { Backend } from '../dist/electron/backend.js';
import { buildLaunchDebugPortSpec } from '../dist/windows/lifecycle.js';
import { WINDOWS_CRED_MAX_BYTES } from '../dist/core/account-keychain.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeSampleAccount(id, email, overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id,
    email,
    name: overrides.name ?? email.split('@')[0],
    token: {
      access_token: overrides.accessToken ?? `access-${id}`,
      refresh_token: overrides.refreshToken ?? `refresh-${id}`,
      expires_in: 3600,
      expiry_timestamp: nowSec + 3600,
      token_type: 'Bearer',
      email,
      project_id: overrides.projectId ?? null,
      is_gcp_tos: false,
      id_token: overrides.idToken ?? null,
    },
    device_profile: {
      machine_id: `m-${id}`,
      mac_machine_id: `mm-${id}`,
      dev_device_id: `d-${id}`,
      sqm_id: `s-${id}`,
    },
    quota: overrides.quota ?? null,
    disabled: false,
    protected_models: [],
    validation_blocked: false,
    created_at: nowSec - 7200,
    last_used: nowSec - 600,
    custom_label: null,
  };
}

function makeQuota({ tier = 'PRO', remainingFraction = 0.8, resetTimeIso, observedAtSec }) {
  const nowSec = observedAtSec ?? Math.floor(Date.now() / 1000);
  const pct = Math.round(remainingFraction * 100);
  return {
    models: [
      {
        name: 'gemini-3.8-pro',
        model_id: 'gemini-3.8-pro',
        family: 'gemini',
        percentage: pct,
        percentage_known: true,
        own_percentage: pct,
        own_percentage_known: true,
        own_reset_time: resetTimeIso,
        own_observed_at: nowSec,
        reset_time: resetTimeIso,
      },
    ],
    quota_groups: [
      {
        family: 'gemini',
        display_name: 'Gemini',
        buckets: [
          {
            bucket_id: 'gemini-5h',
            window: '5h',
            remaining_fraction: remainingFraction,
            remaining_fraction_known: true,
            reset_time: resetTimeIso,
            observed_at: nowSec,
            source: 'live',
          },
        ],
      },
    ],
    last_updated: nowSec,
    is_forbidden: false,
    subscription_tier: tier,
    source: 'live',
  };
}

test('P0-2: 完整一键切号重连编排成功路径（五阶段流转 + CLI 联动 + 清缓存重启 + 防并发）', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agb-p02-flow-ok-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(root, 'appdata');
  const appPath = join(root, 'Antigravity');
  await mkdir(join(profileDir, 'User', 'globalStorage'), { recursive: true });
  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await mkdir(appPath, { recursive: true });

  const cliTokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const originalCliJson = JSON.stringify({
    token: { email: 'alpha@gmail.com', refresh_token: 'refresh-alpha', access_token: 'access-alpha' },
    id_token_email: 'alpha@gmail.com',
  }) + '\n';
  await writeFile(cliTokenPath, originalCliJson, 'utf8');

  const manager = new AccountsManager(stateDir);
  const accA = makeSampleAccount('acc-a', 'alpha@gmail.com');
  const accB = makeSampleAccount('acc-b', 'beta@gmail.com');
  await manager.saveAccount(accA);
  await manager.saveAccount(accB);
  await manager.setCurrentAccount(accA.id);

  const keychain = new MockKeychainAdapter({ payloadEncoding: 'raw' });
  const switchService = new AccountSwitchService(manager, {
    stateDir,
    profile: profileDir,
    geminiDir,
    keychain,
    credentialProtector: null,
    isRunning: async () => false,
  });

  // 模拟进程逐步退出：初始 2 个（Antigravity.exe + language_server）→ 1 个 → 0 个 → settle 仍为 0
  const pollSnapshots = [
    [
      { pid: 1001, name: 'Antigravity.exe', path: join(appPath, 'Antigravity.exe') },
      { pid: 1002, name: 'language_server_windows_x64.exe', path: join(appPath, 'resources', 'bin', 'language_server_windows_x64.exe') },
    ],
    [
      { pid: 1002, name: 'language_server_windows_x64.exe', path: join(appPath, 'resources', 'bin', 'language_server_windows_x64.exe') },
    ],
    [],
    [],
  ];
  let pollIdx = 0;
  let quitRequests = 0;
  let endpointCleared = 0;
  let cacheInvalidated = 0;
  let launchedWith = null;
  let switchCalledWith = null;
  let fakeClock = 1_760_000_000_000;
  const observedStages = [];

  const orchestrator = new AccountSwitchFlowOrchestrator(
    {
      appPath,
      stateDir,
      geminiDir,
      appDataDir,
      waitExitTimeoutMs: 5000,
      pollIntervalMs: 50,
      settleDelayMs: 50,
      onProgress: (st) => {
        observedStages.push(st.stage);
      },
    },
    {
      requestGracefulQuit: async () => {
        quitRequests += 1;
        return { requested: 1 };
      },
      listRunningProcesses: async () => {
        const snap = pollSnapshots[Math.min(pollIdx, pollSnapshots.length - 1)];
        pollIdx += 1;
        return snap;
      },
      getAccount: (id) => manager.getAccount(id),
      getRecoveryInfo: () => switchService.recoveryInfo(),
      switchAccount: async (id, target, opts) => {
        switchCalledWith = { id, target, opts };
        return switchService.switchAccount(id, target, opts);
      },
      syncAgyCli: (acc, opts) => syncAgyCliCredentials(acc, { ...opts, credentialProtector: null }),
      clearLiveEndpointCache: () => { endpointCleared += 1; },
      invalidateCaches: () => { cacheInvalidated += 1; },
      buildLaunchOptions: async () => ({ extraArgs: ['--proxy-server=http://127.0.0.1:7890'] }),
      launchWithDebugPort: async (exePath, opts) => {
        launchedWith = buildLaunchDebugPortSpec(exePath, opts);
      },
      sleep: async (ms) => { fakeClock += ms; },
      now: () => fakeClock,
    },
  );

  // 并发防连点验证：流程执行期间再次调用应立即返回 in_flight
  let secondResult = null;
  const firstPromise = orchestrator.execute({
    targetAccountId: accB.id,
    syncAgyCli: true,
    onProgress: (st) => {
      if (st.stage === 'wait_exit' && !secondResult) {
        secondResult = orchestrator.execute({ targetAccountId: accB.id, syncAgyCli: true });
      }
    },
  });

  const result = await firstPromise;
  const concurrentRes = await secondResult;

  assert.equal(concurrentRes.ok, false);
  assert.equal(concurrentRes.reason, 'in_flight');

  assert.equal(result.ok, true);
  assert.equal(result.aborted, false);
  assert.equal(result.switched, true);
  assert.equal(result.relaunched, true);
  assert.equal(result.stage, 'completed');
  assert.equal(result.switchedTo, 'beta@gmail.com');
  assert.equal(quitRequests, 1);
  assert.equal(endpointCleared, 1);
  assert.equal(cacheInvalidated, 1);
  assert.deepEqual(switchCalledWith, { id: accB.id, target: 'all', opts: { syncCli: false } });

  // 验证五阶段顺序完整经历
  for (const expected of ['graceful_quit', 'wait_exit', 'switch', 'sync_cli', 'relaunch', 'completed']) {
    assert.ok(observedStages.includes(expected), `应包含阶段 ${expected}，实际: ${observedStages.join(',')}`);
  }
  assert.ok(observedStages.indexOf('graceful_quit') < observedStages.indexOf('wait_exit'));
  assert.ok(observedStages.indexOf('wait_exit') < observedStages.indexOf('switch'));
  assert.ok(observedStages.indexOf('switch') < observedStages.indexOf('sync_cli'));
  assert.ok(observedStages.indexOf('sync_cli') < observedStages.indexOf('relaunch'));
  assert.ok(observedStages.indexOf('relaunch') < observedStages.indexOf('completed'));

  // 验证重启参数携带 --remote-debugging-port=0
  assert.ok(launchedWith);
  assert.ok(launchedWith.args.includes('--remote-debugging-port=0'));
  assert.ok(launchedWith.args.includes('--proxy-server=http://127.0.0.1:7890'));

  // 验证桌面账号索引与 agy CLI 凭据均已切换至 beta@gmail.com
  const idxAfter = await manager.loadIndex();
  assert.equal(idxAfter.current_account_id, accB.id);
  const cliAfter = JSON.parse(await readFile(cliTokenPath, 'utf8'));
  assert.equal(cliAfter.token.email, 'beta@gmail.com');
  assert.equal(cliAfter.token.refresh_token, 'refresh-acc-b');
  assert.equal(result.cliSync?.status, 'synced');
  assert.equal(result.cliSync?.syncedPaths.length, 1);

  // 进程过滤辅助验证：排除 crashpad 与 agy CLI，保留 Antigravity.exe 与 language_server
  assert.equal(isBlockingAntigravityProcess({ name: 'chrome_crashpad_handler.exe', path: '' }), false);
  assert.equal(isBlockingAntigravityProcess({ name: 'agy.exe', path: '' }), false);
  assert.equal(isBlockingAntigravityProcess({ name: 'Antigravity.exe', path: '' }), true);
  assert.equal(isBlockingAntigravityProcess({ name: 'language_server_windows_x64.exe', path: '' }), true);
});

test('P0-2: 窗口未在超时内退出时绝不强杀并安全中止，不执行切号/CLI同步/重启', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agb-p02-flow-timeout-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const appPath = join(root, 'Antigravity');
  await mkdir(stateDir, { recursive: true });
  await mkdir(appPath, { recursive: true });

  const accB = makeSampleAccount('acc-b', 'beta@gmail.com');
  let quitCalls = 0;
  let switchCalls = 0;
  let cliCalls = 0;
  let launchCalls = 0;
  let fakeClock = 1_760_000_000_000;

  const orchestrator = new AccountSwitchFlowOrchestrator(
    {
      appPath,
      stateDir,
      waitExitTimeoutMs: 1000,
      pollIntervalMs: 250,
    },
    {
      requestGracefulQuit: async () => {
        quitCalls += 1;
        return { requested: 1 };
      },
      // 模拟用户有未保存弹窗阻塞退出，进程始终存在
      listRunningProcesses: async () => [
        { pid: 4041, name: 'Antigravity.exe', path: join(appPath, 'Antigravity.exe') },
      ],
      getAccount: async () => accB,
      switchAccount: async () => {
        switchCalls += 1;
        return { switchedTo: accB.email, message: 'ok' };
      },
      syncAgyCli: async () => {
        cliCalls += 1;
        throw new Error('should not run');
      },
      launchWithDebugPort: async () => {
        launchCalls += 1;
      },
      sleep: async (ms) => { fakeClock += ms; },
      now: () => fakeClock,
    },
  );

  const result = await orchestrator.execute({ targetAccountId: accB.id });

  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(result.switched, false);
  assert.equal(result.relaunched, false);
  assert.equal(result.stage, 'aborted');
  assert.equal(result.reason, 'wait_exit_timeout');
  assert.deepEqual(result.remainingPids, [4041]);
  assert.match(result.message, /未执行强制关闭|手动/);

  assert.equal(quitCalls, 1);
  assert.equal(switchCalls, 0, '超时中止后绝不得执行切号');
  assert.equal(cliCalls, 0, '超时中止后绝不得执行 CLI 同步');
  assert.equal(launchCalls, 0, '超时中止后绝不得执行重启');

  // 源码静态底线核验：core/account-switch-flow.ts（可执行代码）与编译产物均不含任何强杀命令
  const flowSourceRaw = await readFile(join(REPO_ROOT, 'core', 'account-switch-flow.ts'), 'utf8');
  const flowCodeOnly = flowSourceRaw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.equal(/taskkill\s+\/f/i.test(flowCodeOnly), false, '禁止出现 taskkill /F');
  assert.equal(/Stop-Process\s+-Force/i.test(flowCodeOnly), false, '禁止出现 Stop-Process -Force');
  assert.equal(/\.Kill\s*\(/i.test(flowCodeOnly), false, '禁止调用 Process.Kill()');
  assert.equal(/confirmBackgroundExit\s*:\s*true/i.test(flowCodeOnly), false, '禁止后台强杀模式');
});

test('P0-2: agy CLI 存在时原子同步+可撤回备份、缺失时优雅跳过、关闭开关时跳过、拦截重解析点与 2560B 上限', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agb-p02-cli-sync-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const emptyGemini = join(root, 'empty-gemini');
  const emptyAppData = join(root, 'empty-appdata');
  await mkdir(stateDir, { recursive: true });
  await mkdir(emptyGemini, { recursive: true });
  await mkdir(emptyAppData, { recursive: true });

  const accNew = makeSampleAccount('acc-new', 'new@gmail.com', { refreshToken: 'refresh-new-123' });

  // 1) 缺失 agy CLI 文件时优雅跳过，不创建新文件
  const missingRes = await syncAgyCliCredentials(accNew, {
    enabled: true,
    stateDir,
    geminiDir: emptyGemini,
    appDataDir: emptyAppData,
    credentialProtector: null,
  });
  assert.equal(missingRes.status, 'not_found');
  assert.equal(missingRes.syncedPaths.length, 0);
  assert.match(missingRes.message, /未检测到|跳过/);

  // 2) 存在 .gemini 与 %APPDATA% 两处凭据文件时同步 + 备份 + 撤回还原
  const geminiDir = join(root, 'real-gemini');
  const appDataDir = join(root, 'real-appdata');
  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await mkdir(join(appDataDir, 'agy'), { recursive: true });
  const path1 = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const path2 = join(appDataDir, 'agy', 'credentials.json');
  const oldContent1 = JSON.stringify({ token: { email: 'old@gmail.com', refresh_token: 'old-r1' }, id_token_email: 'old@gmail.com' }) + '\n';
  const oldContent2 = JSON.stringify({ token: { email: 'old@gmail.com', refresh_token: 'old-r2' }, id_token_email: 'old@gmail.com' }) + '\n';
  await writeFile(path1, oldContent1, 'utf8');
  await writeFile(path2, oldContent2, 'utf8');

  const probeBefore = await probeAgyCliTargets({ geminiDir, appDataDir });
  assert.equal(probeBefore.detected, true);
  assert.equal(probeBefore.safeTargetCount, 2);

  // 2a) 关闭开关时不修改任何文件
  const disabledRes = await syncAgyCliCredentials(accNew, {
    enabled: false,
    stateDir,
    geminiDir,
    appDataDir,
    credentialProtector: null,
  });
  assert.equal(disabledRes.status, 'disabled');
  assert.equal(await readFile(path1, 'utf8'), oldContent1);
  assert.equal(await readFile(path2, 'utf8'), oldContent2);

  // 2b) 开启开关时同步并生成可撤回备份
  const syncedRes = await syncAgyCliCredentials(accNew, {
    enabled: true,
    stateDir,
    geminiDir,
    appDataDir,
    credentialProtector: null,
  });
  assert.equal(syncedRes.status, 'synced');
  assert.equal(syncedRes.syncedPaths.length, 2);
  assert.ok(syncedRes.backupPath);
  assert.equal(JSON.parse(await readFile(path1, 'utf8')).token.email, 'new@gmail.com');
  assert.equal(JSON.parse(await readFile(path2, 'utf8')).token.refresh_token, 'refresh-new-123');

  // 2c) 撤回备份应精确恢复原始内容
  const rollbackRes = await rollbackAgyCliSync({ stateDir, credentialProtector: null });
  assert.equal(rollbackRes.restoredPaths.length, 2);
  assert.equal(rollbackRes.warnings.length, 0);
  assert.equal(await readFile(path1, 'utf8'), oldContent1);
  assert.equal(await readFile(path2, 'utf8'), oldContent2);

  // 3) 重解析点 / NTFS Junction 防护：指向外部敏感目录的 junction 必须被拦截
  const outsideDir = join(root, 'outside-secret');
  const outsideFile = join(outsideDir, 'antigravity-oauth-token');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outsideFile, 'DO_NOT_OVERWRITE', 'utf8');

  const junctionGemini = join(root, 'junction-gemini');
  await mkdir(junctionGemini, { recursive: true });
  const junctionDir = join(junctionGemini, 'antigravity-cli');
  await symlink(outsideDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');

  const verifyBad = await verifySafeCliTargetPath(join(junctionDir, 'antigravity-oauth-token'), junctionGemini);
  assert.equal(verifyBad.safe, false);
  assert.equal(verifyBad.code, 'reparse_point_blocked');

  const blockedRes = await syncAgyCliCredentials(accNew, {
    enabled: true,
    stateDir,
    geminiDir: junctionGemini,
    appDataDir: emptyAppData,
    credentialProtector: null,
  });
  assert.equal(blockedRes.syncedPaths.length, 0);
  assert.ok(blockedRes.warnings.some(w => w.code === 'reparse_point_blocked'));
  assert.equal(await readFile(outsideFile, 'utf8'), 'DO_NOT_OVERWRITE');

  // 4) Windows 凭据管理器 2560 字节硬上限保护
  const largeIdTokenAcc = makeSampleAccount('acc-big-id', 'bigid@gmail.com', {
    idToken: 'x'.repeat(3000),
    refreshToken: 'refresh-compact',
  });
  const trimmedPayload = encodeAgyCliKeychainPayload(largeIdTokenAcc, 'raw');
  assert.ok(Buffer.byteLength(trimmedPayload, 'utf8') <= WINDOWS_CRED_MAX_BYTES);

  const oversizedRefreshAcc = makeSampleAccount('acc-huge', 'huge@gmail.com', {
    refreshToken: 'r'.repeat(3000),
  });
  assert.throws(() => encodeAgyCliKeychainPayload(oversizedRefreshAcc, 'raw'));
});

test('P0-2: 阶段 4 agy CLI 同步失败绝不破坏已提交的桌面切号，仍继续重启并返回告警', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agb-p02-cli-nonfatal-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const appPath = join(root, 'Antigravity');
  await mkdir(stateDir, { recursive: true });
  await mkdir(appPath, { recursive: true });

  const accB = makeSampleAccount('acc-b', 'beta@gmail.com');
  let relaunched = false;

  const orchestrator = new AccountSwitchFlowOrchestrator(
    { appPath, stateDir },
    {
      listRunningProcesses: async () => [],
      getAccount: async () => accB,
      switchAccount: async () => ({ switchedTo: accB.email, message: 'switched' }),
      syncAgyCli: async () => {
        throw new Error('simulated CLI permission denied');
      },
      launchWithDebugPort: async () => {
        relaunched = true;
      },
      clearLiveEndpointCache: () => {},
    },
  );

  const result = await orchestrator.execute({ targetAccountId: accB.id, syncAgyCli: true });
  assert.equal(result.ok, true);
  assert.equal(result.switched, true);
  assert.equal(result.relaunched, true);
  assert.equal(relaunched, true);
  assert.equal(result.cliSync?.status, 'failed');
  assert.ok(result.warnings.some(w => /CLI 同步|simulated CLI permission denied/.test(w)));
});

test('P0-2: 基于 resetTime 的预计已重置 / 剩余冷却倒计时估算与备用号推荐评分排序', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agb-p02-policy-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nowMs = Date.parse('2026-12-27T10:00:00.000Z');
  const nowSec = Math.floor(nowMs / 1000);
  const pastResetIso = new Date(nowMs - 2 * 3600_000).toISOString();       // 2 小时前已过重置时间
  const futureReset2h15m = new Date(nowMs + (2 * 60 + 15) * 60_000).toISOString();
  const futureReset45m = new Date(nowMs + 45 * 60_000).toISOString();

  // 1) formatCooldownDuration 基础验证
  assert.equal(formatCooldownDuration(45 * 60_000), '45m');
  assert.equal(formatCooldownDuration((2 * 60 + 15) * 60_000), '2h 15m');
  assert.equal(formatCooldownDuration(30_000), '<1m');

  // 2) 预计已重置（冷却已过 + 上次采样受限）
  const elapsedAcc = makeSampleAccount('acc-elapsed', 'elapsed@gmail.com', {
    quota: makeQuota({ tier: 'PRO', remainingFraction: 0.0, resetTimeIso: pastResetIso, observedAtSec: nowSec - 6 * 3600 }),
  });
  const elapsedEst = computeStandbyCooldownEstimate(elapsedAcc, { isActive: false, nowMs });
  assert.equal(elapsedEst.state, 'expected_reset');
  assert.equal(elapsedEst.expectedReset, true);
  assert.equal(elapsedEst.recoveredFromDepletion, true);
  assert.match(elapsedEst.summaryLabel, /预计已重置/);

  // 3) 冷却中倒计时估算
  const coolingAcc = makeSampleAccount('acc-cooling', 'cooling@gmail.com', {
    quota: makeQuota({ tier: 'PRO', remainingFraction: 0.4, resetTimeIso: futureReset2h15m, observedAtSec: nowSec - 3600 }),
  });
  const coolingEst = computeStandbyCooldownEstimate(coolingAcc, { isActive: false, nowMs });
  assert.equal(coolingEst.state, 'cooling');
  assert.equal(coolingEst.expectedReset, false);
  assert.equal(coolingEst.cooldownCountdown, '2h 15m');
  assert.match(coolingEst.summaryLabel, /2h 15m/);

  // 4) 推荐评分排序：fresh 高余量 > expected_reset（预计已满额） > 低余量陈旧快照
  const sFresh = scoreStandbyCandidate({
    accountId: 'fresh',
    tierRank: 2,
    evaluationTier: 'fresh',
    remaining: 85,
    earliestResetMs: null,
    cooldown: coolingEst,
    nowMs,
  });
  const sElapsed = scoreStandbyCandidate({
    accountId: 'elapsed',
    tierRank: 2,
    evaluationTier: 'cooldown_elapsed',
    remaining: null,
    earliestResetMs: Date.parse(pastResetIso),
    cooldown: elapsedEst,
    nowMs,
  });
  const sLowSnap = scoreStandbyCandidate({
    accountId: 'lowsnap',
    tierRank: 2,
    evaluationTier: 'snapshot',
    remaining: 40,
    earliestResetMs: null,
    cooldown: coolingEst,
    nowMs,
  });
  const sorted = [sLowSnap, sElapsed, sFresh].sort(compareStandbyCandidateScores);
  assert.deepEqual(sorted.map(s => s.accountId), ['fresh', 'elapsed', 'lowsnap']);

  // 5) 端到端 AccountsManager.selectBestAccount 验证
  const manager = new AccountsManager(root);
  const currentLow = makeSampleAccount('acc-cur', 'current@gmail.com', {
    quota: makeQuota({ tier: 'PRO', remainingFraction: 0.05, resetTimeIso: futureReset2h15m, observedAtSec: nowSec }),
  });
  await manager.saveAccount(currentLow);
  await manager.saveAccount(coolingAcc);
  await manager.saveAccount(elapsedAcc);
  await manager.setCurrentAccount(currentLow.id);
  await manager.setAutoSwitchConfig({
    enabled: true,
    strategy: 'priority',
    reserve_percentage: 10,
    candidate_min_percentage: 30,
    monitored_model: 'all',
  });

  const rec = await manager.selectBestAccount(undefined, { nowMs });
  assert.equal(rec.shouldSwitch, true);
  assert.equal(rec.bestCandidate?.id, elapsedAcc.id, '预计已重置备用号应优先于 40% 陈旧快照');
  assert.match(rec.reason, /预计已重置|重置时间/);

  // 6) 所有备用号均耗尽仍在冷却时，返回最近预计重置倒计时提示
  const depletedSoon = makeSampleAccount('acc-dep-soon', 'soon@gmail.com', {
    quota: makeQuota({ tier: 'PRO', remainingFraction: 0.02, resetTimeIso: futureReset45m, observedAtSec: nowSec }),
  });
  await manager.deleteAccount(coolingAcc.id);
  await manager.deleteAccount(elapsedAcc.id);
  await manager.saveAccount(depletedSoon);

  const recNone = await manager.selectBestAccount(undefined, { nowMs });
  assert.equal(recNone.shouldSwitch, false);
  assert.equal(recNone.bestCandidate, null);
  assert.equal(recNone.soonestCoolingCandidate?.id, depletedSoon.id);
  assert.equal(recNone.soonestCoolingCandidate?.cooldownCountdown, '45m');
  assert.match(recNone.reason, /45m/);
});

test('P0-2: ConfigStore 白名单与 Backend syncAgyCliOnSwitch 默认开启及持久化', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agb-p02-config-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('syncAgyCliOnSwitch'), true);
  assert.deepEqual(sanitizeRuntimePreferencesPatch({ syncAgyCliOnSwitch: false }), { syncAgyCliOnSwitch: false });
  assert.deepEqual(sanitizeRuntimePreferencesPatch({ syncAgyCliOnSwitch: 'yes' }), {});

  const store = new ConfigStore(root);
  await store.updateRuntimePreferences({ syncAgyCliOnSwitch: false });
  const loaded = await store.readRuntimePreferences();
  assert.equal(loaded.syncAgyCliOnSwitch, false);

  // 新建独立 stateDir 校验 Backend 默认开启（true）及开关切换
  const freshDir = join(root, 'fresh-backend');
  const emptyGemini = join(root, 'fresh-gemini');
  await mkdir(freshDir, { recursive: true });
  await mkdir(emptyGemini, { recursive: true });
  const backend = new Backend({ stateDir: freshDir, geminiDir: emptyGemini });
  t.after(() => backend.shutdown());

  const initialCfg = await backend.config();
  assert.equal(initialCfg.syncAgyCliOnSwitch, true);

  const initialCli = await backend.getAgyCliSyncConfig();
  assert.equal(initialCli.syncAgyCliOnSwitch, true);
  assert.equal(initialCli.detected, false);

  const afterToggle = await backend.setAgyCliSyncEnabled(false);
  assert.equal(afterToggle.syncAgyCliOnSwitch, false);
  assert.equal((await backend.config()).syncAgyCliOnSwitch, false);
});
