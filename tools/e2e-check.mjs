// AntigravityBox E2E 实机验收脚本（针对正在运行的本地 Antigravity 环境，绝不强杀或重启应用）。
// 校验链：Windows 凭据库读取 → 账号保存与列表 → language_server 实时探测 → 配额等效计算 → 用量扫描 → 目标环境探测。
// 绝不输出明文 Token 或密钥。
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const { Backend } = await import('../dist/electron/backend.js');
const backend = new Backend();

try {
  // 1. Credential Manager (Windows 凭据管理器)
  {
    const { WindowsCredentialAdapter } = await import('../dist/windows/keyring.js');
    const adapter = new WindowsCredentialAdapter();
    try {
      const password = await adapter.readPassword('gemini', 'antigravity');
      const raw = typeof password === 'string' && password.startsWith('go-keyring-base64:')
        ? Buffer.from(password.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
        : (password ?? '');
      const hasPayload = raw.startsWith('{');
      let email = null, expirySec = 0, hasRefresh = false;
      if (hasPayload) {
        try {
          const parsed = JSON.parse(raw);
          email = parsed?.token?.email || parsed?.id_token_email || null;
          expirySec = Number(parsed?.token?.expiry_timestamp)
            || (Number.isFinite(Date.parse(parsed?.token?.expiry)) ? Math.floor(Date.parse(parsed.token.expiry) / 1000) : 0);
          hasRefresh = typeof parsed?.token?.refresh_token === 'string' && parsed.token.refresh_token.length > 0;
        } catch { /* 解析异常将在下方体现 */ }
      }
      record('keyring.read', hasPayload, `payload=present email=${email ?? 'unknown'} expiresAt=${expirySec ? new Date(expirySec * 1000).toISOString() : '?'} refreshToken=${hasRefresh}`);
    } catch (error) {
      record('keyring.read', false, error.message);
    }
  }

  // 2. Backend: save current account + account list
  {
    try {
      const account = await backend.accountsManager.saveCurrentAccount();
      record('account.save_current', true, `id=${account.id} email=${account.email}`);
    } catch (error) {
      record('account.save_current', false, error.message);
    }
    try {
      const list = await backend.accountList();
      record('account.list', Array.isArray(list.accounts), `${list.accounts.length} account(s), active=${list.activeId ?? 'none'}, identity=${list.identityState}`);
      for (const a of list.accounts) {
        const fh = Number.isFinite(a.fiveHourRemaining) ? Math.round(a.fiveHourRemaining) + '%' : '—';
        const wk = Number.isFinite(a.weeklyRemaining) ? Math.round(a.weeklyRemaining) + '%' : '—';
        console.log(`      · ${a.email} tier=${a.subscription_tier ?? '?'} 5h=${fh} weekly=${wk}`);
      }
    } catch (error) {
      record('account.list', false, error.message);
    }
  }

  // 3. Live language_server quota probe (通过 Windows PEB 后代遍历探测运行中的 language_server.exe)
  {
    try {
      const live = await backend.probeLiveCached(true, { identityOnly: false });
      const groups = live?.quota?.quota_groups ?? [];
      const models = live?.quota?.models ?? [];
      const summary = groups.map(g => `${g.display_name || g.family}:[${(g.buckets ?? []).map(b => `${b.window}=${Math.round((b.remaining_fraction ?? 0) * 100)}%`).join(', ')}]`).join('  ');
      record('quota.live_ls', Boolean(live && (live.email || groups.length + models.length > 0)), `email=${live?.email ?? '?'} tier=${live?.tier ?? live?.quota?.subscription_tier ?? '?'} ${summary || `models=${models.length}`}`);
      if (!groups.length && models.length) {
        console.log('      · models:', models.slice(0, 6).map(m => `${m.name}=${Math.round((m.percentage ?? 0) * 100)}%`).join(', '));
      }
    } catch (error) {
      record('quota.live_ls', false, error.message);
    }
  }

  // 4. Quota pool equivalence estimator
  {
    try {
      const eq = await backend.quotaEquivalence();
      record('quota.equivalence', Array.isArray(eq.options) && Array.isArray(eq.estimates), `account=${eq.accountEmail ?? 'none'} options=${eq.options.length} estimates=${eq.estimates.length}`);
    } catch (error) {
      record('quota.equivalence', false, error.message);
    }
  }

  // 5. Usage scan over real conversation databases
  {
    try {
      const t0 = Date.now();
      const summary = await backend.usageManager.getUsageSummary(true);
      const ms = Date.now() - t0;
      const today = summary.today ?? summary.all_time;
      record('usage.scan', !summary.has_error, `dbs=${summary.databases_scanned}/${summary.databases_discovered} in ${ms}ms todayTokens=${today?.totals?.total_tokens ?? 0} requests=${today?.totals?.request_count ?? 0} allUsd=${(summary.all_time?.estimated_usd ?? 0).toFixed(4)}`);
      const models = today?.by_model ?? [];
      if (models.length) console.log('      · top:', models.slice(0, 5).map(m => `${m.model}=${m.total_tokens}`).join(', '));
    } catch (error) {
      record('usage.scan', false, error.message);
    }
  }

  // 6. Discovery: Antigravity CDP (expected absent unless launched with --remote-debugging-port)
  {
    const { discover, isApplicationRunning } = await import('../dist/core/discovery.js');
    const { applicationTarget } = await import('../dist/core/application-target.js');
    const target = applicationTarget();
    try {
      const running = await isApplicationRunning(target.appPath);
      const endpoint = await discover(target.appPath, target.profile);
      record('discovery.cdp', true, `appRunning=${running} endpoint=${endpoint ? `port=${endpoint.port} v=${endpoint.appVersion}` : 'none (expected unless launched with --remote-debugging-port)'}`);
    } catch (error) {
      record('discovery.cdp', false, error.message);
    }
  }

  // 7. Target probing (bundle capabilities)
  {
    const { applicationTarget } = await import('../dist/core/application-target.js');
    const target = applicationTarget();
    record('target.probe', true, `appPath=${target.appPath} profile=${target.profile} arch=${target.architecture}`);
  }
} finally {
  await backend.shutdown();
}

console.log('\n====', results.filter(r => r.ok).length, '/', results.length, 'passed ====');
process.exit(results.every(r => r.ok) ? 0 : 1);
