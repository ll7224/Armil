import { handled, matchesLocks } from './collaboration-v3.js';
import { isActiveDelegationStatus, type CollaborationReviewerSpec, type DelegationChainState, type DelegationRecord, type SessionCollaborationPolicy } from './delegation.js';

/** 一个槽位只认同一份输入、同一待交付版本且已处理过的独立验证。 */
export function reviewEvidence(d: DelegationRecord, slot: CollaborationReviewerSpec, tree?: string): boolean {
  const t = d.task;
  if (!t || t.waived || t.intent !== '验证' || t.hold || t.owner !== 'agent' || !handled(t)) return false;
  if (d.mode !== 'readonly' || d.status !== 'completed' || !d.deliveredToParent || !d.conclusion?.trim() || !d.execution) return false;
  if (d.readonlyVerification !== 'clean' || !tree || d.beforeTree !== tree || d.afterTree !== tree) return false;
  if (slot.focus && !t.expected.includes(slot.focus)) return false;
  const verifiedEffort = d.execution.reportedEffort
    ?? (d.targetEngine !== 'codex' ? d.execution.requestedEffort : undefined);
  if (slot.model && d.execution.reportedModel !== slot.model || slot.effort && verifiedEffort !== slot.effort) return false;
  return t.reviewKey === reviewSlotKey(slot)
    && matchesLocks(t.route, { agentId: slot.agentId, accountId: slot.accountId, routeLabel: slot.routeLabel });
}

export function reviewSlotKey(slot: CollaborationReviewerSpec): string {
  return JSON.stringify([slot.agentId, slot.model ?? '', slot.effort ?? '', slot.focus ?? '', slot.accountId ?? '', slot.routeLabel ?? '']);
}

export function reviewRequirement(p: SessionCollaborationPolicy, chain?: DelegationChainState) {
  const dir = chain?.directive;
  const bound = p.strategyScope === 'session' ? dir?.substantive !== false || dir.requested : !!p.turnBinding;
  if (bound && p.strategy !== 'auto') return { count: p.strategy === 'dual_review' ? 2 : 1, reviewers: p.reviewers };
  return { count: dir?.reviewCount ?? 0, reviewers: dir?.reviewers };
}

/** 只有点名所对应的任务才可履约。手动改派仍沿用原任务，独立补派则必须匹配点名约束。 */
export function pendingUserRequest(chain: DelegationChainState, delegations: DelegationRecord[]): boolean {
  const directive = chain.directive;
  if (!directive?.requested) return false;
  return !delegations.some(d => {
    const t = d.task;
    if (d.chainId !== chain.chainId || !t || !(t.waived || d.status === 'completed')) return false;
    return t.origin === 'user' || (t.origin !== 'auto' && matchesLocks(t.route, directive.locks ?? {}));
  });
}

/** 纯投影用于批量侧栏和会话流；正式验收必须传入重新采集的版本，取不到时不可回退。 */
export function evaluateDelivery(p: SessionCollaborationPolicy, chain: DelegationChainState | undefined,
  delegations: DelegationRecord[], snapshot?: { tree?: string }): string | undefined {
  if (p.version !== 3) return;
  const active = delegations.filter(d => d.task && !d.task.waived);
  if (active.some(d => d.task!.owner === 'user' || d.task!.hold || d.task!.stopping)) return '有协作任务等待你处理';
  if (active.some(d => isActiveDelegationStatus(d.status) || (!d.deliveredToParent && d.status !== 'cancelled'))) return '协作结果尚未送达';
  if (active.some(d => d.task!.findings?.some(f => f.decision === 'pending'))) return '还有待处理的发现';
  if (active.some(d => d.task!.findings?.length && !handled(d.task!))) return '已采用的发现尚缺验证依据';
  if (active.some(d => ['manual', 'user'].includes(d.task!.origin) && d.status !== 'completed')) return '用户要求的协作尚未完成';
  const records = delegations.filter(d => d.task && d.chainId === chain?.chainId);
  if (chain && pendingUserRequest(chain, records)) return '点名的协作尚未完成';
  const { count, reviewers } = reviewRequirement(p, chain);
  const tree = snapshot ? snapshot.tree : records.filter(d => d.afterTree).at(-1)?.afterTree ?? chain?.directive?.reviewedTree;
  const engines = new Set<string>();
  for (let i = 0; i < count; i++) {
    const slot = reviewers?.[i];
    // 撤销只免除本链本槽位，不产生通过记录，也不替代另一个引擎的验证。
    if (slot && records.some(d => d.task?.waived && d.task.slot === i && d.task.reviewKey === reviewSlotKey(slot))) continue;
    const proof = records.find(d => slot && !engines.has(d.targetEngine) && reviewEvidence(d, slot, tree));
    if (!proof) return `缺少当前版本的独立复核 ${i + 1}/${count} · ${slot?.agentId ?? '请先指定复核对象'}（需回传并处理发现）`;
    engines.add(proof.targetEngine);
  }
}
