/**
 * 驾驶舱三引擎自主协作核心编排器（CD-02）。
 *
 * 职责：
 * 1. 管理活跃父会话控制目录的 FileBoxHostWatcher，受理 yanshi-collab 的 agents / status / delegate 请求；
 * 2. 强制执行全部安全与防失控护栏：nonce 校验、白名单校验、权限封顶、深度=1、只读并发上限 3 / 可写互斥锁、单链上限 6；
 * 3. 构建干净子任务单（与 --continue 增量复检单）并驱动运行底座拉起/续接子会话；
 * 4. 事后比对 beforeTree/afterTree 捕获 readonly 越权与 write 增量改动；
 * 5. 按 Q15 分流安全审批（冒泡给人类）与文本提问（回传父 Agent 自治）；
 * 6. 维护非阻塞唤醒屏障与核心重启幂等恢复（按 delivered_to_parent=0 原子认领，防丢回调、防重复唤醒）。
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  DEFAULT_CONSECUTIVE_FAILURE_LIMIT,
  isActiveDelegationStatus,
  isTerminalDelegationStatus,
  normalizeCollaborationPolicy,
  type DelegationBlockedReason,
  type DelegationChainState,
  type DelegationMode,
  type DelegationPendingApproval,
  type DelegationRecord,
  type SessionCollaborationPolicy,
  type SessionCollaborationState,
} from './delegation.js';
import {
  buildChildContinuePrompt,
  buildChildDelegationPrompt,
  buildParentCallbackMessage,
  type CallbackDelegationItem,
} from './delegation-briefing.js';
import {
  ensureCollabDir,
  FileBoxHostWatcher,
  type DelegationIpcDelegateParams,
  type DelegationIpcRequest,
  type DelegationIpcResponse,
  type DelegationIpcStatusParams,
} from './delegation-ipc.js';
import type { BriefingFile } from './handoff-briefing.js';
import type { UnifiedCockpitPermissionMode } from './permission.js';
import type { TaskStore, WorkItem } from './store.js';
import { WorkItemControlError } from './work-item-control.js';

export interface DelegationTargetAgent {
  id: string;
  name: string;
  engine: string;
  model?: string;
  permissionMode: UnifiedCockpitPermissionMode;
  projectIds: readonly string[];
  ready?: boolean;
}

export interface ChildTurnSettlement {
  /** 子会话轮次原始状态（review=正常完成、question/waiting=文本停轮提问、interrupted=中断/取消） */
  sessionState: 'review' | 'question' | 'waiting' | 'interrupted' | 'failed';
  conclusion?: string;
  error?: string;
  rateLimited?: boolean;
}

/**
 * 编排器与执行底座（LocalStageExecutor / Scheduler）的解耦边界，便于单测注入 mock。
 */
export interface DelegationRuntimeAdapter {
  /** 枚举当前驾驶舱已接入的本地 Agent */
  listAgents(projectId: string): DelegationTargetAgent[];
  /** 获取父会话当前运行上下文（工作区、基线、权限、轮次号、是否正在跑一轮） */
  getParentContext(parentWorkItemId: string): {
    parentStageId: string;
    parentAttempt: number;
    parentRoundNumber: number;
    parentAgentId: string;
    parentAgentLabel: string;
    parentPermissionMode: UnifiedCockpitPermissionMode;
    worktree: string;
    baseRef?: string;
    isRunningTurn: boolean;
    /** 当前存活父进程是否已注入协作环境（true=本轮就绪；false=下轮生效） */
    envReady?: boolean;
    /** 若父会话当前已打开但尚在运行未注入协作环境的旧 attempt，用于 UI 轻提示 */
    pendingRestartNotice?: string;
  } | undefined;
  /** 采集当前工作区快照 tree（非 Git 目录返回 undefined） */
  captureWorktreeTree(worktree: string): string | undefined;
  /** 计算两棵 tree（或 base..tree）之间的改动文件清单 */
  diffWorktreeFiles(worktree: string, fromRef: string, toTree: string): BriefingFile[];
  /** 可选严格版：git diff 失败时返回 undefined，供只读核验区分“零改动”与“无法核验” */
  diffWorktreeFilesStrict?(worktree: string, fromRef: string, toTree: string): BriefingFile[] | undefined;
  /** 可选：显式 --include-context 时生成父会话分层背景摘要 */
  buildParentContextBriefing?(parentWorkItemId: string): Promise<string | undefined> | string | undefined;
  /** 拉起新创建的协作子会话（共享 worktree，不注入协作环境变量） */
  startChildSession(delegation: DelegationRecord, worktree: string, initialPrompt: string): Promise<void> | void;
  /** 续接既有协作子会话发新复检提示（--continue） */
  continueChildSession(delegation: DelegationRecord, worktree: string, prompt: string): Promise<void> | void;
  /** 可选：将子会话运行时权限模式同步为主会话当前权限（含存活进程与已休眠记录） */
  syncChildPermissionMode?(delegation: DelegationRecord, permissionMode: UnifiedCockpitPermissionMode): Promise<void> | void;
  /** 中止运行中或排队中的子会话 */
  stopChildSession(delegation: DelegationRecord, reason: string): Promise<void> | void;
  /** 唤醒父会话（若父已休眠则自动走 pendingWakeup / resume），将回传包作为下一轮输入投递；deliveryKey 用于父 inbox 幂等去重 */
  wakeParentSession(parentWorkItemId: string, parentStageId: string, callbackMessage: string, batchDelegationIds: readonly string[], deliveryKey?: string): Promise<void> | void;
  /** 获取某父会话下所有子会话当前挂起的工具审批 / 显式交互提问 */
  listChildPendingApprovals(parentWorkItemId: string): DelegationPendingApproval[];
  /** 可选：获取子会话日志绝对路径（用于超长结论指针） */
  childLogPath?(delegation: DelegationRecord): string | undefined;
  /** 可选：获取活跃子会话最新 1-2 行步骤预览（供父对话内联卡片展示） */
  childLivePreview?(delegation: DelegationRecord): string | undefined;
  /** 可选：检查子会话在核心重启后当前最新状态 */
  inspectChildAfterRestart?(delegation: DelegationRecord): Promise<{ alive: boolean; settled?: ChildTurnSettlement }> | { alive: boolean; settled?: ChildTurnSettlement };
  /** 通知 SSE / 前端刷新父会话快照 */
  notifyParentChanged(parentWorkItemId: string, parentStageId: string): void;
  /** 全局进程治理里的子任务长时运行提醒阈值（分钟） */
  longRunRemindMinutes(): number;
}

interface AttachedParent {
  parentWorkItemId: string;
  parentStageId: string;
  attempt: number;
  collabDir: string;
  nonce: string;
  watcher: FileBoxHostWatcher;
}

function shortDelegationId(): string {
  return `d_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

function normalizeLoopFingerprint(targetAgentId: string, mode: DelegationMode, title: string, instruction: string): string {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  return `${targetAgentId}|${mode}|${norm(title).slice(0, 80)}|${norm(instruction).slice(0, 80)}`;
}

const MAX_IDENTICAL_DELEGATIONS_PER_CHAIN = 2; // 第 3 次完全重复派发触发红线 6 循环熔断
const MAX_CONSECUTIVE_CONTINUE_PER_DELEGATION = 3; // 同一子任务超过 3 次连续复检仍未收敛触发循环熔断

export class DelegationCoordinator {
  private readonly attached = new Map<string, AttachedParent>();
  private readonly activeChains = new Map<string, string>();
  private readonly wakingParents = new Set<string>();
  /** 红线 6：同链重复/循环委派触发的熔断提示（用户恢复或新链开始时自动解除） */
  private readonly loopBlockedByParent = new Map<string, { chainId: string; detail: string }>();
  private longRunTimer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    private readonly store: TaskStore,
    private readonly runtime: DelegationRuntimeAdapter,
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** 启动后台长时运行软提醒巡检（只提醒不硬杀，Q14） */
  startBackgroundSweep(intervalMs = 30_000): void {
    if (this.longRunTimer || this.stopped) return;
    this.longRunTimer = setInterval(() => {
      if (this.stopped) return;
      try {
        this.sweepLongRunning();
      } catch {
        // 核心或测试库关闭时自动停止后台巡检，避免数据库已关闭后抛未捕获异常
        this.stop();
      }
    }, intervalMs);
    this.longRunTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.longRunTimer) {
      clearInterval(this.longRunTimer);
      this.longRunTimer = undefined;
    }
    for (const entry of this.attached.values()) {
      entry.watcher.stop();
    }
    this.attached.clear();
  }

  /**
   * 为开启协作的父会话准备控制目录 File-Box 与本次 attempt 随机 nonce，并启动轮询监听。
   * 返回需注入到父 relay 的环境变量与 Codex writableRoots 目录。
   */
  attachParentSession(parentWorkItemId: string, parentStageId: string, attempt: number, existingNonce?: string): {
    collabDir: string;
    nonce: string;
    stageId: string;
  } {
    const prev = this.attached.get(parentStageId);
    if (prev && prev.attempt === attempt) {
      return { collabDir: prev.collabDir, nonce: prev.nonce, stageId: parentStageId };
    }
    if (prev) prev.watcher.stop();

    const collabDir = join(this.dataDir, 'local-control', parentStageId, 'collab-ipc');
    ensureCollabDir(collabDir);
    const nonce = existingNonce || randomBytes(24).toString('hex');
    const watcher = new FileBoxHostWatcher({
      dir: collabDir,
      expectedNonce: nonce,
      expectedStageId: parentStageId,
      pollMs: 40,
      handler: req => this.handleIpcRequest(parentWorkItemId, req),
    });
    watcher.start();
    this.attached.set(parentStageId, { parentWorkItemId, parentStageId, attempt, collabDir, nonce, watcher });
    return { collabDir, nonce, stageId: parentStageId };
  }

  detachParentSession(parentStageId: string, attempt?: number): void {
    const prev = this.attached.get(parentStageId);
    if (!prev) return;
    if (attempt !== undefined && prev.attempt !== attempt) return;
    prev.watcher.stop();
    this.attached.delete(parentStageId);
  }

  /** 供诊断与测试核查当前是否仍持有指定父阶段的 File-Box 监听 */
  isParentSessionAttached(parentStageId: string, attempt?: number): boolean {
    const prev = this.attached.get(parentStageId);
    if (!prev) return false;
    return attempt === undefined || prev.attempt === attempt;
  }

  /** 用户向父会话发出新的一条主动消息时开启新的协作链（重置单链 6 次额度计数） */
  beginUserChain(parentWorkItemId: string): string {
    const chainId = `ch_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
    this.activeChains.set(parentWorkItemId, chainId);
    this.loopBlockedByParent.delete(parentWorkItemId);
    const policy = this.effectivePolicy(parentWorkItemId);
    this.store.ensureDelegationChain(chainId, parentWorkItemId, policy.maxDelegationsPerChain);
    return chainId;
  }

  /** 归档或删除父会话时释放内存中的活跃协作链缓存 */
  clearActiveChain(parentWorkItemId: string): void {
    this.activeChains.delete(parentWorkItemId);
    this.loopBlockedByParent.delete(parentWorkItemId);
  }

  /** 获取当前父会话活跃协作链 ID（没有则按已有最新链或自动新建） */
  currentChainId(parentWorkItemId: string): string {
    const cached = this.activeChains.get(parentWorkItemId);
    if (cached) return cached;
    const latest = this.store.getLatestDelegationChain(parentWorkItemId);
    if (latest) {
      this.activeChains.set(parentWorkItemId, latest.chainId);
      return latest.chainId;
    }
    return this.beginUserChain(parentWorkItemId);
  }

  effectivePolicy(parentWorkItemId: string): SessionCollaborationPolicy {
    const parent = this.store.getWorkItem(parentWorkItemId);
    return normalizeCollaborationPolicy(parent?.collaboration);
  }

  /** 根据白名单与项目权限解析当前父会话可委派的本地 Agent 列表 */
  resolveAllowedAgents(parentWorkItemId: string): DelegationTargetAgent[] {
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (!parent || parent.parentWorkItemId) return [];
    const policy = normalizeCollaborationPolicy(parent.collaboration);
    const all = this.runtime.listAgents(parent.projectId).filter(a => a.ready !== false);
    if (!policy.allowedAgentIds || policy.allowedAgentIds.length === 0) return all;
    const allowed = new Set(policy.allowedAgentIds);
    for (const rev of policy.reviewers ?? []) allowed.add(rev.agentId);
    return all.filter(a => allowed.has(a.id));
  }

  /** 将 CLI 传入的 --to（精确 agentId 或引擎别名 codex/gpt/claude/agy/gemini）解析为目标 Agent */
  resolveTargetAgent(parentWorkItemId: string, rawTarget: string): DelegationTargetAgent | undefined {
    const allowed = this.resolveAllowedAgents(parentWorkItemId);
    const key = rawTarget.trim().toLowerCase();
    if (!key) return undefined;
    const exact = allowed.find(a => a.id.toLowerCase() === key);
    if (exact) return exact;
    const engineAlias =
      key === 'gpt' || key === 'codex' ? 'codex'
        : key === 'claude' || key === 'claude-code' ? 'claude-code'
          : key === 'gemini' || key === 'agy' || key === 'antigravity' ? 'agy'
            : key;
    return allowed.find(a => a.engine.toLowerCase() === engineAlias || a.name.toLowerCase() === key);
  }

  /** 主动消费某父会话控制目录下的待处理 IPC（供单测同步推进） */
  async flushParentIpc(parentStageId: string): Promise<void> {
    await this.attached.get(parentStageId)?.watcher.tick();
  }

  private async handleIpcRequest(parentWorkItemId: string, req: DelegationIpcRequest): Promise<Omit<DelegationIpcResponse, 'requestId'>> {
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (!parent || parent.archivedAt || parent.parentWorkItemId) {
      return { ok: false, code: 'PARENT_UNAVAILABLE', error: '父会话不可用或不支持嵌套委派' };
    }
    const policy = normalizeCollaborationPolicy(parent.collaboration);
    if (!policy.enabled) {
      return { ok: false, code: 'COLLAB_DISABLED', error: '当前会话尚未开启协作开关' };
    }

    if (req.action === 'agents') {
      const allowed = this.resolveAllowedAgents(parentWorkItemId);
      const agents = allowed.map(a => {
        const matchedIdx = policy.reviewers?.findIndex(r => r.agentId === a.id) ?? -1;
        const matchedSpec = matchedIdx >= 0 ? policy.reviewers?.[matchedIdx] : undefined;
        return {
          id: a.id,
          name: a.name,
          engine: a.engine,
          ...(a.model ? { defaultModel: a.model } : {}),
          permissionMode: a.permissionMode,
          ...(matchedSpec ? {
            preferredRole: matchedSpec.focus || (matchedIdx === 0 ? 'primary_reviewer' : `reviewer_${matchedIdx + 1}`),
            ...(matchedSpec.model ? { preferredModel: matchedSpec.model } : {}),
            ...(matchedSpec.effort ? { preferredEffort: matchedSpec.effort } : {}),
          } : {}),
        };
      });
      return {
        ok: true,
        data: {
          agents,
          policy: {
            strategy: policy.strategy,
            ...(policy.strategyScope ? { strategyScope: policy.strategyScope } : {}),
            maxDelegationsPerChain: policy.maxDelegationsPerChain,
            maxParallelReadonly: policy.maxParallelReadonly,
          },
        },
      };
    }

    if (req.action === 'status') {
      const params = req.params as DelegationIpcStatusParams | undefined;
      const list = this.store.listDelegationsForParent(parentWorkItemId);
      const filtered = params?.delegationId ? list.filter(d => d.id === params.delegationId) : list;
      return {
        ok: true,
        data: {
          delegations: filtered.map(d => ({
            id: d.id,
            targetAgentId: d.targetAgentId,
            targetEngine: d.targetEngine,
            targetModel: d.targetModel,
            mode: d.mode,
            title: d.title,
            status: d.status,
            continuedFromRun: d.continuedFromRun,
            deliveredToParent: d.deliveredToParent,
            conclusion: d.conclusion?.slice(0, 1000),
            error: d.error,
          })),
        },
      };
    }

    if (req.action === 'delegate') {
      return this.handleDelegateIpc(parent, policy, req.requestId, (req.params ?? {}) as DelegationIpcDelegateParams);
    }

    return { ok: false, code: 'UNKNOWN_ACTION', error: `不支持的协作动作：${String(req.action)}` };
  }

  private async handleDelegateIpc(
    parent: WorkItem,
    policy: SessionCollaborationPolicy,
    requestId: string,
    params: DelegationIpcDelegateParams,
  ): Promise<Omit<DelegationIpcResponse, 'requestId'>> {
    const task = typeof params.task === 'string' ? params.task.trim() : '';
    if (!task) return { ok: false, code: 'MISSING_TASK', error: '缺少委派任务说明（task）' };

    const ctx = this.runtime.getParentContext(parent.id);
    if (!ctx) return { ok: false, code: 'PARENT_CONTEXT_UNAVAILABLE', error: '无法获取父会话当前执行上下文' };

    const chainId = this.currentChainId(parent.id);

    // 1. 续接既有子会话（--continue <delegationId>）
    if (params.continueDelegationId) {
      const existing = this.store.getDelegation(params.continueDelegationId);
      if (!existing || existing.parentWorkItemId !== parent.id) {
        return { ok: false, code: 'NOT_FOUND', error: `未找到归属本会话的协作子任务：${params.continueDelegationId}` };
      }
      // 红线 6：同一子任务连续复检超过阈值仍未收敛时触发循环熔断（除非用户已显式放行）
      const activeLoopBlock = this.loopBlockedByParent.get(parent.id);
      if (
        existing.continuedFromRun >= MAX_CONSECUTIVE_CONTINUE_PER_DELEGATION
        && (!activeLoopBlock || activeLoopBlock.chainId === chainId)
      ) {
        const detail = `子任务「${existing.title}」已连续复检 ${existing.continuedFromRun} 次仍未收口，已触发循环委派熔断，等待用户确认是否继续`;
        this.loopBlockedByParent.set(parent.id, { chainId, detail });
        this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
        return { ok: false, code: 'LOOP_DETECTED', error: detail };
      }
      const prevAfterTree = existing.afterTree;
      const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
      // 子任务权限严格跟随主对话当前权限，不再被旧子任务或引擎默认值暗中降级
      const effectivePermissionMode = ctx.parentPermissionMode;
      let continuedRes;
      try {
        continuedRes = this.store.continueDelegationAtomic({
          delegationId: existing.id,
          parentWorkItemId: parent.id,
          parentStageId: ctx.parentStageId,
          parentAttempt: ctx.parentAttempt,
          parentRoundNumber: ctx.parentRoundNumber,
          chainId,
          maxLimit: policy.maxDelegationsPerChain,
          maxParallelReadonly: policy.maxParallelReadonly,
          instruction: task,
          requestedMode: params.mode,
          effectivePermissionMode,
          focusFiles: params.files,
          clientRequestId: requestId,
          actor: `agent:${ctx.parentAgentId}`,
          beforeTree,
        });
      } catch (error) {
        return this.formatStoreError(error);
      }
      if (continuedRes.continued) {
        const incrementalFiles = prevAfterTree && beforeTree && prevAfterTree !== beforeTree
          ? this.runtime.diffWorktreeFiles(ctx.worktree, prevAfterTree, beforeTree)
          : undefined;
        const prompt = buildChildContinuePrompt({
          delegationId: continuedRes.delegation.id,
          runNumber: continuedRes.delegation.continuedFromRun,
          instruction: task,
          mode: continuedRes.delegation.mode,
          focusFiles: params.files,
          incrementalFiles,
          prevTree: prevAfterTree,
        });
        try {
          await this.runtime.syncChildPermissionMode?.(continuedRes.delegation, effectivePermissionMode);
        } catch { /* best-effort permission sync before launch */ }
        await this.launchChild(continuedRes.delegation, ctx.worktree, prompt, true);
      }
      this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
      return {
        ok: true,
        data: {
          delegationId: continuedRes.delegation.id,
          continued: true,
          runNumber: continuedRes.delegation.continuedFromRun,
          targetAgentId: continuedRes.delegation.targetAgentId,
          targetEngine: continuedRes.delegation.targetEngine,
          mode: continuedRes.delegation.mode,
          status: this.store.getDelegation(continuedRes.delegation.id)?.status ?? 'running',
          chainUsed: continuedRes.chain.usedCount,
          chainLimit: continuedRes.chain.maxLimit,
          nextAction: '复检任务已派发至原校验子会话。若本轮不再派发其他子任务，请直接结束本轮等待底座自动回传复检结果。',
        },
      };
    }

    // 2. 新建协作子任务
    const rawTarget = typeof params.to === 'string' ? params.to.trim() : '';
    if (!rawTarget) return { ok: false, code: 'MISSING_TARGET', error: '首次委派必须指定目标 Agent（--to）' };
    const target = this.resolveTargetAgent(parent.id, rawTarget);
    if (!target) {
      const available = this.resolveAllowedAgents(parent.id).map(a => `${a.id}(${a.engine})`).join(', ');
      return {
        ok: false,
        code: 'TARGET_NOT_ALLOWED',
        error: `目标 "${rawTarget}" 不可用或不在协作白名单中。可用目标：${available || '无'}`,
      };
    }

    const mode: DelegationMode = params.mode === 'write' ? 'write' : 'readonly';
    const allAllowed = this.resolveAllowedAgents(parent.id);
    const matchedReviewer = policy.reviewers?.find(r => r.agentId === target.id)
      ?? policy.reviewers?.find(r => {
        const revAgent = allAllowed.find(a => a.id === r.agentId);
        return revAgent?.engine === target.engine;
      });
    const resolvedModel = params.model?.trim() && params.model.trim().toLowerCase() !== 'default'
      ? params.model.trim()
      : matchedReviewer?.model;
    const resolvedEffort = params.effort?.trim() && params.effort.trim().toLowerCase() !== 'default'
      ? params.effort.trim()
      : matchedReviewer?.effort;
    const triggerReason = typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim().slice(0, 160)
      : undefined;
    // 子任务权限严格跟随主对话当前权限（readonly 的写隔离由引擎只读沙箱/禁用写工具独立保障）
    const effectivePermissionMode = ctx.parentPermissionMode;
    const title = (params.title?.trim() || `${target.name} ${mode === 'readonly' ? '校验' : '协作'}：${task.split('\n')[0]}`).slice(0, 120);

    // 红线 6：同链同目标重复循环委派检测（避免失控死循环消耗额度）
    const candidateFingerprint = normalizeLoopFingerprint(target.id, mode, title, task);
    const sameChainRepeats = this.store
      .listDelegationsForParent(parent.id)
      .filter(d => d.chainId === chainId && normalizeLoopFingerprint(d.targetAgentId, d.mode, d.title, d.instruction) === candidateFingerprint);
    if (sameChainRepeats.length >= MAX_IDENTICAL_DELEGATIONS_PER_CHAIN) {
      const detail = `检测到对 ${target.name} 连续重复派发相同任务「${title}」（已重复 ${sameChainRepeats.length} 次），已触发循环委派熔断并交由用户确认`;
      this.loopBlockedByParent.set(parent.id, { chainId, detail });
      this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
      return { ok: false, code: 'LOOP_DETECTED', error: detail };
    }

    // 红线 6：自主发起的可写委派（mode === 'write'）启动前强制挂起，经用户确认后再拉起子会话
    const requireStartApproval = mode === 'write';
    const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
    const changedFiles = ctx.baseRef && beforeTree
      ? this.runtime.diffWorktreeFiles(ctx.worktree, ctx.baseRef, beforeTree)
      : undefined;
    const parentContextBriefing = params.includeContext && this.runtime.buildParentContextBriefing
      ? await this.runtime.buildParentContextBriefing(parent.id)
      : undefined;
    const delegationId = shortDelegationId();
    const childGoalPrompt = buildChildDelegationPrompt({
      delegationId,
      parentAgentLabel: ctx.parentAgentLabel,
      mode,
      title,
      instruction: task,
      worktree: ctx.worktree,
      baseRef: ctx.baseRef,
      changedFiles,
      focusFiles: params.files,
      parentContextBriefing,
    });

    let createdRes;
    try {
      createdRes = this.store.createDelegationAtomic({
        id: delegationId,
        parentWorkItemId: parent.id,
        parentStageId: ctx.parentStageId,
        parentAttempt: ctx.parentAttempt,
        parentRoundNumber: ctx.parentRoundNumber,
        chainId,
        maxLimit: policy.maxDelegationsPerChain,
        maxParallelReadonly: policy.maxParallelReadonly,
        targetAgentId: target.id,
        targetEngine: target.engine,
        ...(resolvedModel ? { targetModel: resolvedModel } : {}),
        ...(resolvedEffort ? { targetEffort: resolvedEffort } : {}),
        effectivePermissionMode,
        mode,
        title,
        instruction: task,
        ...(triggerReason ? { triggerReason } : {}),
        ...(requireStartApproval ? { requireStartApproval: true } : {}),
        focusFiles: params.files,
        includeParentContext: Boolean(params.includeContext),
        clientRequestId: requestId,
        actor: `agent:${ctx.parentAgentId}`,
        beforeTree,
        childGoalPrompt,
      });
    } catch (error) {
      return this.formatStoreError(error);
    }

    if (createdRes.created && !requireStartApproval) {
      await this.launchChild(createdRes.delegation, ctx.worktree, childGoalPrompt, false);
    }
    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);

    const latestDelegation = this.store.getDelegation(createdRes.delegation.id);
    return {
      ok: true,
      data: {
        delegationId: createdRes.delegation.id,
        targetAgentId: createdRes.delegation.targetAgentId,
        targetEngine: createdRes.delegation.targetEngine,
        ...(createdRes.delegation.targetModel ? { targetModel: createdRes.delegation.targetModel } : {}),
        ...(createdRes.delegation.targetEffort ? { targetEffort: createdRes.delegation.targetEffort } : {}),
        mode: createdRes.delegation.mode,
        effectivePermissionMode: createdRes.delegation.effectivePermissionMode,
        status: latestDelegation?.status ?? (requireStartApproval ? 'waiting_approval' : 'running'),
        ...(requireStartApproval ? { awaitingUserApproval: true } : {}),
        chainUsed: createdRes.chain.usedCount,
        chainLimit: createdRes.chain.maxLimit,
        nextAction: '子任务已受理并在后台运行。若本轮还需并发派发其他只读校验请继续调用；派发完毕后请直接结束本轮，等待底座自动回传结果唤醒你。',
      },
    };
  }

  private async launchChild(delegation: DelegationRecord, worktree: string, prompt: string, isContinue: boolean): Promise<void> {
    const startedAt = new Date(this.now()).toISOString();
    this.store.updateDelegation(delegation.id, { status: 'running', startedAt });
    try {
      if (isContinue) {
        await this.runtime.continueChildSession(delegation, worktree, prompt);
      } else {
        await this.runtime.startChildSession(delegation, worktree, prompt);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.onChildRoundSettled(delegation.childStageId, { sessionState: 'failed', error: `启动子会话失败：${msg}` });
    }
  }

  /** 用户在右侧协作工作台向已完结子会话手动追问时：恢复为运行中以便新一轮结束后刷新结论与改动统计（保持原 deliveredToParent 标记） */
  onManualChildInput(childStageId: string): void {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || delegation.status === 'cancelled') return;
    if (isTerminalDelegationStatus(delegation.status)) {
      const parentCtx = this.runtime.getParentContext(delegation.parentWorkItemId);
      const freshBeforeTree = parentCtx ? this.runtime.captureWorktreeTree(parentCtx.worktree) : undefined;
      this.store.updateDelegation(delegation.id, {
        status: 'running',
        ...(freshBeforeTree ? { beforeTree: freshBeforeTree } : {}),
        afterTree: null,
        readonlyBreachFiles: null,
        error: null,
        finishedAt: null,
      });
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    }
  }

  /** 子会话进入工具审批或显式交互提问（Q15：安全边界永远冒泡给人类） */
  onChildApprovalChanged(childStageId: string, hasPendingApproval: boolean): void {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || isTerminalDelegationStatus(delegation.status) || delegation.status === 'stop_unconfirmed') return;
    const nextStatus = hasPendingApproval ? 'waiting_approval' : 'running';
    if (delegation.status !== nextStatus) {
      this.store.updateDelegation(delegation.id, { status: nextStatus });
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    }
  }

  /** 子会话撞 429 且账号池无备用号（Q14：冒泡进等我，支持改派或重试） */
  onChildRateLimited(childStageId: string, detail: string): void {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || isTerminalDelegationStatus(delegation.status) || delegation.status === 'stop_unconfirmed') return;
    this.store.updateDelegation(delegation.id, { status: 'rate_limited', error: detail });
    this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
  }

  /** 子会话一轮结束（正常完成 / 文本提问 / 失败 / 取消）：执行事后快照核验与父会话唤醒屏障判定 */
  async onChildRoundSettled(childStageId: string, outcome: ChildTurnSettlement): Promise<void> {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || isTerminalDelegationStatus(delegation.status) || delegation.status === 'stop_unconfirmed') return;

    const finishedAt = new Date(this.now()).toISOString();
    if (outcome.rateLimited) {
      this.store.updateDelegation(delegation.id, {
        status: 'rate_limited',
        error: outcome.error || '子任务触发账号额度限流（429），且无可用备用账号',
      });
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
      return;
    }

    const parentCtx = this.runtime.getParentContext(delegation.parentWorkItemId);
    const afterTree = parentCtx ? this.runtime.captureWorktreeTree(parentCtx.worktree) : undefined;
    let diffVerified = false;
    let changed: BriefingFile[] = [];
    if (parentCtx && delegation.beforeTree && afterTree) {
      if (delegation.beforeTree === afterTree) {
        diffVerified = true;
      } else {
        try {
          const strict = this.runtime.diffWorktreeFilesStrict
            ? this.runtime.diffWorktreeFilesStrict(parentCtx.worktree, delegation.beforeTree, afterTree)
            : this.runtime.diffWorktreeFiles(parentCtx.worktree, delegation.beforeTree, afterTree);
          if (strict !== undefined) {
            diffVerified = true;
            changed = strict;
          }
        } catch {
          diffVerified = false;
        }
      }
    }
    const myStartMs = Date.parse(delegation.startedAt ?? delegation.createdAt);
    const myEndMs = this.now();
    const siblings = this.store.listDelegationsForParent(delegation.parentWorkItemId);
    const hasOverlappingSibling = siblings.some(other => {
      if (other.id === delegation.id) return false;
      const otherStartMs = Date.parse(other.startedAt ?? other.createdAt);
      const otherEndMs = other.finishedAt ? Date.parse(other.finishedAt) : Number.POSITIVE_INFINITY;
      return otherStartMs <= myEndMs && otherEndMs >= myStartMs;
    });
    let readonlyVerification: DelegationRecord['readonlyVerification'] | null = null;
    if (delegation.mode === 'readonly') {
      if (!diffVerified) {
        readonlyVerification = 'unverifiable';
      } else if (changed.length === 0) {
        readonlyVerification = 'clean';
      } else if (hasOverlappingSibling || parentCtx?.isRunningTurn) {
        readonlyVerification = 'shared_dirty';
      } else {
        readonlyVerification = 'breach';
      }
    }
    const readonlyBreachFiles = delegation.mode === 'readonly' && changed.length > 0
      ? changed.map(f => f.path)
      : null;

    let status: DelegationRecord['status'];
    let consecutiveFailures = 0;
    if (outcome.sessionState === 'failed') {
      status = 'failed';
      // 统计本链内同一目标的连续失败次数（Q14：连败 2 次进等我；按 chainSeq 排序避免 --continue 保留旧 createdAt 导致的错序）
      const prevInChain = this.store.listDelegationsForParent(delegation.parentWorkItemId)
        .filter(d => d.chainId === delegation.chainId && d.id !== delegation.id && d.targetAgentId === delegation.targetAgentId && isTerminalDelegationStatus(d.status))
        .sort((a, b) => a.chainSeq - b.chainSeq || a.id.localeCompare(b.id));
      const lastSameTarget = prevInChain.at(-1);
      const prevStreak = lastSameTarget
        ? (lastSameTarget.status === 'failed' ? lastSameTarget.consecutiveFailures : 0)
        : delegation.consecutiveFailures;
      consecutiveFailures = prevStreak + 1;
    } else if (outcome.sessionState === 'interrupted') {
      status = 'cancelled';
    } else if (outcome.sessionState === 'question' || outcome.sessionState === 'waiting') {
      // Q15：子会话文本停轮提问或漏写状态行，归类 needs_clarification 交父 Agent 自治处理
      status = 'needs_clarification';
    } else {
      status = 'completed';
    }

    this.store.updateDelegation(delegation.id, {
      status,
      afterTree: afterTree ?? null,
      changedFilesCount: changed.length,
      readonlyBreachFiles,
      readonlyVerification,
      conclusion: outcome.conclusion ?? null,
      error: outcome.error ?? null,
      consecutiveFailures,
      finishedAt,
    });

    this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    await this.maybeWakeParent(delegation.parentWorkItemId);
  }

  /** 将「仅本轮」协作策略绑定到正在消费它的父会话轮次（CD2-01） */
  bindCollaborationTurn(parentWorkItemId: string, attempt: number, roundNumber: number): SessionCollaborationPolicy | undefined {
    return this.store.bindCollaborationTurn(parentWorkItemId, { attempt, roundNumber });
  }

  /**
   * 检查并原子还原已消费的「仅本轮」协作策略（CD2-01）：
   * - 未发送绑定（turnBinding 为空）绝不提前还原；
   * - 父轮运行中或存在任何活跃/未交付子任务时绝不早退；
   * - 传入 forceStaleBefore 时，仅当既有绑定属于更早轮次且无挂起子任务才兜底清理。
   */
  maybeRevertTurnScopedStrategy(
    parentWorkItemId: string,
    opts?: { forceStaleBefore?: { attempt: number; roundNumber: number } },
  ): boolean {
    const policy = this.effectivePolicy(parentWorkItemId);
    if (!policy.enabled || policy.strategy === 'auto' || policy.strategyScope !== 'turn' || !policy.turnBinding) {
      return false;
    }
    if (this.store.listActiveDelegations(parentWorkItemId).length > 0) return false;
    if (this.store.listPendingDelegationDeliveries(parentWorkItemId).length > 0) return false;
    const undeliveredNonCancelled = this.store.listUndeliveredDelegations(parentWorkItemId)
      .filter(d => isTerminalDelegationStatus(d.status) && d.status !== 'cancelled');
    if (undeliveredNonCancelled.length > 0) return false;

    const ctx = this.runtime.getParentContext(parentWorkItemId);
    if (opts?.forceStaleBefore) {
      const bound = policy.turnBinding;
      const isOlderTurn = bound.attempt !== opts.forceStaleBefore.attempt
        || bound.roundNumber < opts.forceStaleBefore.roundNumber;
      if (!isOlderTurn) return false;
    } else if (ctx?.isRunningTurn) {
      return false;
    }

    const res = this.store.revertCollaborationAfterTurn(parentWorkItemId, 'core', { onlyIfBound: true });
    if (res.reverted && ctx) {
      this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
    }
    return res.reverted;
  }

  /** 父会话一轮结束时触发：先尝试唤醒待交付子任务，若无续跑则按需还原「仅本轮」策略 */
  async onParentRoundSettled(parentWorkItemId: string): Promise<void> {
    const woke = await this.maybeWakeParent(parentWorkItemId);
    if (!woke) {
      this.maybeRevertTurnScopedStrategy(parentWorkItemId);
    }
  }

  /**
   * 非阻塞唤醒屏障（核心不变量）：
   * 1. 父会话当前不能正处于活跃运行轮中（避免撞轮）；
   * 2. 该父会话当前活跃子任务数必须为 0（等待同轮并发子任务全部完成）；
   * 3. 存在未交付终态子任务，且未被用户暂停续跑、未触发连续失败>=2、未全被取消；
   * 4. 事务内原子将待交付记录标为 delivered_to_parent=1，保证严格唤醒一次。
   */
  async maybeWakeParent(parentWorkItemId: string): Promise<boolean> {
    if (this.wakingParents.has(parentWorkItemId)) return false;
    this.wakingParents.add(parentWorkItemId);
    try {
      const ctx = this.runtime.getParentContext(parentWorkItemId);
      if (!ctx || ctx.isRunningTurn) return false;

      // 先补投核心重启前已持久化但尚未确认送达的待投递批次（以稳定 batchKey 做父 inbox 幂等去重）
      let deliveredAny = false;
      const pendingBatches = this.store.listPendingDelegationDeliveries(parentWorkItemId);
      for (const batch of pendingBatches) {
        await this.runtime.wakeParentSession(
          batch.parentWorkItemId,
          ctx.parentStageId,
          batch.callbackMessage,
          batch.delegationIds,
          batch.batchKey,
        );
        this.store.confirmDelegationDeliveryBatch(batch.batchKey);
        this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
        deliveredAny = true;
      }

      const active = this.store.listActiveDelegations(parentWorkItemId);
      if (active.length > 0) return deliveredAny;

      const undelivered = this.store.listUndeliveredDelegations(parentWorkItemId)
        .filter(d => isTerminalDelegationStatus(d.status));
      if (undelivered.length === 0) return deliveredAny;

      const chainIdsToCheck = new Set<string>(undelivered.map(d => d.chainId));
      const latestChain = this.store.getLatestDelegationChain(parentWorkItemId);
      if (latestChain) chainIdsToCheck.add(latestChain.chainId);
      const cachedActiveChain = this.activeChains.get(parentWorkItemId);
      if (cachedActiveChain) chainIdsToCheck.add(cachedActiveChain);
      for (const cid of chainIdsToCheck) {
        if (this.store.getDelegationChain(cid)?.autoResumePaused) return deliveredAny;
      }

      // Q14：若存在同目标连续失败 >= 2 次，停止自动续跑进入「等我」
      if (undelivered.some(d => d.status === 'failed' && d.consecutiveFailures >= DEFAULT_CONSECUTIVE_FAILURE_LIMIT)) {
        this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
        return deliveredAny;
      }

      // 若全部待回传子任务均为手动取消，不再自动唤醒父会话（把控制权留给人）
      if (undelivered.every(d => d.status === 'cancelled')) {
        this.store.claimUndeliveredDelegationsForWakeup(parentWorkItemId, undelivered.map(d => d.id));
        this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
        return deliveredAny;
      }

      const agents = this.runtime.listAgents(this.store.getWorkItem(parentWorkItemId)?.projectId ?? '');
      const agentNameById = new Map(agents.map(a => [a.id, a.name]));
      const items: CallbackDelegationItem[] = undelivered.map(d => ({
        delegation: d,
        targetLabel: agentNameById.get(d.targetAgentId) ?? d.targetAgentId,
        changedFiles: d.mode === 'write' && d.beforeTree && d.afterTree && d.beforeTree !== d.afterTree
          ? this.runtime.diffWorktreeFiles(ctx.worktree, d.beforeTree, d.afterTree)
          : undefined,
        logPath: this.runtime.childLogPath?.(d),
      }));

      const callbackMessage = buildParentCallbackMessage(items);
      const batch = this.store.prepareDelegationDeliveryBatch({
        parentWorkItemId,
        parentStageId: ctx.parentStageId,
        delegationIds: undelivered.map(d => d.id),
        callbackMessage,
      });
      if (!batch) return deliveredAny;
      if (batch.status === 'delivered') {
        this.store.confirmDelegationDeliveryBatch(batch.batchKey);
        this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
        return true;
      }

      await this.runtime.wakeParentSession(
        parentWorkItemId,
        ctx.parentStageId,
        batch.callbackMessage,
        batch.delegationIds,
        batch.batchKey,
      );
      this.store.confirmDelegationDeliveryBatch(batch.batchKey);
      this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
      return true;
    } finally {
      this.wakingParents.delete(parentWorkItemId);
    }
  }

  /** 红线 6：用户批准或拒绝处于启动前确认状态的自主 write 委派（CD2-05） */
  async resolveStartApproval(
    delegationId: string,
    allow: boolean,
    reason?: string,
    actor = 'admin',
  ): Promise<DelegationRecord> {
    const res = this.store.resolveDelegationStartApproval(delegationId, { allow, reason, actor });
    const delegation = res.delegation;
    const ctx = this.runtime.getParentContext(delegation.parentWorkItemId);
    if (res.approved) {
      if (ctx) {
        const childPrompt = this.store.getWorkItem(delegation.childWorkItemId)?.goal ?? delegation.instruction;
        await this.launchChild(delegation, ctx.worktree, childPrompt, false);
        this.runtime.notifyParentChanged(delegation.parentWorkItemId, ctx.parentStageId);
      }
      return this.store.getDelegation(delegation.id) ?? delegation;
    }
    if (ctx) {
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, ctx.parentStageId);
    }
    const woke = await this.maybeWakeParent(delegation.parentWorkItemId);
    if (!woke) {
      this.maybeRevertTurnScopedStrategy(delegation.parentWorkItemId);
    }
    return this.store.getDelegation(delegation.id) ?? delegation;
  }

  /** 取消单个排队中或运行中（含停止未确认或待启动确认）的子任务 */
  async cancelDelegation(delegationId: string, reason = '用户取消子任务'): Promise<DelegationRecord> {
    const delegation = this.store.getDelegation(delegationId);
    if (!delegation) throw new WorkItemControlError(404, '协作子任务不存在');
    if (isTerminalDelegationStatus(delegation.status)) return delegation;
    const awaitingStartApproval = delegation.status === 'waiting_approval' && delegation.startApprovalStatus === 'pending';
    if (awaitingStartApproval) {
      this.store.stopChildDelegationWorkItem(delegation.childWorkItemId, reason);
    } else {
      try {
        await this.runtime.stopChildSession(delegation, reason);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const stopMsg = `停止未确认：${detail}`;
        this.store.updateDelegation(delegation.id, {
          status: 'stop_unconfirmed',
          error: stopMsg,
        });
        this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
        throw new WorkItemControlError(409, `STOP_UNCONFIRMED:${stopMsg}；已保留工作区占用，确认进程退出前不会放行新任务或归档/删除`);
      }
    }
    const updated = this.store.updateDelegation(delegation.id, {
      status: 'cancelled',
      error: reason,
      finishedAt: new Date(this.now()).toISOString(),
    })!;
    this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    const woke = await this.maybeWakeParent(delegation.parentWorkItemId);
    if (!woke) {
      this.maybeRevertTurnScopedStrategy(delegation.parentWorkItemId);
    }
    return updated;
  }

  /** 父会话被打断或用户确认停止所有活跃子任务时级联取消；任一子任务停机未确认时保留占用并阻断调用方 */
  async cancelActiveDelegationsForParent(parentWorkItemId: string, reason = '父会话已打断，级联取消子任务'): Promise<DelegationRecord[]> {
    const active = this.store.listActiveDelegations(parentWorkItemId);
    const stopped: DelegationRecord[] = [];
    const unconfirmed: Array<{ delegation: DelegationRecord; message: string }> = [];
    for (const d of active) {
      try {
        if (d.status === 'waiting_approval' && d.startApprovalStatus === 'pending') {
          this.store.stopChildDelegationWorkItem(d.childWorkItemId, reason);
        } else {
          await this.runtime.stopChildSession(d, reason);
        }
        const updated = this.store.updateDelegation(d.id, {
          status: 'cancelled',
          error: reason,
          finishedAt: new Date(this.now()).toISOString(),
        });
        if (updated) stopped.push(updated);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const stopMsg = `停止未确认：${detail}`;
        const marked = this.store.updateDelegation(d.id, {
          status: 'stop_unconfirmed',
          error: stopMsg,
        }) ?? d;
        unconfirmed.push({ delegation: marked, message: stopMsg });
      }
    }
    if (stopped.length > 0) {
      this.store.claimUndeliveredDelegationsForWakeup(parentWorkItemId, stopped.map(d => d.id));
    }
    if (stopped.length > 0 || unconfirmed.length > 0) {
      const ctx = this.runtime.getParentContext(parentWorkItemId);
      if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
    }
    if (unconfirmed.length > 0) {
      const summary = unconfirmed.map(u => `${u.delegation.title}（${u.message}）`).join('；');
      throw new WorkItemControlError(
        409,
        `STOP_UNCONFIRMED:仍有 ${unconfirmed.length} 个子任务停止未确认，已保留工作区占用，暂不继续后续操作：${summary}`,
      );
    }
    return stopped;
  }

  /** 子任务撞 429 或失败时，由用户一键改派到另一个已就绪本地 Agent 重新执行 */
  async reassignDelegation(delegationId: string, targetAgentId: string, targetModel?: string, targetEffort?: string): Promise<DelegationRecord> {
    const prev = this.store.getDelegation(delegationId);
    if (!prev) throw new WorkItemControlError(404, '协作子任务不存在');
    if (prev.status !== 'rate_limited' && prev.status !== 'failed' && prev.status !== 'cancelled') {
      throw new WorkItemControlError(409, '仅限流暂停、失败或已取消的子任务支持一键改派');
    }
    const parent = this.store.getWorkItem(prev.parentWorkItemId);
    const ctx = this.runtime.getParentContext(prev.parentWorkItemId);
    if (!parent || !ctx) throw new WorkItemControlError(409, '父会话不可用');
    const target = this.resolveTargetAgent(parent.id, targetAgentId);
    if (!target) throw new WorkItemControlError(409, `目标 Agent ${targetAgentId} 未就绪或不在允许列表内`);

    const policy = normalizeCollaborationPolicy(parent.collaboration);
    const matchedReviewer = policy.reviewers?.find(r => r.agentId === target.id);
    const resolvedModel = targetModel?.trim() && targetModel.trim().toLowerCase() !== 'default'
      ? targetModel.trim()
      : matchedReviewer?.model;
    const resolvedEffort = targetEffort?.trim() && targetEffort.trim().toLowerCase() !== 'default'
      ? targetEffort.trim()
      : matchedReviewer?.effort;
    const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
    const changedFiles = ctx.baseRef && beforeTree
      ? this.runtime.diffWorktreeFiles(ctx.worktree, ctx.baseRef, beforeTree)
      : undefined;
    const parentContextBriefing = prev.includeParentContext && this.runtime.buildParentContextBriefing
      ? await this.runtime.buildParentContextBriefing(parent.id)
      : undefined;
    const effectivePermissionMode = ctx.parentPermissionMode;
    const newId = shortDelegationId();
    const cancelReason = `已改派给 ${target.name}`;
    const childGoalPrompt = buildChildDelegationPrompt({
      delegationId: newId,
      parentAgentLabel: ctx.parentAgentLabel,
      mode: prev.mode,
      title: prev.title,
      instruction: prev.instruction,
      worktree: ctx.worktree,
      baseRef: ctx.baseRef,
      changedFiles,
      focusFiles: prev.focusFiles,
      parentContextBriefing,
    });
    // 先确认旧子进程已停止，再创建新委派；停机未确认时保留占用并拒绝改派
    try {
      await this.runtime.stopChildSession(prev, cancelReason);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const stopMsg = `停止未确认：${detail}`;
      this.store.updateDelegation(prev.id, {
        status: 'stop_unconfirmed',
        error: stopMsg,
      });
      this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
      throw new WorkItemControlError(409, `STOP_UNCONFIRMED:无法确认原子任务已退出，拒绝改派以保护工作区：${stopMsg}`);
    }
    const reassigned = this.store.reassignDelegationAtomic({
      previousDelegationId: prev.id,
      newDelegationId: newId,
      parentWorkItemId: parent.id,
      parentStageId: ctx.parentStageId,
      parentAttempt: ctx.parentAttempt,
      parentRoundNumber: Math.max(prev.parentRoundNumber, ctx.parentRoundNumber),
      maxLimit: policy.maxDelegationsPerChain,
      maxParallelReadonly: policy.maxParallelReadonly,
      targetAgentId: target.id,
      targetEngine: target.engine,
      ...(resolvedModel ? { targetModel: resolvedModel } : {}),
      ...(resolvedEffort ? { targetEffort: resolvedEffort } : {}),
      effectivePermissionMode,
      cancelReason,
      clientRequestId: `reassign_${prev.id}_${Date.now()}`,
      actor: 'admin',
      beforeTree,
      childGoalPrompt,
    });
    await this.launchChild(reassigned.delegation, ctx.worktree, childGoalPrompt, false);
    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    return this.store.getDelegation(reassigned.delegation.id)!;
  }

  /**
   * 人类从驾驶舱一键补派只读校验/双引擎复核（用于漏检兜底或单引擎完成后补做 SOTA 模型复核）。
   * 自动复用共享工作区、指定强模型与推理强度、流式子会话透视及 `[协作回传]` 闭环。
   */
  async dispatchManualDelegations(
    parentWorkItemId: string,
    input: {
      preset?: 'verify' | 'dual_review';
      targetAgentId?: string;
      targetModel?: string;
      targetEffort?: string;
      mode?: DelegationMode;
      title?: string;
      task?: string;
      roundNumber?: number;
      includeContext?: boolean;
    },
  ): Promise<{ delegations: DelegationRecord[]; collaboration: SessionCollaborationState }> {
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (!parent || parent.template !== 'session' || parent.parentWorkItemId) {
      throw new WorkItemControlError(409, '仅本机驾驶舱主会话支持补派协作校验');
    }
    const ctx = this.runtime.getParentContext(parent.id);
    if (!ctx) throw new WorkItemControlError(409, '无法获取主会话工作区上下文');
    const policy = normalizeCollaborationPolicy(parent.collaboration);
    const allReady = this.runtime.listAgents(parent.projectId).filter(a => a.ready !== false);
    if (allReady.length === 0) throw new WorkItemControlError(409, '当前项目暂无可用本机 Agent');

    const pickHetero = (excludeIds: Set<string>): DelegationTargetAgent | undefined =>
      allReady.find(a => !excludeIds.has(a.id) && a.id !== ctx.parentAgentId)
      ?? allReady.find(a => !excludeIds.has(a.id))
      ?? allReady[0];

    interface PlannedDispatch {
      target: DelegationTargetAgent;
      model?: string;
      effort?: string;
      mode: DelegationMode;
      title: string;
      task: string;
    }

    const plans: PlannedDispatch[] = [];
    if (input.targetAgentId) {
      const target = allReady.find(a => a.id === input.targetAgentId);
      if (!target) throw new WorkItemControlError(409, `目标 Agent ${input.targetAgentId} 不可用`);
      const matched = policy.reviewers?.find(r => r.agentId === target.id);
      const model = input.targetModel?.trim() && input.targetModel.trim().toLowerCase() !== 'default'
        ? input.targetModel.trim()
        : matched?.model;
      const effort = input.targetEffort?.trim() && input.targetEffort.trim().toLowerCase() !== 'default'
        ? input.targetEffort.trim()
        : matched?.effort;
      const mode: DelegationMode = input.mode === 'write' ? 'write' : 'readonly';
      plans.push({
        target,
        model,
        effort,
        mode,
        title: (input.title?.trim() || `${target.name} 兜底校验`).slice(0, 120),
        task: (input.task?.trim() || '请对当前工作区最新改动与主会话本轮结论进行严格只读兜底校验：重点核查逻辑正确性、空值/并发/异常边界、回归风险与测试覆盖，输出明确的问题清单与修复建议。'),
      });
    } else if (input.preset === 'dual_review') {
      const used = new Set<string>();
      const defaults = [
        { focus: '边界正确性与回归审查', task: '重点检查空值/并发/异常路径、状态机一致性、边界条件与回归测试覆盖，输出清晰的问题清单与修复建议。' },
        { focus: '架构设计与可维护性审查', task: '重点检查模块职责边界、接口一致性、冗余复杂度、安全风险与可读性，输出清晰的问题清单与重构建议。' },
      ];
      for (let i = 0; i < 2; i++) {
        const spec = policy.reviewers?.[i];
        const target = (spec ? allReady.find(a => a.id === spec.agentId) : undefined) ?? pickHetero(used);
        if (!target) break;
        used.add(target.id);
        const focus = spec?.focus || defaults[i].focus;
        plans.push({
          target,
          model: spec?.model,
          effort: spec?.effort,
          mode: 'readonly',
          title: focus.slice(0, 120),
          task: defaults[i].task,
        });
      }
    } else {
      const spec = policy.reviewers?.[0];
      const target = (spec ? allReady.find(a => a.id === spec.agentId) : undefined) ?? pickHetero(new Set());
      if (!target) throw new WorkItemControlError(409, '未找到可用的兜底校验引擎');
      plans.push({
        target,
        model: spec?.model,
        effort: spec?.effort,
        mode: 'readonly',
        title: (input.title?.trim() || spec?.focus || `${target.name} 兜底校验`).slice(0, 120),
        task: (input.task?.trim() || '请对当前工作区最新改动与主会话本轮结论进行严格只读兜底校验：重点核查逻辑正确性、空值/并发/异常边界、回归风险与测试覆盖，输出明确的问题清单与修复建议。'),
      });
    }

    if (plans.length === 0) throw new WorkItemControlError(409, '无法构建补派校验计划');

    const chainId = this.currentChainId(parent.id);
    const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
    const changedFiles = ctx.baseRef && beforeTree
      ? this.runtime.diffWorktreeFiles(ctx.worktree, ctx.baseRef, beforeTree)
      : undefined;
    const includeContext = input.includeContext !== false;
    const parentContextBriefing = includeContext && this.runtime.buildParentContextBriefing
      ? await this.runtime.buildParentContextBriefing(parent.id)
      : undefined;
    const roundNumber = Number.isInteger(input.roundNumber) && input.roundNumber! > 0
      ? input.roundNumber!
      : ctx.parentRoundNumber;

    const created: DelegationRecord[] = [];
    for (let idx = 0; idx < plans.length; idx++) {
      const plan = plans[idx];
      const delegationId = shortDelegationId();
      const effectivePermissionMode = ctx.parentPermissionMode;
      const childGoalPrompt = buildChildDelegationPrompt({
        delegationId,
        parentAgentLabel: ctx.parentAgentLabel,
        mode: plan.mode,
        title: plan.title,
        instruction: plan.task,
        worktree: ctx.worktree,
        baseRef: ctx.baseRef,
        changedFiles,
        parentContextBriefing,
      });
      const res = this.store.createDelegationAtomic({
        id: delegationId,
        parentWorkItemId: parent.id,
        parentStageId: ctx.parentStageId,
        parentAttempt: ctx.parentAttempt,
        parentRoundNumber: roundNumber,
        chainId,
        maxLimit: policy.maxDelegationsPerChain,
        maxParallelReadonly: policy.maxParallelReadonly,
        targetAgentId: plan.target.id,
        targetEngine: plan.target.engine,
        ...(plan.model ? { targetModel: plan.model } : {}),
        ...(plan.effort ? { targetEffort: plan.effort } : {}),
        effectivePermissionMode,
        mode: plan.mode,
        title: plan.title,
        instruction: plan.task,
        includeParentContext: includeContext,
        clientRequestId: `manual_dispatch_${Date.now()}_${idx}_${randomBytes(3).toString('hex')}`,
        actor: 'admin',
        beforeTree,
        childGoalPrompt,
      });
      if (res.created) {
        await this.launchChild(res.delegation, ctx.worktree, childGoalPrompt, false);
      }
      created.push(this.store.getDelegation(res.delegation.id) ?? res.delegation);
    }

    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    return {
      delegations: created,
      collaboration: this.buildCollaborationState(parent.id),
    };
  }

  /** 暂停或恢复自动续跑（Q12：恢复时若子任务已跑完则立即唤醒父会话） */
  async setAutoResumePaused(parentWorkItemId: string, paused: boolean): Promise<SessionCollaborationState> {
    const chainId = this.currentChainId(parentWorkItemId);
    this.store.setDelegationChainPaused(chainId, paused);
    if (!paused) {
      this.loopBlockedByParent.delete(parentWorkItemId);
    }
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
    if (!paused) {
      await this.maybeWakeParent(parentWorkItemId);
    }
    return this.buildCollaborationState(parentWorkItemId);
  }

  /** 触达单链委派上限后一键追加额度（Q9），可选立即唤醒父会话继续 */
  async extendChainLimit(parentWorkItemId: string, delta = 6, resumeNow = true): Promise<SessionCollaborationState> {
    const chainId = this.currentChainId(parentWorkItemId);
    const updatedChain = this.store.extendDelegationChainLimit(chainId, delta);
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    if (ctx) {
      this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
      if (resumeNow && !ctx.isRunningTurn && this.store.listActiveDelegations(parentWorkItemId).length === 0) {
        const wokePending = await this.maybeWakeParent(parentWorkItemId);
        if (!wokePending) {
          await this.runtime.wakeParentSession(
            parentWorkItemId,
            ctx.parentStageId,
            `[协作额度已追加] 用户已将本次协作上限提升至 ${updatedChain.maxLimit} 次（当前已用 ${updatedChain.usedCount} 次），请继续推进未完成的协作与任务。`,
            [],
          );
        }
      }
    }
    return this.buildCollaborationState(parentWorkItemId);
  }

  /**
   * 主会话切换权限模式后，实时同步该主会话下所有未取消子任务的权限档位与运行时模式。
   */
  async syncChildPermissionsFromParent(
    parentWorkItemId: string,
    parentPermissionMode: UnifiedCockpitPermissionMode,
  ): Promise<number> {
    const targets = this.store.syncChildDelegationsPermissionMode(parentWorkItemId, parentPermissionMode);
    if (targets.length === 0) return 0;
    for (const d of targets) {
      try {
        await this.runtime.syncChildPermissionMode?.(d, parentPermissionMode);
      } catch {
        // 单个子会话已退出或暂不可切换时不阻塞其余子任务同步
      }
    }
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
    return targets.length;
  }

  /** 周期巡检活跃子任务，超过阈值仅标记提醒一次（不硬杀，Q14） */
  sweepLongRunning(): DelegationRecord[] {
    if (this.stopped) return [];
    const globalRemindMins = this.runtime.longRunRemindMinutes();
    const reminded: DelegationRecord[] = [];
    const nowMs = this.now();
    for (const d of this.store.listActiveDelegations()) {
      if (d.status !== 'running' || !d.startedAt || d.longRunRemindedAt) continue;
      const parent = this.store.getWorkItem(d.parentWorkItemId);
      const policy = this.effectivePolicy(d.parentWorkItemId);
      const mins = parent?.collaboration?.longRunRemindMinutes !== undefined
        ? policy.longRunRemindMinutes
        : globalRemindMins;
      if (mins <= 0) continue;
      const elapsedMs = nowMs - Date.parse(d.startedAt);
      if (Number.isFinite(elapsedMs) && elapsedMs >= mins * 60_000) {
        const updated = this.store.updateDelegation(d.id, { longRunRemindedAt: new Date(nowMs).toISOString() });
        if (updated) {
          reminded.push(updated);
          this.runtime.notifyParentChanged(d.parentWorkItemId, d.parentStageId);
        }
      }
    }
    return reminded;
  }

  /** 核心重启对账：检查所有未终态或未交付的委派记录，接回存活子进程或补触发幂等唤醒 */
  async reconcileOnStartup(): Promise<void> {
    const parentsToCheck = new Set<string>();
    const seenIds = new Set<string>();
    const candidates = [
      ...this.store.listActiveDelegations(),
      ...this.store.listUndeliveredDelegations(),
    ].filter(d => {
      if (seenIds.has(d.id)) return false;
      seenIds.add(d.id);
      return true;
    });
    for (const batch of this.store.listPendingDelegationDeliveries()) {
      parentsToCheck.add(batch.parentWorkItemId);
    }
    for (const boundParent of this.store.listWorkItemsWithBoundCollaborationTurn()) {
      parentsToCheck.add(boundParent.id);
    }
    for (const d of candidates) {
      parentsToCheck.add(d.parentWorkItemId);
      // 红线 6：尚未启动、等待人类确认的自主 write 委派，核心重启后继续保持 waiting_approval 等待拍板
      if (d.status === 'waiting_approval' && d.startApprovalStatus === 'pending') {
        continue;
      }
      if (isActiveDelegationStatus(d.status) && this.runtime.inspectChildAfterRestart) {
        const inspected = await this.runtime.inspectChildAfterRestart(d);
        if (!inspected.alive) {
          if (d.status === 'stop_unconfirmed') {
            this.store.updateDelegation(d.id, {
              status: 'cancelled',
              error: d.error ? `${d.error}（核心重启后已确认进程退出）` : '核心重启后已确认进程退出',
              finishedAt: new Date(this.now()).toISOString(),
            });
          } else {
            await this.onChildRoundSettled(d.childStageId, inspected.settled ?? {
              sessionState: 'failed',
              error: '核心重启时子会话进程已退出',
            });
          }
        } else if (d.status === 'queued') {
          this.store.updateDelegation(d.id, {
            status: 'running',
            startedAt: d.startedAt ?? new Date(this.now()).toISOString(),
          });
        }
      }
    }
    for (const parentId of parentsToCheck) {
      const woke = await this.maybeWakeParent(parentId);
      if (!woke) {
        this.maybeRevertTurnScopedStrategy(parentId);
      }
    }
  }

  /** 合并运行中子会话待批工具审批与红线 6 启动前自主 write 确认卡片 */
  private collectPendingApprovals(
    parentWorkItemId: string,
    activeDelegations: readonly DelegationRecord[],
  ): DelegationPendingApproval[] {
    const writeStartCards: DelegationPendingApproval[] = activeDelegations
      .filter(d => d.status === 'waiting_approval' && d.startApprovalStatus === 'pending')
      .map(d => {
        const focusText = d.focusFiles?.length ? `（涉及：${d.focusFiles.slice(0, 4).join('、')}${d.focusFiles.length > 4 ? '…' : ''}）` : '';
        const detail = `${d.instruction.replace(/\s+/g, ' ').trim().slice(0, 260)}${focusText}`;
        return {
          delegationId: d.id,
          childStageId: d.childStageId,
          childWorkItemId: d.childWorkItemId,
          targetAgentId: d.targetAgentId,
          targetEngine: d.targetEngine,
          title: d.title,
          approvalId: `write_start:${d.id}`,
          tool: 'write_delegation',
          detail,
          kind: 'write_delegation' as const,
          safetyHits: [{
            code: 'write_delegation' as const,
            label: '可写委派确认',
            reason: d.triggerReason
              ? `主 Agent 自主请求委派修改代码（${d.triggerReason}）`
              : '主 Agent 自主请求委派子 Agent 直接修改工作区代码',
            matchedTarget: d.title,
          }],
          createdAt: d.createdAt,
        };
      });
    const runtimeApprovals = activeDelegations.some(d => !(d.status === 'waiting_approval' && d.startApprovalStatus === 'pending'))
      ? (this.runtime.listChildPendingApprovals?.(parentWorkItemId) ?? [])
      : [];
    return [...writeStartCards, ...runtimeApprovals];
  }

  /** 构造挂入侧栏未选中会话的轻量协作摘要：只保留状态、计数、阻塞与待审批摘要，不读取子日志预览、不携带长正文 */
  buildCollaborationSummary(parentWorkItemId: string, preloaded?: {
    workItem?: WorkItem;
    delegations?: DelegationRecord[];
    latestChain?: DelegationChainState;
    chainsById?: ReadonlyMap<string, DelegationChainState>;
  }): SessionCollaborationState {
    const policy = preloaded?.workItem
      ? normalizeCollaborationPolicy(preloaded.workItem.collaboration)
      : this.effectivePolicy(parentWorkItemId);
    const delegations = preloaded?.delegations ?? this.store.listDelegationsForParent(parentWorkItemId);
    const latestChain = preloaded && 'latestChain' in preloaded
      ? preloaded.latestChain
      : this.store.getLatestDelegationChain(parentWorkItemId);
    const activeChainId = this.activeChains.get(parentWorkItemId) ?? latestChain?.chainId;
    const lookupChain = (cid: string): DelegationChainState | undefined => {
      if (latestChain && latestChain.chainId === cid) return latestChain;
      if (preloaded?.chainsById?.has(cid)) return preloaded.chainsById.get(cid);
      return this.store.getDelegationChain(cid);
    };
    const chain = activeChainId ? lookupChain(activeChainId) : latestChain;
    const activeDelegations = delegations.filter(d => isActiveDelegationStatus(d.status));
    const undeliveredTerminal = delegations.filter(d => !d.deliveredToParent && isTerminalDelegationStatus(d.status));
    const anyUndeliveredPaused = undeliveredTerminal.some(d => lookupChain(d.chainId)?.autoResumePaused);
    const isPaused = Boolean(chain?.autoResumePaused || anyUndeliveredPaused);
    const waitingForDelegations = activeDelegations.length > 0 || (undeliveredTerminal.length > 0 && !isPaused);

    let blockedReason: DelegationBlockedReason | undefined;
    let blockedDetail: string | undefined;
    const stopUnconfirmed = activeDelegations.find(d => d.status === 'stop_unconfirmed');
    const rateLimited = activeDelegations.find(d => d.status === 'rate_limited');
    const repeatedFailure = undeliveredTerminal.find(d => d.status === 'failed' && d.consecutiveFailures >= DEFAULT_CONSECUTIVE_FAILURE_LIMIT);
    const loopBlock = this.loopBlockedByParent.get(parentWorkItemId);
    const activeLoopBlock = loopBlock && (!chain || loopBlock.chainId === chain.chainId) ? loopBlock : undefined;
    if (stopUnconfirmed) {
      blockedReason = 'stop_unconfirmed';
      blockedDetail = stopUnconfirmed.error || `子任务「${stopUnconfirmed.title}」停止未确认`;
    } else if (rateLimited) {
      blockedReason = 'rate_limited';
      blockedDetail = rateLimited.error || `子任务「${rateLimited.title}」遇到 429 额度受限`;
    } else if (repeatedFailure) {
      blockedReason = 'consecutive_failures';
      blockedDetail = `子任务「${repeatedFailure.title}」连续失败 ${repeatedFailure.consecutiveFailures} 次`;
    } else if (activeLoopBlock) {
      blockedReason = 'loop_detected';
      blockedDetail = activeLoopBlock.detail;
    } else if (chain && chain.usedCount >= chain.maxLimit && activeDelegations.length === 0) {
      blockedReason = 'limit_reached';
      blockedDetail = `本次协作链已用完上限（${chain.usedCount}/${chain.maxLimit}）`;
    }

    const pendingApprovals = this.collectPendingApprovals(parentWorkItemId, activeDelegations);

    // 侧栏仅需子任务元数据（id/status/title/targetAgentId/readonlyBreachFiles 等），裁掉大段 instruction/conclusion 正文
    const compactDelegations = delegations.map(({ conclusion: _c, instruction: _i, livePreview: _p, ...rest }) => ({
      ...rest,
      instruction: '',
    }));

    return {
      policy,
      ...(chain ? { activeChainId: chain.chainId } : {}),
      activeChainUsed: chain?.usedCount ?? 0,
      activeChainLimit: chain?.maxLimit ?? policy.maxDelegationsPerChain,
      waitingForDelegations,
      autoResumePaused: isPaused,
      ...(blockedReason ? { blockedReason, blockedDetail } : {}),
      ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
      delegations: compactDelegations,
    };
  }

  /** 批量构造首页侧栏的轻量协作摘要，将 N×4 SQL 查询压缩为固定 2~3 次批量查询 */
  buildCollaborationSummariesBatch(workItems: readonly WorkItem[]): Map<string, SessionCollaborationState> {
    const result = new Map<string, SessionCollaborationState>();
    const topLevel = workItems.filter(w => !w.parentWorkItemId);
    if (!topLevel.length) return result;
    const ids = topLevel.map(w => w.id);
    const delegationsByParent = this.store.listDelegationsByParentIds(ids);
    const eligible = topLevel.filter(w => Boolean(w.collaboration) || (delegationsByParent.get(w.id)?.length ?? 0) > 0);
    if (!eligible.length) return result;
    const eligibleIds = eligible.map(w => w.id);
    const latestChains = this.store.listLatestDelegationChainsByParentIds(eligibleIds);
    const extraChainIds: string[] = [];
    for (const w of eligible) {
      const latest = latestChains.get(w.id);
      const activeCid = this.activeChains.get(w.id);
      if (activeCid && activeCid !== latest?.chainId) extraChainIds.push(activeCid);
      const list = delegationsByParent.get(w.id) ?? [];
      for (const d of list) {
        if (!d.deliveredToParent && isTerminalDelegationStatus(d.status) && d.chainId !== latest?.chainId) {
          extraChainIds.push(d.chainId);
        }
      }
    }
    const extraChains = extraChainIds.length ? this.store.listDelegationChainsByIds(extraChainIds) : undefined;
    for (const w of eligible) {
      result.set(w.id, this.buildCollaborationSummary(w.id, {
        workItem: w,
        delegations: delegationsByParent.get(w.id) ?? [],
        latestChain: latestChains.get(w.id),
        chainsById: extraChains,
      }));
    }
    return result;
  }

  /** 构造挂入 LocalCockpitSession.collaboration 的运行时聚合状态 */
  buildCollaborationState(parentWorkItemId: string, preloaded?: { workItem?: WorkItem; delegations?: DelegationRecord[] }): SessionCollaborationState {
    const policy = preloaded?.workItem
      ? normalizeCollaborationPolicy(preloaded.workItem.collaboration)
      : this.effectivePolicy(parentWorkItemId);
    const delegations = preloaded?.delegations ?? this.store.listDelegationsForParent(parentWorkItemId);
    const latestChain = this.store.getLatestDelegationChain(parentWorkItemId);
    const activeChainId = this.activeChains.get(parentWorkItemId) ?? latestChain?.chainId;
    const chain = activeChainId
      ? (latestChain && latestChain.chainId === activeChainId ? latestChain : this.store.getDelegationChain(activeChainId))
      : latestChain;
    const activeDelegations = delegations.filter(d => isActiveDelegationStatus(d.status));
    const undeliveredTerminal = delegations.filter(d => !d.deliveredToParent && isTerminalDelegationStatus(d.status));
    const anyUndeliveredPaused = undeliveredTerminal.some(d =>
      (chain && d.chainId === chain.chainId ? chain : this.store.getDelegationChain(d.chainId))?.autoResumePaused,
    );
    const isPaused = Boolean(chain?.autoResumePaused || anyUndeliveredPaused);
    const waitingForDelegations = activeDelegations.length > 0 || (undeliveredTerminal.length > 0 && !isPaused);

    let blockedReason: DelegationBlockedReason | undefined;
    let blockedDetail: string | undefined;
    const stopUnconfirmed = activeDelegations.find(d => d.status === 'stop_unconfirmed');
    const rateLimited = activeDelegations.find(d => d.status === 'rate_limited');
    const repeatedFailure = undeliveredTerminal.find(d => d.status === 'failed' && d.consecutiveFailures >= DEFAULT_CONSECUTIVE_FAILURE_LIMIT);
    const loopBlock = this.loopBlockedByParent.get(parentWorkItemId);
    const activeLoopBlock = loopBlock && (!chain || loopBlock.chainId === chain.chainId) ? loopBlock : undefined;
    if (stopUnconfirmed) {
      blockedReason = 'stop_unconfirmed';
      blockedDetail = stopUnconfirmed.error || `子任务「${stopUnconfirmed.title}」停止未确认，工作区占用已保留，请重试停止或排查残留进程`;
    } else if (rateLimited) {
      blockedReason = 'rate_limited';
      blockedDetail = rateLimited.error || `子任务「${rateLimited.title}」遇到 429 额度受限，可一键改派其他引擎`;
    } else if (repeatedFailure) {
      blockedReason = 'consecutive_failures';
      blockedDetail = `子任务「${repeatedFailure.title}」连续失败 ${repeatedFailure.consecutiveFailures} 次：${repeatedFailure.error || '未知错误'}`;
    } else if (activeLoopBlock) {
      blockedReason = 'loop_detected';
      blockedDetail = activeLoopBlock.detail;
    } else if (chain && chain.usedCount >= chain.maxLimit && activeDelegations.length === 0) {
      blockedReason = 'limit_reached';
      blockedDetail = `本次协作链已用完上限（${chain.usedCount}/${chain.maxLimit}），可一键追加额度继续`;
    }

    const pendingApprovals = this.collectPendingApprovals(parentWorkItemId, activeDelegations);
    const ctx = this.runtime.getParentContext(parentWorkItemId);

    const enrichedDelegations = delegations.map(d => {
      if (!isActiveDelegationStatus(d.status)) return d;
      const preview = this.runtime.childLivePreview?.(d);
      return preview ? { ...d, livePreview: preview } : d;
    });

    return {
      policy,
      ...(chain ? { activeChainId: chain.chainId } : {}),
      activeChainUsed: chain?.usedCount ?? 0,
      activeChainLimit: chain?.maxLimit ?? policy.maxDelegationsPerChain,
      waitingForDelegations,
      autoResumePaused: isPaused,
      ...(blockedReason ? { blockedReason, blockedDetail } : {}),
      ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
      delegations: enrichedDelegations,
      ...(ctx?.envReady !== undefined ? { envReady: ctx.envReady } : {}),
      ...(ctx?.pendingRestartNotice ? { pendingRestartNotice: ctx.pendingRestartNotice } : {}),
    };
  }

  private formatStoreError(error: unknown): Omit<DelegationIpcResponse, 'requestId'> {
    const raw = error instanceof Error ? error.message : String(error);
    const colon = /^([A-Z0-9_]+):(.*)$/.exec(raw);
    if (colon) {
      return { ok: false, code: colon[1], error: colon[2].trim() };
    }
    return { ok: false, code: error instanceof WorkItemControlError ? `HTTP_${error.status}` : 'DELEGATION_ERROR', error: raw };
  }
}
