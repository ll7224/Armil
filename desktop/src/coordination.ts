import type { WorkItem } from './types.js';
export interface CoordinationConversation { id:string; title:string; agentId:string; projectIds:string[]; workItemIds:string[]; createdAt:string }
/** 管理员消息的介入标签（PC-05）：auto 由协调动作推断，admin 由你标注 */
export type CoordinationLabel = 'urge'|'context'|'approval'|'intervention'|'other';
export const LABEL_NAMES: Record<CoordinationLabel,string> = { urge:'催办', context:'背景转述', approval:'审批', intervention:'故障介入', other:'其他' };
/** replyTo：回复对应的原消息，只在两者之间隔着你的其他消息时由核心给出（#151） */
export interface CoordinationMessage { id:string; seq:number; conversationId:string; role:'admin'|'agent'|'system'; body:string; clientKey?:string; scope?:string; status:'queued'|'processing'|'replied'|'failed'; error?:string; label?:CoordinationLabel; labelSource?:'auto'|'admin'; replyTo?:{messageId:string;createdAt:string;excerpt:string}; createdAt:string }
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
export interface CoordinationIndex { mainId?:string; conversations:CoordinationConversation[]; agents:Array<{id:string;role:string;unavailable?:string;projects:Array<{id:string;name:string}>}> }
/** 对话提交过的项目方案的当前结果（#150）；旧核心不返回 */
export interface CoordinationPlanResult { id:string; projectId:string; version:number; status:'pending'|'approved'|'rejected'|'changes_requested'|'superseded'; decisionNote?:string; decidedAt?:string; supersededBy?:number; workItems?:Array<{id:string;title:string}> }
export interface CoordinationSnapshot { conversation:CoordinationConversation; messages:CoordinationMessage[]; nextBefore:number|null; seq:number; workItems:WorkItem[]; actions:Array<{messageId:string;kind:string;status:string;input:{projectId:string};result:{workItemId?:string;planId?:string}|null}>; plans?:CoordinationPlanResult[];
  /** 是否总管对话；有总管对话时其余对话只读（大厅 L3） */
  main?:boolean; proposals?:CoordinationProposal[] }
/** 总管对一组待决定事项的处理建议（大厅 L4）；fresh 为 false 表示总管还没看过最新版本 */
export interface CoordinationAdvice { group:'merge-ready'|'merge'|'release'|'plan'|'clarification'|'escalation'; objects:string[]; status:'queued'|'processing'|'done'|'failed';
  fresh:boolean; text?:string; basis?:string[]; order?:string[]; error?:string; updatedAt:string }
/** 总管的提议卡：管理员点「建吧」才执行，「先不」作废；确认时情况已变则记为失败（大厅 L3） */
export interface CoordinationProposal { id:string; conversationId:string; messageId:string; kind:'publish'|'instruct'|'relate'; summary:string;
  status:'proposed'|'confirmed'|'declined'|'failed'; result?:{workItemId?:string;instructionId?:string;relationId?:string}; error?:string; createdAt:string; decidedAt?:string }

/**
 * 关联区里一条方案的说法：按方案的实际状态，不再一律「请到待我决定审核」。
 * @returns 文字与色调（pending 等你、done 已结束、muted 不再有效）
 */
export function planStatusLine(plan: CoordinationPlanResult): { text: string; tone: 'pending'|'done'|'muted' } {
  const name = `项目 ${plan.projectId} 的方案第 ${plan.version} 版`;
  const note = plan.decisionNote ? `：${plan.decisionNote}` : '';
  switch (plan.status) {
    case 'pending': return { text: `${name}等你审核，请到「等你处理」处理。`, tone: 'pending' };
    case 'approved': return { text: `${name}已批准，创建了 ${plan.workItems?.length ?? 0} 个任务。`, tone: 'done' };
    case 'changes_requested': return { text: `${name}被要求修改${note}。协调 Agent 会先和你讨论，再提交新版本。`, tone: 'done' };
    case 'rejected': return { text: `${name}已拒绝${note}。`, tone: 'muted' };
    case 'superseded': return { text: `${name}已被${plan.supersededBy ? `第 ${plan.supersededBy} 版` : '新版本'}取代，不再审核。`, tone: 'muted' };
  }
}
