import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIpcDomainRegistry } from '../dist/electron/ipc-domain-registry.js';
import { HANDOFF_IPC_DOMAIN } from '../dist/electron/ipc-handoff-guards.js';
import { createStatuslineIpcDomain } from '../dist/electron/ipc-statusline-domain.js';
import {
  SAFETY_IPC_CHANNELS,
  createSafetyIpcDomain,
} from '../dist/electron/ipc-safety-guards.js';
import {
  GOVERNANCE_IPC_CHANNELS,
  createGovernanceIpcDomain,
} from '../dist/electron/ipc-governance-guards.js';
import {
  WORK_SUMMARY_IPC_CHANNELS,
  createWorkSummaryIpcDomain,
} from '../dist/electron/ipc-work-summary-domain.js';
import { sanitizeRuntimePreferencesPatch } from '../dist/electron/config-store.js';
import {
  LOCAL_MCP_READONLY_TOOL_NAMES,
  LOCAL_MCP_SERVER_VERSION,
  buildEffectiveContextSaverConfig,
  handleMcpJsonRpcRequest,
} from '../dist/core/local-mcp-server.js';
import { CONTEXT_SAVER_TOOL_NAMES } from '../dist/core/mcp-context-saver-tools.js';
import { ConversationSearchIndex } from '../dist/core/conversation-search.js';
import {
  createBackupArchive,
  restoreBackupArchive,
} from '../dist/core/backup-migration.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMinimalMcpDeps(rootDir, extra = {}) {
  const convDir = join(rootDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const searchIndex = new ConversationSearchIndex(join(rootDir, 'search-fts.sqlite'));
  return {
    searchIndex,
    deps: {
      conversationsDir: convDir,
      searchIndex,
      getQuotaAndUsageSnapshot: async () => ({
        activeConfigured: false,
        savedAccountsCount: 0,
        subscriptionTier: 'FREE',
        quotaLastUpdated: null,
        fiveHourRemainingPct: null,
        weeklyRemainingPct: null,
        insights: {
          period: 'week',
          rangeStartDate: '2026-12-20',
          rangeEndDate: '2026-12-27',
          value: {
            estimatedUsd: 0,
            subscriptionMonthlyUsd: 0,
            periodSubscriptionUsd: 0,
            netValueUsd: 0,
            leverageMultiple: null,
            cacheSavingsUsd: 0,
            cacheHitRatePct: 0,
            requestCount: 0,
            totalTokens: 0,
          },
          efficiency: {
            overallAvgOutputTps: null,
            avgTokensPerTurn: 0,
            avgUsdPerTurn: 0,
            models: [],
            efforts: [],
          },
          rhythm: {
            activeDaysInPeriod: 0,
            activeDays90d: 0,
            currentStreakDays: 0,
            longestStreakDays: 0,
            busiestDay: null,
            peakHour: null,
            heatmap90d: [],
            hourly24: [],
          },
          sessionQuota: {
            avgSessionTokens: 0,
            avgSessionTurns: 0,
            lowestFiveHourPct: null,
            quotaSampleCount: 0,
          },
        },
      }),
      ...extra,
    },
  };
}

test('Wave 2 IPC domains (safety, governance, work-summary) register without conflicts alongside Wave 1 domains', async () => {
  const root = makeTempDir('agb-w2-ipc-');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  const wsDir = join(root, 'workspace-a');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(convDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  try {
    assert.equal(Object.keys(SAFETY_IPC_CHANNELS).length, 9);
    assert.equal(Object.keys(GOVERNANCE_IPC_CHANNELS).length, 11);
    assert.equal(Object.keys(WORK_SUMMARY_IPC_CHANNELS).length, 6);

    const workspaces = [{ id: 'ws_demo', label: 'workspace-a', path: wsDir, source: 'custom', exists: true }];
    const registry = createIpcDomainRegistry([
      {
        domain: HANDOFF_IPC_DOMAIN.domain,
        handlers: HANDOFF_IPC_DOMAIN.createHandlers({
          getConversationsDir: () => convDir,
          getGeminiDir: () => geminiDir,
        }),
      },
      createStatuslineIpcDomain({
        getStateDir: () => stateDir,
        getGeminiDir: () => geminiDir,
      }),
      createSafetyIpcDomain({
        getStateDir: () => stateDir,
        getGeminiDir: () => geminiDir,
        getWorkspaces: () => workspaces,
      }),
      createGovernanceIpcDomain({
        getStateDir: () => stateDir,
        getGeminiDir: () => geminiDir,
        listWorkspaces: () => workspaces,
      }),
      createWorkSummaryIpcDomain({
        getStateDir: () => stateDir,
        getConversationsDir: () => convDir,
      }),
    ]);

    assert.deepEqual(registry.listDomains(), [
      'handoff',
      'statusline',
      'safety',
      'governance',
      'work-summary',
    ]);

    for (const ch of [
      ...Object.values(SAFETY_IPC_CHANNELS),
      ...Object.values(GOVERNANCE_IPC_CHANNELS),
      ...Object.values(WORK_SUMMARY_IPC_CHANNELS),
    ]) {
      assert.equal(registry.has(ch), true, `missing registered channel ${ch}`);
    }

    const dispatch = registry.createDispatcher();
    const safetyStatus = await dispatch(SAFETY_IPC_CHANNELS.hookStatus, {});
    assert.equal(safetyStatus.ok, true);
    assert.equal(safetyStatus.status.installed, false);

    const presetsList = await dispatch(GOVERNANCE_IPC_CHANNELS.presetsList, {});
    assert.equal(presetsList.ok, true);
    assert.ok(Array.isArray(presetsList.presets));

    const healthScan = await dispatch(WORK_SUMMARY_IPC_CHANNELS.scanHealth, {});
    assert.equal(healthScan.ok, true);
    assert.equal(healthScan.health.totalCount, 0);
    assert.equal(healthScan.health.corruptedCount, 0);

    // Path injection must be rejected across all 3 domains
    const badSafety = await dispatch(SAFETY_IPC_CHANNELS.secretScan, { workspacePath: wsDir });
    assert.equal(badSafety.ok, false);
    const badGov = await dispatch(GOVERNANCE_IPC_CHANNELS.scanPlugins, { geminiDir });
    assert.equal(badGov.ok, false);
    const badWs = await dispatch(WORK_SUMMARY_IPC_CHANNELS.generateReport, { stateDir });
    assert.equal(badWs.ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-1 context-saver tools in local-mcp-server are disabled by default, whitelisted when enabled, and linked to secret-shield', async () => {
  const root = makeTempDir('agb-w2-mcp-');
  const allowedWs = join(root, 'allowed-ws');
  const outsideWs = join(root, 'outside-ws');
  mkdirSync(allowedWs, { recursive: true });
  mkdirSync(outsideWs, { recursive: true });

  writeFileSync(join(allowedWs, 'hello.ts'), 'export const greeting = "hello wave2";\n', 'utf8');
  writeFileSync(join(allowedWs, '.env.production'), 'API_SECRET=super_secret_value_123456\n', 'utf8');
  writeFileSync(join(allowedWs, 'service-account.json'), '{"private_key":"-----BEGIN PRIVATE KEY-----"}\n', 'utf8');
  writeFileSync(join(outsideWs, 'leak.txt'), 'should never be readable\n', 'utf8');

  const { deps: defaultDeps, searchIndex: si1 } = makeMinimalMcpDeps(root);
  let enabledFlag = false;
  let allowedList = [];
  const { deps: dynamicDeps, searchIndex: si2 } = makeMinimalMcpDeps(root, {
    getContextSaverConfig: () => ({
      enabled: enabledFlag,
      allowedWorkspaces: allowedList,
    }),
  });

  try {
    assert.equal(LOCAL_MCP_SERVER_VERSION, '0.4.0');

    // 1. Default off: tools/list only exposes original 3 read-only tools
    const listOff = await handleMcpJsonRpcRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      defaultDeps,
    );
    assert.deepEqual(
      listOff.result.tools.map((t) => t.name),
      [...LOCAL_MCP_READONLY_TOOL_NAMES],
    );

    // Default off: tools/call rejects context-saver tools
    for (const toolName of CONTEXT_SAVER_TOOL_NAMES) {
      const callOff = await handleMcpJsonRpcRequest(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: {} } },
        dynamicDeps,
      );
      assert.ok(callOff.error, `${toolName} should be rejected when disabled`);
      assert.equal(callOff.error.code, -32602);
    }

    // 2. Enable with whitelisted workspace
    enabledFlag = true;
    allowedList = [allowedWs];

    const listOn = await handleMcpJsonRpcRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      dynamicDeps,
    );
    assert.deepEqual(
      listOn.result.tools.map((t) => t.name),
      [...LOCAL_MCP_READONLY_TOOL_NAMES, ...CONTEXT_SAVER_TOOL_NAMES],
    );

    // Read normal file inside whitelisted workspace succeeds
    const okRead = await handleMcpJsonRpcRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'read_file_slices',
          arguments: {
            workspace: allowedWs,
            slices: [{ path: 'hello.ts', startLine: 1, endLine: 5 }],
          },
        },
      },
      dynamicDeps,
    );
    assert.equal(okRead.error, undefined);
    assert.equal(okRead.result.isError, false);
    assert.ok(okRead.result.content[0].text.includes('hello wave2'));

    // Access outside whitelisted workspace is denied
    const outsideRead = await handleMcpJsonRpcRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'read_file_slices',
          arguments: {
            workspace: outsideWs,
            slices: [{ path: 'leak.txt', startLine: 1, endLine: 5 }],
          },
        },
      },
      dynamicDeps,
    );
    assert.equal(outsideRead.result.isError, true);
    assert.ok(!outsideRead.result.content[0].text.includes('should never be readable'));

    // Sensitive files blocked by secret-shield union + fail-closed
    const envRead = await handleMcpJsonRpcRequest(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'read_file_slices',
          arguments: {
            workspace: allowedWs,
            slices: [{ path: '.env.production', startLine: 1, endLine: 5 }],
          },
        },
      },
      dynamicDeps,
    );
    assert.ok(!envRead.result.content[0].text.includes('super_secret_value_123456'));

    const saRead = await handleMcpJsonRpcRequest(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'read_file_slices',
          arguments: {
            workspace: allowedWs,
            slices: [{ path: 'service-account.json', startLine: 1, endLine: 5 }],
          },
        },
      },
      dynamicDeps,
    );
    assert.ok(!saRead.result.content[0].text.includes('BEGIN PRIVATE KEY'));

    // Fail-closed verification on buildEffectiveContextSaverConfig
    const throwingCfg = buildEffectiveContextSaverConfig({
      enabled: true,
      allowedWorkspaces: [allowedWs],
      isSensitivePath: () => {
        throw new Error('custom matcher crash');
      },
    });
    assert.equal(throwingCfg.isSensitivePath('normal.ts'), true);

    // ConfigStore sanitization rejects UNC & relative paths
    const cleanPatch = sanitizeRuntimePreferencesPatch({
      localMcpContextSaverEnabled: true,
      localMcpAllowedWorkspaces: [
        '\\\\evil-server\\share',
        'relative/path',
        allowedWs,
      ],
    });
    assert.equal(cleanPatch.localMcpContextSaverEnabled, true);
    assert.deepEqual(cleanPatch.localMcpAllowedWorkspaces, [allowedWs]);
  } finally {
    si1.close();
    si2.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Backup manifest includes scene-presets.json and work-summary-notes.json while excluding credentials', async () => {
  const root = makeTempDir('agb-w2-backup-');
  const geminiDir = join(root, 'gemini');
  const stateDir = join(root, 'state');
  const restoreStateDir = join(root, 'restore-state');
  const outDir = join(root, 'out');
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(join(stateDir, 'accounts'), { recursive: true });
  mkdirSync(restoreStateDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const presetsContent = JSON.stringify({ schema: 1, presets: [{ id: 'p1', name: 'Coding' }] }, null, 2);
  const notesContent = JSON.stringify({ schema: 1, notes: { 'day:2026-12-27': { text: 'Shipped v0.4.0' } } }, null, 2);

  writeFileSync(join(stateDir, 'scene-presets.json'), presetsContent, 'utf8');
  writeFileSync(join(stateDir, 'work-summary-notes.json'), notesContent, 'utf8');
  // Seed sensitive credential files that MUST NEVER enter the backup
  writeFileSync(join(stateDir, 'oauth_creds.json'), '{"refresh_token":"secret"}', 'utf8');
  writeFileSync(join(stateDir, 'accounts', 'acc1.json'), '{"token":"secret"}', 'utf8');

  const zipPath = join(outDir, 'v040-backup.zip');
  try {
    const res = await createBackupArchive({
      targetZipPath: zipPath,
      scopes: ['box_data'],
      geminiDir,
      stateDir,
    });

    assert.equal(res.manifest.appVersion, '0.4.0');
    assert.equal(res.manifest.excludesCredentials, true);
    const relPaths = res.manifest.entries.map((e) => e.relativeTargetPath);
    assert.ok(relPaths.includes('scene-presets.json'), 'manifest must include scene-presets.json');
    assert.ok(relPaths.includes('work-summary-notes.json'), 'manifest must include work-summary-notes.json');
    assert.equal(relPaths.some((p) => p.includes('oauth') || p.includes('accounts')), false);

    // Restore into clean state directory
    const restored = await restoreBackupArchive({
      zipPath,
      conflictStrategy: 'overwrite',
      geminiDir,
      stateDir: restoreStateDir,
      isAntigravityRunning: async () => false,
      useSystemTrash: false,
    });
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(join(restoreStateDir, 'scene-presets.json'), 'utf8'), presetsContent);
    assert.equal(readFileSync(join(restoreStateDir, 'work-summary-notes.json'), 'utf8'), notesContent);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
