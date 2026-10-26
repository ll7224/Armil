/** 管理员对受阻工作项的决定；执行器退出确认与数据库状态转换分开，事务内再次校验版本。 */
import type { StageTask } from './store.js';

export interface WorkItemControlInput {
  stageId: string;
  attempt: number;
  note?: string;
}
export type WorkItemControlAction = 'retry' | 'stop';
export class WorkItemControlError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export interface WorkItemControls {
  stageId: string;
  attempt: number;
  retry: boolean;
  stop: boolean;
  reason?: string;
}
export const isBlockedStage = (stage: StageTask) => stage.status === 'needs_attention' || stage.status === 'failed';
