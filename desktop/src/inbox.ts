/**
 * 待我决定 (Inbox)
 *
 * 把待处理事项分组，决定「待我决定」视图的顺序：门禁审批 → 改变方案 → 关系安排 → 越界请求 → 待澄清 → 执行受阻 → 影子模式 → 建议区。
 * 「执行受阻」是转为待人处理、却没有对应门禁 / 越界请求 / 澄清的任务，例如上游 429、阶段失败后待人查看；
 * 不单独列出它们，这些任务就会从收件箱里漏掉。纯函数，不依赖界面，便于测试。
 */
import type { Board } from './board.js';
import type { Decision } from './decisions.js';
import type { BoardItem } from './types.js';

export type InboxGroupKey = 'gate' | 'instruction' | 'relation' | 'escalation' | 'clarification' | 'blocked' | 'intake' | 'candidate';

/** 收件箱的一条：要么是一项决定，要么是一个受阻的任务 */
export type InboxEntry = { kind: 'decision'; decision: Decision } | { kind: 'blocked'; item: BoardItem; reason: string };

export interface InboxGroup {
  key: InboxGroupKey;
  title: string;
  entries: InboxEntry[];
}

export const INBOX_GROUPS: Array<{ key: InboxGroupKey; title: string }> = [
  { key: 'gate', title: '门禁审批' },
  { key: 'instruction', title: '改变方案' },
  { key: 'relation', title: '关系安排' },
  { key: 'escalation', title: '越界请求' },
  { key: 'clarification', title: '待澄清' },
  { key: 'blocked', title: '执行受阻' },
  { key: 'intake', title: '影子模式' },
  { key: 'candidate', title: '建议区' },
];

/** 与工作项绑定的决定才有 workItemId */
export function decisionWorkItem(decision: Decision): string | undefined {
  return 'workItemId' in decision ? decision.workItemId : undefined;
}

/**
 * 按组整理；空组不返回。
 * @param projectId 只看某个项目时传入
 */
export function buildInbox(decisions: Decision[], board: Board, projectId?: string): InboxGroup[] {
  const projectOf = (decision: Decision) => ('projectId' in decision ? decision.projectId : board.items.get(decisionWorkItem(decision) ?? '')?.projectId);
  const visible = decisions.filter(decision => !projectId || projectOf(decision) === projectId);
  const covered = new Set(visible.map(decisionWorkItem).filter(Boolean));
  const blocked: InboxEntry[] = [...board.items.values()]
    .filter(item => item.status === 'needs_attention' && !covered.has(item.id) && (!projectId || item.projectId === projectId))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .map(item => {
      const stage = item.stages.find(s => s.status === 'needs_attention' || s.status === 'failed');
      return { kind: 'blocked' as const, item, reason: stage?.attentionReason ?? stage?.error ?? '等待处理' };
    });
  const byKey = new Map<InboxGroupKey, InboxEntry[]>(INBOX_GROUPS.map(group => [group.key, []]));
  for (const decision of visible) byKey.get(decision.kind)!.push({ kind: 'decision', decision });
  byKey.get('blocked')!.push(...blocked);
  return INBOX_GROUPS.map(group => ({ ...group, entries: byKey.get(group.key)! })).filter(group => group.entries.length > 0);
}

/** 需要我决定的件数（建议区与影子模式不算紧急，不计入角标） */
export function urgentCount(groups: InboxGroup[]): number {
  return groups.filter(group => group.key !== 'candidate' && group.key !== 'intake').reduce((sum, group) => sum + group.entries.length, 0);
}
