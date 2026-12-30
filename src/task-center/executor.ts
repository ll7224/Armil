/**
 * 阶段执行器 (Stage Executor)
 *
 * 调度器只依赖 StageExecutor 接口：run 执行一个阶段，inspectInterrupted 判断中断的尝试如何收尾。
 * 本机驾驶舱走 LocalStageExecutor；测试可用轻量的 createMockExecutor 模拟执行。
 */
import type { AttachmentMeta } from './attachments.js';
import type { AgentConfig, ModelRoute, ProjectConfig } from './config.js';
import type { StageTask, WorkItem } from './store.js';

/** 一次执行尝试的模型连接上下文（保留最小结构，兼容既有测试与接口签名） */
export interface ModelAccess {
  token: string;
  anthropicBaseUrl: string;
  openaiBaseUrl: string;
  googleBaseUrl?: string;
  connection?: ModelRoute;
}

/** 一次阶段执行的全部输入 */
export interface StageExecution {
  workItem: WorkItem;
  stage: StageTask;
  project: ProjectConfig;
  /** 调度器为该阶段挑选的 Agent，决定引擎、模型与角色提示 */
  agent: AgentConfig;
  /** 停机、失去租约或被暂停时触发，执行器应尽快结束 */
  signal: AbortSignal;
  /** 保留可选字段以兼容既有调用 */
  modelAccess?: ModelAccess;
  approvals?: string[];
  briefing?: string[];
  /** 每当执行有任何输出时调用；调度器据此续租并判断静默超时 */
  onActivity?: () => void;
  /**
   * 执行仍被认领、但已停下来等人（或重新开始干活）时调用。
   * 空闲期间调度器不把它计入并发名额；从不调用的执行器全程占用名额。
   */
  onIdleChange?: (idle: boolean) => void;
}

/** 确认旧执行退出的用途 */
export type StopPurpose = 'control';

export interface StopReason {
  kind: 'shutdown' | 'lease-lost' | 'paused' | 'silent';
  message: string;
}

/** 本次中止是否为核心停机（执行器应脱离而非终止） */
export function isShutdown(signal: AbortSignal): boolean {
  return (signal.reason as StopReason | undefined)?.kind === 'shutdown';
}

/**
 * 执行器对一次中断尝试的判断：
 * - restart：没有副作用，可放回队列重跑
 * - reattach：执行仍在进行（本机 relay 还在运行），由当前核心接管认领并重新接上输出
 * - completed：从产物确认已完成，直接回填 output
 * - failed：从产物确认已失败，直接标记失败
 * - unknown：无法确认，转为待人处理并展示 reason
 */
export type InterruptedAttempt =
  | { kind: 'restart' }
  | { kind: 'reattach' }
  | { kind: 'completed'; output: string }
  | { kind: 'failed'; error: string }
  | { kind: 'unknown'; reason: string };

/** 本会话交接的请求：交给谁、谁发起、按 requestId 幂等，补充说明随目标 Agent 的第一条输入送达 */
export interface SessionSwitch {
  /** 自动账号接力，仍由相同 Agent 沿原阶段续接，不记为一次人工交接。 */
  accountContinuation?: string;
  /** 上游响应流静默断连自动重连：同 Agent 沿原会话重新建立连接，不记为人工交接。 */
  streamReconnect?: boolean;
  requestId: string;
  agentId: string;
  actor: string;
  /** 交接前正在做的 Agent */
  fromAgentId?: string;
  /** 本次交接显式指定的目标模型（缺省时沿用目标原会话或 Agent 默认） */
  model?: string;
  /** 本次交接显式指定的目标思考强度（缺省时沿用目标原会话或跟随新模型默认） */
  effort?: string;
  note?: string;
  /** 随交接送达的附件 */
  attachments?: AttachmentMeta[];
  requestedAt: string;
  /**
   * 带摘要新开会话（NX-04）：同一个 Agent 在同一 worktree 上开新的原生会话，第一条输入是本会话的结构化交接说明，
   * 用来在上下文接近上限时换一个干净的上下文接着做；不接回旧原生会话、不计入人工介入
   */
  fresh?: boolean;
  /**
   * 跨引擎异构交接且目标引擎不支持原生会话续接（nativeResume === 'none'）时为 true：
   * 只跳过 nativeSessionOf 强制送出完整结构化交接摘要，不复用来源引擎的模型/推理强度，也不触发同 Agent fresh 校验。
   */
  skipNativeResume?: boolean;
}

/** 阶段执行结果 */
export interface StageResult {
  /** 阶段输出，写入 stage.result */
  output: string;
  /** 设置时阶段不完成，而是转为「待人处理」并展示此原因 */
  needsAttention?: string;
  /** 设置时表示这次尝试已作废、没有留下结果：调度器放回就绪重新指派，超过上限转待人处理 */
  interrupted?: string;
  /**
   * 设置时表示驾驶舱会话在本会话里交接给另一个 Agent：当前 Agent 的进程已确认退出，
   * 调度器把阶段放回就绪，指定由目标 Agent 接着这次尝试（沿用 worktree 与对话）。
   */
  switchTo?: SessionSwitch;
}

export interface StageExecutor {
  /** 手动重试/停止前确认旧执行已退出；不得把查询失败视为已退出 */
  ensureStopped?(stage: StageTask, agent?: AgentConfig, purpose?: StopPurpose): Promise<void>;
  /** 执行阶段并返回结果；抛错视为阶段失败 */
  run(execution: StageExecution): Promise<StageResult>;
  /** 核心重启或租约过期后，判断上一次尝试如何收尾 */
  inspectInterrupted(stage: StageTask, project: ProjectConfig, agent?: AgentConfig): Promise<InterruptedAttempt>;
  /** 接回仍在进行的执行（inspectInterrupted 返回 reattach 时调用） */
  reattach?(execution: StageExecution): Promise<StageResult>;
}

/** 把工作项与阶段信息拼成交给 CLI 的初始提示词 */
export function stagePrompt(workItem: WorkItem, stage: StageTask, agent?: AgentConfig, approvals: string[] = [], briefing: string[] = []): string {
  return [
    ...(agent?.prompt ? [agent.prompt, ''] : []),
    ...(approvals.length > 0 ? ['管理员已批准的越界事项：', ...approvals.map(item => `- ${item}`), ''] : []),
    ...briefing,
    `阶段：${stage.stageKey}`,
    `任务：${workItem.title}`,
    `目标：${workItem.goal}`,
    ...(workItem.background ? [`背景：${workItem.background}`] : []),
  ].join('\n');
}

/** 创建轻量进程内模拟执行器；声明无副作用，中断后可直接重跑（供测试与本地演练） */
export function createMockExecutor(stepDelayMs = 1): StageExecutor {
  return {
    async inspectInterrupted(): Promise<InterruptedAttempt> {
      return { kind: 'restart' };
    },
    async run({ stage, signal, onActivity }: StageExecution): Promise<StageResult> {
      for (let i = 0; i < 3; i++) {
        if (signal.aborted) {
          const reason = signal.reason as StopReason | undefined;
          throw new Error(reason?.message ?? '执行已中止');
        }
        onActivity?.();
        if (stepDelayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              const reason = signal.reason as StopReason | undefined;
              reject(new Error(reason?.message ?? '执行已中止'));
            };
            const timer = setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, stepDelayMs);
            signal.addEventListener('abort', onAbort, { once: true });
          });
        }
      }
      return {
        output: stage.stageKey === 'test' ? '模拟执行完成：test\nTEST_RESULT: PASS' : `模拟执行完成：${stage.stageKey}`,
      };
    },
  };
}

/** 按引擎分派到对应执行器（保留薄封装，兼容测试与本地执行器） */
export class RoutingExecutor implements StageExecutor {
  constructor(private readonly byEngine: { cli: StageExecutor; direct?: StageExecutor }) {}

  async ensureStopped(stage: StageTask, agent?: AgentConfig, purpose?: StopPurpose): Promise<void> {
    await this.target(agent).ensureStopped?.(stage, agent, purpose);
  }

  private target(agent?: AgentConfig): StageExecutor {
    if (agent?.engine === 'direct' && this.byEngine.direct) return this.byEngine.direct;
    return this.byEngine.cli;
  }

  async run(execution: StageExecution): Promise<StageResult> {
    return this.target(execution.agent).run(execution);
  }

  async reattach(execution: StageExecution): Promise<StageResult> {
    const target = this.target(execution.agent);
    if (!target.reattach) throw new Error(`引擎 ${execution.agent.engine} 的执行器不支持接回`);
    return target.reattach(execution);
  }

  inspectInterrupted(stage: StageTask, project: ProjectConfig, agent?: AgentConfig): Promise<InterruptedAttempt> {
    return this.target(agent).inspectInterrupted(stage, project, agent);
  }
}
