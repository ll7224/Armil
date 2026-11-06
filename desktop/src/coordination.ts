import type { WorkItem } from './types.js';
export interface CoordinationConversation { id:string; title:string; agentId:string; projectIds:string[]; workItemIds:string[]; createdAt:string }
/** 管理员消息的介入标签（PC-05）：auto 由协调动作推断，admin 由你标注 */
export type CoordinationLabel = 'urge'|'context'|'approval'|'intervention'|'other';
export const LABEL_NAMES: Record<CoordinationLabel,string> = { urge:'催办', context:'背景转述', approval:'审批', intervention:'故障介入', other:'其他' };
export interface CoordinationMessage { id:string; seq:number; conversationId:string; role:'admin'|'agent'|'system'; body:string; status:'queued'|'processing'|'replied'|'failed'; error?:string; label?:CoordinationLabel; labelSource?:'auto'|'admin'; createdAt:string }
/** 后台跟进：关联任务失败或待人处理时，协调 Agent 只读地给出原因、证据与推荐 */
export interface CoordinationFollowup { id:string; conversationId:string; objectKey:string; workItemId:string; trigger:'failed'|'needs_attention'; status:'queued'|'processing'|'done'|'failed'|'merged'; error?:string; createdAt:string; updatedAt:string }
/** 协调的运行状态：旧核心没有该接口 */
export interface CoordinationStatus {
  paused?: { at:string; by:string; reason?:string };
  processing?: { kind:'message'|'followup'; id:string; conversationId:string; workItemId?:string };
  queued: { messages:number; followups:number };
  failed: { messages:Array<{ id:string; conversationId:string; error?:string; createdAt:string }>; followups:CoordinationFollowup[] };
}
/** 后台跟进的回复以「【跟进】」开头，界面单独标出 */
export const isFollowupMessage = (m: Pick<CoordinationMessage,'role'|'body'>) => m.role==='agent' && m.body.startsWith('【跟进】');
export interface CoordinationIndex { conversations:CoordinationConversation[]; agents:Array<{id:string;role:string;unavailable?:string;projects:Array<{id:string;name:string}>}> }
export interface CoordinationSnapshot { conversation:CoordinationConversation; messages:CoordinationMessage[]; nextBefore:number|null; seq:number; workItems:WorkItem[]; actions:Array<{messageId:string;kind:string;status:string;input:{projectId:string};result:{workItemId?:string;planId?:string}|null}> }
