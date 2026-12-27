import type { CDP } from '../cdp.js';
import type { Endpoint } from '../discovery.js';
import type { WindowSourceKind } from '../ssh-context.js';
import type { SshRemoteRpcClient, RemoteRpcClientLike } from '../ssh-remote-rpc.js';
import type { QuotaData } from '../accounts.js';

export const WORLD = 'GRAVITYBOX-hud-v1';

export type RemoteSessionConnectionState = 'connected' | 'disconnected' | 'auth_expired' | 'unverified';

export interface RemoteSessionState {
  remoteKey: string;
  environmentId: string;
  machineId?: string;
  hostLabel: string;
  targetId: string;
  origin: string;
  state: RemoteSessionConnectionState;
  windowCount?: number;
  probing: boolean;
  email: string;
  name: string | null;
  tier: string;
  accountType: 'consumer' | 'enterprise_vertex' | 'unknown';
  matchedLocalAccountId: string | null;
  quota: QuotaData | null;
  quotaOverview: Record<string, unknown> | null;
  observedAt: number | null;
  initialProbeAttempted?: boolean;
  lastIdentityVerifiedAt: number | null;
  needsIdentityVerify?: boolean;
  disconnectedAt: number | null;
  lastError: string;
  lastFocusedAt: number;
}

export interface ConnectedRemoteRpcTarget {
  remoteKey: string;
  hostLabel: string;
  environmentId: string;
  origin: string;
  rpcClient: RemoteRpcClientLike;
  email: string;
  name: string | null;
  accountType: 'consumer' | 'enterprise_vertex' | 'unknown';
  matchedLocalAccountId: string | null;
  state: RemoteSessionConnectionState;
  windowCount: number;
  lastIdentityVerifiedAt: number;
  reconnected: boolean;
}

export type ConnectionState =
  | 'starting'
  | 'waiting_app'
  | 'debug_port_missing'
  | 'waiting_window'
  | 'connected'
  | 'error'
  | 'stopped';

export type HudState = 'active' | 'idle' | 'disabled';

export type AssistantStatus = {
  schema: 1;
  mode: string;
  connectionState?: ConnectionState;
  hudState?: HudState;
  message: string;
  appVersion?: string;
  windows: number;
  sshWindows?: number;
  sshWindowsCount?: number;
  activeSshHosts?: string[];
  focusedContextKey?: string;
  remoteObservedVersion?: number;
  errors: string[];
  rssMB: number;
  updatedAt: string;
  pid: number;
  hudEnabled?: boolean;
  skinEnabled?: boolean;
  locale?: string;
  configuredLanguage?: string;
  taskRevision?: number;
};

export type PageSession = {
  cdp: CDP;
  targetId: string;
  contextId?: number;
  navigationGeneration?: number;
  registration?: string;
  skinRegistration?: string;
  skinMounted?: boolean;
  updateChain: Promise<void>;
  url: string;
  detaching?: boolean;
  sourceKind?: WindowSourceKind;
  remoteKey?: string;
  environmentId?: string;
  machineId?: string;
  hostLabel?: string;
  browserContextId?: string;
  lastFocusedAt?: number;
  rpcClient?: SshRemoteRpcClient;
};

export class StaleExecutionContextError extends Error {
  constructor() {
    super('Execution context invalidated by navigation or context reset');
    this.name = 'StaleExecutionContextError';
  }
}

export type TranslateFn = (key: string, params?: Record<string, string | number | boolean | null | undefined>) => string;

export interface IsolatedSessionHost {
  readonly pages: Map<string, PageSession>;
  readonly endpoint: Endpoint | undefined;
  readonly stopped: boolean;
  readonly fixture?: { port: number; origin: string };
  activeAppPath(): string;
  checkPageService(url: string, appPath: string): Promise<boolean>;
  ensureIsolatedContext(session: PageSession, frameId: string): Promise<{ contextId: number; navGeneration: number } | undefined>;
  evaluateInIsolatedWorld(session: PageSession, contextId: number, navGeneration: number, expression: string): Promise<any>;
  invokeIsolatedEvaluate(cdp: CDP, expression: string, contextId: number): Promise<any>;
  applyDocumentRegistration(session: PageSession): Promise<void>;
  scheduleSync(delayMs?: number): void;
  getActiveSshWindowsSummary(): { count: number; hosts: string[] };
}
