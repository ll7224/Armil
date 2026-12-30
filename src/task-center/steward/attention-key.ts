/**
 * ST-11 纯函数共享模块（零 Node 依赖，核心与桌面端共同导入）：
 * 统一管家动态、桌面系统通知（desktop/src/notifications.ts）与移动端推送中继（push-relay.ts）的
 * 对象键（dedupKey）、紧急度分级（urgent_once / silent_badge）与多待办优先级排序。
 */

export type AttentionChannel = 'steward' | 'desktop_native' | 'push_relay';
export type AttentionUrgency = 'urgent_once' | 'silent_badge';

export type UnifiedAttentionKind =
  | 'approval'
  | 'question'
  | 'review'
  | 'waiting'
  | 'interrupted'
  | 'goal_attention'
  | 'goal_complete'
  | 'goal_long_run'
  | 'delegation_approval'
  | 'delegation_attention'
  | 'delegation_long_run';

export interface AttentionPendingApprovalLike {
  id: string;
  tool: string;
  detail?: string;
  status?: string;
  questions?: ReadonlyArray<{ id?: string; question?: string }>;
}

export interface AttentionPendingChildApprovalLike {
  delegationId: string;
  approvalId: string;
  kind?: 'approval' | 'question' | 'delegation_start' | string;
  targetAgentId?: string;
  title: string;
  tool?: string;
  detail?: string;
  questions?: ReadonlyArray<{ id?: string; question?: string }>;
}

export interface AttentionDelegationLike {
  id: string;
  title: string;
  status: string;
  continuedFromRun: number;
  finishedAt?: string;
  updatedAt?: string;
  startedAt?: string;
  createdAt?: string;
  deliveredToParent?: boolean;
  readonlyBreachFiles?: readonly string[];
}

/** 统一判定子任务待办是否为普通提问（与优先级和紧急度共用唯一判定，杜绝分歧） */
export function isChildApprovalQuestion(item: Pick<AttentionPendingChildApprovalLike, 'kind' | 'questions'>): boolean {
  return item.kind === 'question' || Boolean(item.questions && item.questions.length > 0);
}

/** 与桌面端保持逐字一致的 FNV-1a 结论摘要指纹 */
export function attentionConclusionFingerprint(text?: string): string {
  const normalized = text?.trim() ?? '';
  if (!normalized) return '';
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `:c${normalized.length}-${(hash >>> 0).toString(36)}`;
}

export function approvalDedupKey(workItemId: string, attempt: number, approvalId: string): string {
  return `${workItemId}:${attempt}:approval:${approvalId}`;
}

export function delegationApprovalDedupKey(workItemId: string, delegationId: string, approvalId: string): string {
  return `${workItemId}:delegation:${delegationId}:approval:${approvalId}`;
}

export function planApprovalDedupKey(workItemId: string, chainId: string, planVersion: number): string {
  return `${workItemId}:plan:${chainId}:v${planVersion}`;
}

export function delegationHoldDedupKey(workItemId: string, delegationId: string, revision: number): string {
  return `${workItemId}:delegation:${delegationId}:hold:${revision}`;
}

export function readonlyBreachDedupKey(
  workItemId: string,
  delegationId: string,
  continuedFromRun: number,
  finishedAt?: string,
): string {
  return `${workItemId}:delegation:${delegationId}:readonly_breach:${continuedFromRun}:${finishedAt ?? ''}`;
}

export function delegationBlockedDedupKey(
  workItemId: string,
  activeChainId: string | undefined,
  blockedReason: string,
  activeChainUsed: number,
  targetDelegationId?: string,
): string {
  return `${workItemId}:delegation:${activeChainId ?? 'chain'}:${blockedReason}:${activeChainUsed}:${targetDelegationId ?? ''}`;
}

export function delegationLongRunDedupKey(workItemId: string, delegationId: string, remindedAt: string): string {
  return `${workItemId}:delegation:${delegationId}:long_run:${remindedAt}`;
}

export function questionDedupKey(workItemId: string, attempt: number, questionIdOrRound: string | number): string {
  const suffix = typeof questionIdOrRound === 'number' ? `r${questionIdOrRound}` : questionIdOrRound;
  return `${workItemId}:${attempt}:question:${suffix}`;
}

export function goalAttentionDedupKey(workItemId: string, attempt: number, status: string, updatedAt: string): string {
  return `${workItemId}:${attempt}:goal:${status}:${updatedAt}`;
}

export function goalCompleteDedupKey(workItemId: string, attempt: number, startedAt: string, updatedAt: string): string {
  return `${workItemId}:${attempt}:goal:complete:${startedAt}:${updatedAt}`;
}

export function goalLongRunDedupKey(workItemId: string, attempt: number, remindedAt: string): string {
  return `${workItemId}:${attempt}:goal:long_run:${remindedAt}`;
}

export function sessionStateDedupKey(
  workItemId: string,
  attempt: number,
  roundNumber: number | undefined,
  kind: 'question' | 'review' | 'waiting' | 'interrupted',
  conclusion?: string,
): string {
  return `${workItemId}:${attempt}:${roundNumber ?? 0}${attentionConclusionFingerprint(conclusion)}:${kind}`;
}

function delegationActivityTime(d: AttentionDelegationLike): string {
  return d.finishedAt ?? d.updatedAt ?? d.startedAt ?? d.createdAt ?? '';
}

function compareDelegationLatest(a: AttentionDelegationLike, b: AttentionDelegationLike): number {
  const ta = delegationActivityTime(a);
  const tb = delegationActivityTime(b);
  if (ta !== tb) return tb.localeCompare(ta);
  return b.id.localeCompare(a.id);
}

/** 跨核心与桌面统一挑选最近活跃的只读越界子任务，保证两端 readonly_breach 键严格一致 */
export function pickTopReadonlyBreach<T extends AttentionDelegationLike>(delegations: readonly T[] | undefined): T | undefined {
  if (!delegations?.length) return undefined;
  return [...delegations]
    .filter(d => d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0 && !d.deliveredToParent)
    .sort(compareDelegationLatest)[0];
}

/** 跨核心与桌面统一挑选协作阻断对应的目标子任务，保证两端 delegation_blocked 键严格一致 */
export function pickTopBlockedDelegation<T extends AttentionDelegationLike>(
  delegations: readonly T[] | undefined,
  blockedReason: string,
): T | undefined {
  if (!delegations?.length) return undefined;
  const preferredStatus = blockedReason === 'stop_unconfirmed'
    ? 'stop_unconfirmed'
    : blockedReason === 'rate_limited'
      ? 'rate_limited'
      : blockedReason === 'consecutive_failures'
        ? 'failed'
        : undefined;
  return [...delegations]
    .filter(d => preferredStatus ? d.status === preferredStatus : (d.status === 'rate_limited' || d.status === 'failed'))
    .sort(compareDelegationLatest)[0]
    ?? [...delegations]
      .filter(d => d.status === 'rate_limited' || d.status === 'failed')
      .sort(compareDelegationLatest)[0];
}

/**
 * 选出优先级最高的待处理子任务请求：
 * 工具权限审批 / 委派启动确认永远高于普通子任务提问，杜绝列表首位提问遮蔽后续紧急审批（B2）。
 */
export function pickHighestPriorityChildApproval<T extends AttentionPendingChildApprovalLike>(
  pendingApprovals: readonly T[] | undefined,
): T | undefined {
  if (!pendingApprovals?.length) return undefined;
  const rank = (item: T): number => {
    if (isChildApprovalQuestion(item)) return 2;
    if (item.kind === 'delegation_start') return 1;
    return 0;
  };
  let best = pendingApprovals[0]!;
  let bestRank = rank(best);
  for (let i = 1; i < pendingApprovals.length; i += 1) {
    const cur = pendingApprovals[i]!;
    const r = rank(cur);
    if (r < bestRank) {
      best = cur;
      bestRank = r;
    }
  }
  return best;
}

/**
 * 统一紧急度分类：
 * - `urgent_once`：原生工具审批、子任务非提问审批/启动确认、方案审批、只读越界、协作阻断、会话中断、目标受阻；
 * - `silent_badge`：普通提问、子任务提问、协作挂起确认、待验收、等待继续、目标完成与长跑提示。
 */
export function classifyAttentionUrgency(
  kind: UnifiedAttentionKind,
  opts?: { childApprovalKind?: string; childApprovalHasQuestions?: boolean; isReadonlyBreach?: boolean; isDelegationBlocked?: boolean; isPlanApproval?: boolean },
): AttentionUrgency {
  if (kind === 'approval' || kind === 'interrupted' || kind === 'goal_attention') return 'urgent_once';
  if (kind === 'delegation_approval') {
    if (opts?.isPlanApproval) return 'urgent_once';
    return (opts?.childApprovalKind === 'question' || opts?.childApprovalHasQuestions) ? 'silent_badge' : 'urgent_once';
  }
  if (kind === 'delegation_attention') {
    return (opts?.isReadonlyBreach || opts?.isDelegationBlocked) ? 'urgent_once' : 'silent_badge';
  }
  return 'silent_badge';
}
