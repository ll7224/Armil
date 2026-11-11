import { z } from 'zod/v4';
import { ProjectPlanInputSchema } from './project-plans.js';

export const CoordinationConversationInput = z.object({
  title: z.string().trim().min(1).max(200), agentId: z.string().min(1),
  projectIds: z.array(z.string().min(1)).min(1).max(100),
  workItemIds: z.array(z.string().min(1)).max(100).default([]),
});
export const CoordinationMessageInput = z.object({
  body: z.string().trim().min(1).max(20000), clientKey: z.string().min(1).max(200),
  intent: z.enum(['discuss', 'delegate']).default('discuss'),
});
export const CoordinationActionInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('publish'), projectId: z.string(), title: z.string().trim().min(1).max(200), goal: z.string().trim().min(1).max(20000) }),
  z.object({ kind: z.literal('plan'), projectId: z.string(), expectedVersion: z.number().int().min(0), plan: ProjectPlanInputSchema }),
  // PC-02：给授权项目里的任务补充执行要求，走运行中纠正（先阻挡、确认旧执行退出后再载入）
  z.object({ kind: z.literal('instruct'), workItemId: z.string(), expectedControlVersion: z.number().int().positive(),
    body: z.string().trim().min(1).max(20000), mode: z.enum(['constraint', 'replan']).default('constraint') }),
  // PC-03：在授权项目的两个任务之间登记资料关联或前置依赖，必须附依据
  z.object({ kind: z.literal('relate'), relationKind: z.enum(['context', 'depends_on']), sourceWorkItemId: z.string(), targetWorkItemId: z.string(),
    reason: z.string().trim().min(1).max(2000), evidence: z.string().trim().min(1).max(4000), affectsCommitments: z.boolean().default(false) }),
]);
export type CoordinationAction = z.infer<typeof CoordinationActionInput>;
export interface CoordinationConversation extends z.infer<typeof CoordinationConversationInput> { id: string; createdAt: string }
/** 管理员消息的介入标签（PC-05）：催办、背景转述、审批、故障介入、其他 */
export const COORDINATION_LABELS = ['urge', 'context', 'approval', 'intervention', 'other'] as const;
export type CoordinationLabel = typeof COORDINATION_LABELS[number];
export const CoordinationLabelInput = z.object({ label: z.enum(COORDINATION_LABELS).nullable() });
export const CoordinationPauseInput = z.object({ reason: z.string().trim().max(500).optional() });

export interface CoordinationMessage extends z.infer<typeof CoordinationMessageInput> {
  id: string; seq: number; conversationId: string; role: 'admin' | 'agent' | 'system';
  status: 'queued' | 'processing' | 'replied' | 'failed'; actor: string; error?: string; createdAt: string;
  /** 介入标签：auto 由协调动作推断，admin 由管理员标注；没有标签不代表无关 */
  label?: CoordinationLabel; labelSource?: 'auto' | 'admin';
  /** 回复对应的原消息（#151）：只在两者之间隔着管理员的其他消息时给出 */
  replyTo?: { messageId: string; createdAt: string; excerpt: string };
}

/** 后台跟进（PC-05）：关联任务失败或待人处理时，协调 Agent 只读地给出原因、证据与推荐 */
export interface CoordinationFollowup {
  id: string; conversationId: string; objectKey: string; workItemId: string; trigger: 'failed' | 'needs_attention';
  status: 'queued' | 'processing' | 'done' | 'failed' | 'merged'; error?: string; createdAt: string; updatedAt: string;
}

/** 协调的运行状态：是否暂停、正在处理什么、排队与失败的输入 */
export interface CoordinationStatus {
  paused?: { at: string; by: string; reason?: string };
  processing?: { kind: 'message' | 'followup'; id: string; conversationId: string; workItemId?: string };
  queued: { messages: number; followups: number };
  failed: { messages: Array<{ id: string; conversationId: string; error?: string; createdAt: string }>; followups: CoordinationFollowup[] };
}
export class CoordinationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
