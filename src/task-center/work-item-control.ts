/** 管理员对受阻工作项的决定；执行器退出确认与数据库状态转换分开，事务内再次校验版本。 */
import type { StageTask } from './store.js';

export interface WorkItemControlInput {
  stageId: string;
  attempt: number;
  note?: string;
  agentId?: string;
}
/** retry 重新执行当前阶段；stop 停止任务；resume 接着上一次执行的 Claude Code / Codex 会话重新执行，开始即由申请人直接接管（PC-07） */
export type WorkItemControlAction = 'retry' | 'stop' | 'resume';
export class WorkItemControlError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export interface WorkItemControls {
  stageId: string;
  attempt: number;
  retry: boolean;
  stop: boolean;
  reason?: string;
  /** 上一次操作没能确认旧 Worker 已退出的原因（例如 Docker 不可用）；按钮仍可用，恢复后再操作即可 */
  exitUnconfirmed?: string;
  agents?: Array<{ id: string; role: string; engine: string; provider: string; model: string; connectionId?: string; reason?: string }>;
}
/** 工作项与阶段共用的「受阻」状态：待人处理或失败 */
export const isBlockedStatus = (status: string) => status === 'needs_attention' || status === 'failed';
export const isBlockedStage = (stage: StageTask) => isBlockedStatus(stage.status);
