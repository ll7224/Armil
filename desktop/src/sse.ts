/**
 * SSE 事件流读取 (Server-Sent Events)
 *
 * 浏览器原生 EventSource 不能带 Authorization 头，而核心只接受请求头里的令牌（不放 URL，免得进日志），
 * 所以这里用 fetch 读取流并自行解析 SSE 帧。
 */
import type { TaskEvent } from './types.js';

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
  private buffer = '';

  push(chunk: string): SseFrame[] {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    const frames: SseFrame[] = [];
    let index: number;
    while ((index = this.buffer.indexOf('\n\n')) >= 0) {
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      const frame: Partial<SseFrame> = {};
      const data: string[] = [];
      for (const line of raw.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        else if (field === 'id') frame.id = value;
        else if (field === 'event') frame.event = value;
      }
      if (data.length > 0) frames.push({ ...frame, data: data.join('\n') });
    }
    return frames;
  }
}

export interface StreamHandlers {
  /** 连接已建立（收到 200），此时即可视为在线 */
  onOpen?(): void;
  onEvent(event: TaskEvent): void;
  /** 核心无法补发（所需事件已清理或序号超前），应重新拉取快照 */
  onReset(reason: string): void;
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
  if (res.status === 401) throw new AuthError('令牌无效或已被吊销');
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
      handlers.onEvent(JSON.parse(frame.data) as TaskEvent);
    }
  }
}

/** 令牌无效：重连没有意义，需要用户重新输入 */
export class AuthError extends Error {}
