/**
 * 多 Bot 协作消息协议与分发上下文模型 (Bot-to-Bot Collaboration Protocol)
 *
 * 核心机制：
 * 1. 结构化协作消息（CollaborationMessage）：记录派发编号、发起人、来源Bot、目标Bot、汇报Bot、协作目标、指令要求、轮次计数与上限；
 * 2. 协作收件箱（CollaborationInbox）：暂存派发任务，当目标 Bot 收到飞书带有任务编号的 @消息 时消费匹配的任务元数据；
 * 3. 协作轮次限制（maxRounds）：防止 Bot 之间死循环派发；
 * 4. 协作 Prompt 生成（buildCollaborationPrompt）：向目标 Bot 注入结构化的任务目标与期望产出。
 */
import { z } from 'zod';

/** Bot 间协作消息体 */
export interface CollaborationMessage {
  dispatchId: string;
  taskId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  fromBotId: string;
  toBotId: string;
  reportToBotId: string;
  objective: string;
  instruction: string;
  expectedOutput?: string;
  round: number;
  maxRounds: number;
  workspaceDir: string;
}

/** 协作溯源信息 */
export interface CollaborationOrigin {
  taskId: string;
  fromBotId: string;
  reportToBotId: string;
  round: number;
  maxRounds: number;
}

/** dispatch_task MCP 工具调用入参 Schema */
export const DispatchTaskRequestSchema = z.object({
  targetBotId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
  objective: z.string().trim().min(1).max(200),
  instruction: z.string().trim().min(1).max(2_000),
  expectedOutput: z.string().trim().min(1).max(500).optional(),
});

export type DispatchTaskRequest = z.infer<typeof DispatchTaskRequestSchema>;

export function findDispatchTaskRequest(
  toolCalls: Array<{ toolName: string; input: unknown }> | undefined,
): DispatchTaskRequest | undefined {
  for (let index = (toolCalls?.length ?? 0) - 1; index >= 0; index -= 1) {
    const call = toolCalls?.[index];
    if (call?.toolName !== 'dispatch_task' && !call?.toolName?.endsWith('__dispatch_task')) continue;
    const parsed = DispatchTaskRequestSchema.safeParse(call.input);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

export function collaborationOrigin(
  message: CollaborationMessage,
): CollaborationOrigin {
  return {
    taskId: message.taskId,
    fromBotId: message.fromBotId,
    reportToBotId: message.reportToBotId,
    round: message.round,
    maxRounds: message.maxRounds,
  };
}

export function buildCollaborationPrompt(
  message: CollaborationMessage,
): string {
  const isLeaderReceiving = message.toBotId === message.reportToBotId;
  const followUpRule = isLeaderReceiving
    ? '【执行原则】：作为团队负责人，收到下属阶段性成果时，若方案已确认或需进入研发实现，必须使用 dispatch_task 派发给 developer 继续实施；严禁在代码未开发验收前直接给出终结回复；只有全部代码开发与审查验收都完成时，才向用户给出最终结论。'
    : `完成后，把结果交回 ${message.reportToBotId} 继续组织后续工作；已经可以交付时，明确给出最终结论。`;

  return [
    `协作目标：${message.objective}`,
    `执行要求：${message.instruction}`,
    message.expectedOutput
      ? `期望产出：${message.expectedOutput}`
      : '',
    followUpRule,
  ].filter(Boolean).join('\n\n');
}

export function collaborationTurnKey(message: CollaborationMessage): string {
  return `${message.taskId}:${message.round}:${message.toBotId}`;
}

/** 协作消息默认在内存收件箱中的最长保留时间：24 小时 */
export const DEFAULT_COLLABORATION_MESSAGE_TTL_MS = 24 * 60 * 60 * 1_000;

interface CollaborationEntry {
  message: CollaborationMessage;
  registeredAt: number;
}

export class CollaborationInbox {
  private readonly messages = new Map<string, CollaborationEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_COLLABORATION_MESSAGE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  register(message: CollaborationMessage): void {
    this.cleanup();
    this.messages.set(message.dispatchId, {
      message,
      registeredAt: Date.now(),
    });
  }

  consume(
    dispatchId: string,
    toBotId: string,
  ): CollaborationMessage | undefined {
    this.cleanup();
    const entry = this.messages.get(dispatchId);
    if (!entry || entry.message.toBotId !== toBotId) return undefined;
    this.messages.delete(dispatchId);
    return entry.message;
  }

  /** 清理已超过 TTL 的未消费过期消息，防止内存无界增长 */
  cleanup(): void {
    const now = Date.now();
    for (const [id, entry] of this.messages.entries()) {
      if (now - entry.registeredAt > this.ttlMs) {
        this.messages.delete(id);
      }
    }
  }

  /** 返回当前待消费的消息数量（主要供排查与测试） */
  size(): number {
    this.cleanup();
    return this.messages.size;
  }
}
