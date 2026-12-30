/**
 * 共享驾驶舱会话验收领域服务（ST-08）：
 * 由原 HTTP `POST /api/v1/stages/:id/accept` 与管家自主验收共用，保证：
 * 1. 普通人类路由的 `attempt` 校验、错误码（含 `ACTIVE_DELEGATIONS` / `STOP_UNCONFIRMED`）、`202 { accepted: true }` 与人工介入记录语义零漂移；
 * 2. 固定锁序 `withStageInputLock(stage.id)`（外层）→ `runExclusiveSessionAction(workItemId)`（休眠内层），锁内重查 `isParked` 杜绝并发撕裂与死锁；
 * 3. 管家路径硬禁 `allowStopActiveDelegations`、不调 `userFirst`、不伪造 `interventions`，并在落盘前执行 `beforeCommit` 同步终检。
 */
import type { ProjectConfig } from './config.js';
import type { DelegationCoordinator } from './delegation-coordinator.js';
import type { LocalCockpitSession, LocalStageExecutor } from './local-executor.js';
import type { CockpitPermissionMode } from './permission.js';
import { WorkItemControlError } from './stage-control.js';
import type { StageTask, TaskStore, WorkItem } from './store.js';

export class SessionAcceptError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface SessionAcceptDeps {
  store: TaskStore;
  executor: LocalStageExecutor;
  getCockpitProjectSet: () => Set<string>;
  findAnyProject: (projectId: string) => ProjectConfig | undefined;
  sessionForWorkItem: (item: WorkItem, stage: StageTask) => LocalCockpitSession;
  agents: readonly { id: string }[];
  withStageInputLock: <T>(stageId: string, fn: () => Promise<T>) => Promise<T>;
  runExclusiveSessionAction?: <T>(
    workItemId: string,
    stageId: string,
    allowWhenIdle: boolean,
    actionLabel: string,
    fn: () => Promise<T> | T,
  ) => Promise<T>;
  delegationCoordinator?: DelegationCoordinator;
}

export interface SessionAcceptRequest {
  stageId: string;
  expectedAttempt: string | number | null;
  actor: string;
  acceptedBy: 'steward' | 'human' | 'external';
  acceptedActionKey?: string;
  /** 仅人类显式传 `?stopActiveDelegations=1` 时为 true；管家路径必须硬编码 false */
  allowStopActiveDelegations: boolean;
  /** 人类停止子任务前暂停托管的钩子；管家路径严禁传入 */
  beforeStoppingChildren?: (workItemId: string) => void;
  /** 人类活跃验收前调用的 `userFirst`；管家路径严禁传入 */
  triggerUserFirst?: (workItemId: string) => void;
  /** 仅人类验收记 `interventions`；管家路径必须为 false */
  recordHumanIntervention: boolean;
  /** 管家已用同一验证树快照核过 `deliveryGap` 时可跳过重复同步采树 */
  skipDeliveryGap?: boolean;
  /** 紧贴落盘/写库前的终检钩子（在锁内执行，支持异步新鲜度复核） */
  beforeCommit?: (ctx: {
    item: WorkItem;
    stage: StageTask;
    session: LocalCockpitSession;
    mode: 'active' | 'parked';
  }) => Promise<void> | void;
  /** 活跃会话落盘 acceptedAt 后、关闭 inbox 前同步执行的回调（防止 CLI 抢跑退出触发 finishStage） */
  onAcceptedRecorded?: () => void;
}

export interface SessionAcceptResult {
  accepted: true;
  mode: 'active' | 'parked';
  stageId: string;
  workItemId: string;
  attempt: number;
  roundNumber: number;
  conclusion: string;
  permissionMode?: CockpitPermissionMode;
}

export async function executeSessionAccept(
  deps: SessionAcceptDeps,
  req: SessionAcceptRequest,
): Promise<SessionAcceptResult> {
  const initialStage = deps.store.getStageTask(req.stageId);
  if (!initialStage) throw new SessionAcceptError(404, '阶段不存在');
  const initialItem = deps.store.getWorkItem(initialStage.workItemId);
  if (!initialItem || initialItem.template !== 'session' || !deps.getCockpitProjectSet().has(initialItem.projectId)) {
    throw new SessionAcceptError(409, '仅本机驾驶舱会话可以验收');
  }
  if (initialItem.parentWorkItemId) {
    throw new SessionAcceptError(409, '协作子会话随主会话统一验收，不支持独立验收');
  }

  // 人类显式请求停止活跃子任务前，先执行协作子任务守卫（与原 http.ts guardActiveDelegations 错误码与 activeDelegations 明细完全一致）
  const throwActiveDelegations = (active: ReturnType<TaskStore['listActiveDelegations']>): never => {
    const unconfirmedCount = active.filter(d => d.status === 'stop_unconfirmed').length;
    throw new SessionAcceptError(
      409,
      unconfirmedCount > 0
        ? `当前有 ${unconfirmedCount} 个协作子任务停止未确认（共 ${active.length} 个占用中），确认进程退出前不能验收通过`
        : `当前有 ${active.length} 个协作子任务正在运行，请先等待完成或确认停止子任务后再验收通过`,
      {
        code: 'ACTIVE_DELEGATIONS',
        activeDelegations: active.map(d => ({
          id: d.id,
          title: d.title,
          targetAgentId: d.targetAgentId,
          status: d.status,
        })),
      },
    );
  };

  if (deps.delegationCoordinator) {
    const active = deps.store.listActiveDelegations(initialItem.id);
    if (active.length > 0) {
      if (!req.allowStopActiveDelegations) throwActiveDelegations(active);
      req.beforeStoppingChildren?.(initialItem.id);
      try {
        await deps.delegationCoordinator.cancelActiveDelegationsForParent(
          initialItem.id,
          '执行「验收通过」前停止活跃子任务',
        );
      } catch (error) {
        if (error instanceof WorkItemControlError) {
          const code = error.message.startsWith('STOP_UNCONFIRMED:') ? 'STOP_UNCONFIRMED' : undefined;
          const message = code ? error.message.slice('STOP_UNCONFIRMED:'.length) : error.message;
          throw new SessionAcceptError(error.status === 404 ? 404 : 409, message, code ? { code } : undefined);
        }
        throw error;
      }
    }
  } else if (req.acceptedBy === 'steward') {
    const active = deps.store.listActiveDelegations(initialItem.id);
    if (active.length > 0) throwActiveDelegations(active);
  }

  if (!req.skipDeliveryGap) {
    const gap = deps.delegationCoordinator?.deliveryGap(initialItem.id, true);
    if (gap) throw new SessionAcceptError(409, gap);
  }
  if (String(initialStage.attempts) !== String(req.expectedAttempt ?? '')) {
    throw new SessionAcceptError(409, '执行尝试已变化，请刷新后操作');
  }

  // 固定全局锁序：withStageInputLock（外层） → runExclusiveSessionAction（休眠内层）
  return deps.withStageInputLock(initialStage.id, async () => {
    const stage = deps.store.getStageTask(initialStage.id);
    if (!stage) throw new SessionAcceptError(404, '阶段不存在');
    const item = deps.store.getWorkItem(stage.workItemId);
    if (!item || item.template !== 'session' || !deps.getCockpitProjectSet().has(item.projectId)) {
      throw new SessionAcceptError(409, '仅本机驾驶舱会话可以验收');
    }
    if (item.parentWorkItemId) throw new SessionAcceptError(409, '协作子会话随主会话统一验收，不支持独立验收');
    if (String(stage.attempts) !== String(req.expectedAttempt ?? '')) {
      throw new SessionAcceptError(409, '执行尝试已变化，请刷新后操作');
    }

    // 锁内再检活跃子任务，防止锁外等待期间新起子任务
    const lockActive = deps.store.listActiveDelegations(item.id);
    if (lockActive.length > 0 && (deps.delegationCoordinator || req.acceptedBy === 'steward')) {
      throwActiveDelegations(lockActive);
    }

    const agent = deps.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
    const session = deps.sessionForWorkItem(item, stage);
    const acceptMeta = {
      acceptedBy: req.acceptedBy,
      ...(req.acceptedActionKey ? { acceptedActionKey: req.acceptedActionKey } : {}),
    };

    let mode: 'active' | 'parked' = 'active';
    let roundNumber = session.rounds.at(-1)?.number ?? 0;
    let conclusion = session.rounds.at(-1)?.conclusion ?? '';
    let permMode = session.permissionMode;

    if (deps.executor.isParked(stage)) {
      mode = 'parked';
      if (item.archivedAt) throw new SessionAcceptError(409, '会话已归档，请先取消归档后再操作');
      const exclusive = deps.runExclusiveSessionAction
        ? <T>(work: () => Promise<T> | T) => deps.runExclusiveSessionAction!(item.id, stage.id, false, '验收休眠会话', work)
        : <T>(work: () => Promise<T> | T) => Promise.resolve(work());
      try {
        await exclusive(async () => {
          const latestItem = deps.store.getWorkItem(item.id);
          const latestStage = deps.store.getStageTask(stage.id);
          if (!latestItem || latestItem.archivedAt) throw new SessionAcceptError(409, '会话已归档，请先取消归档后再操作');
          if (!latestStage || latestStage.attempts !== stage.attempts || !deps.executor.isParked(latestStage)) {
            throw new SessionAcceptError(409, '会话状态已变化，请刷新后操作');
          }
          const latestSession = deps.sessionForWorkItem(latestItem, latestStage);
          if (!req.skipDeliveryGap) {
            const latestGap = deps.delegationCoordinator?.deliveryGap(latestItem.id, true);
            if (latestGap) throw new SessionAcceptError(409, latestGap);
          }
          if (!latestSession.canAccept) throw new SessionAcceptError(409, '当前没有可验收的完成轮次，请看最新状态');
          await req.beforeCommit?.({ item: latestItem, stage: latestStage, session: latestSession, mode: 'parked' });
          roundNumber = latestSession.rounds.at(-1)?.number ?? 0;
          conclusion = latestSession.rounds.at(-1)?.conclusion ?? '';
          permMode = latestSession.permissionMode;
          // 先提交数据库终态，再写磁盘 acceptedAt，避免写库失败导致磁盘与 SQLite 状态撕裂
          const completed = deps.store.acceptParkedSession(
            latestStage.id,
            latestStage.attempts,
            conclusion,
            req.acceptedBy === 'steward' ? req.acceptedActionKey : undefined,
          );
          if (!completed) throw new SessionAcceptError(409, '会话状态已变化，请刷新后操作');
          deps.executor.markParkedAccepted(latestStage, acceptMeta);
          const project = deps.findAnyProject(latestItem.projectId);
          if (project && typeof deps.executor.unloadSessionWorktree === 'function') {
            try { await deps.executor.unloadSessionWorktree(latestItem, latestStage, project, 'accept', { strictExternal: false }); }
            catch { /* best-effort unload on parked accept */ }
          }
        });
      } catch (error) {
        if (error instanceof WorkItemControlError || error instanceof SessionAcceptError) throw error;
        throw new SessionAcceptError(409, (error as Error).message);
      }
    } else {
      if (item.archivedAt && req.acceptedBy === 'steward') {
        throw new SessionAcceptError(409, '会话已归档，不可由管家代验');
      }
      if (!req.skipDeliveryGap) {
        const latestGap = deps.delegationCoordinator?.deliveryGap(item.id, true);
        if (latestGap) throw new SessionAcceptError(409, latestGap);
      }
      if (!session.canAccept) throw new SessionAcceptError(409, '当前没有可验收的完成轮次，请看最新状态');
      await req.beforeCommit?.({ item, stage, session, mode: 'active' });
      req.triggerUserFirst?.(stage.workItemId);
      try {
        deps.executor.accept(stage, { ...acceptMeta, onAcceptedRecorded: req.onAcceptedRecorded });
      } catch (error) {
        throw new SessionAcceptError(409, (error as Error).message);
      }
    }

    if (req.recordHumanIntervention) {
      deps.store.recordSessionIntervention({
        sourceKey: `accept:${stage.id}:${stage.attempts}`,
        projectId: item.projectId,
        workItemId: item.id,
        stageId: stage.id,
        attempt: stage.attempts,
        agentId: stage.agentId ?? agent?.id,
        category: 'acceptance',
        subtype: 'accept',
        permissionMode: permMode,
        actor: req.actor,
      });
    }

    return {
      accepted: true,
      mode,
      stageId: stage.id,
      workItemId: item.id,
      attempt: stage.attempts,
      roundNumber,
      conclusion,
      ...(permMode ? { permissionMode: permMode } : {}),
    };
  });
}
