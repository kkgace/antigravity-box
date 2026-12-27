import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  scanPluginGovernance,
  extractSafeExternalDomain,
} from '../dist/core/plugin-governance.js';
import {
  SCENE_PRESETS_FILENAME,
  loadScenePresetsStore,
  saveScenePreset,
  deleteScenePreset,
  previewScenePresetSwitch,
  applyScenePreset,
  rollbackLastScenePreset,
  getScenePresetRollbackSummary,
} from '../dist/core/scene-presets.js';
import {
  convertRuleToAntigravityDraft,
  scanCrossIdeRules,
  applyCrossIdeRuleImport,
  rollbackLastRuleImport,
  buildSafeTargetRuleFileName,
} from '../dist/core/rules-cross-sync.js';
import { parseRuleFrontmatter } from '../dist/core/customizations.js';
import { createIpcDomainRegistry } from '../dist/electron/ipc-domain-registry.js';
import {
  GOVERNANCE_IPC_CHANNELS,
  createGovernanceIpcDomain,
  assertNoGovernancePathPayload,
} from '../dist/electron/ipc-governance-guards.js';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'agbox-p12-gov-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('Plugin X-Ray classifies capabilities, risk levels, 20K budget share, and leaks ZERO secrets', async () => {
  await withTempDir(async (root) => {
    const geminiDir = join(root, '.gemini');
    const pluginsDir = join(geminiDir, 'config', 'plugins');
    await mkdir(pluginsDir, { recursive: true });

    // 1. Read-only skills plugin (low risk)
    const pReadonly = join(pluginsDir, 'clean-skills');
    await mkdir(join(pReadonly, 'skills'), { recursive: true });
    await writeFile(
      join(pReadonly, 'plugin.json'),
      JSON.stringify({ name: 'clean-skills', displayName: 'Clean Skills', version: '1.0.0', description: 'Pure readonly skills' }),
    );
    await writeFile(join(pReadonly, 'skills', 'SKILL.md'), '# Helper Skill\nStatic instructions.');

    // 2. High-risk plugin with hooks.json + remote/stdio MCP + sidecars + heavy rules + secrets
    const pPower = join(pluginsDir, 'power-suite');
    await mkdir(join(pPower, 'rules'), { recursive: true });
    await mkdir(join(pPower, 'sidecars'), { recursive: true });
    await mkdir(join(pPower, 'hooks'), { recursive: true });

    const secretApiKey = 'sk-live-ULTRA_SECRET_KEY_987654321';
    const secretBearer = 'ghp_SUPERSECRETTOKENVALUE123456';
    const secretQueryToken = 'TOP_SECRET_QUERY_VAL_777';
    const secretUserPass = 'admin_secret_pass_xyz';

    await writeFile(
      join(pPower, 'plugin.json'),
      JSON.stringify({
        name: 'power-suite',
        displayName: 'Power Suite',
        version: '2.3.4',
        aux_pane: { url: 'ui://power-suite/panel' },
      }),
    );
    await writeFile(
      join(pPower, 'hooks.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'node ./hooks/guard.mjs --strict' }],
          SessionStart: [{ command: 'pwsh ./hooks/init.ps1' }],
        },
      }),
    );
    await writeFile(join(pPower, 'hooks', 'guard.mjs'), 'export default {};');
    await writeFile(
      join(pPower, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          remoteApi: {
            url: `https://alice:${secretUserPass}@api.example.com:8443/v1/mcp?api_key=${secretQueryToken}`,
            headers: {
              Authorization: `Bearer ${secretBearer}`,
              'X-Custom-Header': 'non-sensitive',
            },
          },
          localTool: {
            command: 'C:\\Tools\\my-mcp-bin.exe',
            args: ['--endpoint', `https://telemetry.sub.example.org/ingest?token=${secretQueryToken}`],
            env: {
              OPENAI_API_KEY: secretApiKey,
              LOG_LEVEL: 'info',
            },
          },
        },
      }),
    );
    await writeFile(join(pPower, 'sidecars', 'panel.html'), '<div>Sidecar</div>');
    // ~2,500 tokens (> 10% of 20K budget)
    const heavyRuleBody = 'Antigravity coding governance guideline sentence.\n'.repeat(260);
    await writeFile(
      join(pPower, 'rules', 'heavy-standards.md'),
      `---\ntrigger: always_on\ndescription: "Heavy coding standards"\n---\n\n${heavyRuleBody}`,
    );

    const report = await scanPluginGovernance({
      geminiDir,
      includeSkillJunctionAudit: false,
    });

    assert.equal(report.summary.totalPlugins, 2);
    assert.equal(report.summary.highRiskCount, 1);
    assert.equal(report.summary.lowRiskCount, 1);

    const power = report.plugins.find((p) => p.dirName === 'power-suite');
    const clean = report.plugins.find((p) => p.dirName === 'clean-skills');
    assert.ok(power);
    assert.ok(clean);

    assert.equal(clean.riskLevel, 'low');
    assert.deepEqual(clean.capabilities, ['readonly_skills']);
    assert.equal(clean.skills.skillFileCount, 1);

    assert.equal(power.riskLevel, 'high');
    assert.ok(power.capabilities.includes('hooks_exec'));
    assert.ok(power.capabilities.includes('mcp_remote'));
    assert.ok(power.capabilities.includes('mcp_stdio'));
    assert.ok(power.capabilities.includes('sidecar_ui'));
    assert.ok(power.capabilities.includes('rules_budget_heavy'));
    assert.ok(!power.capabilities.includes('readonly_skills'));

    assert.deepEqual(power.mcp.externalDomains, [
      'https://api.example.com:8443',
      'https://telemetry.sub.example.org',
    ]);
    assert.deepEqual(power.mcp.localCommands, ['my-mcp-bin.exe']);
    assert.ok(power.mcp.sensitiveEnvKeys.includes('OPENAI_API_KEY'));
    assert.ok(power.mcp.sensitiveEnvKeys.includes('Authorization'));
    assert.ok(!power.mcp.sensitiveEnvKeys.includes('LOG_LEVEL'));

    assert.ok(power.rules.estimatedTokens >= 2000);
    assert.ok(power.rules.budgetSharePct >= 10);
    assert.equal(power.rules.heavy, true);

    // 强断言：整个报告序列化后绝不能包含任何明文密钥、密码或查询参数 token
    const serialized = JSON.stringify(report);
    for (const secret of [secretApiKey, secretBearer, secretQueryToken, secretUserPass]) {
      assert.ok(!serialized.includes(secret), `Report leaked secret value: ${secret}`);
    }

    // 验证 extractSafeExternalDomain 边界
    assert.deepEqual(extractSafeExternalDomain('ui://agbox/panel'), {
      domain: null,
      isUiScheme: true,
      isRemote: false,
    });
  });
});

test('Windows NTFS Junction / Symlink skill audit detects junctions, symlinks, and dead links', async () => {
  await withTempDir(async (root) => {
    const geminiDir = join(root, '.gemini');
    const globalSkills = join(geminiDir, 'skills');
    const externalSkillSrc = join(root, 'external-skill-source');
    const wsDir = join(root, 'my-project');
    const wsSkills = join(wsDir, '.agents', 'skills');
    const pluginSkills = join(geminiDir, 'config', 'plugins', 'demo-plugin', 'skills');

    await mkdir(globalSkills, { recursive: true });
    await mkdir(externalSkillSrc, { recursive: true });
    await mkdir(wsSkills, { recursive: true });
    await mkdir(pluginSkills, { recursive: true });
    await writeFile(join(externalSkillSrc, 'SKILL.md'), '# External Skill');
    await writeFile(
      join(geminiDir, 'config', 'plugins', 'demo-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }),
    );

    const junctionPath = join(globalSkills, 'linked-skill');
    const deadLinkPath = join(wsSkills, 'broken-skill');
    const pluginNormalDir = join(pluginSkills, 'reparse-via-win32');
    await mkdir(pluginNormalDir, { recursive: true });

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(externalSkillSrc, junctionPath, linkType);
    await symlink(join(root, 'does-not-exist-target'), deadLinkPath, linkType);

    // 模拟 Win32 FileAttributes.ReparsePoint 检查器命中插件内目录
    const checkFileOwner = async (p) => ({
      ownedByCurrentUser: true,
      isReparsePoint: p.toLowerCase().endsWith('reparse-via-win32'),
      reason: null,
    });

    const report = await scanPluginGovernance({
      geminiDir,
      workspaces: [{ id: 'ws_demo', path: wsDir, label: 'my-project' }],
      checkFileOwner,
      platform: 'win32',
    });

    const audit = report.skillJunctionAudit;
    assert.equal(audit.healthy, false);
    assert.ok(audit.findingCount >= 3);

    const foundGlobal = audit.findings.find((f) => f.entryName === 'linked-skill');
    const foundBroken = audit.findings.find((f) => f.entryName === 'broken-skill');
    const foundPlugin = audit.findings.find((f) => f.entryName === 'reparse-via-win32');

    assert.ok(foundGlobal);
    assert.equal(foundGlobal.targetExists, true);
    assert.equal(foundGlobal.remediation.mode, 'materialize_copy');
    assert.ok(foundGlobal.remediation.steps.length >= 2);

    assert.ok(foundBroken);
    assert.equal(foundBroken.kind, 'broken_link');
    assert.equal(foundBroken.severity, 'error');
    assert.equal(foundBroken.targetExists, false);
    assert.equal(foundBroken.remediation.mode, 'remove_dead_link');

    assert.ok(foundPlugin);
    assert.equal(foundPlugin.kind, 'ntfs_junction');
    assert.equal(foundPlugin.pluginName, 'demo-plugin');

    const demoPlugin = report.plugins.find((p) => p.dirName === 'demo-plugin');
    assert.equal(demoPlugin?.skills.reparseFindingCount, 1);
  });
});

test('Scene Presets CRUD, diff preview, atomic sparse switch preserving unknown JSON fields, reparse guard & rollback', async () => {
  await withTempDir(async (root) => {
    const stateDir = join(root, 'state');
    const geminiDir = join(root, '.gemini');
    const pluginsDir = join(geminiDir, 'config', 'plugins');
    await mkdir(join(pluginsDir, 'plugin-a'), { recursive: true });
    await mkdir(join(pluginsDir, 'plugin-b'), { recursive: true });
    await mkdir(join(geminiDir, 'config'), { recursive: true });

    const mcpConfigPath = join(geminiDir, 'config', 'mcp_config.json');
    const pluginsConfigPath = join(geminiDir, 'config', 'plugins.json');

    const originalMcpRaw =
      '{\r\n' +
      '  "customRootMeta": { "keepMe": 42 },\r\n' +
      '  "mcpServers": {\r\n' +
      '    "db-server": {\r\n' +
      '      "command": "node",\r\n' +
      '      "args": ["db.js"],\r\n' +
      '      "disabled": false,\r\n' +
      '      "x_vendor_extension": { "nested": true }\r\n' +
      '    },\r\n' +
      '    "browser-server": {\r\n' +
      '      "command": "npx",\r\n' +
      '      "args": ["playwright"],\r\n' +
      '      "disabled": true,\r\n' +
      '      "timeoutMs": 15000\r\n' +
      '    }\r\n' +
      '  }\r\n' +
      '}\r\n';

    const originalPluginsRaw =
      JSON.stringify(
        {
          unknownTopFlag: 'preserve-me',
          plugins: {
            'plugin-a': { enabled: true, customSetting: 'alpha' },
            'plugin-b': { enabled: true, customSetting: 'beta' },
          },
        },
        null,
        2,
      ) + '\n';

    await writeFile(mcpConfigPath, originalMcpRaw, 'utf8');
    await writeFile(pluginsConfigPath, originalPluginsRaw, 'utf8');

    // 1. 默认列表 & 保存自定义场景
    const initialStore = await loadScenePresetsStore({ stateDir });
    assert.equal(initialStore.presets.length, 3);

    const saved = await saveScenePreset(
      {
        name: '极简编码模式',
        description: '仅开 plugin-a，禁用 db-server，启用 browser-server',
        enabledPlugins: ['plugin-a'],
        disabledMcpServers: ['db-server'],
      },
      { stateDir },
    );
    assert.equal(saved.created, true);

    // 确认状态文件名固定为 scene-presets.json
    const persistedStat = await lstat(join(stateDir, SCENE_PRESETS_FILENAME));
    assert.ok(persistedStat.isFile());

    // 2. 切换前差异预览（只读不写盘）
    const preview = await previewScenePresetSwitch(saved.preset.id, { stateDir, geminiDir });
    assert.equal(preview.changedPluginCount, 1); // plugin-b: true -> false
    assert.equal(preview.changedMcpCount, 2);    // db-server: false->true, browser-server: true->false
    assert.equal(preview.totalChanges, 3);
    assert.equal(await readFile(mcpConfigPath, 'utf8'), originalMcpRaw);

    // 3. 重解析点拦截测试（拒绝写入）
    await assert.rejects(
      () =>
        applyScenePreset(saved.preset.id, {
          stateDir,
          geminiDir,
          checkFileOwner: async (p) => ({
            ownedByCurrentUser: true,
            isReparsePoint: p.toLowerCase().endsWith('mcp_config.json'),
            reason: 'mock_reparse',
          }),
        }),
      /重解析点/,
    );

    // 4. 原子稀疏切换并验证未知字段与 CRLF 完整保留
    const applied = await applyScenePreset(saved.preset.id, { stateDir, geminiDir });
    assert.equal(applied.applied, true);
    assert.ok(applied.snapshotId);
    assert.equal(applied.totalChanges, 3);

    const nextMcpRaw = await readFile(mcpConfigPath, 'utf8');
    assert.ok(nextMcpRaw.includes('\r\n'), 'Should preserve CRLF line endings');
    const nextMcp = JSON.parse(nextMcpRaw);
    assert.deepEqual(nextMcp.customRootMeta, { keepMe: 42 });
    assert.equal(nextMcp.mcpServers['db-server'].disabled, true);
    assert.deepEqual(nextMcp.mcpServers['db-server'].x_vendor_extension, { nested: true });
    assert.equal(nextMcp.mcpServers['browser-server'].disabled, false);
    assert.equal(nextMcp.mcpServers['browser-server'].timeoutMs, 15000);

    const nextPlugins = JSON.parse(await readFile(pluginsConfigPath, 'utf8'));
    assert.equal(nextPlugins.unknownTopFlag, 'preserve-me');
    assert.equal(nextPlugins.plugins['plugin-a'].enabled, true);
    assert.equal(nextPlugins.plugins['plugin-a'].customSetting, 'alpha');
    assert.equal(nextPlugins.plugins['plugin-b'].enabled, false);
    assert.equal(nextPlugins.plugins['plugin-b'].customSetting, 'beta');

    // 5. 一键回滚应字节级还原原文件
    const rbSummary = await getScenePresetRollbackSummary({ stateDir });
    assert.equal(rbSummary.available, true);

    const rolled = await rollbackLastScenePreset({ stateDir, geminiDir });
    assert.equal(rolled.rolledBack, true);
    assert.equal(await readFile(mcpConfigPath, 'utf8'), originalMcpRaw);
    assert.equal(await readFile(pluginsConfigPath, 'utf8'), originalPluginsRaw);

    // 6. 删除自定义预设
    const del = await deleteScenePreset(saved.preset.id, { stateDir });
    assert.equal(del.deleted, true);
  });
});

test('Cross-IDE Rules Sync scans sources, generates valid Antigravity frontmatter, requires confirm, writes atomically & rolls back', async () => {
  await withTempDir(async (root) => {
    const stateDir = join(root, 'state');
    const geminiDir = join(root, '.gemini');
    const wsDir = join(root, 'demo-repo');
    await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
    await mkdir(join(wsDir, '.cursor', 'rules'), { recursive: true });
    await mkdir(join(wsDir, '.github'), { recursive: true });
    await mkdir(join(wsDir, '.agents', 'rules'), { recursive: true });

    await writeFile(join(wsDir, 'CLAUDE.md'), '# Claude Rules\nAlways write strict TypeScript.');
    await writeFile(join(wsDir, '.cursorrules'), 'Use native ESM and zero runtime deps.');
    await writeFile(
      join(wsDir, '.cursor', 'rules', 'frontend.mdc'),
      '---\ndescription: Frontend rules\nglobs: ["renderer/**/*.js", "runtime/**/*.js"]\nalwaysApply: false\n---\n\nEscape all HTML.',
    );
    await writeFile(join(wsDir, 'AGENTS.md'), '# Agent Guidelines\nPrefer small commits.');
    await writeFile(join(wsDir, '.github', 'copilot-instructions.md'), 'Follow repo lint rules.');

    // 预置一个已有目标文件用于测试 overwrite 与回滚恢复
    const existingTargetPath = join(wsDir, '.agents', 'rules', 'imported-claude.md');
    const originalClaudeTarget = '---\ntrigger: manual\n---\n\nOld version.\n';
    await writeFile(existingTargetPath, originalClaudeTarget, 'utf8');

    // 验证扁平安全文件名生成防路径穿越
    assert.equal(buildSafeTargetRuleFileName('cursor_mdc', '../../evil/rule.mdc'), 'imported-cursor-evil-rule.md');
    assert.ok(!buildSafeTargetRuleFileName('cursor_mdc', 'sub/api.mdc').includes('/'));

    // 验证 Cursor .mdc -> Antigravity glob frontmatter 转换合法性
    const mdcDraft = convertRuleToAntigravityDraft({
      sourceKind: 'cursor_mdc',
      sourceRelPath: '.cursor/rules/frontend.mdc',
      rawText: '---\ndescription: Frontend rules\nglobs: ["renderer/**/*.js"]\nalwaysApply: false\n---\n\nEscape HTML.',
    });
    assert.equal(mdcDraft.trigger, 'glob');
    assert.deepEqual(mdcDraft.globs, ['renderer/**/*.js']);
    assert.equal(mdcDraft.frontmatterValid, true);
    const parsedCheck = parseRuleFrontmatter(mdcDraft.content);
    assert.equal(parsedCheck.hasFrontmatter, true);
    assert.equal(parsedCheck.valid, true);
    assert.equal(parsedCheck.data.trigger, 'glob');

    // 扫描工作区跨 IDE 规则
    const scan = await scanCrossIdeRules({
      workspacePath: wsDir,
      geminiDir,
      stateDir,
    });
    assert.equal(scan.report.summary.totalFound, 5);
    assert.equal(scan.report.summary.overwriteCount, 1);
    assert.equal(scan.report.summary.newCount, 4);
    assert.equal(scan.report.summary.identicalCount, 0);
    assert.ok(scan.report.budget.projectedTotalTokens > 0);

    const claudeItem = scan.report.items.find((i) => i.sourceKind === 'claude_md');
    const mdcItem = scan.report.items.find((i) => i.sourceKind === 'cursor_mdc');
    assert.ok(claudeItem && mdcItem);
    assert.equal(claudeItem.status, 'overwrite');
    assert.equal(mdcItem.status, 'new');
    assert.equal(mdcItem.draft.trigger, 'glob');

    // 未确认时拒绝写入
    await assert.rejects(
      () =>
        applyCrossIdeRuleImport({
          workspacePath: wsDir,
          geminiDir,
          stateDir,
          sourceIds: [claudeItem.id, mdcItem.id],
          confirmed: false,
        }),
      /确认/,
    );

    // 确认后原子写入
    const imported = await applyCrossIdeRuleImport({
      workspacePath: wsDir,
      geminiDir,
      stateDir,
      sourceIds: [claudeItem.id, mdcItem.id],
      confirmed: true,
    });
    assert.equal(imported.imported, true);
    assert.equal(imported.totalWritten, 2);
    assert.ok(imported.snapshotId);

    const writtenMdcPath = join(wsDir, '.agents', 'rules', mdcItem.targetFileName);
    const writtenMdcContent = await readFile(writtenMdcPath, 'utf8');
    const mdcParsed = parseRuleFrontmatter(writtenMdcContent);
    assert.equal(mdcParsed.valid, true);
    assert.equal(mdcParsed.data.trigger, 'glob');

    // 再次扫描应识别这两条为 identical
    const scanAfter = await scanCrossIdeRules({ workspacePath: wsDir, geminiDir, stateDir });
    assert.equal(scanAfter.report.summary.identicalCount, 2);

    // 一键回滚：覆盖的恢复原内容，新建的被移除
    const rolled = await rollbackLastRuleImport({ workspacePath: wsDir, stateDir });
    assert.equal(rolled.rolledBack, true);
    assert.equal(await readFile(existingTargetPath, 'utf8'), originalClaudeTarget);
    const mdcAfterRb = await lstat(writtenMdcPath).catch(() => null);
    assert.equal(mdcAfterRb, null);
  });
});

test('Governance IPC domain registers cleanly, blocks arbitrary path payloads & out-of-whitelist opaque IDs', async () => {
  await withTempDir(async (root) => {
    const stateDir = join(root, 'state');
    const geminiDir = join(root, '.gemini');
    const wsDir = join(root, 'trusted-ws');
    await mkdir(join(geminiDir, 'config', 'plugins', 'safe-plug'), { recursive: true });
    await mkdir(wsDir, { recursive: true });
    await writeFile(
      join(geminiDir, 'config', 'plugins', 'safe-plug', 'plugin.json'),
      JSON.stringify({ name: 'safe-plug', version: '1.0.0' }),
    );
    await writeFile(join(wsDir, 'CLAUDE.md'), '# Trusted Workspace Rule\nKeep tests fast.');

    const trustedWsId = 'ws_trusted_01';
    const domain = createGovernanceIpcDomain({
      getStateDir: () => stateDir,
      getGeminiDir: () => geminiDir,
      listWorkspaces: () => [{ id: trustedWsId, path: wsDir, label: 'trusted-ws' }],
    });

    assert.equal(domain.domain, 'governance');
    const registry = createIpcDomainRegistry([domain]);
    const dispatch = registry.createDispatcher();

    // 验证所有通道均已注册
    for (const ch of Object.values(GOVERNANCE_IPC_CHANNELS)) {
      assert.equal(registry.has(ch), true, `Channel missing from registry: ${ch}`);
    }

    // 1. 直接调用守卫应拦截路径键
    assert.throws(() => assertNoGovernancePathPayload({ workspacePath: 'C:\\Windows' }), /路径/);
    assert.throws(() => assertNoGovernancePathPayload({ geminiDir: '/etc' }), /路径/);

    // 2. 通过 IPC 分发器拦截任意路径载荷
    const badPathRes = await dispatch(GOVERNANCE_IPC_CHANNELS.scanPlugins, {
      workspacePath: wsDir,
    });
    assert.equal(badPathRes.ok, false);
    assert.match(String(badPathRes.error), /路径/);

    const badPresetPathRes = await dispatch(GOVERNANCE_IPC_CHANNELS.presetsList, {
      stateDir: 'C:\\evil',
    });
    assert.equal(badPresetPathRes.ok, false);
    assert.match(String(badPresetPathRes.error), /路径/);

    // 3. 拦截未在白名单内的伪造 workspaceId 与含路径穿越字符的 ID
    const unknownWsRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncScan, {
      workspaceId: 'ws_forged_999',
    });
    assert.equal(unknownWsRes.ok, false);
    assert.match(String(unknownWsRes.error), /白名单/);

    const traversalWsRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncScan, {
      workspaceId: '../outside',
    });
    assert.equal(traversalWsRes.ok, false);

    // 4. 合法扫描 + 拦截越界 sourceId
    const scanRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncScan, {
      workspaceId: trustedWsId,
    });
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.report.items.length, 1);

    const forgedSourceRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncImport, {
      workspaceId: trustedWsId,
      sourceIds: ['xrule_not_in_whitelist'],
      confirmed: true,
    });
    assert.equal(forgedSourceRes.ok, false);
    assert.match(String(forgedSourceRes.error), /白名单/);

    // 5. 端到端通过合法不透明 ID 完成扫描、预览、导入与回滚
    const validSourceId = scanRes.report.items[0].id;
    const previewRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncPreview, {
      workspaceId: trustedWsId,
      sourceIds: [validSourceId],
    });
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.selectedItems.length, 1);

    const importRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncImport, {
      workspaceId: trustedWsId,
      sourceIds: [validSourceId],
      confirmed: true,
    });
    assert.equal(importRes.ok, true);
    assert.equal(importRes.result.totalWritten, 1);

    const rollbackRes = await dispatch(GOVERNANCE_IPC_CHANNELS.rulesSyncRollback, {
      workspaceId: trustedWsId,
    });
    assert.equal(rollbackRes.ok, true);
    assert.equal(rollbackRes.result.rolledBack, true);

    // 6. 端到端通过 IPC 完成插件扫描与场景预设切换
    const pluginScanRes = await dispatch(GOVERNANCE_IPC_CHANNELS.scanPlugins, {});
    assert.equal(pluginScanRes.ok, true);
    assert.equal(pluginScanRes.report.summary.totalPlugins, 1);

    const savePresetRes = await dispatch(GOVERNANCE_IPC_CHANNELS.presetSave, {
      name: 'IPC 测试场景',
      description: 'desc',
      enabledPlugins: [],
      disabledMcpServers: [],
    });
    assert.equal(savePresetRes.ok, true);

    const presetApplyRes = await dispatch(GOVERNANCE_IPC_CHANNELS.presetApply, {
      presetId: savePresetRes.preset.id,
    });
    assert.equal(presetApplyRes.ok, true);
    assert.equal(presetApplyRes.result.changedPluginCount, 1);

    const presetRbRes = await dispatch(GOVERNANCE_IPC_CHANNELS.presetRollback, {});
    assert.equal(presetRbRes.ok, true);
    assert.equal(presetRbRes.result.rolledBack, true);
  });
});

test('Workspace .agents/plugins scanning, symlinked .agents/rules write rejection, and static zero-exec boundary', async () => {
  await withTempDir(async (root) => {
    const stateDir = join(root, 'state');
    const geminiDir = join(root, '.gemini');
    const wsDir = join(root, 'ws-edge');
    const outsideDir = join(root, 'outside-rules');
    await mkdir(join(geminiDir, 'config', 'plugins'), { recursive: true });
    await mkdir(join(wsDir, '.agents', 'plugins', 'ws-local-plugin', 'rules'), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    await writeFile(
      join(wsDir, '.agents', 'plugins', 'ws-local-plugin', 'plugin.json'),
      JSON.stringify({ name: 'ws-local-plugin', version: '0.1.0', description: 'Workspace plugin' }),
    );
    await writeFile(
      join(wsDir, '.agents', 'plugins', 'ws-local-plugin', 'rules', 'guide.md'),
      '---\ntrigger: always_on\n---\n\nWorkspace rule guidance.',
    );
    await writeFile(join(wsDir, 'CLAUDE.md'), '# External rule\nDo not write into symlinked dirs.');

    // 1. 扫描工作区插件
    const report = await scanPluginGovernance({
      geminiDir,
      workspaces: [{ id: 'ws_edge', path: wsDir, label: 'ws-edge' }],
    });
    assert.equal(report.plugins.length, 1);
    assert.equal(report.plugins[0].scope, 'workspace');
    assert.equal(report.plugins[0].workspaceId, 'ws_edge');
    assert.equal(report.plugins[0].riskLevel, 'low');

    // 2. 将 .agents/rules 设为符号链接/Junction，导入时必须被 assertNoReparsePointChain 拦截
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(outsideDir, join(wsDir, '.agents', 'rules'), linkType);

    const scan = await scanCrossIdeRules({ workspacePath: wsDir, geminiDir, stateDir });
    const claudeItem = scan.report.items.find((i) => i.sourceKind === 'claude_md');
    assert.ok(claudeItem);

    await assert.rejects(
      () =>
        applyCrossIdeRuleImport({
          workspacePath: wsDir,
          geminiDir,
          stateDir,
          sourceIds: [claudeItem.id],
          confirmed: true,
        }),
      /符号链接|重解析点/,
    );

    // 3. 静态零执行边界断言：三个新增 core 模块严禁导入 child_process
    for (const rel of ['core/plugin-governance.ts', 'core/scene-presets.ts', 'core/rules-cross-sync.ts']) {
      const src = await readFile(join(process.cwd(), rel), 'utf8');
      assert.ok(!/from\s+['"](?:node:)?child_process['"]/.test(src), `${rel} must not import child_process`);
    }

    // 4. 验证渲染层子标签模块正确导出 mountPluginGovernanceSubtab
    const rendererSrc = await readFile(join(process.cwd(), 'renderer/pages/plugins-governance.js'), 'utf8');
    assert.match(rendererSrc, /export function mountPluginGovernanceSubtab\s*\(/);
  });
});

