/** 管理员对受阻会话/工作项的控制类型与错误定义；执行器退出确认与数据库状态转换分开，事务内再次校验版本。 */
import type { StageTask } from './store.js';

export interface WorkItemControlInput {
  stageId: string;
  attempt: number;
  note?: string;
  agentId?: string;
}

/** retry 重新执行当前阶段；stop 停止任务；resume 接着上一次会话重新执行 */
export type WorkItemControlAction = 'retry' | 'stop' | 'resume';

export class WorkItemControlError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface WorkItemControls {
  stageId: string;
  attempt: number;
  retry: boolean;
  stop: boolean;
  reason?: string;
  exitUnconfirmed?: string;
  agents?: Array<{ id: string; role: string; engine: string; provider: string; model: string; connectionId?: string; reason?: string }>;
}

/** 工作项与阶段共用的「受阻」状态：待人处理或失败 */
export const isBlockedStatus = (status: string) => status === 'needs_attention' || status === 'failed';
export const isBlockedStage = (stage: StageTask) => isBlockedStatus(stage.status);
