import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirmRoute, type CollaborationTask } from './collaboration-v3.js';
import type { CollaborationLifecycleState } from './collaboration-v4.js';
import type { DelegationMode, DelegationRecord, SessionCollaborationPolicy } from './delegation.js';
import type { UnifiedCockpitPermissionMode } from './permission.js';
import { WorkItemControlError } from './stage-control.js';

/** 宿主分配的验证命名空间。首派、复检、接力和重启按同一委派 ID 取得，不从工具参数认领目录。 */
export function delegationVerificationDir(id: string): string | undefined {
  return /^d_[\w-]{1,80}$/.test(id) ? join(tmpdir(), 'armil-verify-' + id) : undefined;
}

export interface DelegationStart {
  mode: DelegationMode;
  permission: UnifiedCockpitPermissionMode;
  chainId: string;
  task?: CollaborationTask;
  previous?: DelegationRecord;
  subtaskId?: string;
  files?: string[];
  /** 旧版由人手动发起的操作本身即为确认。 */
  manual?: boolean;
  explicit?: boolean;
}

/** 只从当前链已批方案取得授权。复检和接力沿用原绑定，不能借同名子任务跨链、跨版本或换范围。 */
function approvedWritePlan(start: DelegationStart, lifecycle?: CollaborationLifecycleState): CollaborationTask['writePlan'] {
  const plan = lifecycle?.plan;
  if (!plan || !lifecycle || lifecycle.phase !== 'execute' || lifecycle.chainId !== start.chainId
    || (plan.approvalStatus !== 'approved_by_user' && plan.approvalStatus !== 'auto_approved')) return;
  const binding = start.previous && writePlanOf(start.previous);
  if (start.previous && (!binding || binding.chainId !== lifecycle.chainId || binding.version !== plan.version
    || (start.subtaskId && start.subtaskId !== binding.subtaskId))) return;
  const task = plan.subtasks.find(s => s.id === (binding?.subtaskId ?? start.subtaskId));
  if (!task || task.status === 'done' || task.status === 'blocked') return;
  const files = start.files?.length ? start.files : start.previous?.focusFiles;
  const scope = task.files?.length ? task.files : start.previous?.focusFiles ?? files;
  if (scope?.length && (scope.some(f => /^(?:[A-Za-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(f))
    || files?.some(file => !scope.includes(file)))) return;
  return { chainId: lifecycle.chainId, version: plan.version, subtaskId: task.id };
}

export function writePlanOf(d: DelegationRecord): CollaborationTask['writePlan'] {
  return (d.task ?? d.legacyStart)?.writePlan;
}

/** 启动确认、免确认开关和方案范围是相互独立的约束。 */
export function validWritePlan(d: DelegationRecord, p: SessionCollaborationPolicy, lifecycle?: CollaborationLifecycleState): boolean {
  return p.lifecycleMode === 'full_cycle' && !!approvedWritePlan({
    mode: d.mode, permission: d.effectivePermissionMode, chainId: d.chainId, previous: d,
  }, lifecycle);
}

export function canInheritPendingStart(d: DelegationRecord, p: SessionCollaborationPolicy, lifecycle?: CollaborationLifecycleState): boolean {
  if (d.mode !== 'write' || d.status !== 'waiting_approval' || d.startApprovalStatus !== 'pending'
    || d.effectivePermissionMode !== 'bypassPermissions' || !p.enabled) return false;
  const t = d.task;
  if (!(t ?? d.legacyStart)?.waitingForWritePermission) return false;
  if (t ? t.owner !== 'agent' || t.hold || t.waived || t.stopping || t.stopped
    || t.policyRevision !== p.revision || confirmRoute(p, t.route) : p.version === 3) return false;
  return p.lifecycleMode === 'full_cycle' || writePlanOf(d)
    ? !!p.allowPlanWriteDelegation && validWritePlan(d, p, lifecycle) : true;
}

/** 版本、绑定或声明的文件集不同时，即使文案和树相同也不是同一份工作。 */
export function sameWriteScope(d: DelegationRecord, subtaskId: string | undefined, files: string[] | undefined,
  policy: SessionCollaborationPolicy, lifecycle?: CollaborationLifecycleState): boolean {
  const binding = writePlanOf(d);
  if (policy.lifecycleMode === 'full_cycle' || binding) {
    if (!binding || binding.subtaskId !== subtaskId || !validWritePlan(d, policy, lifecycle)) return false;
  }
  const previous = new Set(d.focusFiles);
  const current = new Set(files);
  return previous.size === current.size && [...current].every(file => previous.has(file));
}

/** 在同一个入库事务中判定首派、补派、复检和换线。 */
export function decideDelegationStart(
  start: DelegationStart, policy: SessionCollaborationPolicy, lifecycle?: CollaborationLifecycleState,
): { pending: boolean } & NonNullable<DelegationRecord['legacyStart']> {
  const { task, previous, permission } = start;
  const explicit = Boolean(start.explicit || task?.hold
    || (previous?.startApprovalStatus === 'pending' && !(previous.task ?? previous.legacyStart)?.waitingForWritePermission));
  if (start.mode !== 'write') return { pending: explicit };
  const fullCycle = policy.lifecycleMode === 'full_cycle';
  if (fullCycle && lifecycle?.phase === 'awaiting_plan_approval') {
    throw new WorkItemControlError(409, 'PLAN_NOT_APPROVED:当前执行方案正在等待用户审批，批准前禁止发起可写委派');
  }
  const binding = fullCycle ? approvedWritePlan(start, lifecycle) : undefined;
  const exempt = !!binding && !!policy.allowPlanWriteDelegation;
  // 已批方案首派沿用原有免确认约定。全量只消除普通写确认，不扩大方案、用户接管或显式预确认的授权。
  const full = permission === 'bypassPermissions';
  const needsWrite = fullCycle ? !exempt || (!!previous && !full) : !full && !start.manual;
  return {
    pending: explicit || needsWrite || task?.owner === 'user',
    writePlan: binding,
    waitingForWritePermission: (needsWrite && (!fullCycle || exempt) && !explicit && task?.owner !== 'user') || undefined,
  };
}
