import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  RULE_TOKEN_BUDGET_LIMIT,
  estimateTokenCount,
  extractRecentWorkspacesFromLedger,
  findDuplicateRules,
  parseJsonWithLocation,
  parseRuleFrontmatter,
  resolveAuthorizedCustomizationOpenTarget,
  resolveCommandInPathStatic,
  rollbackLastMcpConfigChange,
  scanCustomizations,
  updateMcpServerConfig,
} from '../dist/core/customizations.js';
import { assertNoReparsePointChain } from '../dist/windows/paths.js';
import { Backend } from '../dist/electron/backend.js';
import { ALLOWED_RUNTIME_PREFERENCE_KEYS } from '../dist/electron/config-store.js';
import {
  handleCustomizationsMcpRollback,
  handleCustomizationsMcpUpdate,
  handleCustomizationsOpenItem,
  handleCustomizationsScan,
  handleCustomizationsWorkspaceAdd,
  handleCustomizationsWorkspaceRemove,
} from '../dist/electron/ipc-customizations-guards.js';

// ============================================================================
// 1. YAML frontmatter 解析 + 缺失/损坏/trigger: alwaysOn 误写检测
// ============================================================================
test('P1-1 Lint ①: 检测 frontmatter 缺失、YAML 损坏与 trigger: alwaysOn 驼峰误写', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-fm-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const rulesDir = join(geminiDir, 'config', 'rules');
  await mkdir(rulesDir, { recursive: true });

  // 1) 正常规则
  await writeFile(
    join(rulesDir, 'good.md'),
    '---\ntrigger: always_on\ndescription: Standard coding guidelines\n---\nUse TypeScript strict mode across all modules.\n',
    'utf8',
  );
  // 2) 缺失 frontmatter
  await writeFile(
    join(rulesDir, 'no-fm.md'),
    '# Plain rule without frontmatter\nAlways write clean unit tests for core utilities.\n',
    'utf8',
  );
  // 3) 驼峰误写 trigger: alwaysOn（导致官方静默丢弃）
  await writeFile(
    join(rulesDir, 'typo-trigger.md'),
    '---\ntrigger: alwaysOn\ndescription: Mistyped trigger\n---\nNever commit secret keys to version control.\n',
    'utf8',
  );
  // 4) 格式损坏（未闭合 ---）
  await writeFile(
    join(rulesDir, 'broken-fm.md'),
    '---\ntrigger: always_on\nmissing closing fence\n',
    'utf8',
  );
  // 5) glob 缺少 globs 字段 & model_decision 缺少 description
  await writeFile(
    join(rulesDir, 'glob-no-pattern.md'),
    '---\ntrigger: glob\n---\nApply formatting rules to files.\n',
    'utf8',
  );
  await writeFile(
    join(rulesDir, 'model-no-desc.md'),
    '---\ntrigger: model_decision\n---\nApply architecture checks when refactoring.\n',
    'utf8',
  );

  // 单测直接调用解析器
  const parsedTypo = parseRuleFrontmatter('---\ntrigger: alwaysOn\n---\nBody\n');
  assert.equal(parsedTypo.hasFrontmatter, true);
  assert.equal(parsedTypo.valid, true);
  assert.equal(parsedTypo.data.trigger, 'alwaysOn');

  const parsedTab = parseRuleFrontmatter('---\n\ttrigger: always_on\n---\nBody\n');
  assert.equal(parsedTab.valid, false);

  const { report } = await scanCustomizations({ geminiDir });
  const codes = new Map();
  for (const iss of report.issues) {
    codes.set(`${iss.code}:${iss.displayPath}`, iss);
  }

  const typoIss = codes.get('rule_trigger_invalid:~/.gemini/config/rules/typo-trigger.md');
  assert.ok(typoIss, '应检出 trigger: alwaysOn 非法触发值');
  assert.equal(typoIss.severity, 'error');
  assert.match(typoIss.suggestion ?? '', /always_on/);

  const noFmIss = codes.get('rule_frontmatter_missing:~/.gemini/config/rules/no-fm.md');
  assert.ok(noFmIss, '应检出缺失 frontmatter');
  assert.equal(noFmIss.severity, 'warning');

  const brokenIss = codes.get('rule_frontmatter_malformed:~/.gemini/config/rules/broken-fm.md');
  assert.ok(brokenIss, '应检出损坏 frontmatter');
  assert.equal(brokenIss.severity, 'error');

  assert.ok(codes.get('rule_glob_missing:~/.gemini/config/rules/glob-no-pattern.md'));
  assert.ok(codes.get('rule_description_missing:~/.gemini/config/rules/model-no-desc.md'));

  // typo-trigger 与 broken-fm 标记为不生效，good.md 标记为生效
  const byName = new Map(report.rules.map((r) => [r.name, r]));
  assert.equal(byName.get('good.md').effective, true);
  assert.equal(byName.get('typo-trigger.md').effective, false);
  assert.equal(byName.get('broken-fm.md').effective, false);
});

// ============================================================================
// 2. 嵌套子目录规则告警
// ============================================================================
test('P1-1 Lint ②: 检测 rules/ 深层嵌套子目录文件（官方扁平扫描不会加载）', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-nested-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const wsDir = join(sandbox, 'project-alpha');
  await mkdir(join(geminiDir, 'config', 'rules', 'backend'), { recursive: true });
  await mkdir(join(wsDir, '.agents', 'rules', 'frontend', 'react'), { recursive: true });

  await writeFile(
    join(geminiDir, 'config', 'rules', 'top.md'),
    '---\ntrigger: always_on\n---\nTop-level global rule.\n',
    'utf8',
  );
  await writeFile(
    join(geminiDir, 'config', 'rules', 'backend', 'api.md'),
    '---\ntrigger: always_on\n---\nNested global rule ignored by flat scanner.\n',
    'utf8',
  );
  await writeFile(
    join(wsDir, '.agents', 'rules', 'frontend', 'react', 'hooks.md'),
    '---\ntrigger: always_on\n---\nDeeply nested workspace rule ignored by flat scanner.\n',
    'utf8',
  );

  const { report } = await scanCustomizations({ geminiDir, customWorkspaces: [wsDir] });
  const nestedIssues = report.issues.filter((i) => i.code === 'rule_nested_subdir');
  assert.equal(nestedIssues.length, 2, '全局与工作区各应检出 1 条嵌套规则错误');
  assert.ok(nestedIssues.every((i) => i.severity === 'error'));

  const nestedRules = report.rules.filter((r) => r.isNested);
  assert.equal(nestedRules.length, 2);
  assert.ok(nestedRules.every((r) => r.effective === false));
  const topRule = report.rules.find((r) => r.name === 'top.md');
  assert.equal(topRule.isNested, false);
  assert.equal(topRule.effective, true);
});

// ============================================================================
// 3. 20,000 Token 预算统计与超限预警
// ============================================================================
test('P1-1 Lint ③: 20,000 Token 规则预算统计、接近预警与超限错误', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-budget-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const wsDir = join(sandbox, 'huge-project');
  await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
  await mkdir(join(wsDir, '.agents', 'rules'), { recursive: true });

  // 全局约 ~17,000 tokens（85% -> warning）: 68,000 ASCII chars -> 17,000 tokens
  const globalPayload = 'A'.repeat(68_000);
  await writeFile(
    join(geminiDir, 'config', 'rules', 'global-big.md'),
    `---\ntrigger: always_on\n---\n${globalPayload}`,
    'utf8',
  );
  // 嵌套规则虽然很大，但不计入生效预算
  await mkdir(join(geminiDir, 'config', 'rules', 'ignored-sub'), { recursive: true });
  await writeFile(
    join(geminiDir, 'config', 'rules', 'ignored-sub', 'huge-ignored.md'),
    `---\ntrigger: always_on\n---\n${'B'.repeat(120_000)}`,
    'utf8',
  );
  // 工作区再加 ~5,000 tokens -> 全局+工作区 ~22,000 tokens (> 20,000 -> exceeded!)
  const wsPayload = 'C'.repeat(20_000);
  await writeFile(
    join(wsDir, '.agents', 'rules', 'ws-extra.md'),
    `---\ntrigger: always_on\n---\n${wsPayload}`,
    'utf8',
  );

  assert.equal(estimateTokenCount('abcd'), 1);
  assert.ok(estimateTokenCount('中文测试文本') >= 4);

  const { report } = await scanCustomizations({ geminiDir, customWorkspaces: [wsDir] });
  assert.equal(report.tokenBudget.limit, RULE_TOKEN_BUDGET_LIMIT);
  assert.equal(report.tokenBudget.global.status, 'warning');
  assert.ok(report.tokenBudget.global.totalTokens >= 16_000 && report.tokenBudget.global.totalTokens <= 18_000);

  const wsBudget = report.tokenBudget.byWorkspace[0];
  assert.ok(wsBudget);
  assert.equal(wsBudget.status, 'exceeded');
  assert.ok(wsBudget.totalTokens > RULE_TOKEN_BUDGET_LIMIT);

  assert.ok(report.issues.some((i) => i.code === 'rule_token_budget_warning' && i.scope === 'global'));
  assert.ok(report.issues.some((i) => i.code === 'rule_token_budget_exceeded' && i.scope === 'workspace'));
});

// ============================================================================
// 4. 重复 / 高度相似规则查重（全局与项目间 + 跨文件）
// ============================================================================
test('P1-1 Lint ④: 基于规范化指纹与 n-gram Jaccard 检出完全重复与高度相似规则', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-dup-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const wsDir = join(sandbox, 'dup-repo');
  await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
  await mkdir(join(wsDir, '.agents', 'rules'), { recursive: true });

  const sharedBody =
    'Always validate external user input before persisting to local SQLite databases and reject symlinks or reparse points across every filesystem write boundary.';
  await writeFile(
    join(geminiDir, 'config', 'rules', 'security-global.md'),
    `---\ntrigger: always_on\n---\n# Security Rule\n${sharedBody}\n`,
    'utf8',
  );
  // 完全重复（不同大小写与 Markdown 标点）
  await writeFile(
    join(wsDir, '.agents', 'rules', 'security-copy.md'),
    `---\ntrigger: always_on\n---\n## security rule\n${sharedBody.toUpperCase()}\n`,
    'utf8',
  );
  // 高度相似（微调几个词）
  await writeFile(
    join(wsDir, '.agents', 'rules', 'security-similar.md'),
    `---\ntrigger: always_on\n---\n# Security Rule\nAlways validate external user input before persisting to local SQLite databases and reject symlinks or reparse points across filesystem write boundaries.\n`,
    'utf8',
  );
  // 完全不相关规则
  await writeFile(
    join(wsDir, '.agents', 'rules', 'ui-palette.md'),
    '---\ntrigger: always_on\n---\nPrefer Google Blue #4285F4 accent tokens with rounded 12px Fluent card surfaces in light and dark themes.\n',
    'utf8',
  );

  const { report } = await scanCustomizations({ geminiDir, customWorkspaces: [wsDir] });
  const exactDups = report.issues.filter((i) => i.code === 'rule_duplicate_exact');
  const simDups = report.issues.filter((i) => i.code === 'rule_duplicate_similar');

  assert.ok(exactDups.length >= 1, '应检出全局与项目间的完全重复规则');
  assert.ok(simDups.length >= 1, '应检出高度相似规则');
  assert.ok(simDups.every((d) => typeof d.similarityPct === 'number' && d.similarityPct >= 72));
  assert.equal(
    report.issues.some((i) => i.displayPath?.includes('ui-palette.md') && i.code.startsWith('rule_duplicate')),
    false,
    '不相关规则不应误报重复',
  );
});

// ============================================================================
// 5. mcp_config.json JSON 语法定位 + stdio PATH 纯静态校验（验证零子进程执行）
// ============================================================================
test('P1-1 Lint ⑤: MCP JSON 语法错误定位、stdio PATH/PATHEXT 纯静态检查且绝不 spawn 子进程', async (t) => {
  // 源码级防退化校验：core/customizations 编译产物中严禁导入或调用 child_process / spawn / exec
  const compiledSource = await readFile(new URL('../dist/core/customizations.js', import.meta.url), 'utf8');
  assert.equal(
    /['"](?:node:)?child_process['"]|\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(/.test(compiledSource),
    false,
    'core/customizations.ts 严禁引入或调用 child_process',
  );

  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-mcp-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const wsDir = join(sandbox, 'mcp-ws');
  const fakeBinDir = join(sandbox, 'fake-bin');
  const sentinelPath = join(sandbox, 'MUST_NOT_BE_EXECUTED.txt');
  await mkdir(join(geminiDir, 'config'), { recursive: true });
  await mkdir(join(geminiDir, 'antigravity'), { recursive: true });
  await mkdir(join(wsDir, '.agents'), { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });

  // 创建一个真实存在的假命令（如果任何代码试图执行它，就会创建 sentinel 文件）
  const fakeCmdPath = join(fakeBinDir, 'safe-static-probe.cmd');
  await writeFile(fakeCmdPath, `@echo off\r\necho EXECUTED > "${sentinelPath}"\r\n`, 'utf8');
  const absBinPath = join(sandbox, 'direct-tool.exe');
  await writeFile(absBinPath, 'MZ-dummy-binary-header', 'utf8');

  // 全局 config/mcp_config.json: 有效 JSON，含 PATH 命令、绝对路径命令、缺失命令、远端 URL、敏感 env/headers
  await writeFile(
    join(geminiDir, 'config', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        viaPath: {
          command: 'safe-static-probe',
          args: ['--stdio'],
          env: { GITHUB_TOKEN: 'ghp_super_secret_do_not_leak' },
        },
        viaAbs: {
          command: absBinPath,
          args: [],
        },
        missingBin: {
          command: 'definitely-nonexistent-mcp-binary-9999',
          args: ['serve'],
        },
        remoteOk: {
          url: 'https://mcp.example.invalid/sse',
          headers: { Authorization: 'Bearer super-secret-header' },
        },
        remoteBad: {
          url: 'not-a-valid-url',
        },
      },
    }, null, 2),
    'utf8',
  );

  // 兼容目录 antigravity/mcp_config.json: 故意写入带语法错误的 JSON
  await writeFile(
    join(geminiDir, 'antigravity', 'mcp_config.json'),
    '{\n  "mcpServers": {\n    "broken": {\n      "command": "node",\n    }\n  }\n}\n',
    'utf8',
  );

  const testEnv = {
    PATH: fakeBinDir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };

  // 单测直接验证 resolveCommandInPathStatic
  const hit = await resolveCommandInPathStatic('safe-static-probe', { env: testEnv, platform: 'win32' });
  assert.equal(hit.found, true);
  const miss = await resolveCommandInPathStatic('no-such-cmd-xyz', { env: testEnv, platform: 'win32' });
  assert.equal(miss.found, false);

  const badJsonLoc = parseJsonWithLocation('{\n  "a": 1,\n}');
  assert.equal(badJsonLoc.ok, false);
  assert.ok(badJsonLoc.line !== null && badJsonLoc.line >= 2);

  const { report } = await scanCustomizations({
    geminiDir,
    customWorkspaces: [wsDir],
    env: testEnv,
    platform: 'win32',
  });

  // 绝对未执行过 fakeCmdPath
  assert.equal(existsSync(sentinelPath), false, '严禁执行任何 MCP command');

  // 校验 JSON 语法错误诊断
  const syntaxIssue = report.issues.find((i) => i.code === 'mcp_json_syntax_error');
  assert.ok(syntaxIssue, '应检出 antigravity/mcp_config.json 的 JSON 语法错误');
  assert.equal(syntaxIssue.severity, 'error');
  assert.ok(typeof syntaxIssue.line === 'number' && syntaxIssue.line >= 1);

  // 校验 stdio 命令检查结果
  const mainMcp = report.mcpConfigs.find((c) => c.displayPath === '~/.gemini/config/mcp_config.json');
  assert.ok(mainMcp);
  const srvMap = new Map(mainMcp.servers.map((s) => [s.name, s]));
  assert.equal(srvMap.get('viaPath').commandStatus, 'ok');
  assert.equal(srvMap.get('viaAbs').commandStatus, 'ok');
  assert.equal(srvMap.get('missingBin').commandStatus, 'not_found');
  assert.equal(srvMap.get('remoteOk').urlValid, true);
  assert.equal(srvMap.get('remoteBad').urlValid, false);

  // 校验脱敏：报告中绝不包含任何明文密钥值，仅暴露键名
  const serializedReport = JSON.stringify(report);
  assert.equal(serializedReport.includes('ghp_super_secret_do_not_leak'), false);
  assert.equal(serializedReport.includes('super-secret-header'), false);
  assert.deepEqual(srvMap.get('viaPath').envKeys, ['GITHUB_TOKEN']);
  assert.deepEqual(srvMap.get('remoteOk').headerKeys, ['Authorization']);
});

// ============================================================================
// 6. 稀疏安全写回保留全部未知字段 + 可撤回回滚恢复
// ============================================================================
test('P1-1 Sparse Write & Rollback: 稀疏修改 disabled/disabledTools 完整保留未知字段并支持撤回还原', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-write-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const stateDir = join(sandbox, 'state');
  await mkdir(join(geminiDir, 'config'), { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const mcpPath = join(geminiDir, 'config', 'mcp_config.json');
  const originalObj = {
    $schema: 'https://example.invalid/mcp-schema.json',
    globalTimeoutMs: 45000,
    unknownTopLevelMeta: { owner: 'team-alpha', tags: ['local'] },
    mcpServers: {
      filesystem: {
        command: 'node',
        args: ['server.js', '--readonly'],
        env: { CUSTOM_FLAG: 'keep-me' },
        autoApprove: ['read_file'],
        vendorExtension: { nested: true, version: 3 },
      },
      untouchedServer: {
        url: 'https://untouched.example.invalid/mcp',
        customHeaderPolicy: 'strict',
      },
    },
  };
  const originalText = JSON.stringify(originalObj, null, 4) + '\n';
  await writeFile(mcpPath, originalText, 'utf8');

  const scan1 = await scanCustomizations({ geminiDir, stateDir });
  const mcpCfg = scan1.report.mcpConfigs.find((c) => c.displayPath === '~/.gemini/config/mcp_config.json');
  assert.ok(mcpCfg);
  assert.equal(scan1.report.rollback.available, false);

  // 1) 稀疏更新 disabled + disabledTools
  const updateRes = await updateMcpServerConfig({
    stateDir,
    configId: mcpCfg.id,
    serverName: 'filesystem',
    disabled: true,
    disabledTools: ['delete_file', 'write_file', 'delete_file'],
    whitelist: scan1.whitelist,
  });
  assert.equal(updateRes.updated, true);
  assert.equal(updateRes.disabled, true);
  assert.deepEqual(updateRes.disabledTools, ['delete_file', 'write_file']);

  const afterWriteRaw = await readFile(mcpPath, 'utf8');
  const afterWriteObj = JSON.parse(afterWriteRaw);
  // 目标字段已更新
  assert.equal(afterWriteObj.mcpServers.filesystem.disabled, true);
  assert.deepEqual(afterWriteObj.mcpServers.filesystem.disabledTools, ['delete_file', 'write_file']);
  // 所有未知字段与其他 server 完整保留
  assert.equal(afterWriteObj.$schema, originalObj.$schema);
  assert.equal(afterWriteObj.globalTimeoutMs, 45000);
  assert.deepEqual(afterWriteObj.unknownTopLevelMeta, originalObj.unknownTopLevelMeta);
  assert.deepEqual(afterWriteObj.mcpServers.filesystem.vendorExtension, originalObj.mcpServers.filesystem.vendorExtension);
  assert.deepEqual(afterWriteObj.mcpServers.filesystem.autoApprove, ['read_file']);
  assert.deepEqual(afterWriteObj.mcpServers.filesystem.env, { CUSTOM_FLAG: 'keep-me' });
  assert.deepEqual(afterWriteObj.mcpServers.untouchedServer, originalObj.mcpServers.untouchedServer);

  // 2) 扫描报告可见 rollback 可用
  const scan2 = await scanCustomizations({ geminiDir, stateDir });
  assert.equal(scan2.report.rollback.available, true);
  assert.equal(scan2.report.rollback.latest?.serverName, 'filesystem');

  // 3) 撤回最近一次修改，严格恢复原始完整文本
  const rbRes = await rollbackLastMcpConfigChange({
    stateDir,
    whitelist: scan2.whitelist,
  });
  assert.equal(rbRes.rolledBack, true);
  const restoredRaw = await readFile(mcpPath, 'utf8');
  assert.equal(restoredRaw, originalText, '回滚后文件内容应与修改前逐字节完全一致');

  const scan3 = await scanCustomizations({ geminiDir, stateDir });
  assert.equal(scan3.report.rollback.available, false);
});

// ============================================================================
// 7. 账本只读工作区提取 + Backend 自定义工作区持久化 + IPC 安全守卫
// ============================================================================
test('P1-1 Workspaces & IPC Guards: 从 usage-ledger-v2.sqlite 只读提取工作区，添加走原生对话框并拦截任意路径传参', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-ws-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const stateDir = join(sandbox, 'state');
  const ledgerWs = join(sandbox, 'ws-from-ledger');
  const customWs = join(sandbox, 'ws-custom-picked');
  await mkdir(join(geminiDir, 'config', 'rules'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(ledgerWs, '.agents', 'rules'), { recursive: true });
  await mkdir(join(customWs, '.agents', 'hooks'), { recursive: true });

  await writeFile(join(ledgerWs, '.agents', 'rules', 'repo.md'), '---\ntrigger: always_on\n---\nRepo rule.\n', 'utf8');
  await writeFile(join(customWs, '.agents', 'hooks', 'pre-commit.ps1'), 'Write-Host "must never run"\n', 'utf8');

  // 构造只读测试账本 usage-ledger-v2.sqlite
  const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
  const db = new DatabaseSync(ledgerPath);
  db.exec('CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);');
  db.prepare('INSERT INTO events VALUES(?, ?, ?, ?, ?)').run(
    'ev-1',
    1760000100,
    'acc1',
    'gemini-2.5-pro',
    JSON.stringify({ workspace_path: ledgerWs, model: 'gemini-2.5-pro' }),
  );
  db.prepare('INSERT INTO events VALUES(?, ?, ?, ?, ?)').run(
    'ev-2',
    1760000200,
    'acc1',
    'gemini-2.5-pro',
    JSON.stringify({ workspace_path: join(sandbox, 'nonexistent-deleted-ws') }),
  );
  db.close();

  const extracted = await extractRecentWorkspacesFromLedger(ledgerPath);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].label, 'ws-from-ledger');

  assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has('customWorkspaces'), true);

  const backend = new Backend({ stateDir, geminiDir });
  t.after(() => backend.shutdown());

  // 1) 渲染层禁止直接传任意路径给所有 IPC 守卫
  await assert.rejects(() => handleCustomizationsScan({ path: 'C:\\Windows' }, backend));
  await assert.rejects(
    () => handleCustomizationsWorkspaceAdd({ directory: customWs }, backend, {
      showOpenDirectoryDialog: async () => ({ canceled: true, filePaths: [] }),
    }),
  );
  await assert.rejects(() => handleCustomizationsWorkspaceRemove({ workspacePath: customWs }, backend));
  await assert.rejects(() => handleCustomizationsMcpUpdate({ configPath: 'C:\\evil.json', configId: 'x', serverName: 'a', disabled: true }, backend));
  await assert.rejects(() => handleCustomizationsMcpRollback({ filePath: 'C:\\evil.json' }, backend));
  await assert.rejects(() => handleCustomizationsOpenItem({ filePath: 'C:\\Windows\\win.ini', itemId: 'x' }, backend, {
    openPath: async () => '',
    showItemInFolder: () => {},
  }));

  // 2) 通过原生对话框添加自定义工作区
  const addRes = await handleCustomizationsWorkspaceAdd({}, backend, {
    showOpenDirectoryDialog: async () => ({ canceled: false, filePaths: [customWs] }),
  });
  assert.equal(addRes.canceled, false);
  assert.equal(addRes.added, true);
  assert.ok(addRes.workspace?.id);
  const wsIds = addRes.report.workspaces.map((w) => w.label);
  assert.ok(wsIds.includes('ws-from-ledger'));
  assert.ok(wsIds.includes('ws-custom-picked'));

  // 3) Hook 脚本文件严禁在编辑器打开或定位（Workspace Trust 安全边界）
  const hookItem = addRes.report.hooks.find((h) => h.displayPath.endsWith('pre-commit.ps1'));
  assert.ok(hookItem);
  assert.equal(hookItem.isScript, true);
  assert.equal(hookItem.canOpenInEditor, false);
  assert.equal(hookItem.canReveal, false);

  let shellOpened = false;
  await assert.rejects(
    () => handleCustomizationsOpenItem({ itemId: hookItem.id, mode: 'editor' }, backend, {
      openPath: async () => { shellOpened = true; return ''; },
      showItemInFolder: () => { shellOpened = true; },
    }),
    /可执行或脚本/,
  );
  assert.equal(shellOpened, false);

  // 4) 合法 Markdown 规则允许在编辑器打开
  const ruleItem = addRes.report.rules.find((r) => r.name === 'repo.md');
  assert.ok(ruleItem);
  let openedRealPath = '';
  const openRes = await handleCustomizationsOpenItem({ itemId: ruleItem.id, mode: 'editor' }, backend, {
    openPath: async (p) => { openedRealPath = p; return ''; },
    showItemInFolder: () => {},
  });
  assert.equal(openRes.opened, true);
  assert.ok(openedRealPath.endsWith('repo.md'));

  // 5) 移除自定义工作区
  const rmRes = await handleCustomizationsWorkspaceRemove({ workspaceId: addRes.workspace.id }, backend);
  assert.equal(rmRes.removed, true);
  assert.equal(rmRes.report.workspaces.some((w) => w.label === 'ws-custom-picked'), false);
});

// ============================================================================
// 8. 路径白名单与重解析点 / 符号链接拦截
// ============================================================================
test('P1-1 Security: 拦截白名单外 configId/itemId、NTFS 重解析点与符号链接写盘/打开', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'agbox-p11-sec-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const geminiDir = join(sandbox, 'gemini');
  const stateDir = join(sandbox, 'state');
  const outsideDir = join(sandbox, 'outside');
  await mkdir(join(geminiDir, 'config'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const mcpPath = join(geminiDir, 'config', 'mcp_config.json');
  await writeFile(mcpPath, JSON.stringify({ mcpServers: { demo: { command: 'node' } } }, null, 2), 'utf8');

  const scan = await scanCustomizations({ geminiDir, stateDir });
  const mcpCfg = scan.report.mcpConfigs[0];
  assert.ok(mcpCfg);

  // 1) 未在白名单内的 configId / itemId 必须拒绝
  await assert.rejects(
    () => updateMcpServerConfig({
      stateDir,
      configId: 'mcp_forged_not_in_whitelist',
      serverName: 'demo',
      disabled: true,
      whitelist: scan.whitelist,
    }),
    /白名单/,
  );
  const badOpen = await resolveAuthorizedCustomizationOpenTarget('rule_unknown', 'editor', scan.whitelist);
  assert.equal(badOpen.ok, false);

  // 2) 模拟 NTFS 重解析点（Junction / Reparse Point）必须拒绝写入与打开
  const fakeReparseChecker = async () => ({
    ownedByCurrentUser: true,
    isReparsePoint: true,
    reason: 'reparse_point',
  });
  await assert.rejects(
    () => assertNoReparsePointChain(geminiDir, mcpPath, {
      requireRegularFile: true,
      checkFileOwner: fakeReparseChecker,
    }),
    /重解析点/,
  );
  await assert.rejects(
    () => updateMcpServerConfig({
      stateDir,
      configId: mcpCfg.id,
      serverName: 'demo',
      disabled: true,
      whitelist: scan.whitelist,
      checkFileOwner: fakeReparseChecker,
    }),
    /重解析点/,
  );
  const openBlockedByReparse = await resolveAuthorizedCustomizationOpenTarget(mcpCfg.id, 'editor', scan.whitelist, {
    checkFileOwner: fakeReparseChecker,
  });
  assert.equal(openBlockedByReparse.ok, false);

  // 3) 真实文件被替换为指向根目录外的符号链接（如当前环境允许创建符号链接则验证真实拦截）
  const outsideFile = join(outsideDir, 'secret.json');
  await writeFile(outsideFile, '{"mcpServers":{}}', 'utf8');
  const linkPath = join(geminiDir, 'config', 'link-mcp.json');
  let symlinkCreated = false;
  try {
    await symlink(outsideFile, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows 无开发者模式/管理员权限时跳过符号链接创建，已通过 fakeReparseChecker 完整覆盖
  }
  if (symlinkCreated) {
    await assert.rejects(
      () => assertNoReparsePointChain(geminiDir, linkPath, { requireRegularFile: true }),
      /符号链接|重解析点/,
    );
  }
});

// ============================================================================
// 9. 渲染层页面 XSS 防护静态校验
// ============================================================================
test('P1-1 Renderer: renderer/pages/customizations.js 存在且对动态字段统一使用 escapeHtml', async () => {
  const src = await readFile(new URL('../renderer/pages/customizations.js', import.meta.url), 'utf8');
  assert.ok(src.includes('escapeHtml'), '应导入并使用 escapeHtml');
  assert.ok(src.includes("invoke('customizations_scan'"));
  assert.ok(src.includes("invoke('customizations_workspace_add'"));
  assert.ok(src.includes("invoke('customizations_mcp_update'"));
  assert.ok(src.includes("invoke('customizations_mcp_rollback'"));
  assert.ok(src.includes("invoke('customizations_open_item'"));
  // 确保动态服务器名、命令、工具名、路径、消息均经过 escapeHtml
  assert.ok(src.includes('escapeHtml(srv.name)'));
  assert.ok(src.includes('escapeHtml(srv.command)'));
  assert.ok(src.includes('escapeHtml(tool)'));
  assert.ok(src.includes('escapeHtml(iss.message)'));
  assert.ok(src.includes('escapeHtml(cfg.displayPath)'));
});
