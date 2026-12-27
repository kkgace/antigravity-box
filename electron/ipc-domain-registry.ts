/**
 * AntigravityBox — 轻量 IPC 功能域注册表（零第三方依赖，原生 ESM）。
 * 使各功能域可独立新增 `electron/ipc-*-domain.ts` 模块并统一注册、校验冲突与分发，
 * 避免多轨道并行开发时争抢修改 `electron/ipc-router.ts`。
 */

/** 单个 IPC 通道/命令的异步或同步处理函数。 */
export type IpcDomainHandler<
  TPayload = any,
  TResult extends Record<string, unknown> = Record<string, unknown>,
> = (payload: TPayload) => Promise<TResult> | TResult;

/** 按功能域组织的 IPC 模块定义。 */
export interface IpcDomainModule {
  /** 功能域标识（非空，用于冲突诊断与清单追踪）。 */
  readonly domain: string;
  /** 该域提供的通道/命令映射（channel -> handler）。 */
  readonly handlers: Readonly<Record<string, IpcDomainHandler>>;
}

/** 兼容 Electron `ipcMain.handle` 的最小结构接口（无运行期 electron 依赖，便于纯 Node 单测）。 */
export interface IpcMainLike {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): void;
}

/** 注册到 `ipcMain` 时的包装器（可用于来源帧校验、错误脱敏与响应封包）。 */
export type IpcHandlerWrapper = (
  channel: string,
  handler: IpcDomainHandler,
  domain: string,
) => (event: any, ...args: any[]) => Promise<unknown> | unknown;

/** 异常脱敏回调（用于命令路由分发器）。 */
export type IpcRouteErrorSanitizer = (error: unknown) => string;

/** 已注册通道的只读元数据条目。 */
export interface IpcDomainRegistrationEntry {
  readonly channel: string;
  readonly domain: string;
  readonly handler: IpcDomainHandler;
}

/** 命令路由分发器函数签名（与 `agbox:invoke` 路由契约一致）。 */
export type IpcCommandDispatcher = (command: string, payload?: any) => Promise<Record<string, unknown>>;

/** `createDispatcher` 配置项。 */
export interface IpcDispatcherOptions {
  readonly sanitizeError?: IpcRouteErrorSanitizer;
}

/** IPC 通道重复注册冲突异常。 */
export class IpcChannelConflictError extends Error {
  readonly channel: string;
  readonly existingDomain: string;
  readonly incomingDomain: string;

  constructor(channel: string, existingDomain: string, incomingDomain: string) {
    super(
      `IPC channel conflict: "${channel}" is already registered by domain "${existingDomain}" (cannot re-register in domain "${incomingDomain}")`,
    );
    this.name = 'IpcChannelConflictError';
    this.channel = channel;
    this.existingDomain = existingDomain;
    this.incomingDomain = incomingDomain;
  }
}

/** IPC 功能域注册表接口。 */
export interface IpcDomainRegistry {
  /** 原子注册一个功能域模块；若任一通道冲突则抛 `IpcChannelConflictError` 且不产生部分注册。 */
  register(module: IpcDomainModule): IpcDomainRegistry;
  /** 按顺序注册多个功能域模块。 */
  registerMany(modules: readonly IpcDomainModule[]): IpcDomainRegistry;
  /** 注册单个通道处理函数。 */
  registerHandler(domain: string, channel: string, handler: IpcDomainHandler): IpcDomainRegistry;
  /** 判断通道是否已注册（免疫 Object.prototype 键污染）。 */
  has(channel: string): boolean;
  /** 获取通道对应的处理函数。 */
  get(channel: string): IpcDomainHandler | undefined;
  /** 查询通道所属的功能域名称。 */
  getDomain(channel: string): string | undefined;
  /** 按注册顺序返回全部通道名称。 */
  listChannels(): string[];
  /** 按首次注册顺序返回去重后的功能域列表。 */
  listDomains(): string[];
  /** 返回全部已注册条目的只读快照。 */
  listEntries(): IpcDomainRegistrationEntry[];
  /** 导出普通键值对 handler map（浅拷贝）。 */
  toHandlerMap(): Record<string, IpcDomainHandler>;
  /** 将全部通道挂载至 `ipcMain`，可选传入 `wrapHandler` 进行统一包装；返回已挂载的通道名列表。 */
  registerAll(ipcMain: IpcMainLike, wrapHandler?: IpcHandlerWrapper): string[];
  /** 生成单通道命令路由分发函数（适配 `agbox:invoke` 协议）。 */
  createDispatcher(options?: IpcDispatcherOptions): IpcCommandDispatcher;
}

function normalizeNonEmptyName(value: unknown, kind: 'domain' | 'channel'): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`IPC ${kind} name must be a non-empty string`);
  }
  return value.trim();
}

function defaultSanitizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 定义功能域模块的轻量工厂函数（便于类型推导与模块自描述）。 */
export function defineIpcDomain(
  domain: string,
  handlers: Readonly<Record<string, IpcDomainHandler>>,
): IpcDomainModule {
  const normalizedDomain = normalizeNonEmptyName(domain, 'domain');
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new TypeError(`IPC domain "${normalizedDomain}" handlers must be an object`);
  }
  return { domain: normalizedDomain, handlers };
}

/** 创建 IPC 功能域注册表实例。 */
export function createIpcDomainRegistry(
  initialModules: readonly IpcDomainModule[] = [],
): IpcDomainRegistry {
  const entries = new Map<string, IpcDomainRegistrationEntry>();
  const domainOrder: string[] = [];
  const seenDomains = new Set<string>();

  function trackDomain(domain: string): void {
    if (!seenDomains.has(domain)) {
      seenDomains.add(domain);
      domainOrder.push(domain);
    }
  }

  function validateAndPrepare(
    domainRaw: unknown,
    handlersRaw: unknown,
  ): { domain: string; prepared: IpcDomainRegistrationEntry[] } {
    const domain = normalizeNonEmptyName(domainRaw, 'domain');
    if (!handlersRaw || typeof handlersRaw !== 'object' || Array.isArray(handlersRaw)) {
      throw new TypeError(`IPC domain "${domain}" handlers must be an object`);
    }
    const prepared: IpcDomainRegistrationEntry[] = [];
    const batchChannels = new Set<string>();
    for (const [rawChannel, handler] of Object.entries(handlersRaw as Record<string, unknown>)) {
      const channel = normalizeNonEmptyName(rawChannel, 'channel');
      if (typeof handler !== 'function') {
        throw new TypeError(`IPC handler for "${channel}" in domain "${domain}" must be a function`);
      }
      const existing = entries.get(channel);
      if (existing) {
        throw new IpcChannelConflictError(channel, existing.domain, domain);
      }
      if (batchChannels.has(channel)) {
        throw new IpcChannelConflictError(channel, domain, domain);
      }
      batchChannels.add(channel);
      prepared.push({
        channel,
        domain,
        handler: handler as IpcDomainHandler,
      });
    }
    return { domain, prepared };
  }

  const registry: IpcDomainRegistry = {
    register(module: IpcDomainModule): IpcDomainRegistry {
      if (!module || typeof module !== 'object') {
        throw new TypeError('IPC domain module must be an object');
      }
      const { domain, prepared } = validateAndPrepare(module.domain, module.handlers);
      trackDomain(domain);
      for (const entry of prepared) {
        entries.set(entry.channel, entry);
      }
      return registry;
    },

    registerMany(modules: readonly IpcDomainModule[]): IpcDomainRegistry {
      if (!Array.isArray(modules)) {
        throw new TypeError('IPC domain modules must be an array');
      }
      for (const mod of modules) {
        registry.register(mod);
      }
      return registry;
    },

    registerHandler(domain: string, channel: string, handler: IpcDomainHandler): IpcDomainRegistry {
      const normalizedDomain = normalizeNonEmptyName(domain, 'domain');
      const normalizedChannel = normalizeNonEmptyName(channel, 'channel');
      if (typeof handler !== 'function') {
        throw new TypeError(`IPC handler for "${normalizedChannel}" in domain "${normalizedDomain}" must be a function`);
      }
      const existing = entries.get(normalizedChannel);
      if (existing) {
        throw new IpcChannelConflictError(normalizedChannel, existing.domain, normalizedDomain);
      }
      trackDomain(normalizedDomain);
      entries.set(normalizedChannel, {
        channel: normalizedChannel,
        domain: normalizedDomain,
        handler,
      });
      return registry;
    },

    has(channel: string): boolean {
      return typeof channel === 'string' && entries.has(channel);
    },

    get(channel: string): IpcDomainHandler | undefined {
      return typeof channel === 'string' ? entries.get(channel)?.handler : undefined;
    },

    getDomain(channel: string): string | undefined {
      return typeof channel === 'string' ? entries.get(channel)?.domain : undefined;
    },

    listChannels(): string[] {
      return Array.from(entries.keys());
    },

    listDomains(): string[] {
      return [...domainOrder];
    },

    listEntries(): IpcDomainRegistrationEntry[] {
      return Array.from(entries.values());
    },

    toHandlerMap(): Record<string, IpcDomainHandler> {
      const map: Record<string, IpcDomainHandler> = {};
      for (const [channel, entry] of entries) {
        map[channel] = entry.handler;
      }
      return map;
    },

    registerAll(ipcMain: IpcMainLike, wrapHandler?: IpcHandlerWrapper): string[] {
      if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new TypeError('ipcMain must provide a handle(channel, listener) method');
      }
      const registered: string[] = [];
      for (const entry of entries.values()) {
        const listener = wrapHandler
          ? wrapHandler(entry.channel, entry.handler, entry.domain)
          : (_event: unknown, payload: unknown) => entry.handler(payload ?? {});
        ipcMain.handle(entry.channel, listener);
        registered.push(entry.channel);
      }
      return registered;
    },

    createDispatcher(options: IpcDispatcherOptions = {}): IpcCommandDispatcher {
      const sanitizeError = options.sanitizeError ?? defaultSanitizeError;
      return async function dispatch(command: string, payload?: any): Promise<Record<string, unknown>> {
        const entry = typeof command === 'string' ? entries.get(command) : undefined;
        if (!entry) {
          return { ok: false, error: `unknown command: ${command}` };
        }
        try {
          const result = await entry.handler(payload ?? {});
          return { ok: true, ...(result ?? {}) };
        } catch (error) {
          return { ok: false, error: sanitizeError(error) };
        }
      };
    },
  };

  if (initialModules.length > 0) {
    registry.registerMany(initialModules);
  }
  return registry;
}
