/**
 * AntigravityBox — P2-2 可选纯 stdio 只读 MCP 入口（编译产物：dist/core/mcp-stdio.js）。
 *
 * 特点：
 * - 无网络端口暴露，逐行读取 stdin JSON-RPC 2.0 请求并通过 stdout 返回响应；
 * - 完全复用 `core/local-mcp-server.ts` 的 `handleMcpJsonRpcRequest`、3 个只读工具、统一隐私脱敏与硬字符上限。
 */
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import {
  MAX_MCP_REQUEST_BODY_BYTES,
  buildEffectiveContextSaverConfig,
  handleMcpJsonRpcRequest,
  type LocalMcpToolDeps,
  type QuotaAndUsageSnapshotInput,
} from './local-mcp-server.js';
import { readOptionalJson } from './files.js';
import { ConversationSearchIndex } from './conversation-search.js';
import { AccountsManager } from './accounts.js';
import { applicationTarget } from './application-target.js';
import { UsageStatsManager } from './usage.js';
import {
  DEFAULT_SUBSCRIPTION_MONTHLY_USD,
  buildInsightsReport,
  computeInsightsPeriodBounds,
  loadRawQuotaHistoryPoints,
} from './insights.js';
import { readQuotaHistory, type QuotaBurnRateEstimate } from './quota-history.js';
import { defaultGeminiDir, stateDir as platformStateDir } from '../windows/paths.js';

export interface McpStdioLoopOptions {
  input?: Readable;
  output?: Writable;
  maxLineBytes?: number;
}

/** 逐行读取 JSON-RPC 2.0 请求并写入换行分隔响应（适合本地 CLI 工具以 stdio 方式调用）。 */
export async function runMcpStdioLoop(
  deps: LocalMcpToolDeps,
  options: McpStdioLoopOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const maxLineBytes = Math.max(1024, options.maxLineBytes ?? MAX_MCP_REQUEST_BODY_BYTES);

  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  });

  const writeLine = (obj: unknown) => {
    output.write(`${JSON.stringify(obj)}\n`);
  };

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      writeLine({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `Request exceeds ${maxLineBytes} bytes limit` },
      });
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeLine({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      });
      continue;
    }

    try {
      const response = await handleMcpJsonRpcRequest(parsed, deps);
      if (response !== null) {
        writeLine(response);
      }
    } catch (err) {
      writeLine({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal MCP error',
        },
      });
    }
  }
}

async function createStandaloneReadonlyDeps(): Promise<{
  deps: LocalMcpToolDeps;
  cleanup: () => Promise<void>;
}> {
  const stateDirPath = platformStateDir();
  const geminiDirPath = process.env.ANTIGRAVITYBOX_GEMINI_DIR ?? defaultGeminiDir();
  const target = applicationTarget('stable', homedir());
  const conversationsDir = join(geminiDirPath, target.dataDirectoryName, 'conversations');
  const searchIndex = new ConversationSearchIndex(join(stateDirPath, 'conversation-search-fts.sqlite'));
  const accountsManager = new AccountsManager(stateDirPath, { target });
  const usageManager = new UsageStatsManager({
    stateDir: stateDirPath,
    geminiDir: geminiDirPath,
    dataDirectoryName: target.dataDirectoryName,
  });

  const runtimePrefs = await readOptionalJson<Record<string, unknown>>(
    join(stateDirPath, 'runtime-preferences.json'),
    'runtime-preferences.json',
  ).catch(() => null);
  const contextSaverConfig = buildEffectiveContextSaverConfig({
    enabled: runtimePrefs?.localMcpContextSaverEnabled === true,
    allowedWorkspaces: Array.isArray(runtimePrefs?.localMcpAllowedWorkspaces)
      ? runtimePrefs.localMcpAllowedWorkspaces.filter((p): p is string => typeof p === 'string')
      : [],
  });

  const deps: LocalMcpToolDeps = {
    conversationsDir,
    searchIndex,
    getContextSaverConfig: () => contextSaverConfig,
    getQuotaAndUsageSnapshot: async ({ insightsPeriod }): Promise<QuotaAndUsageSnapshotInput> => {
      const index = await accountsManager.loadIndex().catch(() => ({
        current_account_id: null,
        accounts: [],
      }));
      const activeSummary =
        index.accounts.find((a) => a.id === index.current_account_id) ?? index.accounts[0] ?? null;
      const activeAccount = activeSummary
        ? await accountsManager.getAccount(activeSummary.id).catch(() => null)
        : null;
      const overview = activeAccount
        ? accountsManager.getAccountQuotaOverview(activeAccount)
        : null;

      const history = await readQuotaHistory(stateDirPath, 48).catch(() => ({
        points: [],
        emails: [] as string[],
        burnRates: {} as Record<string, { fiveHour: QuotaBurnRateEstimate | null; weekly: QuotaBurnRateEstimate | null }>,
      }));
      const activeEmailKey = activeAccount?.email ?? '';
      const activeBurn = activeEmailKey ? history.burnRates[activeEmailKey] : undefined;

      const nowSec = Math.floor(Date.now() / 1000);
      const bounds = computeInsightsPeriodBounds(insightsPeriod, nowSec);
      const [events, prices, quotaPoints] = await Promise.all([
        usageManager.loadLedgerEvents().catch(() => []),
        usageManager.getBillingPricingTable().catch(() => undefined),
        loadRawQuotaHistoryPoints(stateDirPath, bounds.startSec).catch(() => []),
      ]);
      const insights = buildInsightsReport(events, {
        period: insightsPeriod,
        subscriptionMonthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_USD,
        prices,
        quotaHistoryPoints: quotaPoints,
        nowSec,
      });

      const groups = (overview?.projectedQuotaGroups ?? []).map((g) => ({
        displayName: g.displayName,
        family: g.key,
        windows: (g.windows ?? []).map((w) => ({
          period: w.period,
          remainingPct: typeof w.remaining === 'number'
            ? (w.remaining <= 1 ? Math.round(w.remaining * 1000) / 10 : Math.round(w.remaining * 10) / 10)
            : null,
          resetCountdown: w.resetCountdown ?? '',
        })),
      }));

      return {
        activeConfigured: Boolean(activeAccount),
        savedAccountsCount: index.accounts.length,
        subscriptionTier: overview?.subscriptionTier ?? 'UNKNOWN',
        quotaLastUpdated: activeAccount?.quota?.last_updated ?? null,
        fiveHourRemainingPct: overview?.fiveHourRemaining ?? null,
        weeklyRemainingPct: overview?.weeklyRemaining ?? null,
        resetCountdown: overview?.resetCountdown ?? '',
        groups,
        burnRate: {
          fiveHour: activeBurn?.fiveHour ?? null,
          weekly: activeBurn?.weekly ?? null,
        },
        insights,
      };
    },
  };

  return {
    deps,
    cleanup: async () => {
      searchIndex.close();
      await usageManager.shutdown(1500).catch(() => {});
    },
  };
}

const isDirectEntry = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return resolve(fileURLToPath(import.meta.url)) === resolve(argv1);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  void (async () => {
    const { deps, cleanup } = await createStandaloneReadonlyDeps();
    const onExit = () => {
      void cleanup().finally(() => process.exit(0));
    };
    process.once('SIGINT', onExit);
    process.once('SIGTERM', onExit);
    try {
      await runMcpStdioLoop(deps);
    } finally {
      await cleanup();
    }
  })();
}
