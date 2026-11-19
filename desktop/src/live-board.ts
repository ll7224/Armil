/**
 * 实时看板 (Live Board)
 *
 * 连接流程：拉快照 → 带快照序号订阅 SSE → 逐条应用事件。
 * 断线（例如核心重启）后按退避间隔自动重连，带上已应用的序号让核心补发缺失的事件；
 * 核心回复 reset（缺口过大或数据库被重置）时重新拉快照重建看板。令牌无效时停止重连，等用户重新输入。
 */
import type { CoreClient } from './api.js';
import { applyEvent, emptyBoard, fromSnapshot, type Board } from './board.js';
import { AuthError, streamEvents } from './sse.js';
import type { TaskEvent } from './types.js';

/** 连接状态，界面据此显示指示灯 */
export type ConnectionState =
  | { kind: 'connecting' }
  | { kind: 'live' }
  | { kind: 'reconnecting'; reason: string; retryInMs: number }
  | { kind: 'unauthorized'; reason: string };

export interface LiveBoardOptions {
  onBoard(board: Board): void;
  onState(state: ConnectionState): void;
  /** 每条新事件（应用到看板之前）；讨论区等不在看板里的数据据此更新 */
  onEvent?(event: TaskEvent): void;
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

  constructor(private readonly client: CoreClient, private readonly options: LiveBoardOptions) {}

  get current(): Board {
    return this.board;
  }

  /** 开始连接并保持；返回的 Promise 在 stop() 后结束 */
  async start(): Promise<void> {
    const min = this.options.minRetryMs ?? 500;
    const max = this.options.maxRetryMs ?? 10_000;
    let delay = min;
    while (!this.stopped) {
      this.options.onState({ kind: 'connecting' });
      this.abort = new AbortController();
      try {
        if (this.needSnapshot) {
          const snapshot = await this.client.snapshot();
          if (this.stopped) return;
          this.setBoard(fromSnapshot(snapshot));
          this.needSnapshot = false;
        }
        await streamEvents(this.client.baseUrl, this.client.token, this.board.seq, {
          onOpen: () => {
            delay = min;
            this.options.onState({ kind: 'live' });
          },
          onEvent: event => {
            if (event.seq > this.board.seq) this.options.onEvent?.(event);
            this.setBoard(applyEvent(this.board, event));
          },
          onReset: () => { this.needSnapshot = true; },
        }, this.abort.signal);
        // 流正常结束：reset 后立刻重连；否则（核心关闭了连接）按退避重连
        if (this.needSnapshot) continue;
        throw new Error('连接已断开');
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof AuthError) {
          this.options.onState({ kind: 'unauthorized', reason: error.message });
          return;
        }
        this.options.onState({ kind: 'reconnecting', reason: (error as Error).message, retryInMs: delay });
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
