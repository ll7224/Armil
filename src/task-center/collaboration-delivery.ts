import { handled, matchesLocks } from './collaboration-v3.js';
import { evaluateLifecycleDeliveryGap, type CollaborationLifecycleState } from './collaboration-v4.js';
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

/**
 * 回执覆盖规则（给主 Agent 的统一说法）。合并逻辑见 DelegationCoordinator.control 的 process 分支：
 * 只替换 evidence 逐字相同的旧条目，其余追加——措辞一变，旧的待处理条目就会一直卡住交付。
 */
export const RECEIPT_OVERWRITE_RULE = '回执按 evidence 原文逐条合并：要改写某条，evidence 必须与原记录逐字相同，否则会新增一条而旧条目仍保留。请对 unresolved 中每条照抄原 evidence 重写：采用须附 verification，不采用写明理由。';

/** 一条还没处理完、正卡住交付的发现。回执响应带原文 evidence，主 Agent 照抄才能覆盖这一条。 */
export interface UnresolvedFinding {
  delegationId: string;
  /** 所属协作任务标题，便于主 Agent 和界面直接说出「是哪一项」 */
  title: string;
  /** pending：仍待处理；adopted：已采用但没写验证结果 */
  decision: 'pending' | 'adopted';
  evidence: string;
  reason: string;
}

/**
 * 列出所有卡住交付的发现（已撤销的任务不算）。
 * 判定与 handled() 互补：待处理的，或已采用却没写验证结果的。
 */
export function unresolvedFindings(delegations: readonly DelegationRecord[]): UnresolvedFinding[] {
  return delegations.filter(d => d.task && !d.task.waived).flatMap(d => (d.task!.findings ?? [])
    .filter(f => f.decision === 'pending' || (f.decision === 'adopted' && !f.verification?.trim()))
    .map(f => ({ delegationId: d.id, title: d.title, decision: f.decision as UnresolvedFinding['decision'], evidence: f.evidence, reason: f.reason })));
}

/** 交付检查结果：gap 为缺口说明；缺口来自发现时，delegationIds 指出是哪几个任务。 */
export interface DeliveryAssessment {
  gap?: string;
  delegationIds?: string[];
}

/** 纯投影用于批量侧栏和会话流；正式验收必须传入重新采集的版本，取不到时不可回退。 */
export function assessDelivery(p: SessionCollaborationPolicy, chain: DelegationChainState | undefined,
  delegations: DelegationRecord[], snapshot?: { tree?: string; lifecycle?: CollaborationLifecycleState }): DeliveryAssessment {
  if (p.version !== 3) return {};
  const active = delegations.filter(d => d.task && !d.task.waived);
  if (active.some(d => d.task!.owner === 'user' || d.task!.hold || d.task!.stopping)) return { gap: '有协作任务等待你处理' };
  if (active.some(d => isActiveDelegationStatus(d.status) || (!d.deliveredToParent && d.status !== 'cancelled'))) return { gap: '协作结果尚未送达' };
  // 待处理优先于「缺验证」；两类都要指出具体任务，否则用户只能看到「已完成」的卡片而找不到缺口。
  const unresolved = unresolvedFindings(active);
  const pending = unresolved.filter(f => f.decision === 'pending');
  if (pending.length) return { gap: '还有待处理的发现', delegationIds: [...new Set(pending.map(f => f.delegationId))] };
  if (unresolved.length) return { gap: '已采用的发现尚缺验证依据', delegationIds: [...new Set(unresolved.map(f => f.delegationId))] };
  if (active.some(d => ['manual', 'user'].includes(d.task!.origin) && d.status !== 'completed')) return { gap: '用户要求的协作尚未完成' };
  const records = delegations.filter(d => d.task && d.chainId === chain?.chainId);
  if (chain && pendingUserRequest(chain, records)) return { gap: '点名的协作尚未完成' };
  const { count, reviewers } = reviewRequirement(p, chain);
  const tree = snapshot && 'tree' in snapshot ? snapshot.tree : records.filter(d => d.afterTree).at(-1)?.afterTree ?? chain?.directive?.reviewedTree;
  const engines = new Set<string>();
  for (let i = 0; i < count; i++) {
    const slot = reviewers?.[i];
    // 撤销只免除本链本槽位，不产生通过记录，也不替代另一个引擎的验证。
    if (slot && records.some(d => d.task?.waived && d.task.slot === i && d.task.reviewKey === reviewSlotKey(slot))) continue;
    const proof = records.find(d => slot && !engines.has(d.targetEngine) && reviewEvidence(d, slot, tree));
    if (!proof) return { gap: `缺少当前版本的独立复核 ${i + 1}/${count} · ${slot?.agentId ?? '请先指定复核对象'}（需回传并处理发现）` };
    engines.add(proof.targetEngine);
  }
  const lifecycleGap = evaluateLifecycleDeliveryGap(p, snapshot?.lifecycle);
  if (lifecycleGap) return { gap: lifecycleGap };
  return {};
}

/** 只要缺口说明的场合（验收 409、整链还原）沿用这个入口，判定与 assessDelivery 完全一致。 */
export function evaluateDelivery(p: SessionCollaborationPolicy, chain: DelegationChainState | undefined,
  delegations: DelegationRecord[], snapshot?: { tree?: string; lifecycle?: CollaborationLifecycleState }): string | undefined {
  return assessDelivery(p, chain, delegations, snapshot).gap;
}
