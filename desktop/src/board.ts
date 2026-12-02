/**
 * 看板状态 (Board)
 *
 * 规则与核心一致：先拿快照（含序号 seq），再按序号顺序应用 SSE 事件；
 * 事件里带的是变更后的完整实体，直接覆盖即可；阶段事件按「有则更新、无则插入」处理（分类后会追加阶段）。
 * 这里只有纯函数，不依赖界面，便于测试。
 */
import type { BoardItem, Snapshot, StageTask, TaskEvent } from './types.js';

export interface Board {
  /** 已应用到的最新事件序号；订阅 SSE 时作为 Last-Event-ID */
  seq: number;
  /** 工作项 id → 工作项（含阶段，按 seq 排序） */
  items: Map<string, BoardItem>;
}

export function emptyBoard(): Board {
  return { seq: 0, items: new Map() };
}

/** 用快照整体替换看板（首次连接、断线后缺口过大时） */
export function fromSnapshot(snapshot: Snapshot): Board {
  return {
    seq: snapshot.seq,
    items: new Map(snapshot.workItems.map(item => [item.id, { ...item, stages: sortStages(item.stages) }])),
  };
}

function sortStages(stages: StageTask[]): StageTask[] {
  return [...stages].sort((a, b) => a.seq - b.seq);
}

/**
 * 应用一条事件，返回新看板（不修改原看板）。
 * 序号不大于当前序号的事件视为重复，直接忽略——重连补发时可能收到已处理过的事件。
 */
export function applyEvent(board: Board, event: TaskEvent): Board {
  if (event.seq <= board.seq) return board;
  const items = new Map(board.items);
  switch (event.type) {
    case 'work_item.created':
      items.set(event.payload.workItem.id, { ...event.payload.workItem, stages: sortStages(event.payload.stages) });
      break;
    case 'work_item.updated': {
      const existing = items.get(event.payload.workItem.id);
      items.set(event.payload.workItem.id, { ...event.payload.workItem, stages: existing?.stages ?? [] });
      break;
    }
    case 'work_item.deleted':
      items.delete(event.payload.workItemId);
      break;
    case 'stage_task.updated': {
      const stage = event.payload.stageTask;
      const item = items.get(stage.workItemId);
      if (item) items.set(item.id, { ...item, stages: sortStages([...item.stages.filter(s => s.id !== stage.id), stage]) });
      break;
    }
    case 'cockpit.projects.updated':
    case 'cockpit.engines.updated':
    case 'cockpit.accounts.updated':
      // 项目/引擎/账号列表由驾驶舱通过 /api/v1/cockpit 刷新；推进 board.seq 即可触发 LiveBoard.onBoard 自动刷新
      break;
    default:
      break;
  }
  return { seq: event.seq, items };
}

/** 看板卡片：界面直接渲染的字段 */
export interface BoardCard {
  id: string;
  projectId: string;
  title: string;
  status: BoardItem['status'];
  /** 当前所处阶段（第一个未完成的阶段；全部完成时为最后一个阶段） */
  stage?: string;
  /** 负责的 Agent（当前阶段最近一次执行者） */
  owner?: string;
  /** 阻塞原因：待人处理、等待 Agent、失败原因 */
  blocker?: string;
  /** 下一步：给人看的一句话 */
  next: string;
  updatedAt: string;
  prUrl?: string;
  /** 来源 Issue 的地址 */
  sourceUrl?: string;
  /** 开工后来源 Issue 有变化 */
  sourceUpdated: boolean;
}

/** 阶段标识的中文名 */
export const STAGE_LABELS: Record<string, string> = {
  classify: '分类', product: '产品拆解', develop: '研发', deliver: '交付', ci: 'CI 核对',
  test: '测试', report: '报告', merge: '合并门禁', release: '发布门禁',
};

/** 把工作项转成卡片 */
export function toCard(item: BoardItem): BoardCard {
  const current = item.stages.find(stage => stage.status !== 'completed') ?? item.stages.at(-1);
  const label = current ? STAGE_LABELS[current.stageKey] ?? current.stageKey : undefined;
  const blocker = current?.attentionReason ?? (current?.status === 'failed' ? current.error : undefined) ?? current?.waitingReason;
  return {
    id: item.id,
    projectId: item.projectId,
    title: item.title,
    status: item.status,
    stage: label,
    owner: current?.agentId,
    blocker,
    next: nextStep(item, current, label),
    updatedAt: item.updatedAt,
    prUrl: item.pullRequest?.url,
    sourceUrl: item.source?.url,
    sourceUpdated: Boolean(item.sourceUpdatedAt),
  };
}

function nextStep(item: BoardItem, current: StageTask | undefined, label: string | undefined): string {
  if (item.status === 'completed') return '已完成';
  if (item.status === 'failed') return '已失败，需要人工查看原因';
  if (!current) return '等待生成阶段';
  // 运行中纠正（PC-02）：暂停期间不会开始新尝试，详情里有每条要求的进展
  if (item.pausedByInstruction) return '暂停中：正在应用追加的要求';
  if (current.status === 'needs_attention') {
    if (current.attentionReason?.startsWith('待澄清')) return '需要你回答澄清问题';
    if (current.attentionReason?.startsWith('待方案审核')) return '需要你审核方案';
    return `需要你决定：${label}`;
  }
  if (current.status === 'claimed') return `${label}进行中`;
  if (current.status === 'ready') return current.waitingReason ? `${label}等待中` : `等待开始${label}`;
  return `等待${label}`;
}

/** 看板列：按状态分组，组内按最近更新时间倒序 */
export const COLUMNS: Array<{ status: BoardItem['status']; title: string }> = [
  { status: 'needs_attention', title: '需要我决定' },
  { status: 'pending', title: '待开始' },
  { status: 'running', title: '进行中' },
  { status: 'completed', title: '已完成' },
  { status: 'failed', title: '已失败' },
];

export function groupCards(board: Board, projectId?: string): Map<BoardItem['status'], BoardCard[]> {
  const groups = new Map(COLUMNS.map(column => [column.status, [] as BoardCard[]]));
  for (const item of board.items.values()) {
    if (projectId && item.projectId !== projectId) continue;
    groups.get(item.status)?.push(toCard(item));
  }
  for (const cards of groups.values()) cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return groups;
}
