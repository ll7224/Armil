/**
 * Agent 接入中心 SSE 同步与单飞防抖调度器（纯逻辑模块，支持注入时钟以便确定性单测）。
 *
 * 核心不变量：
 * 1. 只触发只读快照同步（GET），绝不发起写命令或 POST check-updates；
 * 2. 防抖窗口（默认 180ms）将突发的多条 SSE 事件合并为 1 次 GET；
 * 3. 单飞 + 尾随补拉：同步在途期间到达的事件只记 trailingPending，结束后最多补拉 1 次；
 * 4. 代际自回流抑制：`ev.seq <= getCurrentSeq()` 的事件直接忽略，零冗余 GET；
 * 5. 视图可见性守卫：视图不可见时收到事件只标 `stale`，零后台请求；`deactivate()` 中止在途请求。
 */

export type EnginesSyncReason = 'open' | 'event' | 'reconnect' | 'manual' | 'command-followup';

export interface EnginesSseEvent {
  seq?: number;
  type: string;
  payload?: {
    action?: string;
    engines?: string[];
    engine?: string;
    [key: string]: unknown;
  };
}

export interface EnginesSyncOptions {
  debounceMs?: number;
  isOnline: () => boolean;
  isActiveView: () => boolean;
  getCurrentSeq: () => number;
  /** 可选逐引擎覆盖判定：提供时取代单纯 seq <= getCurrentSeq()，避免单引擎写回吞掉其他引擎并发事件 */
  isEventCovered?: (ev: EnginesSseEvent) => boolean;
  fetchSnapshot: (signal: AbortSignal, reason: EnginesSyncReason) => Promise<void>;
  onError?: (error: unknown, reason: EnginesSyncReason) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_DEBOUNCE_MS = 180;

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

export class EnginesSync {
  private readonly debounceMs: number;
  private readonly setTimerFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (id: ReturnType<typeof setTimeout>) => void;

  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pendingDebounceReason?: EnginesSyncReason;
  private inFlightPromise?: Promise<void>;
  private abortCtrl?: AbortController;
  /** 单飞代际令牌：防止 deactivate() 中止的旧请求在 finally 里误清后续 activate() 的新在途请求 */
  private activeRunId = 0;
  private trailingPending = false;
  private trailingReason: EnginesSyncReason = 'event';
  private stale = false;
  /** 尚未被快照确认覆盖的待处理事件列表（上限 64 条，覆盖即裁剪） */
  private pendingEvents: EnginesSseEvent[] = [];
  private destroyed = false;

  constructor(private readonly options: EnginesSyncOptions) {
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = options.clearTimer ?? (id => clearTimeout(id));
  }

  get isStale(): boolean {
    return this.stale;
  }

  get isInFlight(): boolean {
    return Boolean(this.inFlightPromise);
  }

  private isCovered(ev: EnginesSseEvent): boolean {
    if (typeof this.options.isEventCovered === 'function') {
      return this.options.isEventCovered(ev);
    }
    const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : 0;
    return seq > 0 && seq <= this.options.getCurrentSeq();
  }

  private pruneCoveredEvents(): void {
    if (!this.pendingEvents.length) return;
    this.pendingEvents = this.pendingEvents.filter(ev => !this.isCovered(ev));
  }

  private hasUncoveredEvents(): boolean {
    this.pruneCoveredEvents();
    return this.pendingEvents.length > 0;
  }

  /**
   * 由外层 SSE 监听器转交的引擎 / 账号变更事件。
   * 返回 true 表示事件已安排同步或已标记 stale；返回 false 表示被忽略（无关类型或已被快照覆盖）。
   */
  notifyEvent(ev: EnginesSseEvent): boolean {
    if (this.destroyed) return false;
    if (ev.type !== 'cockpit.engines.updated' && ev.type !== 'cockpit.accounts.updated') {
      return false;
    }
    if (this.isCovered(ev)) {
      return false;
    }
    this.pendingEvents.push(ev);
    if (this.pendingEvents.length > 64) {
      this.pendingEvents.splice(0, this.pendingEvents.length - 64);
    }
    if (!this.options.isActiveView()) {
      this.stale = true;
      return true;
    }
    this.scheduleCoalescedSync('event');
    return true;
  }

  /** 请求一次合并防抖同步（如外部刷新完成、断线重连后） */
  requestSync(reason: EnginesSyncReason = 'event'): void {
    if (this.destroyed) return;
    if (!this.options.isActiveView() && reason !== 'open' && reason !== 'manual') {
      this.stale = true;
      return;
    }
    this.scheduleCoalescedSync(reason);
  }

  /**
   * 视图激活（用户打开或切回 Agent 接入中心）：
   * 立即拉取最新快照（或复用已在途的同步），清零待处理防抖。
   */
  activate(): Promise<void> {
    if (this.destroyed || !this.options.isOnline()) return Promise.resolve();
    this.clearDebounce();
    if (this.inFlightPromise) {
      if (this.stale) {
        this.trailingPending = true;
        this.trailingReason = 'open';
      }
      return this.inFlightPromise;
    }
    return this.runSingleFlight('open');
  }

  /**
   * 显式立即同步（如手动 load()）。取消挂起防抖，直接执行一次快照读取。
   */
  syncNow(reason: EnginesSyncReason = 'manual'): Promise<void> {
    if (this.destroyed || !this.options.isOnline()) return Promise.resolve();
    this.clearDebounce();
    return this.runFetch(reason, /* singleFlight */ false);
  }

  /**
   * 视图隐藏：立即中止在途 GET，清理防抖与尾随标记；若中止了尚未完成的请求则标 stale。
   */
  deactivate(): void {
    this.clearDebounce();
    this.trailingPending = false;
    this.activeRunId++;
    if (this.abortCtrl) {
      this.stale = true;
      this.abortCtrl.abort();
      this.abortCtrl = undefined;
    }
    this.inFlightPromise = undefined;
  }

  destroy(): void {
    this.destroyed = true;
    this.deactivate();
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== undefined) {
      this.clearTimerFn(this.debounceTimer);
      this.debounceTimer = undefined;
      this.pendingDebounceReason = undefined;
    }
  }

  private scheduleCoalescedSync(reason: EnginesSyncReason): void {
    if (this.destroyed || !this.options.isOnline()) {
      this.stale = true;
      return;
    }
    if (this.inFlightPromise) {
      this.trailingPending = true;
      this.trailingReason = reason;
      return;
    }
    this.pendingDebounceReason = reason;
    if (this.debounceTimer !== undefined) {
      this.clearTimerFn(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.debounceMs === 0) {
      const r = this.pendingDebounceReason;
      this.pendingDebounceReason = undefined;
      void this.runSingleFlight(r);
      return;
    }
    this.debounceTimer = this.setTimerFn(() => {
      this.debounceTimer = undefined;
      const r = this.pendingDebounceReason ?? 'event';
      this.pendingDebounceReason = undefined;
      if (this.destroyed || !this.options.isActiveView() || !this.options.isOnline()) {
        if (!this.destroyed) this.stale = true;
        return;
      }
      void this.runSingleFlight(r);
    }, this.debounceMs);
  }

  private runSingleFlight(reason: EnginesSyncReason): Promise<void> {
    if (this.inFlightPromise) {
      this.trailingPending = true;
      this.trailingReason = reason;
      return this.inFlightPromise;
    }
    // 若本次纯粹由事件触发，且所有已观察事件都已被快照覆盖且不处于 stale，跳过多余 GET
    if (reason === 'event' && !this.hasUncoveredEvents() && !this.stale) {
      return Promise.resolve();
    }
    const runId = ++this.activeRunId;
    const promise = this.runFetch(reason, /* singleFlight */ true, runId);
    this.inFlightPromise = promise;
    return promise;
  }

  private async runFetch(reason: EnginesSyncReason, singleFlight: boolean, runId = 0): Promise<void> {
    if (this.destroyed || !this.options.isOnline()) return;
    const ctrl = new AbortController();
    if (singleFlight) {
      this.abortCtrl = ctrl;
    }
    // 记录发起前快照时刻待消化事件数，若无 seq 的老事件在本次 GET 期间已被拉取则一并清理
    const eventsSnapshotCount = this.pendingEvents.length;
    try {
      await this.options.fetchSnapshot(ctrl.signal, reason);
      if (!ctrl.signal.aborted && !this.destroyed) {
        // 先剔除已有 seq 且被覆盖的事件，同时清理发起前排队的无 seq 事件
        const tail = this.pendingEvents.slice(eventsSnapshotCount);
        const head = this.pendingEvents.slice(0, eventsSnapshotCount).filter(ev => {
          const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : 0;
          return seq > 0 && !this.isCovered(ev);
        });
        this.pendingEvents = [...head, ...tail.filter(ev => !this.isCovered(ev))];
        if (!this.pendingEvents.length) {
          this.stale = false;
        }
      }
    } catch (error) {
      if (ctrl.signal.aborted || isAbortError(error) || this.destroyed) {
        return;
      }
      this.options.onError?.(error, reason);
    } finally {
      if (singleFlight && runId === this.activeRunId) {
        if (this.abortCtrl === ctrl) {
          this.abortCtrl = undefined;
        }
        this.inFlightPromise = undefined;
        if (!this.destroyed && this.trailingPending && this.options.isActiveView() && this.options.isOnline()) {
          const nextReason = this.trailingReason;
          this.trailingPending = false;
          if (nextReason !== 'event' || this.hasUncoveredEvents() || this.stale) {
            void this.runSingleFlight(nextReason);
          }
        }
      }
    }
  }
}
