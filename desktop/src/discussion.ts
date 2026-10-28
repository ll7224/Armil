/**
 * 工作项讨论区（纯函数）：按事件合并消息、判断回复状态、把只读工具调用整理成可读的摘要。
 */
import type { DiscussionMessage, ProjectDiscussionMessage } from './types.js';
type Message = DiscussionMessage | ProjectDiscussionMessage;

/** 按 id 合并一条消息（事件可能重复或乱序到达，只接受更新时间不早于已有的），结果按序号升序 */
export function upsertMessage<T extends Message>(messages: readonly T[], message: T): T[] {
  const existing = messages.find(candidate => candidate.id === message.id);
  if (existing && existing.updatedAt > message.updatedAt) return [...messages];
  return [...messages.filter(candidate => candidate.id !== message.id), message].sort((a, b) => a.seq - b.seq);
}

/** 讨论区的回复状态：看最后一条管理员消息 */
export type ReplyState = { kind: 'idle' } | { kind: 'replying' } | { kind: 'failed'; error: string };

export function replyState(messages: readonly Message[]): ReplyState {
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
export function mergeDiscussionSnapshot<T extends Message>(snapshot: T[], events: readonly T[]): T[] {
  return events.reduce((messages, event) => upsertMessage(messages, event), snapshot);
}

/** 当前窗口的编辑状态，按会话隔离；不持久化管理员输入或认证信息。 */
export interface ConversationEditor {
  draft: string;
  scope: string;
  notes: Map<string,string>;
  selected: Set<string>;
  pending: Set<string>;
  errors: Map<string,string>;
  inspectionOpen: boolean;
}
export class ConversationEditors {
  private readonly entries = new Map<string,ConversationEditor>();
  get(id:string):ConversationEditor {
    let editor=this.entries.get(id);
    if(!editor){editor={draft:'',scope:'',notes:new Map(),selected:new Set(),pending:new Set(),errors:new Map(),inspectionOpen:false};this.entries.set(id,editor);}
    return editor;
  }
  begin(id:string, action:string):boolean {
    const editor=this.get(id);
    if(editor.pending.has(action))return false;
    editor.pending.add(action);editor.errors.delete(action);return true;
  }
  finish(id:string,action:string,error?:string):void {
    const editor=this.get(id);editor.pending.delete(action);
    if(error)editor.errors.set(action,error);else editor.errors.delete(action);
  }
}
