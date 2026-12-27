import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';

import {
  ResidentPowerShellWorker,
  getResidentPsWorker,
  getResidentPsWorkerMetrics,
  disposeResidentPsWorker,
} from '../dist/windows/ps-worker.js';
import { queryWin32ProcessIdentity } from '../dist/windows/peb-env.js';
import { detectAntigravityForegroundFocus } from '../dist/windows/foreground.js';
import { WIN32_CRED_MAX_BLOB_BYTES, WindowsCredentialAdapter } from '../dist/windows/keyring.js';
import {
  checkToolchainPathVisibility,
  evaluateProxyConsistencyMatrix,
  runEnvironmentDoctor,
  buildSanitizedDoctorReport,
  sanitizeDoctorReportText,
  createDebugShortcut,
  probeLoopbackTcpReachable,
} from '../dist/core/doctor.js';

const IS_WIN32 = process.platform === 'win32';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitUntilPidDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isPidAlive(pid);
}

describe('P2-1: Resident PowerShell Worker (WinPS 5.1)', { skip: !IS_WIN32 }, () => {
  after(async () => {
    await disposeResidentPsWorker(2000).catch(() => {});
  });

  it('reuses a single powershell.exe PID across calls and compiles each C# module only once', async () => {
    await disposeResidentPsWorker(1500);

    const worker = getResidentPsWorker();
    const p1 = await worker.ping();
    assert.ok(p1.pid > 0, 'worker should report a valid powershell.exe PID');

    // First peb-env call compiles AgbWin32 once
    const id1 = await queryWin32ProcessIdentity(process.pid);
    assert.ok(id1, 'queryWin32ProcessIdentity should succeed for current Node process');
    assert.ok(id1.exePath.toLowerCase().endsWith('.exe'));

    const p2 = await worker.ping();
    assert.equal(p2.pid, p1.pid, 'PID must remain identical after peb-env call');
    assert.equal(p2.compileCounts['peb-env'], 1, 'peb-env C# module must compile exactly once');

    // Second peb-env call must NOT recompile
    const id2 = await queryWin32ProcessIdentity(process.pid);
    assert.ok(id2);
    const p3 = await worker.ping();
    assert.equal(p3.pid, p1.pid, 'PID must remain identical on repeated peb-env calls');
    assert.equal(p3.compileCounts['peb-env'], 1, 'peb-env compile count must stay at 1');

    // Foreground module compiles once and reuses same PID via windows/foreground.ts
    const fgRes = await detectAntigravityForegroundFocus({ appPath: '', force: true, timeoutMs: 12_000 });
    assert.equal(typeof fgRes.isAntigravityFocused, 'boolean');
    const p4 = await worker.ping();
    assert.equal(p4.pid, p1.pid, 'PID must remain identical after foreground module call');
    assert.equal(p4.compileCounts.foreground, 1, 'foreground C# module must compile exactly once');

    const metrics = getResidentPsWorkerMetrics();
    assert.equal(metrics.running, true);
    assert.equal(metrics.pid, p1.pid);
    assert.ok(metrics.requestCount >= 5, `expected >= 5 requests, got ${metrics.requestCount}`);
    assert.ok(metrics.compiledModules.includes('peb-env'));
    assert.ok(metrics.compiledModules.includes('foreground'));
  });

  it('recovers cleanly from per-request timeout and spawns a fresh worker on next call', async () => {
    const isolated = new ResidentPowerShellWorker();
    try {
      const p1 = await isolated.ping();
      assert.ok(p1.pid > 0);

      await assert.rejects(
        () => isolated.invoke({ method: 'ping', params: { delayMs: 2500 }, timeoutMs: 300 }),
        (err) => err?.code === 'HELPER_TIMEOUT',
        'timed-out RPC must reject with HELPER_TIMEOUT',
      );

      // Timed-out child process must be killed with no orphan left behind
      const oldDead = await waitUntilPidDead(p1.pid, 4000);
      assert.equal(oldDead, true, `timed-out powershell.exe PID ${p1.pid} must exit`);

      // Next request auto-restarts worker with a new PID
      const p2 = await isolated.ping();
      assert.ok(p2.pid > 0);
      assert.notEqual(p2.pid, p1.pid, 'restarted worker must have a new PID');
      const m = isolated.getMetrics();
      assert.equal(m.running, true);
      assert.ok(m.restartCount >= 1, `expected restartCount >= 1, got ${m.restartCount}`);
    } finally {
      await isolated.dispose(2000);
    }
  });

  it('disposeResidentPsWorker exits child process cleanly with zero orphan powershell.exe', async () => {
    const worker = getResidentPsWorker();
    const p1 = await worker.ping();
    assert.ok(p1.pid > 0);
    assert.equal(isPidAlive(p1.pid), true);

    await disposeResidentPsWorker(2500);
    const metrics = getResidentPsWorkerMetrics();
    assert.equal(metrics.running, false);
    assert.equal(metrics.pid, null);

    const dead = await waitUntilPidDead(p1.pid, 4000);
    assert.equal(dead, true, `disposed powershell.exe PID ${p1.pid} must not remain as an orphan`);
  });

  it('preserves keyring 2560-byte hard blob limit', async () => {
    const adapter = new WindowsCredentialAdapter({
      invokeFn: async () => 'OK',
    });
    const oversized = 'A'.repeat(WIN32_CRED_MAX_BLOB_BYTES + 1);
    await assert.rejects(
      () => adapter.writePassword('AntigravityBox:test', 'acct', oversized),
      /2560/,
    );
  });
});

describe('P2-1: core/doctor.ts 6-check orchestrator & Zero-PII report', () => {
  it('checks toolchain PATH visibility via pure static fs.access with zero child_process spawn', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'agb-doctor-path-'));
    try {
      writeFileSync(join(fakeBin, 'git.exe'), 'stub');
      writeFileSync(join(fakeBin, 'node.cmd'), '@echo off');
      writeFileSync(join(fakeBin, 'pwsh.exe'), 'stub');

      const resOk = await checkToolchainPathVisibility({
        env: {
          PATH: fakeBin,
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
        },
        tools: ['git', 'node', 'python', 'pwsh', 'wsl'],
      });

      assert.equal(resOk.status, 'ok', 'git + node + pwsh (3 tools) should produce ok');
      const byName = Object.fromEntries(resOk.items.map((i) => [i.name, i]));
      assert.equal(byName.git.found, true);
      assert.equal(byName.git.resolvedPath, join(fakeBin, 'git.exe'));
      assert.equal(byName.node.found, true);
      assert.equal(byName.node.resolvedPath, join(fakeBin, 'node.cmd'));
      assert.equal(byName.pwsh.found, true);
      assert.equal(byName.python.found, false);
      assert.equal(byName.python.resolvedPath, null);
      assert.equal(byName.wsl.found, false);

      // Missing node (only git present) -> warn
      const fakeBinWarn = mkdtempSync(join(tmpdir(), 'agb-doctor-path-warn-'));
      try {
        writeFileSync(join(fakeBinWarn, 'git.exe'), 'stub');
        const resWarn = await checkToolchainPathVisibility({
          env: { PATH: fakeBinWarn, PATHEXT: '.EXE' },
          tools: ['git', 'node', 'python', 'pwsh', 'wsl'],
        });
        assert.equal(resWarn.status, 'warn');
      } finally {
        rmSync(fakeBinWarn, { recursive: true, force: true });
      }

      // Empty PATH -> error
      const resErr = await checkToolchainPathVisibility({
        env: { PATH: '', PATHEXT: '.EXE' },
        tools: ['git', 'node', 'python', 'pwsh', 'wsl'],
      });
      assert.equal(resErr.status, 'error');
    } finally {
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it('detects proxy 4-way consistency mismatches, dead loopback, and strictly redacts credentials', async () => {
    const matrix = await evaluateProxyConsistencyMatrix({
      appPath: 'C:\\Users\\alice_dev\\AppData\\Local\\Programs\\Antigravity',
      configured: {
        mode: 'system',
        source: 'system_registry',
        httpUrl: 'http://alice:SuperSecret99@127.0.0.1:7890',
        httpsUrl: 'http://alice:SuperSecret99@127.0.0.1:7890',
        effectiveUrl: 'http://alice:SuperSecret99@127.0.0.1:7890',
      },
      systemSnapshot: {
        httpEnabled: true,
        httpUrl: 'http://sysuser:SysPass88@127.0.0.1:7890',
        httpsEnabled: true,
        httpsUrl: 'http://sysuser:SysPass88@127.0.0.1:7890',
        socksEnabled: false,
        socksUrl: null,
        pacEnabled: false,
        pacUrl: null,
        exceptions: [],
      },
      envSnapshot: {
        httpEnabled: false,
        httpUrl: null,
        httpsEnabled: true,
        httpsUrl: 'http://envuser:EnvPass77@127.0.0.1:10809',
        socksEnabled: false,
        socksUrl: null,
        pacEnabled: false,
        pacUrl: null,
        exceptions: [],
      },
      pebProxies: [
        {
          pid: 4242,
          name: 'Antigravity.exe',
          role: 'ui',
          envReadable: true,
          httpProxy: 'http://pebuser:PebPass66@127.0.0.1:9999',
          httpsProxy: 'http://pebuser:PebPass66@127.0.0.1:9999',
          allProxy: null,
          noProxy: null,
          cliProxyServer: null,
        },
      ],
      probeTcpLoopback: async () => ({
        reachable: false,
        latencyMs: null,
      }),
    });

    assert.equal(matrix.status, 'error', 'unreachable loopback proxy should escalate to error');
    assert.ok(matrix.conflicts.some((c) => c.code === 'env_vs_system_mismatch'));
    assert.ok(matrix.conflicts.some((c) => c.code === 'peb_vs_configured_mismatch'));
    assert.ok(matrix.conflicts.some((c) => c.code === 'dead_loopback_proxy'));

    const serialized = JSON.stringify(matrix);
    for (const secret of ['SuperSecret99', 'SysPass88', 'EnvPass77', 'PebPass66', 'sysuser', 'envuser', 'pebuser']) {
      assert.equal(serialized.includes(secret), false, `credential "${secret}" must never appear in matrix`);
    }
    assert.ok(serialized.includes('<REDACTED>'), 'redacted marker must replace credentials');
  });

  it('probes loopback TCP reachability accurately against a local ephemeral server', async () => {
    const server = createServer((socket) => socket.end());
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const res = await probeLoopbackTcpReachable('127.0.0.1', addr.port, 800);
      assert.equal(res.reachable, true);
      assert.equal(typeof res.latencyMs, 'number');
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
    const afterClose = await probeLoopbackTcpReachable('127.0.0.1', addr.port, 400);
    assert.equal(afterClose.reachable, false);
  });

  it('evaluates all 6 checks for all-green and degraded/error scenarios via injected deps', async () => {
    const fakeBinOk = mkdtempSync(join(tmpdir(), 'agb-doctor-ok-bin-'));
    try {
      for (const exe of ['git.exe', 'node.exe', 'python.exe', 'pwsh.exe', 'wsl.exe']) {
        writeFileSync(join(fakeBinOk, exe), 'stub');
      }

      // Scenario A: All 6 checks green
      const okReport = await runEnvironmentDoctor({
        appPath: 'C:\\Users\\alice_dev\\AppData\\Local\\Programs\\Antigravity',
        profile: 'C:\\Users\\alice_dev\\AppData\\Roaming\\Antigravity',
        stateDir: 'C:\\Users\\alice_dev\\AppData\\Roaming\\AntigravityBox',
        hudStatus: { mode: 'overlay', connectionState: 'connected', windows: 1 },
        deps: {
          platform: 'win32',
          checkAdaptationLive: async () => ({
            installed: true,
            version: '1.21.6',
            architecture: 'wcv-hub',
            executableExists: true,
            asarExists: true,
            languageServerExists: true,
            signatureValid: true,
            signatureStatus: 'Valid',
            signaturePublisher: 'CN=Google LLC',
            legacyPatch: false,
            fingerprint: 'abc123def4560000',
            adaptationStatus: 'verified',
          }),
          listAppProcesses: async () => [
            {
              pid: 1001,
              ppid: 500,
              exePath: 'C:\\Users\\alice_dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
              cmdLine: '"Antigravity.exe" --remote-debugging-port=9222',
              role: 'ui',
              creationTime: Date.now() - 60_000,
            },
          ],
          readProcessMemorySnapshot: async () => ({
            processes: [
              {
                pid: 1001,
                ppid: 500,
                name: 'Antigravity.exe',
                path: 'C:\\Users\\alice_dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
                workingSetBytes: 320 * 1024 * 1024,
              },
            ],
            loopbackPorts: [{ pid: 1001, port: 9222, localAddress: '127.0.0.1' }],
          }),
          discoverEndpoint: async () => ({ host: '127.0.0.1', port: 9222, source: 'devtools-active-port' }),
          readDevToolsActivePort: async () => 9222,
          readSystemProxyRegistry: async () => ({
            httpEnabled: true,
            httpUrl: 'http://127.0.0.1:7890',
            httpsEnabled: true,
            httpsUrl: 'http://127.0.0.1:7890',
            socksEnabled: false,
            socksUrl: null,
            pacEnabled: false,
            pacUrl: null,
            exceptions: [],
          }),
          inspectProcessProxies: async () => [
            {
              pid: 1001,
              name: 'Antigravity.exe',
              role: 'ui',
              envReadable: true,
              httpProxy: 'http://127.0.0.1:7890',
              httpsProxy: 'http://127.0.0.1:7890',
              allProxy: null,
              noProxy: null,
              cliProxyServer: null,
            },
          ],
          resolveConfiguredProxy: async () => ({
            mode: 'system',
            source: 'system_registry',
            httpUrl: 'http://127.0.0.1:7890',
            httpsUrl: 'http://127.0.0.1:7890',
            effectiveUrl: 'http://127.0.0.1:7890',
          }),
          probeTcpLoopback: async () => ({ reachable: true, latencyMs: 1 }),
          getPsWorkerMetrics: () => ({
            running: true,
            pid: 8888,
            requestCount: 12,
            restartCount: 0,
            compiledModules: ['peb-env', 'foreground'],
            compileCounts: { 'peb-env': 1, keyring: 0, foreground: 1 },
            lastError: null,
            startedAt: Date.now() - 10_000,
          }),
          env: {
            HTTPS_PROXY: 'http://127.0.0.1:7890',
            PATH: fakeBinOk,
            PATHEXT: '.EXE',
          },
        },
      });

      assert.equal(okReport.checks.length, 7);
      assert.equal(okReport.overallStatus, 'ok');
      assert.deepEqual(okReport.counts, { ok: 7, warn: 0, error: 0 });
      assert.equal(okReport.hudDomProbe?.skipped, true);

      // Scenario B: Error & warn across checks (missing install, orphan sidecar, high memory, missing tools)
      const badReport = await runEnvironmentDoctor({
        appPath: 'C:\\Missing\\Antigravity',
        profile: 'C:\\Users\\alice_dev\\AppData\\Roaming\\Antigravity',
        stateDir: 'C:\\Users\\alice_dev\\AppData\\Roaming\\AntigravityBox',
        hudStatus: { mode: 'off', connectionState: 'waiting_app', windows: 0 },
        deps: {
          platform: 'win32',
          checkAdaptationLive: async () => ({
            installed: false,
            version: '',
            architecture: 'unknown',
            executableExists: false,
            asarExists: false,
            languageServerExists: false,
            signatureValid: false,
            signatureStatus: 'NotFound',
            signaturePublisher: '',
            legacyPatch: false,
            fingerprint: '0000000000000000',
            adaptationStatus: 'missing',
            error: '未找到官方 Antigravity.exe',
          }),
          listAppProcesses: async () => [
            {
              pid: 2001,
              ppid: 99999,
              exePath: 'C:\\Users\\alice_dev\\bin\\language_server_windows_x64.exe',
              cmdLine: 'language_server_windows_x64.exe',
              role: 'detached_daemon',
              creationTime: Date.now() - 120_000,
            },
          ],
          readProcessMemorySnapshot: async () => ({
            processes: [
              {
                pid: 2001,
                ppid: 99999,
                name: 'language_server_windows_x64.exe',
                path: 'C:\\Users\\alice_dev\\bin\\language_server_windows_x64.exe',
                workingSetBytes: 2 * 1024 * 1024 * 1024,
              },
            ],
            loopbackPorts: [{ pid: 2001, port: 44123, localAddress: '127.0.0.1' }],
          }),
          discoverEndpoint: async () => undefined,
          readDevToolsActivePort: async () => null,
          readSystemProxyRegistry: async () => ({
            httpEnabled: false,
            httpUrl: null,
            httpsEnabled: false,
            httpsUrl: null,
            socksEnabled: false,
            socksUrl: null,
            pacEnabled: false,
            pacUrl: null,
            exceptions: [],
          }),
          inspectProcessProxies: async () => [],
          resolveConfiguredProxy: async () => ({
            mode: 'manual',
            source: 'manual',
            httpUrl: 'http://alice:SecretPass@127.0.0.1:7890',
            httpsUrl: 'http://alice:SecretPass@127.0.0.1:7890',
            effectiveUrl: 'http://alice:SecretPass@127.0.0.1:7890',
          }),
          probeTcpLoopback: async () => ({ reachable: false, latencyMs: null }),
          getPsWorkerMetrics: () => ({
            running: false,
            pid: null,
            requestCount: 4,
            restartCount: 3,
            compiledModules: [],
            compileCounts: { 'peb-env': 0, keyring: 0, foreground: 0 },
            lastError: 'simulated failure',
            startedAt: null,
          }),
          env: { PATH: '', PATHEXT: '.EXE' },
        },
      });

      assert.equal(badReport.overallStatus, 'error');
      const byId = Object.fromEntries(badReport.checks.map((c) => [c.id, c]));
      assert.equal(byId.install_adaptation.status, 'error');
      assert.equal(byId.debug_port.status, 'warn');
      assert.equal(byId.proxy_matrix.status, 'error');
      assert.equal(byId.process_port_health.status, 'warn');
      assert.equal(badReport.processHealth.orphanSidecarCount, 1);
      assert.equal(badReport.processHealth.highMemoryCount, 1);
      assert.equal(byId.toolchain_path.status, 'error');
      assert.equal(byId.ps_worker.status, 'error');
    } finally {
      rmSync(fakeBinOk, { recursive: true, force: true });
    }
  });

  it('builds a Zero-PII diagnostic report that strips usernames, emails, home dirs, proxy creds, and tokens', () => {
    const dirty = [
      'Home: C:\\Users\\alice_dev\\AppData\\Local\\Programs\\Antigravity',
      'User: alice_dev',
      'Email: alice.smith@example.com',
      'Proxy: http://alice_dev:TopSecret!99@127.0.0.1:7890',
      'Auth: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890',
      'Key: AIzaSyD-1234567890abcdefghijklmnopqrstuv',
      'CSRF: csrf_token=deadbeefcafe0123456789',
    ].join('\n');

    const clean = sanitizeDoctorReportText(dirty, {
      username: 'alice_dev',
      homeDir: 'C:\\Users\\alice_dev',
    });

    assert.equal(clean.includes('alice_dev'), false, 'username must be stripped');
    assert.equal(clean.includes('alice.smith@example.com'), false, 'email must be stripped');
    assert.equal(clean.includes('TopSecret!99'), false, 'proxy password must be stripped');
    assert.equal(clean.includes('eyJhbGci'), false, 'JWT must be stripped');
    assert.equal(clean.includes('AIzaSyD'), false, 'API key must be stripped');
    assert.equal(clean.includes('deadbeefcafe0123456789'), false, 'CSRF token must be stripped');
    assert.ok(clean.includes('<USER_HOME>'), 'home directory must be normalized to <USER_HOME>');
    assert.ok(clean.includes('<EMAIL>'), 'email must be normalized');
    assert.ok(clean.includes('http://<REDACTED>@127.0.0.1:7890'), 'proxy host:port preserved while creds redacted');

    // Also validate buildSanitizedDoctorReport output directly
    const md = buildSanitizedDoctorReport(
      {
        schema: 1,
        checkedAt: '2026-12-27T12:00:00.000Z',
        boxVersion: '0.2.4',
        overallStatus: 'ok',
        counts: { ok: 6, warn: 0, error: 0 },
        platform: 'win32 10.0.26300',
        arch: 'x64',
        checks: [
          {
            id: 'install_adaptation',
            title: 'Install',
            status: 'ok',
            summary: 'Path C:\\Users\\alice_dev\\Antigravity for alice.smith@example.com',
            details: ['Proxy http://alice_dev:p@ss@127.0.0.1:7890'],
            advice: null,
          },
        ],
        adaptation: {
          installed: true,
          version: '1.21.6',
          architecture: 'wcv-hub',
          executableExists: true,
          asarExists: true,
          languageServerExists: true,
          signatureValid: true,
          signatureStatus: 'Valid',
          signaturePublisher: 'Google LLC',
          legacyPatch: false,
          fingerprint: 'abcd1234',
          adaptationStatus: 'verified',
        },
        debugPort: {
          status: 'ok',
          appRunning: true,
          hasDebugPortArg: true,
          cdpPort: 9222,
          cdpConnected: true,
          hudMode: 'overlay',
          hudConnectionState: 'connected',
          hudWindows: 1,
        },
        proxyMatrix: {
          status: 'ok',
          configuredMode: 'off',
          rows: [{ source: 'system', status: 'ok', effectiveUrl: null, note: 'direct' }],
          conflicts: [],
        },
        processHealth: { status: 'ok', orphanSidecarCount: 0, highMemoryCount: 0, items: [], advice: null },
        toolchain: {
          status: 'ok',
          foundCount: 1,
          totalCount: 1,
          items: [{ name: 'git', found: true, resolvedPath: 'C:\\Users\\alice_dev\\scoop\\shims\\git.exe' }],
        },
        psWorker: {
          status: 'ok',
          running: true,
          pid: 1234,
          requestCount: 3,
          restartCount: 0,
          compiledModules: ['peb-env'],
          compileCounts: { 'peb-env': 1, keyring: 0, foreground: 0 },
          lastError: null,
          startedAt: Date.now(),
        },
      },
      { username: 'alice_dev', homeDir: 'C:\\Users\\alice_dev' },
    );

    assert.equal(md.includes('alice_dev'), false);
    assert.equal(md.includes('alice.smith@example.com'), false);
    assert.equal(md.includes('p@ss'), false);
    assert.ok(md.includes('# AntigravityBox Environment Doctor Report (Zero-PII)'));
  });

  it('enforces whitelist target, Google signature verification, and reparse-point safety in createDebugShortcut', async () => {
    const tempHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'agb-shortcut-home-')));
    const fakeInstall = join(tempHome, 'Install');
    const desktopDir = join(tempHome, 'Desktop');
    const tempAppData = join(tempHome, 'AppData', 'Roaming');
    const startMenuDir = join(tempAppData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    mkdirSync(fakeInstall, { recursive: true });
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(startMenuDir, { recursive: true });
    const fakeExe = join(fakeInstall, 'Antigravity.exe');
    writeFileSync(fakeExe, 'MZ');

    try {
      // 1. Rejects non-whitelist target
      await assert.rejects(
        () => createDebugShortcut('system32', { appPath: fakeInstall, userProfileDir: tempHome, appDataDir: tempAppData }),
        /仅支持|仅允许/,
      );

      // 2. Rejects untrusted / unsigned Antigravity.exe
      await assert.rejects(
        () =>
          createDebugShortcut('desktop', {
            appPath: fakeInstall,
            userProfileDir: tempHome,
            appDataDir: tempAppData,
            verifySignature: async () => ({ valid: false, status: 'NotSigned', subject: null }),
          }),
        /签名校验/,
      );

      // 3. Creates Desktop & Start Menu shortcuts with fixed filename and --remote-debugging-port=0
      const calls = [];
      const trustedSig = async () => ({
        valid: true,
        status: 'Valid',
        subject: 'CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US',
      });

      const resDesktop = await createDebugShortcut('desktop', {
        appPath: fakeInstall,
        userProfileDir: tempHome,
        appDataDir: tempAppData,
        verifySignature: trustedSig,
        invokeShortcutCreate: async (params) => {
          calls.push(params);
        },
      });
      assert.equal(resDesktop.created, true);
      assert.equal(resDesktop.shortcutName, 'Antigravity (Debug).lnk');
      assert.equal(resDesktop.arguments, '--remote-debugging-port=0');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].shortcutPath, join(desktopDir, 'Antigravity (Debug).lnk'));
      assert.equal(calls[0].targetPath, fakeExe);
      assert.equal(calls[0].arguments, '--remote-debugging-port=0');

      const resStart = await createDebugShortcut('start_menu', {
        appPath: fakeInstall,
        userProfileDir: tempHome,
        appDataDir: tempAppData,
        verifySignature: trustedSig,
        invokeShortcutCreate: async (params) => {
          calls.push(params);
        },
      });
      assert.equal(resStart.created, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].shortcutPath, join(startMenuDir, 'Antigravity (Debug).lnk'));
      assert.equal(calls[1].arguments, '--remote-debugging-port=0');

      // 4. Rejects NTFS junction / symlink reparse-point hijack on Desktop dir
      const evilHome = mkdtempSync(join(tmpdir(), 'agb-shortcut-evil-'));
      const decoyTarget = mkdtempSync(join(tmpdir(), 'agb-shortcut-decoy-'));
      try {
        symlinkSync(decoyTarget, join(evilHome, 'Desktop'), IS_WIN32 ? 'junction' : 'dir');
        await assert.rejects(
          () =>
            createDebugShortcut('desktop', {
              appPath: fakeInstall,
              userProfileDir: evilHome,
              appDataDir: join(evilHome, 'AppData', 'Roaming'),
              verifySignature: trustedSig,
              invokeShortcutCreate: async () => {},
            }),
          /重解析点|符号链接/,
        );
      } finally {
        rmSync(evilHome, { recursive: true, force: true });
        rmSync(decoyTarget, { recursive: true, force: true });
      }
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe('P2-1: Source security & WinPS 5.1 baseline invariants', () => {
  const root = resolve(import.meta.dirname, '..');
  const filesToAudit = [
    'windows/ps-worker.ts',
    'windows/peb-env.ts',
    'windows/keyring.ts',
    'windows/foreground.ts',
    'core/doctor.ts',
    'electron/backend.ts',
    'electron/ipc-router.ts',
    'electron/main.ts',
    'renderer/pages/doctor.js',
  ];

  it('never uses Add-Type -CompilerOptions (PS 7+ only) anywhere in audited sources', () => {
    for (const rel of filesToAudit) {
      const content = readFileSync(join(root, rel), 'utf8');
      assert.equal(
        /-CompilerOptions/i.test(content),
        false,
        `${rel} must not use -CompilerOptions (WinPS 5.1 incompatibility)`,
      );
    }
  });

  it('never writes to HKLM registry in audited sources', () => {
    const hklmWritePattern = /(Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|New-Item|reg\s+add|reg\s+delete)[^\n]*HKLM|HKEY_LOCAL_MACHINE[^\n]*(SetValue|CreateSubKey|DeleteValue)/i;
    for (const rel of filesToAudit) {
      const content = readFileSync(join(root, rel), 'utf8');
      assert.equal(hklmWritePattern.test(content), false, `${rel} must never write to HKLM`);
    }
  });

  it('keeps core/doctor.ts strictly read-only for processes and never mutates app.asar', () => {
    const doctorSrc = readFileSync(join(root, 'core/doctor.ts'), 'utf8');
    assert.equal(/(Stop-Process|taskkill|process\.kill)/i.test(doctorSrc), false, 'doctor.ts must never kill processes');
    assert.equal(/(writeFile|unlink|rename)[^\n]*app\.asar/i.test(doctorSrc), false, 'doctor.ts must never modify app.asar');
  });

  it('uses escapeHtml across renderer/pages/doctor.js', () => {
    const pageSrc = readFileSync(join(root, 'renderer/pages/doctor.js'), 'utf8');
    assert.ok(pageSrc.includes('escapeHtml'), 'doctor.js must use escapeHtml for dynamic content');
  });
});
