import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentTaskNotifier,
  DEFAULT_AGENT_NOTIFIER_CONFIG,
  anonymizeProjectLabel,
  buildSanitizedWebhookMeta,
  extractWebhookHost,
  generateGentleChimeWavBase64,
  protectWebhookUrlForStorage,
  redactWebhookUrl,
  renderWebhookPayload,
  sendSanitizedWebhook,
  unprotectWebhookUrlFromStorage,
  validateWebhookTemplate,
  validateWebhookUrl,
} from '../dist/core/agent-notifier.js';
import {
  clearForegroundFocusCache,
  detectAntigravityForegroundFocus,
  isPidInAntigravityTree,
  parseForegroundProbeOutput,
} from '../dist/windows/foreground.js';
import { ConfigStore, ALLOWED_RUNTIME_PREFERENCE_KEYS } from '../dist/electron/config-store.js';
import { Backend } from '../dist/electron/backend.js';
import {
  checkDailyBudgetNotification,
  resetQuotaResetTrackerForTests,
} from '../dist/electron/notifications.js';
import { resolveAgentAlertSignalsFromDom } from '../runtime/hud-dom-activity-probe.js';

function createMockProtector() {
  const PREFIX = 'agbox-dpapi-v1:';
  return {
    async protect(plain) {
      return `${PREFIX}${Buffer.from(plain, 'utf8').toString('base64')}`;
    },
    async unprotect(blob) {
      if (!blob.startsWith(PREFIX)) return blob;
      return Buffer.from(blob.slice(PREFIX.length), 'base64').toString('utf8');
    },
  };
}

test('P1-2 state machine: short task (<30s) ignored, long task (>=30s) triggers with delta tokens', async () => {
  let now = 1_700_000_000_000;
  const alerts = [];
  const sounds = [];
  const notifier = new AgentTaskNotifier(
    {
      agentNotifyLongTaskMinSec: 30,
      agentNotifySoundEnabled: true,
      notifySilentWhenFocused: true,
      cooldownMs: 30_000,
    },
    {
      now: () => now,
      checkFocused: () => ({ isAntigravityFocused: false, available: true }),
      sendDesktopNotification: (ev) => { alerts.push(ev); },
      playSound: (ev) => { sounds.push(ev); },
    },
  );

  // 短任务 12 秒不触发
  await notifier.observe({ sessionId: 's1', status: 'running', tokensTotal: 1000, nowMs: now });
  now += 12_000;
  const shortRes = await notifier.observe({ sessionId: 's1', status: 'idle', tokensTotal: 1500, nowMs: now });
  assert.deepEqual(shortRes.triggered, []);
  assert.equal(alerts.length, 0);

  // 长任务 35 秒触发完成提醒并记录本轮增量 Token
  now += 1000;
  await notifier.observe({ sessionId: 's1', status: 'running', tokensTotal: 1500, nowMs: now });
  now += 35_000;
  const longRes = await notifier.observe({ sessionId: 's1', status: 'idle', tokensTotal: 9500, nowMs: now });
  assert.deepEqual(longRes.triggered, ['task_completed']);
  assert.deepEqual(longRes.dispatched, ['task_completed']);
  assert.equal(alerts.length, 1);
  assert.equal(sounds.length, 1);
  assert.equal(alerts[0].meta.event, 'task_completed');
  assert.equal(alerts[0].meta.durationSec, 35);
  assert.equal(alerts[0].meta.tokens, 8000);
});

test('P1-2 state machine: approval blocked triggers once after wait threshold via tick(), error interruption & cooldown dedup', async () => {
  let now = 1_700_000_100_000;
  const alerts = [];
  const notifier = new AgentTaskNotifier(
    {
      agentNotifyApprovalWaitSec: 15,
      cooldownMs: 30_000,
    },
    {
      now: () => now,
      checkFocused: () => ({ isAntigravityFocused: false, available: true }),
      sendDesktopNotification: (ev) => { alerts.push(ev); },
    },
  );

  await notifier.observe({ sessionId: 's2', status: 'running', nowMs: now });
  now += 5_000;
  await notifier.observe({ sessionId: 's2', status: 'waiting_approval', nowMs: now });

  // 10s 未达 15s 门槛，不触发
  now += 10_000;
  let tickRes = await notifier.tick(now);
  assert.deepEqual(tickRes.dispatched, []);

  // 满 16s 触发一次审批阻塞提醒
  now += 6_000;
  tickRes = await notifier.tick(now);
  assert.deepEqual(tickRes.dispatched, ['approval_blocked']);

  // 同一等待周期再次 tick 不重复轰炸
  now += 20_000;
  tickRes = await notifier.tick(now);
  assert.deepEqual(tickRes.dispatched, []);

  // 运行异常中断触发 task_error
  now += 2_000;
  const errRes1 = await notifier.observe({ sessionId: 's2', status: 'error', nowMs: now });
  assert.deepEqual(errRes1.dispatched, ['task_error']);

  // 冷却窗口内再次跃迁至 error 被去重抑制
  now += 2_000;
  await notifier.observe({ sessionId: 's2', status: 'running', nowMs: now });
  now += 2_000;
  const errRes2 = await notifier.observe({ sessionId: 's2', status: 'error', nowMs: now });
  assert.deepEqual(errRes2.dispatched, []);
  assert.deepEqual(errRes2.suppressedByCooldown, ['task_error']);

  // 冷启动直接附着在 error 会话不误报
  const coldErr = await notifier.observe({ sessionId: 's-cold', status: 'error', nowMs: now });
  assert.deepEqual(coldErr.triggered, []);
});

test('P1-2 focus-aware silencing: suppresses when Antigravity focused and logs silence; dispatches when unfocused or probe degraded', async () => {
  let now = 1_700_000_200_000;
  let focusState = { isAntigravityFocused: true, available: true };
  const alerts = [];
  const sounds = [];
  const notifier = new AgentTaskNotifier(
    {
      notifySilentWhenFocused: true,
      agentNotifyLongTaskMinSec: 30,
      agentNotifySoundEnabled: true,
      cooldownMs: 1_000,
    },
    {
      now: () => now,
      checkFocused: () => focusState,
      sendDesktopNotification: (ev) => { alerts.push(ev); },
      playSound: (ev) => { sounds.push(ev); },
    },
  );

  // 前台聚焦：静默并记录静默日志
  await notifier.observe({ sessionId: 'focus-1', status: 'running', nowMs: now });
  now += 35_000;
  const focusedRes = await notifier.observe({ sessionId: 'focus-1', status: 'idle', nowMs: now });
  assert.deepEqual(focusedRes.silencedByFocus, ['task_completed']);
  assert.deepEqual(focusedRes.dispatched, []);
  assert.equal(alerts.length, 0);
  assert.equal(sounds.length, 0);
  const logs = notifier.getRecentLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'silenced_focused');

  // 失焦后：放行通知与提示音
  focusState = { isAntigravityFocused: false, available: true };
  now += 5_000;
  await notifier.observe({ sessionId: 'focus-2', status: 'running', nowMs: now });
  now += 40_000;
  const unfocusedRes = await notifier.observe({ sessionId: 'focus-2', status: 'idle', nowMs: now });
  assert.deepEqual(unfocusedRes.dispatched, ['task_completed']);
  assert.equal(alerts.length, 1);
  assert.equal(sounds.length, 1);

  // 探测不可用（降级）：不静默，正常放行
  focusState = { isAntigravityFocused: true, available: false };
  now += 5_000;
  await notifier.observe({ sessionId: 'focus-3', status: 'running', nowMs: now });
  now += 40_000;
  const degradedRes = await notifier.observe({ sessionId: 'focus-3', status: 'idle', nowMs: now });
  assert.deepEqual(degradedRes.dispatched, ['task_completed']);
  assert.equal(alerts.length, 2);

  // 现有每日预算通知亦支持焦点静默
  resetQuotaResetTrackerForTests();
  const silencedTitles = [];
  const sentTitles = [];
  const mockBackend = {
    async usageSummary() {
      return { periods: { today: { summary: { totals: { estimated_usd: 15 } } } } };
    },
  };
  const blocked = await checkDailyBudgetNotification(
    mockBackend,
    {
      enabled: () => true,
      shouldSilenceForFocus: async () => true,
      onFocusSilenced: (title) => silencedTitles.push(title),
      send: (title) => sentTitles.push(title),
    },
    10,
    new Date('2026-12-27T12:00:00Z'),
  );
  assert.equal(blocked, false);
  assert.equal(sentTitles.length, 0);
  assert.equal(silencedTitles.length, 1);
});

test('P1-2 windows/foreground: process tree matching, minimized handling, TTL cache & failure degradation', async () => {
  const tree = [
    { pid: 100, ppid: 4, name: 'explorer.exe', path: 'C:\\Windows\\explorer.exe' },
    { pid: 200, ppid: 100, name: 'Antigravity.exe', path: 'C:\\Apps\\Antigravity\\Antigravity.exe' },
    { pid: 201, ppid: 200, name: 'Antigravity.exe', path: 'C:\\Apps\\Antigravity\\Antigravity.exe' },
    { pid: 202, ppid: 201, name: 'chrome_crashpad.exe', path: 'C:\\Apps\\Antigravity\\chrome_crashpad.exe' },
    { pid: 300, ppid: 100, name: 'Antigravity.exe', path: 'D:\\OtherInstall\\Antigravity.exe' },
    { pid: 400, ppid: 100, name: 'notepad.exe', path: 'C:\\Windows\\System32\\notepad.exe' },
  ];

  assert.equal(isPidInAntigravityTree(200, tree, 'C:\\Apps\\Antigravity').matched, true);
  assert.equal(isPidInAntigravityTree(201, tree, 'C:\\Apps\\Antigravity').matched, true);
  assert.equal(isPidInAntigravityTree(202, tree, 'C:\\Apps\\Antigravity').matched, true);
  assert.equal(isPidInAntigravityTree(300, tree, 'C:\\Apps\\Antigravity').matched, false);
  assert.equal(isPidInAntigravityTree(300, tree).matched, true);
  assert.equal(isPidInAntigravityTree(400, tree).matched, false);

  const parsedFocused = parseForegroundProbeOutput('OK|201|0|1|200,201|');
  assert.equal(parsedFocused.ok, true);
  assert.equal(parsedFocused.isAntigravityFocused, true);
  assert.deepEqual(parsedFocused.matchedPids, [200, 201]);

  const parsedMinimized = parseForegroundProbeOutput('OK|200|1|1|200|');
  assert.equal(parsedMinimized.ok, true);
  assert.equal(parsedMinimized.isIconic, true);
  assert.equal(parsedMinimized.isAntigravityFocused, false);

  const parsedInvalid = parseForegroundProbeOutput('not-valid-pipe-output');
  assert.equal(parsedInvalid.ok, false);

  clearForegroundFocusCache();
  let calls = 0;
  let now = 50_000;
  const first = await detectAntigravityForegroundFocus({
    appPath: 'C:\\Apps\\Antigravity',
    cacheTtlMs: 1500,
    now: () => now,
    platform: 'win32',
    probeImpl: async () => {
      calls++;
      return { ok: true, foregroundPid: 200, isIconic: false, isAntigravityFocused: true };
    },
  });
  assert.equal(first.isAntigravityFocused, true);
  assert.equal(first.available, true);
  assert.equal(calls, 1);

  // TTL 缓存命中
  now += 500;
  const second = await detectAntigravityForegroundFocus({
    appPath: 'C:\\Apps\\Antigravity',
    cacheTtlMs: 1500,
    now: () => now,
    platform: 'win32',
    probeImpl: async () => {
      calls++;
      return { ok: true, foregroundPid: 400, isIconic: false, isAntigravityFocused: false };
    },
  });
  assert.equal(second.isAntigravityFocused, true);
  assert.equal(calls, 1);

  // TTL 过期且探测抛错：宽容降级不崩溃
  now += 2000;
  const failed = await detectAntigravityForegroundFocus({
    appPath: 'C:\\Apps\\Antigravity',
    cacheTtlMs: 1500,
    now: () => now,
    platform: 'win32',
    probeImpl: async () => {
      calls++;
      throw new Error('probe failed');
    },
  });
  assert.equal(failed.available, false);
  assert.equal(failed.isAntigravityFocused, false);
  assert.equal(calls, 2);
});

test('P1-2 DOM alert signal probe degrades gracefully and detects approval/error cues', () => {
  assert.deepEqual(resolveAgentAlertSignalsFromDom(null), { waitingApproval: false, hasError: false });
  assert.deepEqual(
    resolveAgentAlertSignalsFromDom({
      querySelectorAll() {
        throw new Error('detached dom');
      },
    }),
    { waitingApproval: false, hasError: false },
  );

  const mockApprovalView = {
    querySelectorAll(sel) {
      if (sel.includes('approve') || sel.includes('agent-status-waiting')) {
        return [{ getAttribute: () => 'agent-status-waiting', closest: () => null }];
      }
      if (sel.includes('agent-status-error')) {
        return [{ getAttribute: () => 'agent-status-error', textContent: 'Request failed', closest: () => null }];
      }
      return [];
    },
  };
  const signals = resolveAgentAlertSignalsFromDom(mockApprovalView);
  assert.equal(signals.waitingApproval, true);
  assert.equal(signals.hasError, true);
});

test('P1-2 Webhook security: default OFF, SSRF/protocol rejection, privacy scrubbing & template rendering', async () => {
  assert.equal(DEFAULT_AGENT_NOTIFIER_CONFIG.webhookEnabled, false);

  // 非法协议与 SSRF 拦截
  for (const bad of [
    '',
    'file:///C:/Windows/win.ini',
    'ftp://example.com/hook',
    'http://example.com/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.8/webhook',
    'https://192.168.1.2/webhook',
    'https://172.16.0.5/webhook',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://user:secret@open.feishu.cn/open-apis/bot/v2/hook/abc',
    'https://0.0.0.0/hook',
  ]) {
    const res = validateWebhookUrl(bad);
    assert.equal(res.ok, false, `Expected rejected URL: ${bad}`);
  }

  // 合法 HTTPS 与本机回环放行
  assert.equal(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-1234').ok, true);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8787/webhook').ok, true);
  assert.equal(validateWebhookUrl('http://localhost:9000/hook').ok, true);

  // URL 脱敏保护与域名提取
  const rawHook = 'https://open.feishu.cn/open-apis/bot/v2/hook/my-super-secret-token-999?access_token=abc123';
  const redacted = redactWebhookUrl(rawHook);
  assert.equal(extractWebhookHost(rawHook), 'open.feishu.cn');
  assert.ok(!redacted.includes('my-super-secret-token-999'));
  assert.ok(!redacted.includes('abc123'));
  assert.ok(redacted.startsWith('https://open.feishu.cn/'));

  // DPAPI 加密/解密往返
  const protector = createMockProtector();
  const encrypted = await protectWebhookUrlForStorage(rawHook, { protector });
  assert.ok(encrypted.startsWith('agbox-dpapi-v1:'));
  assert.ok(!encrypted.includes('my-super-secret-token-999'));
  const decrypted = await unprotectWebhookUrlFromStorage(encrypted, { protector });
  assert.equal(decrypted, rawHook);

  // 隐私剥离：绝对路径、邮箱、代码片段全部清洗
  assert.equal(anonymizeProjectLabel('alice@company.com', 3), 'Project #3');
  assert.equal(anonymizeProjectLabel('C:\\Users\\kaineng\\work\\my-app', 2), 'my-app');
  assert.equal(anonymizeProjectLabel('const secret = "abc";', 4), 'Project #4');

  const meta = buildSanitizedWebhookMeta({
    event: 'task_completed',
    project: 'C:\\Users\\kaineng\\private\\secret-repo',
    durationSec: 47.6,
    tokens: 18420,
    timestampMs: Date.parse('2026-12-27T09:00:00.000Z'),
  });
  assert.equal(meta.project, 'secret-repo');
  assert.ok(!JSON.stringify(meta).includes('kaineng'));

  // 自定义模板校验与渲染（支持占位符并剥离敏感文本）
  const customTpl = JSON.stringify({
    kind: '{{event}}',
    proj: '{{project}}',
    sec: '{{durationSec}}',
    tok: '{{tokens}}',
    ts: '{{timestamp}}',
    note: 'Contact admin@corp.com at C:\\Users\\bob\\secret.txt {{unknown}}',
  });
  assert.equal(validateWebhookTemplate(customTpl).ok, true);
  assert.equal(validateWebhookTemplate('{invalid json').ok, false);
  const rendered = JSON.parse(renderWebhookPayload(meta, { preset: 'custom', template: customTpl }));
  assert.equal(rendered.kind, 'task_completed');
  assert.equal(rendered.proj, 'secret-repo');
  assert.equal(rendered.sec, '47.6');
  assert.equal(rendered.tok, '18420');
  assert.equal(rendered.ts, '2026-12-27T09:00:00.000Z');
  assert.ok(!rendered.note.includes('admin@corp.com'));
  assert.ok(!rendered.note.includes('C:\\Users\\bob\\secret.txt'));
  assert.ok(!rendered.note.includes('{{unknown}}'));

  // 支持未加引号数值占位符（输出真实 JSON 数字）
  const numericTpl = '{"evt":"{{event}}","d":{{durationSec}},"t":{{tokens}}}';
  assert.equal(validateWebhookTemplate(numericTpl).ok, true);
  const renderedNum = JSON.parse(renderWebhookPayload(meta, { preset: 'custom', template: numericTpl }));
  assert.deepEqual(renderedNum, { evt: 'task_completed', d: 47.6, t: 18420 });

  // 默认关闭时零外联
  let fetchCalled = 0;
  let now = 1_700_000_300_000;
  const notifierOff = new AgentTaskNotifier(
    {
      webhookEnabled: false,
      webhookUrl: 'http://127.0.0.1:9/should-not-call',
      agentNotifyLongTaskMinSec: 5,
    },
    {
      now: () => now,
      checkFocused: () => ({ isAntigravityFocused: false, available: true }),
      sendDesktopNotification: () => {},
      fetchImpl: async () => {
        fetchCalled++;
        return new Response('ok', { status: 200 });
      },
    },
  );
  await notifierOff.observe({ sessionId: 'off-1', status: 'running', nowMs: now });
  now += 10_000;
  await notifierOff.observe({ sessionId: 'off-1', status: 'idle', nowMs: now });
  assert.equal(fetchCalled, 0);
});

test('P1-2 Webhook real loopback HTTP server delivery, redirect blocking & timeout tolerance', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('late');
        }
      }, 600);
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, contentType: req.headers['content-type'], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const meta = buildSanitizedWebhookMeta({
      event: 'task_completed',
      project: 'C:\\Users\\alice\\work\\demo-proj',
      durationSec: 64,
      tokens: 24500,
    });
    const okRes = await sendSanitizedWebhook({
      url: `http://127.0.0.1:${port}/hook`,
      preset: 'custom',
      template: '{"evt":"{{event}}","p":"{{project}}","d":{{durationSec}},"t":{{tokens}}}',
      meta,
      timeoutMs: 2000,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 200);
    assert.equal(received.length, 1);
    const parsedBody = JSON.parse(received[0].body);
    assert.deepEqual(parsedBody, { evt: 'task_completed', p: 'demo-proj', d: 64, t: 24500 });
    assert.ok(!received[0].body.includes('alice'));

    // 重定向防 SSRF 拦截
    const redirRes = await sendSanitizedWebhook({
      url: `http://127.0.0.1:${port}/redirect`,
      preset: 'custom',
      meta,
      timeoutMs: 2000,
    });
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.status, 302);

    // 超时容错（不抛未捕获异常）
    const timeoutRes = await sendSanitizedWebhook({
      url: `http://127.0.0.1:${port}/slow`,
      preset: 'custom',
      meta,
      timeoutMs: 120,
    });
    assert.equal(timeoutRes.ok, false);
    assert.ok(timeoutRes.error);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('P1-2 ConfigStore whitelist & Backend DPAPI webhook protection and testWebhookPush', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agbox-p1-2-'));
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ echoed: JSON.parse(body) }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    for (const k of [
      'agentNotifyEnabled',
      'notifySilentWhenFocused',
      'agentNotifyLongTaskEnabled',
      'agentNotifyLongTaskMinSec',
      'agentNotifyApprovalEnabled',
      'agentNotifyApprovalWaitSec',
      'agentNotifyErrorEnabled',
      'agentNotifySoundEnabled',
      'webhookEnabled',
      'webhookPreset',
      'webhookUrl',
      'webhookTemplate',
    ]) {
      assert.equal(ALLOWED_RUNTIME_PREFERENCE_KEYS.has(k), true, `Missing whitelist key: ${k}`);
    }

    const store = new ConfigStore(dir);
    const saved = await store.updateRuntimePreferences({
      agentNotifyLongTaskMinSec: 99999,
      agentNotifyApprovalWaitSec: 1,
      webhookPreset: 'feishu',
      webhookEnabled: false,
      unknownInjectedKey: 'should-be-stripped',
    });
    assert.equal(saved.agentNotifyLongTaskMinSec, 3600);
    assert.equal(saved.agentNotifyApprovalWaitSec, 3);
    assert.equal(saved.webhookPreset, 'feishu');
    assert.equal('unknownInjectedKey' in saved, false);

    const protector = createMockProtector();
    const backend = new Backend({ stateDir: dir, geminiDir: dir, configStore: store, credentialProtector: protector });

    // 默认 Webhook 关闭
    const initialCfg = await backend.config();
    assert.equal(initialCfg.webhookEnabled, false);
    assert.equal(initialCfg.notifySilentWhenFocused, true);

    // 未配置 URL 时禁止直接开启 webhookEnabled
    await assert.rejects(() => backend.savePreferences({ webhookEnabled: true }));

    // 写入带敏感 token 的本机回环 URL：落盘 DPAPI 密文、UI 投影脱敏
    const secretUrl = `http://127.0.0.1:${port}/hook/super-secret-token-xyz?token=private999`;
    const updated = await backend.savePreferences({
      webhookEnabled: true,
      webhookPreset: 'feishu',
      webhookUrl: secretUrl,
    });
    assert.equal(updated.webhookEnabled, true);
    assert.equal(updated.webhookHost, `127.0.0.1:${port}`);
    assert.ok(!updated.webhookUrl.includes('super-secret-token-xyz'));
    assert.ok(!updated.webhookUrl.includes('private999'));

    const onDisk = JSON.parse(await readFile(store.runtimePreferencesPath, 'utf8'));
    assert.ok(String(onDisk.webhookUrl).startsWith('agbox-dpapi-v1:'));
    assert.ok(!String(onDisk.webhookUrl).includes('super-secret-token-xyz'));

    // UI 回传脱敏 URL 时保留已加密真实凭据，测试推送仍能成功命中本地回环服务器
    await backend.savePreferences({ webhookUrl: updated.webhookUrl, webhookEnabled: true });
    assert.equal(await backend.getWebhookPlainUrl(), secretUrl);

    const pushRes = await backend.testWebhookPush();
    assert.equal(pushRes.delivered, true);
    assert.equal(pushRes.statusCode, 200);
    assert.equal(pushRes.host, `127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2 source baseline: WinPS 5.1 compatible (zero -CompilerOptions) & built-in zero-dep WAV chime valid', async () => {
  const files = [
    join(process.cwd(), 'windows', 'foreground.ts'),
    join(process.cwd(), 'core', 'agent-notifier.ts'),
    join(process.cwd(), 'electron', 'notifications.ts'),
  ];
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    assert.equal(/-CompilerOptions\b/i.test(src), false, `Forbidden -CompilerOptions found in ${file}`);
  }

  const wavBuf = Buffer.from(generateGentleChimeWavBase64(), 'base64');
  assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.ok(wavBuf.length > 1000);
});
