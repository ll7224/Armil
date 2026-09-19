/**
 * 高危操作审批流程与数据模型 (Operation Approval Flow)
 *
 * 核心机制：
 * 1. 拦截高危操作：开发 Agent 执行删库、改配置、重启服务等高危行为时，必须调用 `request_approval` 工具；
 * 2. 审批卡渲染：Agent OS 在飞书话题中弹出「高危操作审批卡」，呈现操作名称、具体命令、影响范围、回滚预案与倒计时；
 * 3. 严格权限与超时机制：仅任务发起人有权点击批准/拒绝，超时（默认 300 秒）自动拒绝，保障生产环境安全。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CollaborationOrigin } from './collaboration.js';
import { registerToolInterceptor } from '../cli/tool-interceptor.js';
import { REQUEST_APPROVAL_TOOL_NAME } from '../cli/app-tools.js';

/** 默认审批等待超时时间（秒） */
export const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 300;

/** 审批请求参数 Zod Schema */
export const ApprovalRequestSchema = z.object({
  operation: z.string().trim().min(1).max(120).describe('操作名称，1–120 字符'),
  detail: z.string().trim().min(1).max(2_000).describe('具体操作、目标和必要命令，1–2000 字符'),
  impact: z.string().trim().min(1).max(500).describe('影响范围，1–500 字符'),
  rollback: z.string().trim().min(1).max(500).describe('回滚方法摘要，1–500 字符；长脚本放在 detail 中，仍须遵守 detail 上限'),
  timeoutSeconds: z.number().int().min(60).max(3_600).optional().describe('等待秒数，60–3600 的整数；默认 300'),
});

export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export function parseApprovalRequest(input: unknown): ApprovalRequest {
  const parsed = ApprovalRequestSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      `${issue.path.join('.')}: ${issue.message}`
    ).join('；');
    throw new Error(`审批请求参数无效，请修正后重新提交：${issues}`);
  }
  return parsed.data;
}

export interface ApprovalFlow {
  token: string;
  taskId: string;
  botId: string;
  sessionId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  collaboration?: CollaborationOrigin;
  originalMessageId: string;
  cardMessageId?: string;
  replyInThread: boolean;
  request: ApprovalRequest;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expiresAt: string;
  decidedAt?: string;
}

export interface CreateApprovalFlowOptions {
  taskId: string;
  botId: string;
  sessionId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  collaboration?: CollaborationOrigin;
  originalMessageId: string;
  cardMessageId?: string;
  replyInThread: boolean;
  request: ApprovalRequest;
}

export function findApprovalRequest(
  toolCalls: Array<{ toolName: string; input: unknown }> | undefined,
): ApprovalRequest | undefined {
  for (let index = (toolCalls?.length ?? 0) - 1; index >= 0; index -= 1) {
    const call = toolCalls?.[index];
    if (call?.toolName !== 'request_approval') continue;
    return parseApprovalRequest(call.input);
  }
  return undefined;
}

export function isApprovalOwner(
  flow: Pick<ApprovalFlow, 'ownerOpenId' | 'ownerUnionId'>,
  operator: { operatorOpenId: string; operatorUnionId?: string },
): boolean {
  if (flow.ownerUnionId && operator.operatorUnionId) {
    return flow.ownerUnionId === operator.operatorUnionId;
  }
  return flow.ownerOpenId === operator.operatorOpenId;
}

export function formatApprovalDecision(flow: ApprovalFlow): string {
  const decision = flow.status === 'approved'
    ? '审批已通过'
    : flow.status === 'rejected'
      ? '审批已拒绝'
      : '审批超时未处理，已自动拒绝';
  return [
    `你的高危操作审批有了结果：${decision}。`,
    `操作：${flow.request.operation}`,
    `详情：${flow.request.detail}`,
    flow.status === 'approved'
      ? '请继续执行已批准的操作并完成修复；完成后给出最终结论。'
      : '不要执行该操作。停止相关动作，把当前进展和阻塞原因汇报给用户。',
  ].join('\n\n');
}

export class ApprovalFlowStore {
  private readonly flows = new Map<string, ApprovalFlow>();

  constructor(initialFlows: ApprovalFlow[] = []) {
    for (const flow of initialFlows) {
      this.flows.set(flow.token, flow);
    }
  }

  create(options: CreateApprovalFlowOptions): ApprovalFlow {
    for (const flow of this.flows.values()) {
      if (
        flow.taskId === options.taskId
        && flow.botId === options.botId
        && flow.status === 'pending'
      ) {
        flow.status = 'expired';
        flow.decidedAt = new Date().toISOString();
      }
    }
    const timeoutSeconds = options.request.timeoutSeconds
      ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS;
    const flow: ApprovalFlow = {
      token: randomUUID().replaceAll('-', ''),
      ...options,
      status: 'pending',
      expiresAt: new Date(Date.now() + timeoutSeconds * 1_000).toISOString(),
    };
    this.flows.set(flow.token, flow);
    return flow;
  }

  get(token: string): ApprovalFlow | undefined {
    return this.flows.get(token);
  }

  resolve(
    token: string,
    decision: 'approved' | 'rejected',
  ): ApprovalFlow | undefined {
    const flow = this.flows.get(token);
    if (!flow || flow.status !== 'pending') return undefined;
    flow.status = decision;
    flow.decidedAt = new Date().toISOString();
    return flow;
  }

  expire(token: string): ApprovalFlow | undefined {
    const flow = this.flows.get(token);
    if (!flow || flow.status !== 'pending') return undefined;
    flow.status = 'expired';
    flow.decidedAt = new Date().toISOString();
    return flow;
  }

  protected snapshot(): ApprovalFlow[] {
    return structuredClone([...this.flows.values()]);
  }

  protected restore(flows: ApprovalFlow[]): void {
    this.flows.clear();
    for (const flow of flows) {
      this.flows.set(flow.token, flow);
    }
  }
}

registerToolInterceptor({
  toolName: REQUEST_APPROVAL_TOOL_NAME,
  deferUntilEnd: true,
  validateInput: (input) => parseApprovalRequest(input),
  onToolEndFailedMessage: '审批请求提交失败，未进入等待审批状态，请重新提交。',
  onMissingResultMessage: '审批请求未收到提交结果，不能标记为完成。',
});

