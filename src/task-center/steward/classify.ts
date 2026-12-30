import type { SessionCollaborationState } from '../delegation.js';
import type { LocalStageExecutor } from '../local-executor.js';
import type { StageTask, WorkItem } from '../store.js';
import type { StewardEntry } from './contract.js';

type Session = ReturnType<LocalStageExecutor['sessionSnapshotForRuntime']>;
type Kind = StewardEntry['kind'];
const blockReasons = {
  consecutive_failures: '子任务连续失败', stop_unconfirmed: '子任务停止未确认',
  limit_reached: '协作次数已用完', loop_detected: '协作循环已暂停', rate_limited: '子任务遇到限流',
};
const goalReasons = { blocked: '目标受阻', usageLimited: '用量已达上限', budgetLimited: '目标预算已用完' };
const order: Record<Kind, number> = {
  approval: 0, plan: 1, question: 2, blocked: 3, review: 4, unavailable: 5, running: 6, waiting: 7, elsewhere: 8,
};
export const needsDecision = (item: StewardEntry): boolean => order[item.kind] < order.review;
export const priority = (a: StewardEntry, b: StewardEntry): number => order[a.kind] - order[b.kind];

// 空行才分段。普通换行前可能还有指令，最多跳过开头残缺的一句。
function questionTail(text: string, budget: number): string {
  if (text.length <= budget) return text;
  let start = text.length - budget + 1; // 给省略号留一位
  const tail = text.slice(start);
  if (!/[。？！?!\n]/u.test(text[start - 1])) {
    const boundary = tail.match(/^[^？?：:\n]*\n[ \t]*\r?\n/u)
      ?? tail.match(/^[^。？?：:\n]*。(?!\s*(?:\n|$))/u);
    if (boundary) start += boundary[0].length;
  }
  if (/[\uDC00-\uDFFF]/u.test(text[start])) start++;
  return '…' + text.slice(start).trimStart();
}

function excerpt(kind: Kind, text: string): string {
  const limit = 600;
  if (text.length <= limit) return text;
  if (kind !== 'question') return text.slice(0, limit - 1) + '…';
  // 提问后附了大段说明时，另留一段提问原文。末尾的选择要求仍要保留；
  // URL 查询串的 ? 不能把真正的问题挤走。
  let end = 0;
  for (const mark of text.matchAll(/？|\?(?=\s|$)/gu)) end = mark.index + 1;
  if (!end || text.length - end < limit - 1) return questionTail(text, limit);
  const earlier = questionTail(text.slice(0, end), limit / 2);
  return earlier + '\n' + questionTail(text, limit - earlier.length - 1);
}

// Whitelist only the small user-visible projection. Never retain log steps, tool arguments or answers.
export function classifySession(item: WorkItem, stage: StageTask, project: string,
  session: Session | undefined, collab?: SessionCollaborationState, partial = false): StewardEntry[] {
  if (item.archivedAt || item.parentWorkItemId || stage.status === 'completed' || session?.state === 'accepted') return [];
  const entries = new Map<string, StewardEntry>();
  const questions = new Set<string>();
  const add = (kind: Kind, detail: string, ...identity: unknown[]) => {
    const key = JSON.stringify([item.id, stage.id, stage.attempts, kind, ...identity]);
    const text = detail.trim();
    if (kind === 'question') questions.add(text);
    entries.set(key, { key, kind, project, projectId: item.projectId, workItemId: item.id, title: item.title,
      stageId: stage.id, attempt: stage.attempts, detail: excerpt(kind, text) });
  };
  for (const a of session?.approvals ?? []) {
    if (a.status !== 'pending') continue;
    const question = a.questions?.map(q => q.question).join('；');
    add(question ? 'question' : 'approval', question || a.detail || a.tool, 'request', a.id);
  }
  const covered = new Set<string>();
  for (const a of collab?.pendingApprovals ?? []) {
    const question = a.questions?.map(q => q.question).join('；');
    const start = a.kind === 'write_delegation' || a.kind === 'delegation_start';
    const task = start ? collab?.delegations.find(d => d.id === a.delegationId)?.task : undefined;
    add(question || a.kind === 'question' ? 'question' : 'approval', a.title + '：' + (question || a.detail || a.tool),
      'child', a.delegationId, a.childStageId, a.childAttempt, a.approvalId, task?.revision, task?.runNo, task?.attemptNo);
    covered.add(a.delegationId);
  }
  const life = collab?.lifecycle;
  if (life?.phase === 'awaiting_plan_approval' && life.plan?.approvalStatus === 'pending_user') {
    add('plan', life.plan.goalSummary, life.chainId, life.plan.version);
  }
  if (collab?.blockedReason) {
    add('blocked', collab.blockedDetail || blockReasons[collab.blockedReason], 'chain', collab.activeChainId, collab.blockedReason);
    for (const id of collab.blockedDelegationIds ?? []) covered.add(id);
  }
  for (const d of collab?.delegations ?? []) {
    if (covered.has(d.id) || d.task?.waived || d.deliveredToParent || d.status === 'cancelled') continue;
    const reason = d.readonlyBreachFiles?.length ? '只读任务有文件改动'
      : d.task?.hold || (d.task?.owner === 'user' ? '等待你处理' : '');
    if (reason) add('blocked', d.title + '：' + reason, 'hold', d.id, d.task?.revision);
  }
  const goal = session?.goal;
  if (goal && (goal.status === 'blocked' || goal.status === 'usageLimited' || goal.status === 'budgetLimited')) {
    add('blocked', goal.statusDetail || goalReasons[goal.status], 'goal', goal.status, goal.updatedAt);
  }
  // 协作等待本身不是提问，但父会话明确留下的另一条原问题不能被子任务或方案吞掉。
  const last = session?.rounds.at(-1);
  if (session?.state === 'question' && last?.state === 'question' && last.conclusion?.trim()
      && !questions.has(last.conclusion.trim())) {
    add('question', last.conclusion, 'text', last.number);
  }
  if (!entries.size) {
    // 透明休眠、交给终端也会用 needs_attention；二者不代表用户需要排障。
    if (session?.state === 'elsewhere') {
      add('elsewhere', '已交给终端');
    } else if (stage.status === 'failed' || (stage.status === 'needs_attention' && !session?.hibernated)
      || stage.status === 'blocked' || session?.state === 'interrupted') {
      const reason = session?.hibernated ? last?.error?.summary : stage.attentionReason || stage.error || last?.error?.summary;
      add('blocked', reason || '会话已中断');
    }
  }
  if (partial || !session) add('unavailable', session ? '子会话未核对' : '暂时无法核对会话');
  if (!entries.size && session) {
    if (collab?.waitingForDelegations && !collab.autoResumePaused) {
      add('running', '协作中');
    } else if (session.state === 'question') {
      add('question', last?.conclusion || '等待你的回答', 'text', last?.number);
    } else if (session.state === 'review' || (life?.phase === 'delivered' && session.state === 'waiting')) {
      add('review', last?.conclusion || '已交卷，待核验', last?.number);
    } else if (session.state === 'running') {
      add('running', '进行中');
    } else {
      add('waiting', '等待继续');
    }
  }
  return [...entries.values()];
}
