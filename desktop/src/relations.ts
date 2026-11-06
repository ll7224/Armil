/**
 * 任务之间的关系（PC-03）：方向说明、状态的说法与新建表单的选项。
 * 「已送达」与「已采用」按核心记录分开说，不由界面推断。纯函数，不依赖界面，便于测试。
 */
import type { BoardItem, WorkItemRelation } from './types.js';

/** 从「正在查看的任务」看这条关系：它给别人资料、拿别人资料、等别人、被别人等 */
export function relationDirection(relation: WorkItemRelation, viewing: string, other: Pick<BoardItem, 'title' | 'projectId'> | undefined): string {
  const name = other ? `「${other.title}」（项目 ${other.projectId}）` : '另一个任务';
  const isSource = relation.sourceWorkItemId === viewing;
  if (relation.kind === 'depends_on') return isSource ? `${name}等这个任务完成` : `等${name}完成`;
  return isSource ? `把这个任务的结论交给${name}` : `从${name}拿资料`;
}

/** 另一端的任务 id */
export const otherEnd = (relation: WorkItemRelation, viewing: string) => (relation.sourceWorkItemId === viewing ? relation.targetWorkItemId : relation.sourceWorkItemId);

/**
 * 状态：与核心 work-item-relations.ts 的 relationState 说法一致。
 * @param source 来源任务的当前状态（看板里有时）
 */
export function relationLabel(relation: WorkItemRelation, source?: Pick<BoardItem, 'status' | 'stoppedAt'>): string {
  if (relation.status === 'awaiting_decision') return '等你批准';
  if (relation.status === 'rejected') return '已拒绝';
  if (relation.status === 'removed') return `已移除${relation.removedReason ? `：${relation.removedReason}` : ''}`;
  if (relation.kind === 'depends_on') {
    if (source?.status === 'completed') return '前置已完成';
    if (source?.stoppedAt) return '前置已停止，后置不会启动';
    if (source?.status === 'failed') return '前置已失败，后置不会启动';
    return '等待前置完成';
  }
  if (relation.adopted) return `已采用（第 ${relation.adopted.attempt} 次尝试）${relation.sourceChangedAt ? '；来源之后已更新' : ''}`;
  if (relation.delivered) return `已送达第 ${relation.delivered.attempt} 次尝试，尚未声明采用${relation.sourceChangedAt ? '；来源之后已更新' : ''}`;
  if (relation.pinned) return '结论已固定，等目标下一次尝试载入';
  if (source?.stoppedAt || source?.status === 'failed') return '来源任务没有完成，没有可送达的结论';
  return '等待来源任务完成';
}

/** 状态的色调：等你批准与来源已更新需要人看，已采用 / 前置已完成为好消息，失败传播为失败 */
export function relationTone(relation: WorkItemRelation, source?: Pick<BoardItem, 'status' | 'stoppedAt'>): 'attention' | 'success' | 'failure' | 'quiet' {
  if (relation.status === 'awaiting_decision' || (relation.status === 'active' && relation.sourceChangedAt)) return 'attention';
  if (relation.status === 'rejected' || relation.status === 'removed') return 'failure';
  if (relation.kind === 'depends_on' && (source?.stoppedAt || source?.status === 'failed')) return 'failure';
  if (relation.adopted || (relation.kind === 'depends_on' && source?.status === 'completed')) return 'success';
  return 'quiet';
}

/** 新建表单的四种安排：从正在查看的任务出发，决定谁是来源、谁是目标 */
export const RELATION_CHOICES = [
  { value: 'wait-for', label: '这个任务等它完成', kind: 'depends_on', viewingIs: 'target' },
  { value: 'take-from', label: '把它的结论交给这个任务', kind: 'context', viewingIs: 'target' },
  { value: 'blocks', label: '让它等这个任务完成', kind: 'depends_on', viewingIs: 'source' },
  { value: 'give-to', label: '把这个任务的结论交给它', kind: 'context', viewingIs: 'source' },
] as const;

/** 表单选择 → 核心请求的来源与目标 */
export function relationRequest(choice: string, viewing: string, other: string): { kind: WorkItemRelation['kind']; sourceWorkItemId: string; targetWorkItemId: string } | undefined {
  const picked = RELATION_CHOICES.find(item => item.value === choice);
  if (!picked || !other || other === viewing) return undefined;
  return picked.viewingIs === 'target'
    ? { kind: picked.kind, sourceWorkItemId: other, targetWorkItemId: viewing }
    : { kind: picked.kind, sourceWorkItemId: viewing, targetWorkItemId: other };
}

/** 可以选作另一端的任务：不是自己，没有被停止；按项目、标题排序 */
export function relationCandidates(items: BoardItem[], viewing: string): BoardItem[] {
  return items.filter(item => item.id !== viewing && !item.stoppedAt)
    .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.title.localeCompare(b.title));
}
