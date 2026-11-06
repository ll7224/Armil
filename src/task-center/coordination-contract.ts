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
export interface CoordinationMessage extends z.infer<typeof CoordinationMessageInput> {
  id: string; seq: number; conversationId: string; role: 'admin' | 'agent' | 'system';
  status: 'queued' | 'processing' | 'replied' | 'failed'; actor: string; error?: string; createdAt: string;
}
export class CoordinationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
