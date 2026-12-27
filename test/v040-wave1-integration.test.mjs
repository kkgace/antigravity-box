import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIpcDomainRegistry } from '../dist/electron/ipc-domain-registry.js';
import { HANDOFF_IPC_DOMAIN } from '../dist/electron/ipc-handoff-guards.js';
import {
  STATUSLINE_IPC_CHANNELS,
  STATUSLINE_IPC_DOMAIN,
  assertNoStatuslinePathPayload,
  createStatuslineIpcDomain,
} from '../dist/electron/ipc-statusline-domain.js';
import {
  buildSanitizedDoctorReport,
  runEnvironmentDoctor,
} from '../dist/core/doctor.js';
import { writeStatuslineSnapshot } from '../dist/core/statusline-snapshot.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('P0-3 statusline IPC domain rejects renderer-supplied path arguments and never leaks absolute paths', async () => {
  const root = makeTempDir('agb-sl-ipc-');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  const fakeScript = join(root, 'cli-statusline.js');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(fakeScript, '// fake cli statusline\n', 'utf8');

  try {
    // Reject forbidden path keys
    for (const key of ['path', 'settingsPath', 'stateDir', 'cliScriptPath', 'nodePath', 'geminiDir', 'backupPath']) {
      assert.throws(() => assertNoStatuslinePathPayload({ [key]: 'C:\\evil\\file' }), /不允许渲染层直接传入文件系统路径/);
    }

    const domain = createStatuslineIpcDomain({
      getStateDir: () => stateDir,
      getGeminiDir: () => geminiDir,
      getCliScriptPath: () => fakeScript,
    });
    const handoffMod = {
      domain: HANDOFF_IPC_DOMAIN.domain,
      handlers: HANDOFF_IPC_DOMAIN.createHandlers({
        getConversationsDir: () => join(geminiDir, 'antigravity', 'conversations'),
        getGeminiDir: () => geminiDir,
      }),
    };

    const registry = createIpcDomainRegistry([handoffMod, domain]);
    assert.deepEqual(registry.listDomains(), ['handoff', 'statusline']);
    const dispatch = registry.createDispatcher();

    // Path injection attempt via dispatcher returns ok:false
    const injected = await dispatch(STATUSLINE_IPC_CHANNELS.install, {
      theme: 'standard',
      settingsPath: 'C:\\Windows\\System32\\evil.json',
    });
    assert.equal(injected.ok, false);

    // Seed sanitized snapshot
    await writeStatuslineSnapshot(
      {
        quota5hPct: 88,
        quota7dPct: 71,
        todayCostUsd: 1.25,
        modelShort: 'sonnet-4.5',
      },
      { stateDir },
    );

    // Status + Preview + Install + Uninstall + Rollback roundtrip
    const st0 = await dispatch(STATUSLINE_IPC_CHANNELS.status, {});
    assert.equal(st0.ok, true);
    assert.equal(st0.status.installed, false);
    assert.equal(st0.status.snapshotStatus, 'fresh');
    assert.equal('settingsPath' in st0.status, false);
    assert.equal('snapshotPath' in st0.status, false);

    const prev = await dispatch(STATUSLINE_IPC_CHANNELS.preview, { theme: 'powerline' });
    assert.equal(prev.ok, true);
    assert.equal(prev.preview.theme, 'powerline');
    assert.equal(prev.preview.usingSampleData, false);
    assert.ok(typeof prev.preview.plain === 'string' && prev.preview.plain.includes('88%'));

    const inst = await dispatch(STATUSLINE_IPC_CHANNELS.install, { theme: 'compact' });
    assert.equal(inst.ok, true);
    assert.equal(inst.installed, true);
    assert.equal(inst.theme, 'compact');
    assert.equal(inst.status.installed, true);
    assert.equal(inst.status.backupCount, 1);

    const uninst = await dispatch(STATUSLINE_IPC_CHANNELS.uninstall, {});
    assert.equal(uninst.ok, true);
    assert.equal(uninst.uninstalled, true);
    assert.equal(uninst.status.installed, false);

    const rb = await dispatch(STATUSLINE_IPC_CHANNELS.rollback, {});
    assert.equal(rb.ok, true);
    assert.equal(rb.restored, true);
    assert.equal(rb.status.installed, true);

    assert.equal(STATUSLINE_IPC_DOMAIN.domain, 'statusline');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Doctor integrates P0-2 HudDomProbeHealthReport for ok, degraded, broken, and graceful skip states', async () => {
  const baseDeps = {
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
      fingerprint: '0123456789abcdef',
      adaptationStatus: 'verified',
    }),
    listAppProcesses: async () => [
      {
        pid: 1001,
        ppid: 500,
        exePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
        cmdLine: '"Antigravity.exe" --remote-debugging-port=9222',
        role: 'ui',
        creationTime: Date.now() - 10_000,
      },
    ],
    readProcessMemorySnapshot: async () => ({ processes: [], loopbackPorts: [] }),
    discoverEndpoint: async () => ({ host: '127.0.0.1', port: 9222, source: 'devtools-active-port' }),
    readDevToolsActivePort: async () => 9222,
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
      mode: 'off',
      manualUrl: '',
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [],
      source: 'off',
    }),
    probeTcpLoopback: async () => ({ reachable: true, latencyMs: 1 }),
    getPsWorkerMetrics: () => ({
      running: true,
      pid: 42,
      requestCount: 5,
      restartCount: 0,
      compiledModules: ['peb-env'],
      compileCounts: { 'peb-env': 1, keyring: 0, foreground: 0 },
      lastError: null,
      startedAt: Date.now() - 5000,
    }),
    env: { PATH: '', PATHEXT: '.EXE' },
  };

  // 1) Degraded probe report
  const degradedReport = await runEnvironmentDoctor({
    appPath: 'C:\\Antigravity',
    profile: 'C:\\Profile',
    hudStatus: { mode: 'overlay', connectionState: 'connected', windows: 1 },
    hudDomProbeHealth: {
      schema: 1,
      checkedAt: Date.now(),
      status: 'degraded',
      degraded: true,
      degradedReasons: ['required_selector_fallback'],
      totalChecks: 10,
      matchedCount: 8,
      requiredTotal: 4,
      requiredMatched: 4,
      hitRate: 0.8,
      requiredHitRate: 1,
      checks: [
        {
          id: 'composer.inputBox',
          group: 'composer',
          required: true,
          selector: '.composer',
          matched: true,
          matchCount: 1,
          matchedVia: 'fallback',
          fallbackSelector: 'textarea',
          errorCode: null,
        },
        {
          id: 'model.badge',
          group: 'model',
          required: false,
          selector: '.model-badge',
          matched: false,
          matchCount: 0,
          matchedVia: 'none',
          fallbackSelector: null,
          errorCode: null,
        },
      ],
    },
    deps: baseDeps,
  });

  const degCard = degradedReport.checks.find((c) => c.id === 'hud_dom_probe');
  assert.ok(degCard);
  assert.equal(degCard.status, 'warn');
  assert.ok(degCard.summary.includes('80%'));
  assert.ok(degCard.summary.includes('required_selector_fallback'));
  const md = buildSanitizedDoctorReport(degradedReport);
  assert.ok(md.includes('## 6. HUD DOM Selector Probe Health'));
  assert.ok(md.includes('80% (8/10)'));
  assert.ok(md.includes('required_selector_fallback'));

  // 2) Broken probe report -> error status
  const brokenReport = await runEnvironmentDoctor({
    appPath: 'C:\\Antigravity',
    profile: 'C:\\Profile',
    hudStatus: { mode: 'overlay', connectionState: 'connected', windows: 1 },
    hudDomProbeHealth: {
      schema: 1,
      checkedAt: Date.now(),
      status: 'broken',
      degraded: true,
      degradedReasons: ['required_selector_missing'],
      totalChecks: 6,
      matchedCount: 2,
      requiredTotal: 3,
      requiredMatched: 1,
      hitRate: 0.333,
      requiredHitRate: 0.333,
      checks: [],
    },
    deps: baseDeps,
  });
  const brokenCard = brokenReport.checks.find((c) => c.id === 'hud_dom_probe');
  assert.equal(brokenCard?.status, 'error');
  assert.equal(brokenReport.hudDomProbe?.probeStatus, 'broken');

  // 3) Throwing probe query when app not running -> graceful skip without throwing
  const skippedReport = await runEnvironmentDoctor({
    appPath: 'C:\\Antigravity',
    profile: 'C:\\Profile',
    hudStatus: { mode: 'off', connectionState: 'waiting_app', windows: 0 },
    deps: {
      ...baseDeps,
      listAppProcesses: async () => [],
      discoverEndpoint: async () => undefined,
      queryHudDomProbeHealth: async () => {
        throw new Error('cdp closed');
      },
    },
  });
  const skipCard = skippedReport.checks.find((c) => c.id === 'hud_dom_probe');
  assert.equal(skipCard?.status, 'ok');
  assert.equal(skippedReport.hudDomProbe?.skipped, true);
  assert.equal(skippedReport.hudDomProbe?.probeStatus, 'skipped');
});
