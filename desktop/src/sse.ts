/**
 * SSE 事件流读取 (Server-Sent Events)
 *
 * 浏览器原生 EventSource 不能带 Authorization 头，而核心只接受请求头里的令牌（不放 URL，免得进日志），
 * 所以这里用 fetch 读取流并自行解析 SSE 帧。
 */
import type { TaskEvent } from './types.js';
import type { SessionStreamPatch, SessionStreamSnapshot } from './cockpit.js';

/** 一帧 SSE 消息 */
export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * 增量解析 SSE 文本：喂入任意切分的文本块，返回其中完整的帧；不完整的部分留到下次。
 * 注释行（以冒号开头，例如心跳 `: ping`）与 retry 行被忽略。
 */
export class SseParser {
  private parts: string[] = [];
  private afterCR = false;
  private frame: Partial<SseFrame> = {};
  private data: string[] = [];

  push(chunk: string): SseFrame[] {
    const frames: SseFrame[] = [];
    if (!chunk) return frames;
    // 只扫新块。一行可能是数 MiB 的快照；遇到行尾才合并，避免每个 TCP 分片重扫整个前缀。
    const ends = /\r\n|[\r\n]/g;
    let start = this.afterCR && chunk.startsWith('\n') ? 1 : 0;
    ends.lastIndex = start;
    this.afterCR = chunk.endsWith('\r');
    for (let match; (match = ends.exec(chunk)); ) {
      const tail = chunk.slice(start, match.index);
      start = ends.lastIndex;
      if (this.parts.length) {
        this.parts.push(tail);
        this.line(this.parts.join(''), frames);
        this.parts = [];
      } else this.line(tail, frames);
    }
    if (start < chunk.length) this.parts.push(chunk.slice(start));
    return frames;
  }

  private line(line: string, frames: SseFrame[]): void {
    if (!line) {
      if (this.data.length) frames.push({ ...this.frame, data: this.data.join('\n') });
      this.frame = {};
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + (line[colon + 1] === ' ' ? 2 : 1));
    if (field === 'data') this.data.push(value);
    else if (field === 'id') this.frame.id = value;
    else if (field === 'event') this.frame.event = value;
  }
}

export interface StreamHandlers {
  /** 连接已建立（收到 200），此时即可视为在线 */
  onOpen?(): void;
  onEvent(event: TaskEvent): void;
  /** 服务端为设备令牌过滤掉非驾驶舱事件后下发的轻量游标推进帧 */
  onSync?(seq: number): void;
  /** 核心无法补发（所需事件已清理或序号超前），应重新拉取快照 */
  onReset(reason: string): void;
}

async function readAuthError(res: Response): Promise<AuthError> {
  const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
  return new AuthError(body.error ?? '令牌无效或已被吊销', body.code);
}

/**
 * 订阅事件流，直到连接结束或被中止。
 * @param lastEventId 已应用到的序号；核心会补发其后的全部事件
 * @throws 鉴权失败（401）或网络错误；连接正常结束时正常返回
 */
export async function streamEvents(baseUrl: string, token: string, lastEventId: number, handlers: StreamHandlers, signal: AbortSignal): Promise<void> {
  const res = await fetch(`${baseUrl}/api/v1/events`, {
    headers: { authorization: `Bearer ${token}`, 'last-event-id': String(lastEventId), accept: 'text/event-stream' },
    signal,
  });
  if (res.status === 401) throw await readAuthError(res);
  if (!res.ok || !res.body) throw new Error(`订阅事件失败：HTTP ${res.status}`);
  handlers.onOpen?.();
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
      if (frame.event === 'reset') {
        handlers.onReset((JSON.parse(frame.data) as { reason: string }).reason);
        return;
      }
      if (frame.event === 'sync') {
        const parsed = JSON.parse(frame.data) as { seq?: number };
        const seq = typeof parsed.seq === 'number' ? parsed.seq : Number(frame.id);
        if (Number.isInteger(seq) && seq >= 0) handlers.onSync?.(seq);
        continue;
      }
      handlers.onEvent(JSON.parse(frame.data) as TaskEvent);
    }
  }
}

/** 令牌无效或被吊销：保留 Core 返回的机器错误码（DEVICE_TOKEN_REVOKED / INVALID_TOKEN），区分真正的令牌失效与代理 401 */
export class AuthError extends Error {
  readonly status = 401;
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'AuthError';
    if (code) this.code = code;
  }
}

/** 核心不支持激活会话流接口（405/501），桌面端自动静默回退轮询；旧核心不在 /cockpit 里声明 sessionStream，不会走到这里 */
export class StreamUnsupportedError extends Error {}

/** 这个会话没有流可订阅（404 阶段不存在、409 已不是本机驾驶舱会话）：只停这一条，不影响其他会话 */
export class StreamGoneError extends Error {}

export interface SessionStreamHandlers {
  onOpen?(): void;
  onSnapshot(payload: SessionStreamSnapshot): void;
  onPatch(payload: SessionStreamPatch): void;
  onClosed?(reason?: string): void;
}

/**
 * 订阅单个激活驾驶舱会话的 SSE 增量流（/api/v1/cockpit/sessions/:stageId/stream）。
 * 收到 401 抛 AuthError；405/501 抛 StreamUnsupportedError（核心不支持，整体回退轮询）；
 * 404/409 抛 StreamGoneError（只是这个会话没了或不再适用，核心照样支持）。
 */
export async function streamSessionEvents(
  baseUrl: string,
  token: string,
  stageId: string,
  handlers: SessionStreamHandlers,
  signal: AbortSignal,
  options: { limit?: number } = {},
): Promise<void> {
  const query = options.limit ? `?limit=${options.limit}` : '';
  const res = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${encodeURIComponent(stageId)}/stream${query}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal,
  });
  if (res.status === 401) throw await readAuthError(res);
  if (res.status === 405 || res.status === 501) {
    throw new StreamUnsupportedError(`会话增量流不可用：HTTP ${res.status}`);
  }
  if (res.status === 404 || res.status === 409) {
    throw new StreamGoneError(`这个会话没有增量流：HTTP ${res.status}`);
  }
  if (!res.ok || !res.body) throw new Error(`订阅会话增量流失败：HTTP ${res.status}`);
  handlers.onOpen?.();
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
      if (frame.event === 'session.snapshot') {
        handlers.onSnapshot(JSON.parse(frame.data) as SessionStreamSnapshot);
      } else if (frame.event === 'session.patch') {
        handlers.onPatch(JSON.parse(frame.data) as SessionStreamPatch);
      } else if (frame.event === 'session.closed') {
        const payload = JSON.parse(frame.data) as { reason?: string };
        handlers.onClosed?.(payload.reason);
        return;
      }
    }
  }
}
