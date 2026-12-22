/**
 * 实时看板 (Live Board)
 *
 * 连接流程：拉快照 → 带快照序号订阅 SSE → 逐条应用事件。
 * 断线（例如核心重启）后按退避间隔自动重连，带上已应用的序号让核心补发缺失的事件；
 * 核心回复 reset（缺口过大或数据库被重置）时重新拉快照重建看板。令牌无效时停止重连，等用户重新输入。
 */
import type { CoreClient } from './api.js';
import type { CockpitSnapshot } from './cockpit.js';
import { AuthError, streamEvents } from './sse.js';
import type { BoardItem, Snapshot, StageTask, TaskEvent } from './types.js';

export interface Board {
  /** 已应用到的最新事件序号；订阅 SSE 时作为 Last-Event-ID */
  seq: number;
  /** 工作项 id → 工作项（含阶段，按 seq 排序） */
  items: Map<string, BoardItem>;
}

export function emptyBoard(): Board {
  return { seq: 0, items: new Map() };
}

function sortStages(stages: StageTask[]): StageTask[] {
  return [...stages].sort((a, b) => a.seq - b.seq);
}

/** 用快照整体替换看板（首次连接、断线后缺口过大时） */
export function fromSnapshot(snapshot: Snapshot): Board {
  return {
    seq: snapshot.seq,
    items: new Map(snapshot.workItems.map(item => [item.id, { ...item, stages: sortStages(item.stages) }])),
  };
}

/**
 * 应用一条事件，返回新看板（不修改原看板）。
 * 序号不大于当前序号的事件视为重复，直接忽略——重连补发时可能收到已处理过的事件。
 */
export function applyEvent(board: Board, event: TaskEvent): Board {
  if (event.seq <= board.seq) return board;
  const items = new Map(board.items);
  switch (event.type) {
    case 'work_item.created':
      items.set(event.payload.workItem.id, { ...event.payload.workItem, stages: sortStages(event.payload.stages) });
      break;
    case 'work_item.updated': {
      const existing = items.get(event.payload.workItem.id);
      items.set(event.payload.workItem.id, { ...event.payload.workItem, stages: existing?.stages ?? [] });
      break;
    }
    case 'work_item.deleted':
      items.delete(event.payload.workItemId);
      break;
    case 'stage_task.updated': {
      const stage = event.payload.stageTask;
      const item = items.get(stage.workItemId);
      if (item) items.set(item.id, { ...item, stages: sortStages([...item.stages.filter(s => s.id !== stage.id), stage]) });
      break;
    }
    case 'cockpit.projects.updated':
    case 'cockpit.engines.updated':
    case 'cockpit.accounts.updated':
      // 项目/引擎/账号列表由驾驶舱通过 /api/v1/cockpit 刷新；推进 board.seq 即可触发 LiveBoard.onBoard 自动刷新
      break;
    default:
      break;
  }
  return { seq: event.seq, items };
}

/** 连接状态，界面据此显示指示灯 */
export type ConnectionState =
  | { kind: 'connecting' }
  | { kind: 'live' }
  | { kind: 'reconnecting'; reason: string; retryInMs: number }
  | { kind: 'unauthorized'; reason: string; code?: string };

export interface LiveBoardOptions {
  onBoard(board: Board): void;
  onState(state: ConnectionState): void;
  /** 每条新事件（应用到看板之前）；讨论区等不在看板里的数据据此更新 */
  onEvent?(event: TaskEvent): void;
  /**
   * 首次引导与 SSE reset 恢复模式：
   * - `'snapshot'`（默认，工厂大厅使用）：调用 `GET /api/v1/snapshot`；
   * - `'cockpit'`（驾驶舱使用，MH-DESK-01）：使用 `/api/v1/cockpit` 返回的 `latestEventSeq` 直接订阅 `/api/v1/events`，
   *   免调用 `/api/v1/snapshot`（支持 `remote_desktop` 设备令牌进入 `live` 在线态）。
   */
  bootstrapMode?: 'snapshot' | 'cockpit';
  /** `bootstrapMode === 'cockpit'` 时已从首屏 `/api/v1/cockpit` 取得的事件游标 */
  initialSeq?: number;
  /** `bootstrapMode === 'cockpit'` 时收到 SSE `reset` 重新拉取 `/api/v1/cockpit` 的回调 */
  onCockpitRefresh?(snapshot: CockpitSnapshot): void;
  /** 兼容极旧 Core（`/cockpit` 未返回 `latestEventSeq` 且当前为 admin 时可回退 `/snapshot`） */
  allowLegacySnapshotFallback?: boolean;
  /** 每次建立/重连认证连接前核验目标实例归属；返回 false 时跳过本次发令并等待下次退避（P0-01） */
  verifyBeforeConnect?: (isReconnect: boolean) => Promise<boolean>;
  /** 流断开或传输失败时通知上层（例如立刻暂停 Sidecar 并发 Bearer 请求） */
  onDisconnected?: (reason: string) => void;
  /** 重连退避的上下限（毫秒） */
  minRetryMs?: number;
  maxRetryMs?: number;
}

export class LiveBoard {
  private board: Board = emptyBoard();
  private abort?: AbortController;
  private stopped = false;
  /** 下一次需要重新拉快照（首次连接或收到 reset） */
  private needSnapshot = true;

  constructor(private readonly client: CoreClient, private readonly options: LiveBoardOptions) {
    if (options.bootstrapMode === 'cockpit' && typeof options.initialSeq === 'number' && Number.isFinite(options.initialSeq)) {
      this.board = { ...this.board, seq: Math.max(0, options.initialSeq) };
      this.needSnapshot = false;
    }
  }

  get current(): Board {
    return this.board;
  }

  /** 开始连接并保持；返回的 Promise 在 stop() 后结束 */
  async start(): Promise<void> {
    const min = this.options.minRetryMs ?? 500;
    const max = this.options.maxRetryMs ?? 10_000;
    let delay = min;
    let hasConnectedOnce = false;
    const mode = this.options.bootstrapMode ?? 'snapshot';
    while (!this.stopped) {
      if (this.options.verifyBeforeConnect) {
        let verified = false;
        try {
          verified = await this.options.verifyBeforeConnect(hasConnectedOnce);
        } catch {
          verified = false;
        }
        if (this.stopped) return;
        if (!verified) {
          this.options.onState({ kind: 'reconnecting', reason: '等待内置核心重新就绪并核验归属…', retryInMs: delay });
          await new Promise(resolve => setTimeout(resolve, delay));
          delay = Math.min(delay * 2, max);
          continue;
        }
      }
      this.options.onState({ kind: 'connecting' });
      this.abort = new AbortController();
      try {
        if (this.needSnapshot) {
          if (mode === 'cockpit') {
            const snap = await this.client.cockpit(this.abort.signal, { history: 'summary', limit: 10, view: 'sidebar', archivedLimit: 20 });
            if (this.stopped) return;
            if (typeof snap.latestEventSeq === 'number' && Number.isFinite(snap.latestEventSeq)) {
              this.board = { ...this.board, seq: Math.max(0, snap.latestEventSeq) };
              this.options.onCockpitRefresh?.(snap);
              this.needSnapshot = false;
            } else if (this.options.allowLegacySnapshotFallback) {
              const snapshot = await this.client.snapshot();
              if (this.stopped) return;
              this.setBoard(fromSnapshot(snapshot));
              this.options.onCockpitRefresh?.(snap);
              this.needSnapshot = false;
            } else {
              // 无 latestEventSeq 且非 admin：以 0 推进并通知刷新驾驶舱，绝不越权调用 /snapshot
              this.options.onCockpitRefresh?.(snap);
              this.needSnapshot = false;
            }
          } else {
            const snapshot = await this.client.snapshot();
            if (this.stopped) return;
            this.setBoard(fromSnapshot(snapshot));
            this.needSnapshot = false;
          }
        }
        if (typeof this.client.isReadyToSend === 'function' && !this.client.isReadyToSend()) {
          throw new Error('内置核心正在重新验证归属，已暂停连接事件流');
        }
        await streamEvents(this.client.baseUrl, this.client.token, this.board.seq, {
          onOpen: () => {
            if (this.stopped) return;
            delay = min;
            hasConnectedOnce = true;
            this.options.onState({ kind: 'live' });
          },
          onSync: seq => {
            if (this.stopped) return;
            if (seq > this.board.seq) {
              this.board = { ...this.board, seq };
            }
          },
          onEvent: event => {
            if (this.stopped) return;
            if (event.seq > this.board.seq) this.options.onEvent?.(event);
            this.setBoard(applyEvent(this.board, event));
          },
          onReset: () => {
            if (this.stopped) return;
            this.needSnapshot = true;
          },
        }, this.abort.signal);
        // 流正常结束：reset 后立刻重连；否则（核心关闭了连接）按退避重连
        if (this.needSnapshot) continue;
        throw new Error('连接已断开');
      } catch (error) {
        if (this.stopped) return;
        hasConnectedOnce = true;
        if (error instanceof AuthError) {
          this.options.onState({
            kind: 'unauthorized',
            reason: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
          return;
        }
        const reason = (error as Error).message;
        this.options.onDisconnected?.(reason);
        this.options.onState({ kind: 'reconnecting', reason, retryInMs: delay });
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, max);
      }
    }
  }

  /** 停止连接与重连 */
  stop(): void {
    this.stopped = true;
    this.abort?.abort();
  }

  private setBoard(board: Board): void {
    this.board = board;
    this.options.onBoard(board);
  }
}
