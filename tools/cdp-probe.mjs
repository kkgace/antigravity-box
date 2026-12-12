// CDP 渲染层体检:附加到运行中的 AntigravityBox,收集启动错误 + 读取关键状态与实际显示。
// 用后即删。仅用于诊断,不做任何修改。
const PORT = 9222;

async function getTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  return res.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const events = [];
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res2, rej2) => {
          const id = ++seq;
          pending.set(id, { res: res2, rej: rej2 });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      events,
      close: () => ws.close(),
    });
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result);
      } else if (msg.method) events.push(msg);
    };
    ws.onerror = reject;
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const targets = await getTargets();
const pages = targets.filter(t => t.type === 'page');
console.log('page targets:', pages.map(p => `${p.title} | ${p.url.slice(0, 60)}`).join(' || '));
const main = pages.find(p => p.url.includes('index.html')) ?? pages[0];
if (!main) { console.log('无页面目标'); process.exit(1); }

const cdp = await connect(main.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');
await cdp.send('Page.enable');

// 1. 收集启动期错误(重新加载页面,重现 boot)
const errors = [];
const collector = setInterval(() => {
  for (const m of cdp.events.splice(0)) {
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push(`EXCEPTION: ${d.exception?.description ?? d.text ?? JSON.stringify(d).slice(0, 200)}`);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(`console.error: ${m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200)}`);
    }
  }
}, 300);
await cdp.send('Page.reload', { ignoreCache: true });
await sleep(9000);
clearInterval(collector);

// 2. 读取渲染层状态与实际显示
const evalIn = async (expr) => {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.value;
};

const stateInfo = await evalIn(`JSON.stringify({
  hasState: typeof window.state !== 'undefined',
  statusQuota: window.state?.status?.activeFiveHourQuota ?? null,
  statusEmail: window.state?.status?.activeAccountEmail ?? null,
  accountsCount: window.state?.accounts?.accounts?.length ?? null,
  usageKeys: window.state?.usage ? Object.keys(window.state.usage).slice(0, 10) : null,
  usagePeriodsToday: window.state?.usage?.periods?.today ? Object.keys(window.state.usage.periods.today).slice(0, 6) : null,
  usageTodaySummaryTotalTokens: window.state?.usage?.periods?.today?.summary?.totalTokens ?? null,
  usageTodaySummaryUsd: window.state?.usage?.periods?.today?.summary?.estimatedUsd ?? null,
  usageTodayByModel: window.state?.usage?.periods?.today?.byModel?.length ?? null,
})`);
console.log('STATE:', stateInfo);

const overviewText = await evalIn(`(document.querySelector('[data-page="overview"]')?.innerText ?? document.body.innerText).slice(0, 700)`);
console.log('OVERVIEW-DISPLAY:\n' + overviewText);

console.log('BOOT-ERRORS:', errors.length ? '\n  ' + errors.slice(0, 12).join('\n  ') : '无');
cdp.close();
process.exit(0);
