import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import type { HudWorkerScanRequest, HudWorkerScanResult, SummariesLookupRequest, SummariesLookupResult, UsageWorkerScanRequest, UsageWorkerScanResult } from './sqlite-worker.js';
export type { HudWorkerScanRequest, HudWorkerScanResult, SummariesLookupRequest, SummariesLookupResult, UsageWorkerScanRequest, UsageWorkerScanResult };
import { bt, getActiveLocale } from './i18n.js';

export const MAX_ACTIVE_SQLITE_WORKERS = 6;
const MAX_IDLE_WORKERS = 6;
const IDLE_WORKER_TTL_MS = 35_000;
const WORKER_MAX_OLD_GEN_MB = 256;

const activeWorkers = new Set<Worker>();
const terminatingWorkers = new Set<Promise<number | undefined>>();
const idleWorkers: Array<{ worker: Worker; timer: NodeJS.Timeout; cleanup: () => void }> = [];
const pendingAcquires: Array<{
  path: string;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: NodeJS.Timeout;
  resolve: (worker: Worker) => void;
  reject: (err: Error) => void;
}> = [];
let poolClosing = false;
const noopWorkerErrorHandler = () => {};

export function getSqliteReadPoolStats(): {
  activeCount: number;
  idleCount: number;
  queuedCount: number;
  terminatingCount: number;
  maxActive: number;
} {
  return {
    activeCount: activeWorkers.size,
    idleCount: idleWorkers.length,
    queuedCount: pendingAcquires.length,
    terminatingCount: terminatingWorkers.size,
    maxActive: MAX_ACTIVE_SQLITE_WORKERS,
  };
}

function terminateWorkerSafely(worker: Worker): Promise<number | undefined> {
  if (!worker.listeners('error').includes(noopWorkerErrorHandler)) {
    worker.on('error', noopWorkerErrorHandler);
  }
  return worker.terminate().catch(() => undefined);
}

function terminateActiveWorker(worker: Worker): Promise<number | undefined> {
  const term = terminateWorkerSafely(worker);
  terminatingWorkers.add(term);
  void term.finally(() => {
    terminatingWorkers.delete(term);
    if (activeWorkers.delete(worker)) {
      pumpPendingAcquires();
    }
  });
  return term;
}

/** Terminate all active and idle pooled SQLite read workers and wait for full exit so file handles are released. */
export async function closeSqliteReadPool(): Promise<void> {
  poolClosing = true;
  try {
    const queued = pendingAcquires.splice(0, pendingAcquires.length);
    for (const waiter of queued) {
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.reject(new Error(bt('sqlite.err.connection_closed')));
    }
    const idleEntries = idleWorkers.splice(0, idleWorkers.length);
    for (const entry of idleEntries) {
      entry.cleanup();
    }
    const workersToTerminate = new Set<Worker>([
      ...idleEntries.map((entry) => entry.worker),
      ...Array.from(activeWorkers),
    ]);
    const terminations: Array<Promise<number | undefined>> = [
      ...Array.from(workersToTerminate).map((worker) => terminateActiveWorker(worker)),
      ...Array.from(terminatingWorkers),
    ];
    await Promise.allSettled(terminations);
    activeWorkers.clear();
  } finally {
    poolClosing = false;
  }
}

function createOrReuseActiveWorker(path: string): Worker {
  let worker: Worker | undefined;
  while (idleWorkers.length > 0) {
    const entry = idleWorkers.pop()!;
    entry.cleanup();
    if (entry.worker.threadId < 0) continue;
    entry.worker.ref();
    if (path.length > 0) {
      entry.worker.postMessage({ id: 'open', open: path, locale: getActiveLocale() });
    }
    worker = entry.worker;
    break;
  }
  if (!worker) {
    const created = new Worker(new URL('./sqlite-worker.js', import.meta.url), {
      workerData: { path, locale: getActiveLocale() },
      execArgv: ['--disable-warning=ExperimentalWarning'],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_OLD_GEN_MB },
    });
    created.once('exit', () => {
      if (activeWorkers.delete(created)) {
        pumpPendingAcquires();
      }
    });
    worker = created;
  }
  activeWorkers.add(worker);
  return worker;
}

function pumpPendingAcquires(): void {
  if (poolClosing) return;
  while (pendingAcquires.length > 0 && activeWorkers.size < MAX_ACTIVE_SQLITE_WORKERS) {
    const waiter = pendingAcquires.shift()!;
    if (waiter.timer) clearTimeout(waiter.timer);
    if (waiter.onAbort && waiter.signal) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    if (waiter.signal?.aborted) {
      waiter.reject(new Error(String((waiter.signal.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled'))));
      continue;
    }
    try {
      const worker = createOrReuseActiveWorker(waiter.path);
      waiter.resolve(worker);
    } catch (error) {
      waiter.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function acquireWorkerSlot(
  path: string,
  signal?: AbortSignal,
  waitTimeoutMs?: number,
  timeoutMessage?: string,
): Promise<Worker> {
  if (poolClosing) {
    return Promise.reject(new Error(bt('sqlite.err.connection_closed')));
  }
  if (signal?.aborted) {
    return Promise.reject(new Error(String((signal.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled'))));
  }
  if (activeWorkers.size < MAX_ACTIVE_SQLITE_WORKERS) {
    try {
      return Promise.resolve(createOrReuseActiveWorker(path));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return new Promise<Worker>((resolve, reject) => {
    const waiter: {
      path: string;
      signal?: AbortSignal;
      onAbort?: () => void;
      timer?: NodeJS.Timeout;
      resolve: (worker: Worker) => void;
      reject: (err: Error) => void;
    } = { path, signal, resolve, reject };
    const removeWaiter = (): boolean => {
      const idx = pendingAcquires.indexOf(waiter);
      if (idx < 0) return false;
      pendingAcquires.splice(idx, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      return true;
    };
    if (signal) {
      waiter.onAbort = () => {
        if (!removeWaiter()) return;
        reject(new Error(String((signal.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled'))));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    if (typeof waitTimeoutMs === 'number' && Number.isFinite(waitTimeoutMs) && waitTimeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        if (!removeWaiter()) return;
        reject(new Error(timeoutMessage ?? bt('sqlite.err.batch_budget')));
      }, waitTimeoutMs);
    }
    pendingAcquires.push(waiter);
  });
}

function releasePooledWorker(worker: Worker) {
  activeWorkers.delete(worker);
  if (poolClosing || worker.threadId < 0) {
    void terminateActiveWorker(worker);
    return;
  }
  if (idleWorkers.length >= MAX_IDLE_WORKERS && pendingAcquires.length === 0) {
    void terminateActiveWorker(worker);
    return;
  }
  worker.unref();
  const removeIdle = () => {
    const idx = idleWorkers.findIndex(item => item.worker === worker);
    if (idx >= 0) {
      const [removed] = idleWorkers.splice(idx, 1);
      clearTimeout(removed!.timer);
    }
    worker.removeListener('exit', onIdleExit);
    worker.removeListener('error', onIdleError);
  };
  const onIdleExit = () => removeIdle();
  const onIdleError = () => { removeIdle(); void terminateActiveWorker(worker); };
  worker.once('exit', onIdleExit);
  worker.once('error', onIdleError);
  const timer = setTimeout(() => {
    removeIdle();
    void terminateActiveWorker(worker);
  }, IDLE_WORKER_TTL_MS);
  timer.unref();
  idleWorkers.push({ worker, timer, cleanup: removeIdle });
  pumpPendingAcquires();
}

/** Bounded read-only statements; no transaction is retained while the caller parses batches. */
export class SqliteReadSnapshot {
  private worker?: Worker;
  private workerReady?: Promise<Worker | null>;
  private acquireAbort?: AbortController;
  private failure?: string;
  private ended = false;
  private tainted = false;
  private pending?: { id: string; resolve: (value: any) => void; timer: NodeJS.Timeout };
  private closeWaiter?: { id: string; resolve: () => void };
  private onExit: () => void;
  private onError: (error: Error) => void;
  private onMessage: (result: any) => void;

  constructor(private readonly dbPath: string, private signal?: AbortSignal) {
    this.onExit = () => {
      this.ended = true;
      this.tainted = true;
      this.fail(this.failure || bt('sqlite.err.connection_closed'));
      this.closeWaiter?.resolve();
    };
    this.onError = (error: Error) => {
      this.tainted = true;
      this.fail(error.message);
    };
    this.onMessage = (result: any) => {
      if (result.startupError) { this.fail(result.startupError); return; }
      if (result.closed && result.id === this.closeWaiter?.id) {
        const waiter = this.closeWaiter;
        this.closeWaiter = undefined;
        waiter?.resolve();
        return;
      }
      if (result.id !== this.pending?.id) return;
      const pending = this.pending!;
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.resolve(result);
    };
    if (signal?.aborted) {
      this.ended = true;
      this.tainted = true;
      this.failure = String((signal.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled'));
      return;
    }
    if (poolClosing) {
      this.ended = true;
      this.tainted = true;
      this.failure = bt('sqlite.err.connection_closed');
      return;
    }
    signal?.addEventListener('abort', this.abort, { once: true });
    if (activeWorkers.size < MAX_ACTIVE_SQLITE_WORKERS) {
      this.attachWorker(createOrReuseActiveWorker(dbPath));
    } else {
      const controller = new AbortController();
      this.acquireAbort = controller;
      this.workerReady = acquireWorkerSlot('', controller.signal, 8_000, bt('sqlite.err.batch_budget')).then(
        (worker) => {
          this.acquireAbort = undefined;
          if (this.ended || this.signal?.aborted) {
            releasePooledWorker(worker);
            return null;
          }
          if (this.dbPath.length > 0) {
            worker.postMessage({ id: 'open', open: this.dbPath, locale: getActiveLocale() });
          }
          this.attachWorker(worker);
          return worker;
        },
        (error) => {
          this.acquireAbort = undefined;
          this.ended = true;
          this.tainted = true;
          this.fail(error instanceof Error ? error.message : String(error));
          return null;
        },
      );
    }
  }
  private attachWorker(worker: Worker) {
    this.worker = worker;
    worker.once('exit', this.onExit);
    worker.on('error', this.onError);
    worker.on('message', this.onMessage);
  }
  private abort = () => {
    this.tainted = true;
    const reason = String(this.signal?.reason?.message ?? bt('sqlite.err.read_cancelled'));
    this.fail(reason);
    if (this.acquireAbort) {
      this.acquireAbort.abort(new Error(reason));
      this.acquireAbort = undefined;
    }
    if (this.worker) void terminateActiveWorker(this.worker);
  };
  private fail(message: string) {
    this.failure = message;
    if (this.pending) {
      const p = this.pending;
      this.pending = undefined;
      clearTimeout(p.timer);
      p.resolve({ ok: false, rows: [], error: message });
    }
  }
  async query(sql: string): Promise<{ok:boolean;rows:any[];error?:string}> {
    return this.request({sql});
  }
  async verifyUnchanged(): Promise<boolean> { return (await this.request({ verify: true })).ok; }
  async projectBlob(table:'gen_metadata'|'steps', column:'data'|'metadata', idx:number): Promise<{ok:boolean;rows:any[];error?:string}> {
    return this.request({projection:{table,column,idx}});
  }
  private async request(payload: object): Promise<{ok:boolean;rows:any[];error?:string}> {
    if(this.signal?.aborted)return{ok:false,rows:[],error:String(this.signal.reason?.message??bt('sqlite.err.read_cancelled'))};
    if(!this.worker && this.workerReady) {
      await this.workerReady;
    }
    if(this.signal?.aborted)return{ok:false,rows:[],error:String(this.signal.reason?.message??bt('sqlite.err.read_cancelled'))};
    if(this.ended||this.failure||!this.worker)return{ok:false,rows:[],error:this.failure||bt('sqlite.err.connection_closed')};
    if(this.pending)return{ok:false,rows:[],error:bt('sqlite.err.concurrent_query')};
    const worker=this.worker;
    const id=randomUUID();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{this.tainted=true;this.fail(bt('sqlite.err.batch_budget'));void terminateActiveWorker(worker);},8000);
      this.pending={id,resolve,timer};worker.postMessage({id,locale:getActiveLocale(),...payload});
    });
  }
  async close() {
    if (this.ended) return;
    this.ended = true;
    this.signal?.removeEventListener('abort', this.abort);
    if (this.acquireAbort) {
      this.acquireAbort.abort(new Error(bt('sqlite.err.connection_closed')));
      this.acquireAbort = undefined;
    }
    if (this.pending) {
      this.tainted = true;
      this.fail(bt('sqlite.err.connection_closed'));
    }
    const worker = this.worker;
    if (!worker) return;
    if (!this.tainted && !poolClosing) {
      const closeId = `close-${randomUUID()}`;
      let timer: NodeJS.Timeout | undefined;
      const closedPromise = new Promise<boolean>(resolve => {
        this.closeWaiter = { id: closeId, resolve: () => resolve(true) };
        timer = setTimeout(() => { this.closeWaiter = undefined; resolve(false); }, 1000);
      });
      worker.postMessage({ id: closeId, close: true, reusable: true });
      const reusableOk = await closedPromise;
      clearTimeout(timer);
      this.detachListeners();
      if (reusableOk && !this.tainted && !poolClosing) {
        releasePooledWorker(worker);
        return;
      }
    }
    this.detachListeners();
    await terminateActiveWorker(worker);
  }
  private detachListeners() {
    if (!this.worker) return;
    this.worker.removeListener('exit', this.onExit);
    this.worker.removeListener('error', this.onError);
    this.worker.removeListener('message', this.onMessage);
  }
}

/**
 * 在只读 Worker 线程池中执行单次无长事务 HUD 数据库增量/全量扫描，
 * 单次请求内自动提交并立即关闭 SQLite 句柄，绝不阻塞主进程事件循环或宿主 wal_checkpoint。
 */
export async function runHudDbScanInWorker(
  hudScan: HudWorkerScanRequest,
  timeoutMs = 3000
): Promise<HudWorkerScanResult> {
  const startedAt = Date.now();
  const worker = await acquireWorkerSlot('', undefined, timeoutMs, bt('sqlite.err.hud_timeout_budget'));
  const remainingMs = Math.max(50, timeoutMs - (Date.now() - startedAt));
  const id = randomUUID();
  return new Promise<HudWorkerScanResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      worker.removeListener('error', onError);
      worker.removeListener('exit', onExit);
    };
    const onMessage = (msg: any) => {
      if (!msg || msg.id !== id || settled) return;
      settled = true;
      cleanup();
      releasePooledWorker(worker);
      if (msg.ok && msg.hudResult) {
        resolve(msg.hudResult as HudWorkerScanResult);
      } else {
        reject(new Error(msg.error || bt('sqlite.err.hud_read_failed')));
      }
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      reject(err);
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(bt('sqlite.err.hud_worker_crashed')));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      reject(new Error(bt('sqlite.err.hud_timeout_budget')));
    }, remainingMs);

    worker.on('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    worker.postMessage({ id, hudScan, locale: getActiveLocale() });
  });
}

export async function runUsageDbScanInWorker(
  usageScan: UsageWorkerScanRequest,
  signal?: AbortSignal,
  timeoutMs = 8000
): Promise<UsageWorkerScanResult> {
  if (signal?.aborted) {
    return {
      ok: false,
      error: String((signal.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled')),
      genRows: [],
      stepSchemaOk: true,
      stepRows: [],
    };
  }
  const startedAt = Date.now();
  let worker: Worker;
  try {
    worker = await acquireWorkerSlot('', signal, timeoutMs, bt('sqlite.err.batch_budget'));
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      genRows: [],
      stepSchemaOk: true,
      stepRows: [],
    };
  }
  const remainingMs = Math.max(50, timeoutMs - (Date.now() - startedAt));
  const id = randomUUID();
  return new Promise<UsageWorkerScanResult>((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.removeListener('message', onMessage);
      worker.removeListener('error', onError);
      worker.removeListener('exit', onExit);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      resolve({
        ok: false,
        error: String((signal?.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled')),
        genRows: [],
        stepSchemaOk: true,
        stepRows: [],
      });
    };
    const onMessage = (msg: any) => {
      if (!msg || msg.id !== id || settled) return;
      settled = true;
      cleanup();
      releasePooledWorker(worker);
      if (msg.ok && msg.usageResult) {
        resolve(msg.usageResult as UsageWorkerScanResult);
      } else {
        resolve({
          ok: false,
          error: msg.error || bt('sqlite.err.connection_closed'),
          genRows: [],
          stepSchemaOk: true,
          stepRows: [],
        });
      }
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      resolve({ ok: false, error: err.message, genRows: [], stepSchemaOk: true, stepRows: [] });
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, error: bt('sqlite.err.connection_closed'), genRows: [], stepSchemaOk: true, stepRows: [] });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      resolve({ ok: false, error: bt('sqlite.err.batch_budget'), genRows: [], stepSchemaOk: true, stepRows: [] });
    }, remainingMs);

    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    worker.postMessage({ id, usageScan, locale: getActiveLocale() });
  });
}

export async function runSummariesLookupInWorker(
  summariesLookup: SummariesLookupRequest,
  timeoutMs = 1500
): Promise<SummariesLookupResult | null> {
  const startedAt = Date.now();
  let worker: Worker;
  try {
    worker = await acquireWorkerSlot('', undefined, timeoutMs, bt('sqlite.err.batch_budget'));
  } catch {
    return null;
  }
  const remainingMs = Math.max(50, timeoutMs - (Date.now() - startedAt));
  const id = randomUUID();
  return new Promise<SummariesLookupResult | null>((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      worker.removeListener('error', onError);
      worker.removeListener('exit', onExit);
    };
    const onMessage = (msg: any) => {
      if (!msg || msg.id !== id || settled) return;
      settled = true;
      cleanup();
      releasePooledWorker(worker);
      if (msg.ok && msg.summariesResult) {
        resolve(msg.summariesResult as SummariesLookupResult);
      } else {
        resolve(null);
      }
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      resolve(null);
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateActiveWorker(worker);
      resolve(null);
    }, remainingMs);
    worker.on('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    worker.postMessage({ id, summariesLookup, locale: getActiveLocale() });
  });
}
