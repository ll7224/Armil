import { z } from 'zod/v4';
import { ProjectPlanInputSchema } from './project-plans.js';

export const CoordinationConversationInput = z.object({
  title: z.string().trim().min(1).max(200), agentId: z.string().min(1),
  projectIds: z.array(z.string().min(1)).min(1).max(100),
  workItemIds: z.array(z.string().min(1)).max(100).default([]),
});
export const CoordinationMessageInput = z.object({
  body: z.string().trim().min(1).max(20000), clientKey: z.string().min(1).max(200),
  /** 旧的多对话方式：discuss 只讨论，delegate 明确允许单任务发布。总管对话不看它，写动作一律先出提议 */
  intent: z.enum(['discuss', 'delegate']).default('discuss'),
  /** 总管对话里这条消息的范围：某个项目，或缺省 / null 表示全部授权项目；只作为上下文与读取、提议范围 */
  scope: z.string().min(1).nullable().optional(),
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

/**
 * 总管的提议（大厅 L3）：总管要发布任务、追加要求或登记关系时先登记一张提议卡，
 * 管理员点「建吧」才在同一事务里登记并执行动作（只执行一次）；「先不」作废。执行时业务校验不通过记为 failed。
 */
export interface CoordinationProposal {
  id: string; conversationId: string; messageId: string;
  kind: 'publish' | 'instruct' | 'relate'; input: CoordinationAction; summary: string;
  status: 'proposed' | 'confirmed' | 'declined' | 'failed';
  result?: { workItemId?: string; instructionId?: string; relationId?: string }; error?: string;
  createdAt: string; decidedAt?: string; decidedBy?: string;
}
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
  /** 总管对话里这条消息的范围（项目 id）；没有表示全部授权项目 */
  scope?: string;
  /** 回复对应的原消息（#151）：只在两者之间隔着管理员的其他消息时给出 */
  replyTo?: { messageId: string; createdAt: string; excerpt: string };
}

/** 后台跟进（PC-05）：关联任务失败或待人处理时，协调 Agent 只读地给出原因、证据与推荐 */
export interface CoordinationFollowup {
  id: string; conversationId: string; objectKey: string; workItemId: string; trigger: 'failed' | 'needs_attention';
  status: 'queued' | 'processing' | 'done' | 'failed' | 'merged'; error?: string; createdAt: string; updatedAt: string;
}

/** 处理建议的分组，与偃师「等你处理」的行一致 */
export const ADVICE_GROUPS = ['merge-ready', 'merge', 'release', 'plan', 'clarification', 'escalation'] as const;
export type AdviceGroup = typeof ADVICE_GROUPS[number];

/**
 * 总管对一组待决定事项的处理建议（大厅 L4）：只是建议，任何决定仍由管理员在原入口作出。
 * fresh 为 false 表示组里的事项或版本在建议写好之后变了（「总管还没看过最新版本」）。
 */
export interface CoordinationAdvice {
  group: AdviceGroup;
  /** 组里当前的事项（对象键：gate:<id>:<版本>、escalation:<id>、clarification:<id>:<版本>、plan:<id>:<版本>） */
  objects: string[];
  status: 'queued' | 'processing' | 'done' | 'failed';
  fresh: boolean;
  /** 一句话建议与依据（最近一次写好的） */
  text?: string; basis?: string[];
  /** 建议的处理顺序（合并组为门禁 id） */
  order?: string[];
  /** 方案组：建议直接批准的方案（方案门禁 id 或项目方案 id） */
  approve?: string[];
  error?: string; updatedAt: string;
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
