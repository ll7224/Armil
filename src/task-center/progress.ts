/**
 * 任务进度的时间线（偃师大厅的进度图，设计见 docs/superpowers/specs/2026-11-12-lobby-design.md 第 4 节）。
 *
 * 从事件历史推出每个任务「什么时候停在哪个阶段、处于什么状态」：按时间重放工作项与阶段事件，
 * 每次重放后取当前位置（第一个未完成的阶段，任务完成后为 done），位置或状态一变就开始新的一段。
 * 同一事务里写的多条事件时刻相同，按时刻成组重放，不产生零长度的中间段。
 * 返工（CI / 测试失败退回研发）表现为位置回到更早的阶段，前一段标 returned 并写明原因。
 *
 * 事件受保留数限制会被清理：看不到创建事件时标 incomplete，起点之前的阶段按「已经完成」推断，
 * 只画看得到的部分；当前状态始终以数据库为准，最后一段与它对齐。
 */
import type { StageTask, TaskEvent, TaskStore, WorkItem } from './store.js';
import type { WorkItemRelation } from './work-item-relations.js';

/** 一段时间里的状态：排队、执行中、等人处理、失败、已完成 */
export type ProgressState = 'queued' | 'running' | 'waiting' | 'failed' | 'done';

export interface ProgressSegment {
  /** 核心的阶段标识；任务完成后为 done */
  stageKey: string;
  state: ProgressState;
  /** 这一段时该阶段的认领次数 */
  attempt: number;
  /** 执行中时的执行者 */
  agentId?: string;
  startedAt: string;
  /** 还在这一段时为 null */
  endedAt: string | null;
  /** 这一段之后退回了更早的阶段（返工）：原因 */
  returned?: string;
}

export interface ProgressItem {
  id: string;
  projectId: string;
  title: string;
  status: WorkItem['status'];
  stoppedAt?: string;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
  /** 较早的事件已清理，起点之前的时刻不完整 */
  incomplete: boolean;
  /** 当前等待或待人处理的原因 */
  reason?: string;
  segments: ProgressSegment[];
}

export interface ProgressSnapshot {
  /** 只含这个时刻之后有变化、或还没结束的任务 */
  since: string;
  /** 核心生成快照的时刻：最后一段画到这里 */
  now: string;
  items: ProgressItem[];
  /** 这些任务之间仍有效（含等批准）的关系：进度图上画成虚线 */
  relations: Array<Pick<WorkItemRelation, 'id' | 'kind' | 'sourceWorkItemId' | 'targetWorkItemId' | 'status'>>;
}

type StageView = Pick<StageTask, 'id' | 'seq' | 'stageKey' | 'status' | 'attempts' | 'agentId' | 'error' | 'attentionReason' | 'waitingReason'>;

/** 阶段状态 → 进度状态 */
function stateOf(stage: StageView): ProgressState {
  if (stage.status === 'claimed') return 'running';
  if (stage.status === 'needs_attention') return 'waiting';
  if (stage.status === 'failed') return 'failed';
  return 'queued';
}

/** 任务此刻的位置：完成为 done，否则第一个未完成的阶段 */
function position(status: WorkItem['status'], stages: Map<string, StageView>): { stage?: StageView; stageKey: string; state: ProgressState } {
  const ordered = [...stages.values()].sort((a, b) => a.seq - b.seq);
  if (status === 'completed') return { stageKey: 'done', state: 'done' };
  const stage = ordered.find(s => s.status !== 'completed') ?? ordered.at(-1);
  if (!stage) return { stageKey: 'classify', state: 'queued' };
  return { stage, stageKey: stage.stageKey, state: status === 'failed' ? 'failed' : stateOf(stage) };
}

/**
 * 一个任务的进度时间线。
 * @param workItem 当前的工作项（以它为准收尾）
 * @param stages 当前的阶段
 * @param events 这个任务的 work_item.created / work_item.updated / stage_task.updated 事件，按序号升序
 */
export function buildProgress(workItem: WorkItem, stages: StageTask[], events: TaskEvent[]): ProgressItem {
  const created = events.find(event => event.type === 'work_item.created');
  const incomplete = !created;
  const map = new Map<string, StageView>();
  let status: WorkItem['status'] = 'pending';
  if (created && created.type === 'work_item.created') {
    for (const stage of created.payload.stages) map.set(stage.id, stage);
    status = created.payload.workItem.status;
  } else {
    // 看不到创建事件：最早听到的阶段之前的都按已完成推断
    const heard = events.flatMap(event => event.type === 'stage_task.updated' ? [event.payload.stageTask.seq] : []);
    const first = heard.length ? Math.min(...heard) : Infinity;
    for (const stage of stages) map.set(stage.id, { ...stage, status: stage.seq < first ? 'completed' : 'blocked', attempts: 0 });
    status = events.length ? 'running' : workItem.status;
  }
  const segments: ProgressSegment[] = [];
  let lastSeq = -1;
  const settle = (at: string) => {
    const now = position(status, map);
    const open = segments.at(-1);
    const attempt = now.stage?.attempts ?? 0;
    if (open && open.endedAt === null && open.stageKey === now.stageKey && open.state === now.state && open.attempt === attempt) return;
    if (open && open.endedAt === null) {
      open.endedAt = at;
      if (now.stage && now.stage.seq < lastSeq) {
        // 退回更早的阶段：原因记在失败的那个阶段上
        const failed = [...map.values()].filter(s => s.seq >= lastSeq).find(s => s.error);
        open.returned = failed?.error ?? '退回重做';
      }
    }
    segments.push({
      stageKey: now.stageKey, state: now.state, attempt, startedAt: at, endedAt: now.state === 'done' ? at : null,
      ...(now.state === 'running' && now.stage?.agentId ? { agentId: now.stage.agentId } : {}),
    });
    lastSeq = now.stage?.seq ?? Infinity;
  };
  // 同一时刻（同一事务）的事件一起重放
  for (let i = 0; i < events.length;) {
    const at = events[i].createdAt;
    for (; i < events.length && events[i].createdAt === at; i++) {
      const event = events[i];
      if (event.type === 'work_item.updated') status = event.payload.workItem.status;
      else if (event.type === 'stage_task.updated') map.set(event.payload.stageTask.id, event.payload.stageTask);
    }
    settle(at);
  }
  // 与数据库的当前状态对齐：事件不全或没有事件时补上最后一段
  status = workItem.status;
  for (const stage of stages) map.set(stage.id, stage);
  const current = position(status, map);
  const tail = segments.at(-1);
  if (!tail || tail.stageKey !== current.stageKey || tail.state !== current.state) {
    settle(current.stage?.status === 'completed' || !current.stage ? workItem.updatedAt : laterOf(current.stage, workItem, tail));
  }
  // 零长度的中间段没有意义（完成标记除外）
  for (let i = segments.length - 2; i >= 0; i--) if (segments[i].state !== 'done' && segments[i].startedAt === segments[i].endedAt) segments.splice(i, 1);
  // 已结束的任务：最后一段在结束时刻收尾
  const last = segments.at(-1)!;
  if ((workItem.status === 'failed' || workItem.stoppedAt) && last.endedAt === null) last.endedAt = workItem.stoppedAt ?? workItem.updatedAt;
  const stage = current.stage;
  const reason = workItem.status === 'completed' ? undefined : stage?.attentionReason ?? stage?.waitingReason ?? (stage?.status === 'failed' ? stage.error : undefined);
  return {
    id: workItem.id, projectId: workItem.projectId, title: workItem.title, status: workItem.status,
    ...(workItem.stoppedAt ? { stoppedAt: workItem.stoppedAt } : {}), ...(workItem.archivedAt ? { archivedAt: workItem.archivedAt } : {}),
    createdAt: workItem.createdAt, updatedAt: workItem.updatedAt, incomplete, ...(reason ? { reason } : {}), segments,
  };
}

/** 补最后一段的起点：取阶段更新时间，但不早于上一段的起点 */
function laterOf(stage: StageView & { updatedAt?: string }, workItem: WorkItem, tail?: ProgressSegment): string {
  const at = (stage as StageTask).updatedAt ?? workItem.updatedAt;
  return tail && tail.startedAt > at ? tail.startedAt : at;
}

/**
 * 进度快照：未归档、且还没结束或 since 之后有变化的任务。
 * @param options.workItemId 只要某一个任务（SSE 增量时用，归档与否都返回，由桌面端决定是否显示）
 */
export function progressSnapshot(store: TaskStore, options: { since: string; projectIds: Set<string>; projectId?: string; workItemId?: string; now?: Date }): ProgressSnapshot {
  const ended = (item: WorkItem) => item.status === 'completed' || item.status === 'failed';
  const items = options.workItemId
    ? [store.getWorkItem(options.workItemId)].filter((item): item is WorkItem => Boolean(item))
    : store.listWorkItems(options.projectId).filter(item => !item.archivedAt && (!ended(item) || item.updatedAt >= options.since));
  const visible = items.filter(item => options.projectIds.has(item.projectId));
  const events = store.listProgressEvents(options.workItemId);
  const relations = options.workItemId
    ? store.listRelations(options.workItemId).filter(relation => relation.status === 'active' || relation.status === 'awaiting_decision')
    : store.listRelationsAmong(visible.map(item => item.id));
  return {
    since: options.since,
    now: (options.now ?? new Date()).toISOString(),
    items: visible.map(item => buildProgress(item, store.listStageTasks(item.id), events.get(item.id) ?? [])),
    relations: relations.map(({ id, kind, sourceWorkItemId, targetWorkItemId, status }) => ({ id, kind, sourceWorkItemId, targetWorkItemId, status })),
  };
}
