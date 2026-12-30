/**
 * 驾驶舱自主协作运行时桥接层（CD-03）：
 * 将 DelegationCoordinator 接入 LocalStageExecutor、TaskStore 与 TaskScheduler 控制面。
 */
import { execFileSync } from 'node:child_process';
import type { AgentConfig } from './config.js';
import { delegationVerificationDir, validWritePlan, writePlanOf } from './delegation-permissions.js';
import { collaborationPolicySignature, isTerminalDelegationStatus, type DelegationPendingApproval, type DelegationRecord } from './delegation.js';
import { buildTurnRoutingStamp } from './collab-router.js';
import { buildParentCollaborationHint, buildTurnCollaborationDirective } from './delegation-briefing.js';
import {
  DelegationCoordinator,
  type DelegationRuntimeAdapter,
  type DelegationTargetAgent,
} from './delegation-coordinator.js';
import { stageLogPath } from './stage-logs.js';
import { buildHandoffBriefing } from './handoff-briefing.js';
import type { LocalDelegationHooks, LocalStageExecutor } from './local-executor.js';
import { coerceStoredPermissionMode, defaultPermissionModeForEngine, type UnifiedCockpitPermissionMode } from './permission.js';
import { isSessionModelEngine } from './session-model.js';
import { childFailure } from './delegation-outcome.js';
import type { TaskStore, WorkItem } from './store.js';

export interface DelegationRuntimeDeps {
  store: TaskStore;
  executor: LocalStageExecutor;
  agents: readonly AgentConfig[] | (() => readonly AgentConfig[]);
  resolveAgentProjectIds: (agentId: string) => readonly string[];
  projectWorkspaceDir?: (projectId: string) => string | undefined;
  dataDir: string;
  controlWorkItem?: (
    workItemId: string,
    action: 'retry' | 'stop' | 'resume',
    input: { stageId?: string; attempt?: number; reason?: string },
    actor: string,
  ) => Promise<unknown>;
  runExclusiveSessionAction?: <T>(
    workItemId: string,
    stageId: string | undefined,
    stopActive: boolean,
    reason: string,
    work: (helpers: { stopActiveRun: (stopReason?: string) => Promise<void> }) => Promise<T> | T,
  ) => Promise<T>;
  notifyParentChanged?: (parentWorkItemId: string, parentStageId: string) => void;
  nudgeScheduler?: () => void;
}

export function createCockpitDelegationCoordinator(deps: DelegationRuntimeDeps): DelegationCoordinator {
  const { store, executor, agents, resolveAgentProjectIds, dataDir } = deps;
  const getAgents = typeof agents === 'function' ? agents : () => agents;

  const listAgents = (projectId: string): DelegationTargetAgent[] =>
    getAgents()
      .filter(a => isSessionModelEngine(a.engine))
      .map(a => ({
        id: a.id,
        name: a.engine === 'agy' && a.role.trim().toLowerCase() === 'agy' ? 'Antigravity' : (a.role || a.id),
        engine: a.engine,
        ...(a.model ? { model: a.model } : {}),
        permissionMode: coerceStoredPermissionMode(a.permissionMode ?? defaultPermissionModeForEngine(a.engine)),
        projectIds: resolveAgentProjectIds(a.id),
        ready: true,
      }))
      .filter(a => a.projectIds.includes(projectId));

  const deliverToStage = async (workItemId: string, stageId: string, text: string, deliveryKey?: string): Promise<void> => {
    const item = store.getWorkItem(workItemId);
    const stage = store.getStageTask(stageId);
    if (!item || !stage) throw new Error(`会话不存在：${workItemId}`);
    if (deliveryKey && executor.hasDeliveryKey?.(stage, deliveryKey)) {
      return;
    }
    if (stage.status === 'claimed') {
      const live = await executor.liveState(stage);
      if (live.available) {
        const seq = await executor.sendInput(stage, text, 'core', [], [], undefined, undefined, deliveryKey);
        store.recordStageInput(stage, seq, text, 'core');
        return;
      }
    }
    if ((executor.isParked(stage) || Boolean(executor.canWakeResume?.(stage))) && deps.controlWorkItem) {
      const wakeupId = executor.queueWakeupInput(stage, text, 'core', [], [], undefined, undefined, deliveryKey);
      try {
        await deps.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: stage.attempts }, 'core');
      } catch (error) {
        executor.cancelWakeup(stage, wakeupId);
        throw error;
      }
      store.recordStageInput(stage, 0, text, 'core');
      return;
    }
    // 兜底：直接尝试 sendInput
    const seq = await executor.sendInput(stage, text, 'core', [], [], undefined, undefined, deliveryKey);
    store.recordStageInput(stage, seq, text, 'core');
  };

  const readSession = (stage: Parameters<LocalStageExecutor['session']>[0], retain = true) =>
    typeof executor.sessionSnapshotForRuntime === 'function'
      ? executor.sessionSnapshotForRuntime(stage, { retain })
      : executor.session(stage);

  const runtime: DelegationRuntimeAdapter = {
    listAgents,
    listRoutes(projectId) {
      const eligible = getAgents().filter(a => resolveAgentProjectIds(a.id).includes(projectId));
      return typeof executor.collaborationRoutesForAgents === 'function'
        ? executor.collaborationRoutesForAgents(eligible, projectId)
        : eligible.flatMap(a => executor.collaborationRoutes(a, projectId));
    },
    getParentEnvStatus(parentWorkItemId: string, policyEnabled?: boolean) {
      const stage = store.listStageTasks(parentWorkItemId)[0];
      if (!stage) return undefined;
      const enabled = policyEnabled ?? Boolean(store.getWorkItem(parentWorkItemId)?.collaboration?.enabled);
      if (!enabled) return { envReady: false };
      if (!executor.workspaceContextForWorkItem(stage)) return undefined;
      const liveEnv = executor.hasLiveCollaborationEnv(stage, { allowCachedProcess: true });
      const envReady = !liveEnv.live || liveEnv.hasEnv;
      const pendingRestartNotice = liveEnv.live && !liveEnv.hasEnv
        ? (liveEnv.idle
          ? '协作已开启，当前进程暂不满足自动休眠条件，重启会话后环境变量将生效'
          : '协作已开启，将在当前轮结束后自动生效')
        : undefined;
      return { envReady, ...(pendingRestartNotice ? { pendingRestartNotice } : {}) };
    },
    getParentContext(parentWorkItemId: string) {
      const item = store.getWorkItem(parentWorkItemId);
      const stage = store.listStageTasks(parentWorkItemId)[0];
      if (!item || !stage) return undefined;
      const ws = executor.workspaceContextForWorkItem(stage);
      if (!ws) return undefined;
      const session = readSession(stage);
      const lastRound = session.rounds.at(-1);
      const parentRoundNumber = lastRound
        ? (lastRound.state !== 'running' && session.pendingInputs.length > 0 ? lastRound.number + 1 : lastRound.number)
        : 1;
      const currentAgents = getAgents();
      const agentId = stage.agentId ?? item.requestedAgents?.develop ?? currentAgents[0]?.id ?? 'unknown';
      const agent = currentAgents.find(a => a.id === agentId);
      const liveEnv = executor.hasLiveCollaborationEnv(stage, { allowCachedProcess: true });
      const envReady = Boolean(item.collaboration?.enabled) && (!liveEnv.live || liveEnv.hasEnv);
      const pendingRestartNotice = item.collaboration?.enabled && liveEnv.live && !liveEnv.hasEnv
        ? (liveEnv.idle
          ? '协作已开启，当前进程暂不满足自动休眠条件，重启会话后环境变量将生效'
          : '协作已开启，将在当前轮结束后自动生效')
        : undefined;
      return {
        parentStageId: stage.id,
        parentAttempt: Math.max(1, stage.attempts),
        parentRoundNumber: Math.max(1, parentRoundNumber),
        parentAgentId: agentId,
        parentAgentLabel: agent ? (agent.engine === 'agy' && agent.role.trim().toLowerCase() === 'agy' ? 'Antigravity' : agent.role) : agentId,
        parentPermissionMode: coerceStoredPermissionMode(session.permissionMode ?? item.permissionMode),
        worktree: ws.worktree,
        ...(ws.base ? { baseRef: ws.base } : {}),
        isRunningTurn: session.state === 'running',
        goalActive: session.goal?.status === 'active' || session.goal?.status === 'cancelling',
        envReady,
        ...(pendingRestartNotice ? { pendingRestartNotice } : {}),
      };
    },
    captureWorktreeTree(worktree, routingOnly, hints) {
      return executor.captureWorktreeTree(worktree, routingOnly, hints);
    },
    diffWorktreeFiles(worktree: string, fromRef: string, toTree: string) {
      return executor.diffWorktreeTrees(worktree, fromRef, toTree);
    },
    diffWorktreeFilesStrict(worktree: string, fromRef: string, toTree: string) {
      return executor.diffWorktreeTreesStrict(worktree, fromRef, toTree);
    },
    buildParentContextBriefing(parentWorkItemId: string) {
      const parent = store.getWorkItem(parentWorkItemId);
      const stage = store.listStageTasks(parentWorkItemId)[0];
      if (!parent || !stage) return undefined;
      const view = stage.attempts > 0 ? readSession(stage) : undefined;
      const rounds = view?.rounds ?? [];
      return buildHandoffBriefing({
        intro: [],
        goal: parent.goal,
        goalTitle: '主会话原始目标',
        rounds: rounds.slice(-6),
        pendingInputs: [],
        speaker: () => '主会话 Agent',
        handedOffIds: new Set(),
        conversationTitle: '主会话近期对话摘要',
        emptyConversation: '（主会话尚无历史轮次）',
        conclusion: rounds.at(-1)?.conclusion ?? '',
        conclusionTitle: '主会话最新结论',
        budget: 6_000,
      });
    },
    async startChildSession(_delegation: DelegationRecord, _worktree: string, _initialPrompt: string) {
      // 子工作项已由 createDelegationAtomic 以 template='session' + ready 阶段入库并触发 work_item.created，
      // 立即轻推调度器认领，避免等待 pollIntervalMs 周期才拉起共享工作区子会话。
      deps.nudgeScheduler?.();
    },
    async continueChildSession(delegation: DelegationRecord, _worktree: string, prompt: string) {
      await deliverToStage(delegation.childWorkItemId, delegation.childStageId, prompt);
    },
    async syncChildPermissionMode(delegation: DelegationRecord, permissionMode) {
      const childStage = store.getStageTask(delegation.childStageId);
      if (!childStage) return;
      await executor.syncChildPermissionMode(childStage, permissionMode, 'core');
    },
    async stopChildSession(delegation: DelegationRecord, reason: string) {
      const childStage = store.getStageTask(delegation.childStageId);
      if (!childStage) return;
      const stopProcessAndMark = async () => {
        try {
          const live = await executor.liveState(childStage);
          if (live.available) {
            await executor.interrupt(childStage, 'core');
          }
        } catch { /* best-effort interrupt */ }
        // 停机确认不得吞错：无法确认进程已退出时必须抛错，保留工作区互斥占用
        await executor.ensureStopped(childStage);
        if (delegation.task && childStage.attempts && !executor.delegationStopConfirmed(childStage)) {
          throw new Error('缺少子进程停止凭据');
        }
        store.stopChildDelegationWorkItem(delegation.childWorkItemId, reason);
      };
      if (deps.runExclusiveSessionAction) {
        let ranStop = false;
        let stopError: unknown;
        try {
          await deps.runExclusiveSessionAction(
            delegation.childWorkItemId,
            childStage.id,
            true,
            reason,
            async () => {
              ranStop = true;
              try {
                await stopProcessAndMark();
              } catch (err) {
                stopError = err;
                throw err;
              }
            },
          );
          return;
        } catch (err) {
          if (ranStop) throw stopError ?? err;
          // 仅当独占锁尚未进入回调时，回退直接执行停机确认
        }
      }
      await stopProcessAndMark();
    },
    async wakeParentSession(parentWorkItemId: string, parentStageId: string, callbackMessage: string, _batchDelegationIds: readonly string[], deliveryKey?: string) {
      await deliverToStage(parentWorkItemId, parentStageId, callbackMessage, deliveryKey);
    },
    listChildPendingApprovals(parentWorkItemId, options): DelegationPendingApproval[] {
      const active = store.listActiveDelegations(parentWorkItemId);
      const out: DelegationPendingApproval[] = [];
      for (const d of active) {
        const childStage = store.getStageTask(d.childStageId);
        if (!childStage || childStage.attempts < 1) continue;
        let view: ReturnType<typeof readSession>;
        try {
          view = readSession(childStage, options?.retainSessionCache);
        } catch (error) {
          if (!options?.onUnavailable) throw error;
          options.onUnavailable(parentWorkItemId);
          continue;
        }
        for (const approval of view.approvals) {
          if (approval.status !== 'pending') continue;
          out.push({
            delegationId: d.id,
            childStageId: d.childStageId,
            childWorkItemId: d.childWorkItemId,
            childAttempt: childStage.attempts,
            targetAgentId: d.targetAgentId,
            targetEngine: d.targetEngine,
            title: d.title,
            approvalId: approval.id,
            tool: approval.tool,
            ...(approval.detail ? { detail: approval.detail } : {}),
            ...(approval.questions?.length ? { kind: 'question' as const, questions: approval.questions } : { kind: 'approval' as const }),
            ...(approval.safetyHits?.length ? { safetyHits: approval.safetyHits } : {}),
            createdAt: approval.at,
          });
        }
      }
      return out;
    },
    childLogPath(delegation: DelegationRecord) {
      const stage = store.getStageTask(delegation.childStageId);
      if (!stage || stage.attempts < 1) return undefined;
      return stageLogPath(dataDir, stage.id, stage.attempts);
    },
    childLivePreview(delegation: DelegationRecord) {
      const stage = store.getStageTask(delegation.childStageId);
      if (!stage || stage.attempts < 1) return undefined;
      try {
        const view = readSession(stage);
        const lastRound = view.rounds.at(-1);
        const steps = lastRound?.steps ?? [];
        for (let i = steps.length - 1; i >= 0; i--) {
          const s = steps[i];
          if (s.kind === 'text' && s.text?.trim()) {
            return s.text.replace(/\s+/g, ' ').trim().slice(0, 140);
          }
          if (s.kind === 'reasoning') continue;
          if (s.name || s.text) {
            const label = s.text ? `${s.name} ${s.text}` : s.name;
            return label.replace(/\s+/g, ' ').trim().slice(0, 140);
          }
        }
        if (lastRound?.conclusion?.trim()) {
          return lastRound.conclusion.replace(/\s+/g, ' ').trim().slice(0, 140);
        }
      } catch { /* ignore preview errors */ }
      return undefined;
    },
    captureChildExecution(delegation: DelegationRecord) {
      const stage = store.getStageTask(delegation.childStageId);
      if (!stage || stage.attempts < 1) return undefined;
      try {
        return typeof executor.captureChildExecution === 'function'
          ? executor.captureChildExecution(stage)
          : undefined;
      } catch {
        return undefined;
      }
    },
    async inspectChildAfterRestart(delegation: DelegationRecord) {
      const stage = store.getStageTask(delegation.childStageId);
      if (!stage) return { alive: false, settled: { sessionState: 'failed', error: '子会话阶段不存在' } };
      if ((delegation.status === 'stop_unconfirmed' || delegation.task?.stopping) && !executor.delegationStopConfirmed(stage)) return { alive: true };
      if (stage.status === 'ready') return { alive: true }; // 已在调度队列里，不能重复启动。
      if (stage.attempts < 1) return { alive: false, settled: { sessionState: 'failed', error: '核心重启时子任务尚未启动' } };
      const live = await executor.liveState(stage);
      const view = readSession(stage);
      if (live.available && (view.state === 'running' || view.approvals.some(a => a.status === 'pending'))) {
        return { alive: true };
      }
      const expectedMinRounds = delegation.task && delegation.task.attemptNo > 1 ? 1 : delegation.continuedFromRun + 1;
      const hasUnfinishedPending = view.pendingInputs.length > 0 && !executor.isParked(stage);
      if (hasUnfinishedPending || view.rounds.length < expectedMinRounds) {
        // 复检/手动追问还没有自己的回执，不能沿用上一轮的成功或错误。
        const reason = stage.error || '核心重启时子任务本轮尚未完成即已退出';
        return { alive: false, settled: childFailure(reason) };
      }
      const exitError = stage.status === 'failed' ? stage.error || '核心重启时子任务进程已意外退出' : undefined;
      return { alive: false, settled: executor.delegationSettlement(stage, view, exitError) };
    },
    commitDeliveryToLocalBranch(worktree, branchName, commitMessage, parent) {
      const stage = store.listStageTasks(parent.id)[0];
      const ws = stage && executor.workspaceContextForWorkItem(stage);
      const projectDir = deps.projectWorkspaceDir?.(parent.projectId);
      if (!projectDir || !ws || ws.worktree !== worktree) throw new Error('无法确认当前会话的工作区归属');
      executor.worktrees.assertDeliveryWorktree(parent, ws, projectDir);
      const runGit = (args: string[]) => execFileSync('git', args, {
        cwd: worktree,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      const currentBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
      const isArmilBranch = currentBranch.startsWith('armil/');

      let activeBranch = currentBranch;
      let createdBranch: string | undefined;
      const prevHeadRef = currentBranch === 'HEAD' ? runGit(['rev-parse', 'HEAD']) : currentBranch;
      // 隔离 Worktree 下若尚未处于 armil/* 分支，先切出独立本地 armil/<slug> 分支（绝不直接提交到 main/master/其他业务分支，绝不 push）
      if (!isArmilBranch) {
        let candidate = branchName;
        const exists = (name: string) => {
          try { runGit(['show-ref', '--verify', '--quiet', `refs/heads/${name}`]); return true; }
          catch { return false; }
        };
        if (exists(candidate)) {
          candidate = `${branchName}-${Date.now().toString(36).slice(-4)}`;
        }
        runGit(['checkout', '-b', candidate]);
        activeBranch = candidate;
        createdBranch = candidate;
      }

      const porcelain = runGit(['status', '--porcelain']);
      if (!porcelain) {
        const headSha = runGit(['rev-parse', '--short', 'HEAD']);
        return { branchName: activeBranch, commitSha: headSha, note: '工作区已干净，无需新建提交' };
      }

      try {
        runGit(['add', '-A']);
        runGit(['commit', '-m', commitMessage]);
        const commitSha = runGit(['rev-parse', '--short', 'HEAD']);
        return { branchName: activeBranch, commitSha, note: `已提交至本地分支 ${activeBranch}（未推送远端）` };
      } catch (error) {
        // 提交失败时尝试回滚暂存与新建分支，避免留下半成品分支
        try { runGit(['reset']); } catch { /* ignore */ }
        if (createdBranch) {
          try { runGit(['checkout', prevHeadRef]); } catch { /* ignore */ }
          try { runGit(['branch', '-D', createdBranch]); } catch { /* ignore */ }
        }
        throw error;
      }
    },
    notifyParentChanged(parentWorkItemId: string, parentStageId: string) {
      deps.notifyParentChanged?.(parentWorkItemId, parentStageId);
    },
    longRunRemindMinutes() {
      return typeof executor.processSettings === 'function'
        ? (executor.processSettings().delegationLongRunRemindMinutes ?? 30)
        : 30;
    },
  };

  const coordinator = new DelegationCoordinator(store, runtime, dataDir);

  const hooks: LocalDelegationHooks = {
    childAuthority(stageId) {
      const d = store.getDelegationByChildStage(stageId);
      if (!d) {
        // 兼容旧版直接创建的只读子工作项。v3 换线后丢失绑定的旧执行不能复活。
        const stage = store.getStageTask(stageId);
        const parentId = stage && store.getWorkItem(stage.workItemId)?.parentWorkItemId;
        if (!parentId) return;
        const item = store.getWorkItem(parentId);
        const parent = item && store.listStageTasks(parentId)[0];
        if (!parent || item.collaboration?.version === 3) return { permission: 'default', active: false, takenOver: false };
        const permission = executor.sessionPermissionMode?.(parent) ?? coerceStoredPermissionMode(item.permissionMode);
        return { permission, active: true, takenOver: false };
      }
      const parent = store.getStageTask(d.parentStageId);
      const t = d.task;
      // 委派档位是主档位的持久化镜像，不是第二道审批开关。切档写入和子进程同步之间以主会话为准。
      let permission: UnifiedCockpitPermissionMode = parent ? executor.sessionPermissionMode?.(parent)
        ?? coerceStoredPermissionMode(store.getWorkItem(d.parentWorkItemId)?.permissionMode) : 'default';
      let writeFiles: string[] | undefined;
      const binding = writePlanOf(d);
      if (binding) {
        const chain = store.getLatestDelegationChain(d.parentWorkItemId);
        const lifecycle = chain && store.getCollaborationLifecycle(chain.chainId);
        if (!validWritePlan(d, coordinator.effectivePolicy(d.parentWorkItemId), lifecycle)) permission = 'default';
        else writeFiles = lifecycle?.plan?.subtasks.find(s => s.id === binding.subtaskId)?.files ?? d.focusFiles;
      }
      return {
        permission, writeFiles, verificationDir: delegationVerificationDir(d.id), takenOver: t?.owner === 'user',
        active: (d.status === 'running' || d.status === 'waiting_approval' || d.status === 'queued')
          && d.startApprovalStatus !== 'pending' && !t?.stopping && !t?.stopped && !t?.waived,
      };
    },
    validateChild(stageId, agentId) {
      const d = store.getDelegationByChildStage(stageId);
      // 旧版允许直接创建只读子会话。v3 的已换线子会话绝不能借这条兼容路径重启。
      if (d) coordinator.validateChild(stageId, agentId);
    },
    resolveChildWorkspace(childWorkItem: WorkItem) {
      if (!childWorkItem.parentWorkItemId) return undefined;
      const parentStage = store.listStageTasks(childWorkItem.parentWorkItemId)[0];
      if (!parentStage) return undefined;
      const ws = executor.workspaceContextForWorkItem(parentStage);
      if (!ws) return undefined;
      const del = store.listDelegationsForParent(childWorkItem.parentWorkItemId)
        .find(d => d.childWorkItemId === childWorkItem.id);
      if (!del && store.getWorkItem(childWorkItem.parentWorkItemId)?.collaboration?.version === 3) return undefined;
      return {
        ...ws,
        mode: del?.mode ?? 'readonly', managed: !!del?.task,
      };
    },
    attachParentSession(parentWorkItemId: string, parentStageId: string, attempt: number, previousNonce?: string) {
      const attached = coordinator.attachParentSession(parentWorkItemId, parentStageId, attempt, previousNonce);
      const policy = coordinator.effectivePolicy(parentWorkItemId);
      const allowed = coordinator.resolveAllowedAgents(parentWorkItemId);
      const initialRouting = coordinator.previewTurnRouting(parentWorkItemId);
      if (initialRouting) coordinator.syncInitialTurnPolicy(parentWorkItemId, initialRouting);
      const stamp = initialRouting ? buildTurnRoutingStamp(initialRouting) : undefined;
      const baseHint = buildParentCollaborationHint(policy, allowed);
      const hintText = initialRouting?.fastPathExempt && stamp
        ? stamp
        : stamp ? `${baseHint}\n\n${stamp}` : baseHint;
      const policySignature = collaborationPolicySignature(policy);
      return { ...attached, hintText, policySignature };
    },
    detachParentSession(parentStageId: string, attempt?: number) {
      coordinator.detachParentSession(parentStageId, attempt);
    },
    onParentPromptQueued(parentWorkItemId, text, attempt, roundNumber, initial, seed) {
      const policy = coordinator.effectivePolicy(parentWorkItemId);
      if (!policy.enabled) return;
      if (policy.version !== 3) {
        if (policy.strategyScope === 'turn') coordinator.bindCollaborationTurn(parentWorkItemId, attempt, roundNumber);
        return;
      }
      if (initial && store.getLatestDelegationChain(parentWorkItemId)) return;
      coordinator.beginUserChain(parentWorkItemId, text, { attempt, roundNumber }, seed);
    },
    prepareTurnCollaborationDirective(parentWorkItemId: string, ctx) {
      coordinator.maybeRevertTurnScopedStrategy(parentWorkItemId, {
        forceStaleBefore: { attempt: ctx.attempt, roundNumber: ctx.roundNumber },
      });
      const policy = coordinator.effectivePolicy(parentWorkItemId);
      const policySignature = collaborationPolicySignature(policy);
      if (!policy.enabled) {
        const turnedOffNotice = ctx.lastSignature && ctx.lastSignature !== policySignature
          ? '【协作状态已更新：当前协作已关闭】本轮起无需委派其他 Agent，请直接独立完成任务。'
          : undefined;
        return { policySignature, enabled: false, ...(turnedOffNotice ? { directive: turnedOffNotice } : {}) };
      }
      const allowed = coordinator.resolveAllowedAgents(parentWorkItemId);
      const routingDecision = ctx.promptText !== undefined
        ? coordinator.previewTurnRouting(parentWorkItemId, ctx.promptText, ctx.preview)
        : coordinator.getLatestTurnRouting(parentWorkItemId);
      const routingStamp = routingDecision ? buildTurnRoutingStamp(routingDecision) : undefined;
      // v5 L0 直通豁免：确定性运维/纯问答直接注入 L0 边界章，覆盖历史 full_cycle / 复核惯性
      if (routingDecision?.fastPathExempt && routingStamp) {
        return {
          policySignature,
          enabled: true,
          directive: routingStamp,
        };
      }
      if (!ctx.alreadyInjectedHint) {
        const baseHint = buildParentCollaborationHint(policy, allowed);
        return {
          policySignature,
          enabled: true,
          directive: routingStamp ? `${baseHint}\n\n${routingStamp}` : baseHint,
        };
      }
      if (ctx.lastSignature && ctx.lastSignature !== policySignature) {
        if (policy.strategy === 'auto' && policy.lifecycleMode !== 'full_cycle') {
          const resetHint = '【协作策略已恢复为：按需自主】本轮起不再强制要求每轮兜底校验或全流程闭环；请自主判断是否需要其他 Agent 协助，小范围修复或普通问答直接自行闭环即可。';
          return {
            policySignature,
            enabled: true,
            directive: routingStamp ? `${resetHint}\n\n${routingStamp}` : resetHint,
          };
        }
        const fullHint = buildParentCollaborationHint(policy, allowed);
        return {
          policySignature,
          enabled: true,
          directive: routingStamp ? `${fullHint}\n\n${routingStamp}` : fullHint,
        };
      }
      const directive = buildTurnCollaborationDirective(policy, allowed);
      const combined = [directive, routingStamp].filter(Boolean).join('\n\n');
      return { policySignature, enabled: true, ...(combined ? { directive: combined } : {}) };
    },
    buildTurnCollaborationDirective(parentWorkItemId: string, lastSignature?: string) {
      const policy = coordinator.effectivePolicy(parentWorkItemId);
      const policySignature = collaborationPolicySignature(policy);
      if (!policy.enabled) return { policySignature };
      const allowed = coordinator.resolveAllowedAgents(parentWorkItemId);
      if (lastSignature && lastSignature !== policySignature) {
        return {
          policySignature,
          directive: buildParentCollaborationHint(policy, allowed),
        };
      }
      const directive = buildTurnCollaborationDirective(policy, allowed);
      return { policySignature, ...(directive ? { directive } : {}) };
    },
    onChildApprovalChanged(childStageId: string, hasPending: boolean) {
      coordinator.onChildApprovalChanged(childStageId, hasPending);
    },
    onChildRateLimited(childStageId: string, detail: string) {
      coordinator.onChildRateLimited(childStageId, detail);
    },
    onChildExecution(childStageId, execution) {
      coordinator.onChildExecution(childStageId, execution);
    },
    onChildRoundSettled(childStageId: string, outcome) {
      void coordinator.onChildRoundSettled(childStageId, outcome).catch(() => {});
    },
    onParentRoundSettled(parentWorkItemId: string) {
      void coordinator.onParentRoundSettled(parentWorkItemId).catch(() => {});
    },
    isWaitingForDelegations(parentWorkItemId: string) {
      try {
        if (store.listActiveDelegations(parentWorkItemId).length > 0) return true;
        const undelivered = store.listUndeliveredDelegations(parentWorkItemId)
          .filter(d => isTerminalDelegationStatus(d.status) && d.status !== 'cancelled' && !d.task?.waived);
        if (undelivered.length === 0) return false;
        const paused = undelivered.some(d => store.getDelegationChain(d.chainId)?.autoResumePaused);
        return !paused;
      } catch {
        return false;
      }
    },
    formatDelegationHandoffSections(parentWorkItemId: string) {
      const policy = coordinator.effectivePolicy(parentWorkItemId);
      const all = store.listDelegationsForParent(parentWorkItemId);
      const chain = store.getLatestDelegationChain(parentWorkItemId);
      const sections: Array<{ title: string; body: string }> = [];

      const constraints: string[] = [];
      const gap = coordinator.deliveryGap(parentWorkItemId);
      if (gap) constraints.push(`- 未满足交付条件：${gap}`);
      if (policy.version === 3) {
        if (!policy.processEnabled && policy.strategy !== 'auto') {
          constraints.push('- 过程自主已关闭，仅允许指定的只读交付复核。');
        }
        if (chain?.directive?.requested) {
          const lockEntries = Object.entries(chain.directive.locks ?? {}).filter(([, value]) => Boolean(value)).map(([k, v]) => `${k}=${v}`);
          constraints.push(`- 当前指令链存在用户点名协作约束${lockEntries.length ? `（${lockEntries.join('，')}）` : ''}。`);
        }
      }
      if (constraints.length > 0) {
        sections.push({ title: '未完成协作约束', body: constraints.join('\n') });
      }

      const inFlight = all.filter(d =>
        !isTerminalDelegationStatus(d.status)
        || Boolean(d.task && !d.task.waived && (d.task.owner === 'user' || d.task.hold)),
      );
      if (inFlight.length > 0) {
        const lines = inFlight.slice(-6).map(d => {
          const modeTag = d.mode === 'write' ? '可写' : '只读';
          const state = d.task?.owner === 'user' ? '用户接管中'
            : d.task?.hold ? `待确认：${d.task.hold}`
              : d.startApprovalStatus === 'pending' ? '待启动确认'
                : d.status;
          return `- [${state}][${d.targetAgentId}/${modeTag}] ${d.title}（id=${d.id}，请勿重复派发）`;
        });
        sections.push({ title: '在途协作任务（请勿重复派发）', body: lines.join('\n') });
      }

      const done = all.filter(d => d.status === 'completed' || d.status === 'needs_clarification' || d.status === 'failed');
      if (done.length > 0) {
        const lines = done.slice(-6).map(d => {
          const statusLabel = d.status === 'completed' ? '已完成'
            : d.status === 'needs_clarification' ? '待澄清' : '失败';
          const snippet = (d.conclusion ?? d.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 220);
          const modeTag = d.mode === 'write' ? '可写' : '只读';
          const findingNotes = (d.task?.findings ?? []).map(f => {
            const label = f.decision === 'adopted' ? '已采用' : f.decision === 'rejected' ? '未采用' : '待处理';
            return `${label}(${f.evidence}: ${f.reason}${f.verification ? ` · 验证：${f.verification}` : ''})`;
          });
          const findingsSuffix = findingNotes.length > 0 ? `；处理记录：${findingNotes.join('；')}` : '';
          return `- [${statusLabel}][${d.targetAgentId}/${modeTag}] ${d.title}${snippet ? `：${snippet}` : ''}${findingsSuffix}`;
        });
        sections.push({ title: '协作子任务摘要与已采纳结论', body: lines.join('\n') });
      }

      return sections;
    },
    onDispose() {
      coordinator.stop();
    },
  };

  if (typeof executor.setDelegationHooks === 'function') {
    executor.setDelegationHooks(hooks);
  }
  coordinator.startBackgroundSweep();
  return coordinator;
}
