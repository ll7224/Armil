/**
 * 工作项讨论区（纯函数）：按事件合并消息、判断回复状态、把只读工具调用整理成可读的摘要。
 */
import type { DiscussionMessage } from './types.js';

/** 按 id 合并一条消息（事件可能重复或乱序到达，只接受更新时间不早于已有的），结果按序号升序 */
export function upsertMessage(messages: readonly DiscussionMessage[], message: DiscussionMessage): DiscussionMessage[] {
  const existing = messages.find(candidate => candidate.id === message.id);
  if (existing && existing.updatedAt > message.updatedAt) return [...messages];
  return [...messages.filter(candidate => candidate.id !== message.id), message].sort((a, b) => a.seq - b.seq);
}

/** 讨论区的回复状态：看最后一条管理员消息 */
export type ReplyState = { kind: 'idle' } | { kind: 'replying' } | { kind: 'failed'; error: string };

export function replyState(messages: readonly DiscussionMessage[]): ReplyState {
  const last = messages.filter(message => message.role === 'admin').at(-1);
  if (last?.replyStatus === 'pending') return { kind: 'replying' };
  if (last?.replyStatus === 'failed') return { kind: 'failed', error: last.replyError ?? '回复失败' };
  return { kind: 'idle' };
}

/** 一次工具调用 → 一句话摘要，例如「读取 src/export.ts 第 1～80 行」 */
export function toolSummary(call: { name: string; input: Record<string, unknown> }): string {
  const text = (key: string) => typeof call.input[key] === 'string' ? call.input[key] as string : '';
  const num = (key: string) => typeof call.input[key] === 'number' ? call.input[key] as number : undefined;
  switch (call.name) {
    case 'list_files': return `列出 ${text('path') || '根目录'}`;
    case 'read_file': {
      const start = num('start_line'); const end = num('end_line');
      return `读取 ${text('path')}${start || end ? ` 第 ${start ?? 1}～${end ?? '末'} 行` : ''}`;
    }
    case 'search_code': return `搜索代码${text('path') ? `（${text('path')}）` : ''}`;
    case 'submit_plan': return '提交方案';
    default: return call.name;
  }
}

/** 请求快照后合并在途事件，避免旧响应覆盖实时消息。 */
export function mergeDiscussionSnapshot(snapshot: DiscussionMessage[], events: readonly DiscussionMessage[]): DiscussionMessage[] {
  return events.reduce((messages, event) => upsertMessage(messages, event), snapshot);
}
