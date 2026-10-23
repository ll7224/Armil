/**
 * 桌面端用到的核心接口数据类型（与 src/task-center/api-contract.ts 中的定义对应，只保留界面需要的字段）。
 */

export type WorkItemStatus = 'pending' | 'running' | 'needs_attention' | 'completed' | 'failed';
export type StageStatus = 'blocked' | 'ready' | 'claimed' | 'needs_attention' | 'completed' | 'failed';

export interface StageTask {
  id: string;
  workItemId: string;
  seq: number;
  stageKey: string;
  capability: string;
  status: StageStatus;
  agentId?: string;
  attempts: number;
  result?: string;
  error?: string;
  attentionReason?: string;
  waitingReason?: string;
  updatedAt: string;
}

export interface WorkItem {
  id: string;
  projectId: string;
  template: string;
  title: string;
  goal: string;
  background?: string;
  status: WorkItemStatus;
  repairRounds?: number;
  pullRequest?: { number: number; url: string; headSha: string; mergedSha?: string; previewUrl?: string };
  createdAt: string;
  updatedAt: string;
}

export type BoardItem = WorkItem & { stages: StageTask[] };

export interface Snapshot {
  seq: number;
  workItems: BoardItem[];
}

/** SSE 推送的看板事件；越界请求与门禁审批事件看板暂不展示，但会推进序号 */
export type TaskEvent =
  | { seq: number; type: 'work_item.created'; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; type: 'work_item.updated'; payload: { workItem: WorkItem } }
  | { seq: number; type: 'stage_task.updated'; payload: { stageTask: StageTask } }
  | { seq: number; type: 'escalation.updated' | 'gate.updated'; payload: unknown };

export interface ProjectSummary {
  id: string;
  name: string;
}

export interface NewWorkItem {
  projectId: string;
  title: string;
  goal: string;
  background?: string;
  /** 不填则由分类 Agent 判断 */
  template?: 'development' | 'product-analysis' | 'standalone-test';
}
