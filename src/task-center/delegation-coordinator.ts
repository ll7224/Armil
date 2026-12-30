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
import { RECEIPT_OVERWRITE_RULE, assessDelivery, evaluateDelivery, pendingUserRequest, reviewEvidence, reviewRequirement, reviewSlotKey, unresolvedFindings } from './collaboration-delivery.js';
import type { CollabBrainStore } from './collab-brain-store.js';
import type { CollabDreamRunner } from './collab-dream-runner.js';
import { rankRoutesWithBrainStats, routeCollaborationTurn, type TurnRoutingDecision } from './collab-router.js';
import {
  attributeCollaborationEpisode,
  buildRouteStatKey,
  detectNaturalLanguageCorrection,
  updateRouteStatEwma,
} from './collab-telemetry.js';
import { allowedAgent, allowedRoute, choices, matchesLocks, confirmRoute, affected, decideRelay, handled, summarizeChainExecution, type ChainExecutionSummary, type TaskCommand, type CollaborationTask, type Route, type RouteLock } from './collaboration-v3.js';
import {
  buildCollaborationPlanRecord,
  buildPlanDecisionWakeupMessage,
  DeliverIpcSchema,
  evaluatePlanRiskGate,
  PlanStepIpcSchema,
  PlanSubmitIpcSchema,
  sanitizeDeliveryBranchName,
  validatePlanChallengeEvidence,
  type CollaborationDeliveryReport,
  type CollaborationLifecycleState,
  type PlanDecisionInput,
} from './collaboration-v4.js';
import { randomBytes } from 'node:crypto';
import { performanceEnabled } from './interactive-performance.js';
import { join } from 'node:path';
import {
  DEFAULT_CONSECUTIVE_FAILURE_LIMIT,
  collaborationPolicySignature,
  isActiveDelegationStatus,
  isTerminalDelegationStatus,
  normalizeCollaborationPolicy,
  type CollaborationAgentChoice,
  type DelegationBlockedReason,
  type DelegationChainState,
  type DelegationExecution,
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
  DecisionIpcSchema,
  ensureCollabDir,
  ReceiptSchema,
  FileBoxHostWatcher,
  writeJsonAtomic,
  type DelegationIpcDelegateParams,
  type DelegationIpcRequest,
  type DelegationIpcResponse,
  type DelegationIpcStatusParams,
} from './delegation-ipc.js';
import type { BriefingFile } from './handoff-briefing.js';
import { childFailure, type ChildTurnSettlement } from './delegation-outcome.js';
export type { ChildTurnSettlement } from './delegation-outcome.js';
import { sameWriteScope, validWritePlan, writePlanOf } from './delegation-permissions.js';
import type { UnifiedCockpitPermissionMode } from './permission.js';
import type { TaskStore, WorkItem } from './store.js';
import { WorkItemControlError } from './stage-control.js';

export interface DelegationTargetAgent {
  id: string;
  name: string;
  engine: string;
  model?: string;
  permissionMode: UnifiedCockpitPermissionMode;
  projectIds: readonly string[];
  ready?: boolean;
}

interface ChildApprovalReadOptions {
  retainSessionCache?: boolean;
  /** 仅供允许部分结果的只读概览。审批、接管等调用未提供回调时仍须抛错。 */
  onUnavailable?: (parentWorkItemId: string) => void;
}

/**
 * 编排器与执行底座（LocalStageExecutor / Scheduler）的解耦边界，便于单测注入 mock。
 */
export interface RoutingSeed {
  stageId: string;
  attempt: number;
  worktree: string;
  policy: string;
  hints?: { index: Buffer; mtimeMs: number; paths: string; expected: string };
}

export interface RoutingPreview extends RoutingSeed {
  tree: string;
}

export interface DelegationRuntimeAdapter {
  listRoutes?(projectId: string): Route[];
  /** 枚举当前驾驶舱已接入的本地 Agent */
  listAgents(projectId: string): DelegationTargetAgent[];
  /** 可选轻量版：仅查询协作环境就绪状态，供 buildCollaborationState 避免无谓读取工作区与会话快照 */
  getParentEnvStatus?(parentWorkItemId: string, policyEnabled?: boolean): { envReady?: boolean; pendingRestartNotice?: string } | undefined;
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
    goalActive?: boolean;
    /** 当前存活父进程是否已注入协作环境（true=本轮就绪；false=下轮生效） */
    envReady?: boolean;
    /** 若父会话当前已打开但尚在运行未注入协作环境的旧 attempt，用于 UI 轻提示 */
    pendingRestartNotice?: string;
  } | undefined;
  /** 采集当前工作区快照 tree（非 Git 目录返回 undefined） */
  captureWorktreeTree(worktree: string, routingOnly?: boolean, hints?: RoutingSeed['hints']): string | undefined;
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
  listChildPendingApprovals(parentWorkItemId: string, options?: ChildApprovalReadOptions): DelegationPendingApproval[];
  /** 可选：获取子会话日志绝对路径（用于超长结论指针） */
  childLogPath?(delegation: DelegationRecord): string | undefined;
  /** 可选：获取活跃子会话最新 1-2 行步骤预览（供父对话内联卡片展示） */
  childLivePreview?(delegation: DelegationRecord): string | undefined;
  /** 可选：抓取子会话当前最新一轮已产生的执行回执（含已累计 token 与耗时，供取消/断连前保留实证） */
  captureChildExecution?(delegation: DelegationRecord): DelegationExecution | undefined;
  /** 可选：检查子会话在核心重启后当前最新状态 */
  inspectChildAfterRestart?(delegation: DelegationRecord): Promise<{ alive: boolean; settled?: ChildTurnSettlement }> | { alive: boolean; settled?: ChildTurnSettlement };
  /** 可选（v4）：将已验证改动整理提交到本地独立分支（严禁执行 git push 或任何远端操作） */
  commitDeliveryToLocalBranch?(
    worktree: string,
    branchName: string,
    commitMessage: string,
    parent: WorkItem,
  ): { branchName: string; commitSha?: string; note: string };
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

function previousInput(d: DelegationRecord, execution?: DelegationExecution): boolean {
  const prev = d.task?.previousInput;
  return !!prev && !!execution && execution.stageAttempt === prev.stageAttempt && execution.inputSeq <= prev.inputSeq;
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

/**
 * 红线 6 熔断记录：被拦下的是哪一次操作。
 * key 精确到「哪个子任务的第几次复检」或「哪条链上第几次重复派发」，用户放行只对这一次生效。
 */
interface LoopBlock {
  chainId: string;
  /** 展示给用户的熔断说明（侧栏与停靠条） */
  detail: string;
  key: string;
  kind: 'continue' | 'repeat';
  /** 被拦下的任务标题，放行后唤醒主 Agent 时用 */
  title: string;
}

/** 连续复检的放行键：复检计数前进后键自然失效，下一次超限仍会熔断。 */
function continueLoopKey(delegationId: string, continuedFromRun: number): string {
  return `continue:${delegationId}@${continuedFromRun}`;
}

/** 同链重复派发的放行键：同一链、同一指纹、同一重复次数。 */
function repeatLoopKey(chainId: string, fingerprint: string, repeats: number): string {
  return `repeat:${chainId}:${fingerprint}@${repeats}`;
}

/**
 * 时间线头部「全链共启动 N 次」要和下面的卡片对得上。
 * 当前链还没启动过任何委派（例如用户刚发新消息开了新链）时，改为汇总最近一次有执行的委派所在的链；
 * 否则仍汇总当前链。只用已加载的数据判断，不额外查库。
 */
function chainIdForSummary(chain: DelegationChainState | undefined, delegations: readonly DelegationRecord[]): string | undefined {
  if (chain && (chain.usedCount > 0 || delegations.some(d => d.chainId === chain.chainId))) return chain.chainId;
  const at = (d: DelegationRecord) => Date.parse(d.finishedAt ?? d.startedAt ?? d.createdAt) || 0;
  const latest = delegations.reduce<DelegationRecord | undefined>((best, d) => (!best || at(d) > at(best) ? d : best), undefined);
  return latest?.chainId ?? chain?.chainId;
}

/**
 * 3.0 Spec §5.1：自主辅助（origin==='auto'）且只读无副作用风险的子任务，
 * 在连续失败或额度不足导致接力耗尽后，熔断停止继续重试，并直接回传「未完成」给主 Agent 独立继续，
 * 不再无限期挂起在输入框上方抢占注意力；交付复核、用户点名、可写或有副作用疑点仍须由用户确认。
 */
function canAutoHandbackOnExhausted(state: CollaborationTask, rec: DelegationRecord): boolean {
  return state.origin === 'auto'
    && rec.mode === 'readonly'
    && state.owner === 'agent'
    && Boolean(state.safeToRepeat)
    && (!rec.readonlyVerification || rec.readonlyVerification === 'clean')
    && !(rec.readonlyBreachFiles && rec.readonlyBreachFiles.length > 0);
}

/** 该失败终态任务是否仍需人工介入（阻塞唤醒 / 进入停靠条） */
function isBlockingRepeatedFailure(d: DelegationRecord): boolean {
  if (d.status !== 'failed' || d.consecutiveFailures < DEFAULT_CONSECUTIVE_FAILURE_LIMIT) return false;
  if (d.task?.waived) return false;
  return !d.task || Boolean(d.task.hold) || !canAutoHandbackOnExhausted(d.task, d);
}

/**
 * 统一计算阻塞原因、说明与受阻子任务 ID（buildCollaborationSummary 与 buildCollaborationState 共用，消除四端状态分裂）。
 * - `stop_unconfirmed` 跨链强守卫（工作区写安全红线）；
 * - `rate_limited` 覆盖活跃限流态与当前链内因额度耗尽挂起的 v3 任务；
 * - `consecutive_failures` / `loop_detected` / `limit_reached` 仅作用于当前活跃链，彻底杜绝历史旧链僵尸跨链悬停。
 */
function computeCollaborationBlockState(input: {
  chain: DelegationChainState | undefined;
  activeDelegations: readonly DelegationRecord[];
  undeliveredTerminal: readonly DelegationRecord[];
  loopBlock: LoopBlock | undefined;
  verbose: boolean;
}): {
  blockedReason?: DelegationBlockedReason;
  blockedDetail?: string;
  blockedDelegationIds?: string[];
} {
  const { chain, activeDelegations, undeliveredTerminal, loopBlock, verbose } = input;
  const currentChainId = chain?.chainId;
  const inCurrentChain = (d: DelegationRecord) => !currentChainId || d.chainId === currentChainId;

  const stopUnconfirmedList = activeDelegations.filter(d => d.status === 'stop_unconfirmed');
  if (stopUnconfirmedList.length > 0) {
    const first = stopUnconfirmedList[0];
    return {
      blockedReason: 'stop_unconfirmed',
      blockedDetail: first.error || (verbose
        ? `子任务「${first.title}」停止未确认，工作区占用已保留，请重试停止或排查残留进程`
        : `子任务「${first.title}」停止未确认`),
      blockedDelegationIds: stopUnconfirmedList.map(d => d.id),
    };
  }

  const activeRateLimited = activeDelegations.filter(d => d.status === 'rate_limited');
  const heldQuotaFailed = undeliveredTerminal.filter(d =>
    inCurrentChain(d)
    && d.status === 'failed'
    && d.faultKind === 'quota'
    && Boolean(d.task && !d.task.waived && d.task.hold),
  );
  const rateLimitedList = [...activeRateLimited, ...heldQuotaFailed];
  if (rateLimitedList.length > 0) {
    const first = rateLimitedList[0];
    const detail = first.status === 'rate_limited'
      ? (first.error || (verbose ? `子任务「${first.title}」遇到 429 额度受限，可改派其他引擎或放弃继续` : `子任务「${first.title}」遇到 429 额度受限`))
      : (verbose
        ? `子任务「${first.title}」因额度不足已终止：${first.error || first.task?.hold || '无可用候选'}`
        : `子任务「${first.title}」因额度不足已终止`);
    return {
      blockedReason: 'rate_limited',
      blockedDetail: detail,
      blockedDelegationIds: rateLimitedList.map(d => d.id),
    };
  }

  const repeatedFailures = undeliveredTerminal.filter(d => inCurrentChain(d) && isBlockingRepeatedFailure(d));
  if (repeatedFailures.length > 0) {
    const first = repeatedFailures[0];
    return {
      blockedReason: 'consecutive_failures',
      blockedDetail: verbose
        ? `子任务「${first.title}」连续失败 ${first.consecutiveFailures} 次：${first.error || '未知错误'}`
        : `子任务「${first.title}」连续失败 ${first.consecutiveFailures} 次`,
      blockedDelegationIds: repeatedFailures.map(d => d.id),
    };
  }

  const activeLoopBlock = loopBlock && (!chain || loopBlock.chainId === chain.chainId) ? loopBlock : undefined;
  if (activeLoopBlock) {
    return {
      blockedReason: 'loop_detected',
      blockedDetail: activeLoopBlock.detail,
    };
  }

  if (
    chain
    && chain.usedCount >= chain.maxLimit
    && activeDelegations.length === 0
    && (chain.directive?.acknowledgedLimit ?? 0) < chain.maxLimit
  ) {
    return {
      blockedReason: 'limit_reached',
      blockedDetail: verbose
        ? `本次协作链已用完上限（${chain.usedCount}/${chain.maxLimit}），可追加额度或结束本次协作`
        : `本次协作链已用完上限（${chain.usedCount}/${chain.maxLimit}）`,
    };
  }

  return {};
}

type ParentWakeupGuard = (id: string, deliver: () => Promise<void>) => Promise<boolean>;

export class DelegationCoordinator {
  private readonly attached = new Map<string, AttachedParent>();
  private readonly activeChains = new Map<string, string>();
  private readonly wakingParents = new Set<string>();
  private wakeupGuard?: ParentWakeupGuard;
  /** 等待停止收据时，CLI 可能先送来 turn/completed(interrupted)，由发起停止的路径统一结算。 */
  private readonly stoppingChildren = new Map<string, number>();
  /** 红线 6：同链重复/循环委派触发的熔断提示（用户解除或新链开始时清除提示） */
  private readonly loopBlockedByParent = new Map<string, LoopBlock>();
  /**
   * 红线 6：用户点「解除循环熔断」后放行的操作键（只放行被拦下的那一次）。
   * 与熔断提示一样只存内存：核心重启后放行失效，再触发时用户需重新确认。
   */
  private readonly loopReleasesByParent = new Map<string, Set<string>>();
  private readonly lastRoutingByParent = new Map<string, TurnRoutingDecision>();
  private readonly lastSeenTreeByParent = new Map<string, string>();
  private readonly recordedSettlementKeys = new Set<string>();
  private readonly recordedAdoptedKeys = new Set<string>();
  private readonly recordedCanaryEpisodes = new Set<string>();
  private brainStore?: CollabBrainStore;
  private dreamRunner?: CollabDreamRunner;
  private longRunTimer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    private readonly store: TaskStore,
    private readonly runtime: DelegationRuntimeAdapter,
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  setBrainStore(brainStore?: CollabBrainStore): void {
    this.brainStore = brainStore;
  }

  setDreamRunner(dreamRunner?: CollabDreamRunner): void {
    this.dreamRunner = dreamRunner;
  }

  getLatestTurnRouting(parentWorkItemId: string): TurnRoutingDecision | undefined {
    return this.lastRoutingByParent.get(parentWorkItemId);
  }

  /** 无副作用预览本轮协作路由档位（供发送前构造本轮边界章，绝不提前落库） */
  previewTurnRouting(parentWorkItemId: string, text?: string, preview?: RoutingPreview): TurnRoutingDecision | undefined {
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (!parent || parent.parentWorkItemId) return undefined;
    return this.prepareRouting(parent, text ?? parent.goal, this.effectivePolicy(parentWorkItemId), preview).decision;
  }

  /** 只在一次同步决策中共享上下文；入箱后的建链必须重新采集，不能复用预览。 */
  private prepareRouting(parent: WorkItem, promptText: string, policy: SessionCollaborationPolicy, preview?: RoutingPreview, seed?: RoutingSeed) {
    const parentWorkItemId = parent.id;
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    const enabled = performanceEnabled('collaboration');
    const valid = (e: RoutingSeed) => enabled && ctx && e.attempt === ctx.parentAttempt
      && e.stageId === ctx.parentStageId && e.worktree === ctx.worktree && e.policy === collaborationPolicySignature(policy);
    const hints = seed && valid(seed) ? seed.hints : undefined;
    const tree = preview && valid(preview) ? preview.tree : ctx ? this.runtime.captureWorktreeTree(ctx.worktree, enabled, hints) : undefined;
    const directive = this.directive(parent, promptText, tree);
    if (parent.parentWorkItemId) return { ctx, tree, directive, decision: undefined };
    const prevChain = this.store.getLatestDelegationChain(parentWorkItemId);
    const prevLifecycle = prevChain ? this.store.getCollaborationLifecycle(prevChain.chainId) : undefined;
    // 优先使用上一轮结束以来增量 diff，避免长会话累计几十个文件导致微调/简单指令被动升档
    const diffFrom = this.lastSeenTreeByParent.get(parentWorkItemId) ?? ctx?.baseRef;
    const changedFiles = ctx && diffFrom && tree && diffFrom !== tree
      ? this.runtime.diffWorktreeFiles(ctx.worktree, diffFrom, tree)
      : undefined;
    const settings = this.brainStore?.getSettings();
    // 包含 deleted 影子规则，确保用户删除出厂先验规则后在路由层真实生效
    const rules = this.brainStore?.listRules({ projectId: parent.projectId, includeSeeds: false, includeDeleted: true }) ?? [];
    const routeStats = this.brainStore && settings?.fastLoopEnabled !== false
      ? this.brainStore.listRouteStats(parent.projectId)
      : [];
    const weights = this.brainStore?.getActiveRouterWeights(parent.projectId);
    const decision = routeCollaborationTurn({
      text: promptText,
      policy,
      projectId: parent.projectId,
      changedFiles,
      explicitNamedAgent: Boolean(directive?.requested),
      lifecycle: prevLifecycle,
      rules,
      routeStats,
      adaptiveRoutingEnabled: settings?.adaptiveRoutingEnabled ?? true,
      weights,
      nowMs: this.now(),
    });
    return { ctx, tree, directive, decision };
  }

  private syncTurnPolicyFile(parentWorkItemId: string, decision?: TurnRoutingDecision): void {
    if (!decision) return;
    for (const entry of this.attached.values()) {
      if (entry.parentWorkItemId !== parentWorkItemId) continue;
      try {
        writeJsonAtomic(join(entry.collabDir, 'turn-policy.json'), {
          tier: decision.tier,
          explicitNamedAgent: decision.features.explicitNamedAgent,
          fastPathExempt: decision.fastPathExempt,
          updatedAt: new Date(this.now()).toISOString(),
        });
      } catch { /* best-effort */ }
    }
  }

  /** 首轮附着会话时即按初始目标写入本轮策略文件，避免首轮 MCP 工具列表与提示词漂移 */
  syncInitialTurnPolicy(parentWorkItemId: string, decision?: TurnRoutingDecision): void {
    if (!decision) return;
    this.lastRoutingByParent.set(parentWorkItemId, decision);
    this.syncTurnPolicyFile(parentWorkItemId, decision);
  }

  private rankAuthorizedRoutes(parent: WorkItem, p: SessionCollaborationPolicy, locks: RouteLock, chainId?: string): Route[] {
    const base = choices(p, this.routesForParent(parent.id), locks);
    if (!this.brainStore || base.length <= 1) return base;
    const settings = this.brainStore.getSettings();
    if (!settings.fastLoopEnabled) return base;
    const decision = this.lastRoutingByParent.get(parent.id);
    const chain = chainId ? this.store.getDelegationChain(chainId) : undefined;
    const taskKind = decision?.features.taskKind ?? chain?.directive?.routing?.taskKind;
    return rankRoutesWithBrainStats(base, this.brainStore.listRouteStats(parent.projectId), {
      projectId: parent.projectId,
      taskKind,
      preferredRoutes: decision?.preferredRoutes,
      avoidedRoutes: decision?.avoidedRoutes,
      nowMs: this.now(),
    });
  }

  private recordBrainTelemetry(
    d: DelegationRecord,
    opts: { userCancelled?: boolean; adopted?: boolean; manualDispatched?: boolean; waived?: boolean; fromReceipt?: boolean } = {},
  ): void {
    if (!this.brainStore) return;
    try {
      const settings = this.brainStore.getSettings();
      const parent = this.store.getWorkItem(d.parentWorkItemId);
      if (!parent) return;
      const chain = this.store.getDelegationChain(d.chainId);
      const taskKind = chain?.directive?.routing?.taskKind ?? 'unknown';
      const nowMs = this.now();

      // 1. 快循环：按 (delegationId, runNo, attemptNo) 严格去重更新路由画像，避免 waive/重复回执反复记账或叠加认证冷却
      if (settings.fastLoopEnabled && !opts.manualDispatched && !opts.waived) {
        const model = d.execution?.reportedModel ?? d.execution?.requestedModel ?? d.targetModel ?? d.task?.route.model ?? 'default';
        const accountId = d.task?.route.accountId ?? '';
        const runNo = d.task?.runNo ?? 1;
        const attemptNo = d.task?.attemptNo ?? 1;

        if (opts.fromReceipt) {
          // 仅在首次观测到已采纳并验证的发现时记 hit=true；干净无发现不记 hit=false，防止把首选模型评分拉低
          const adoptKey = `${d.id}:${runNo}`;
          if (opts.adopted && !this.recordedAdoptedKeys.has(adoptKey)) {
            this.recordedAdoptedKeys.add(adoptKey);
            for (const scope of ['global', 'project'] as const) {
              const statKey = buildRouteStatKey(scope, scope === 'project' ? parent.projectId : '', taskKind, d.targetEngine, model, accountId);
              const prev = this.brainStore.getRouteStat(statKey);
              if (prev) {
                this.brainStore.upsertRouteStat({
                  ...prev,
                  ewmaHitRate: prev.ewmaHitRate + 0.25 * (1 - prev.ewmaHitRate),
                  updatedAt: new Date(nowMs).toISOString(),
                });
              }
            }
          }
        } else {
          const settleKey = `${d.id}:${runNo}:${attemptNo}`;
          if (!this.recordedSettlementKeys.has(settleKey)) {
            this.recordedSettlementKeys.add(settleKey);
            const authBlocked = d.faultKind === 'auth';
            const quotaBlocked = d.faultKind === 'quota';
            const success = d.status === 'completed';
            for (const scope of ['global', 'project'] as const) {
              const statKey = buildRouteStatKey(scope, scope === 'project' ? parent.projectId : '', taskKind, d.targetEngine, model, accountId);
              const prev = this.brainStore.getRouteStat(statKey);
              const next = updateRouteStatEwma({
                previous: prev,
                scope,
                projectId: scope === 'project' ? parent.projectId : undefined,
                taskKind,
                engine: d.targetEngine,
                model,
                accountId,
                success,
                latencyMs: d.execution?.durationMs,
                authBlocked,
                quotaBlocked,
                userCancelled: opts.userCancelled,
                nowMs,
              });
              this.brainStore.upsertRouteStat(next);
            }
          }
        }
      }

      // 2. 重算本链 Episode 归因与双边奖励（严格绑定 d.chainId，绝不串写到其他链）
      const ep = this.brainStore.getLatestEpisodeForChain(d.chainId);
      if (!ep) return;
      const chainRecords = this.store.listDelegationsForParent(parent.id).filter(r => r.chainId === d.chainId);
      const delegationsCount = chainRecords.length;
      const adoptedFindingsCount = chainRecords.reduce(
        (sum, r) => sum + (r.task?.findings?.filter(f => f.decision === 'adopted' && Boolean(f.verification?.trim())).length ?? 0),
        0,
      );
      const rejectedFindingsCount = chainRecords.reduce(
        (sum, r) => sum + (r.task?.findings?.filter(f => f.decision === 'rejected').length ?? 0),
        0,
      );
      const cancelledOrWaivedCount = chainRecords.filter(r => r.status === 'cancelled' || Boolean(r.task?.waived)).length;
      const manualDispatchCount = chainRecords.filter(r => r.task?.origin === 'manual').length;
      const totalDelegationMs = chainRecords.reduce((sum, r) => sum + (r.execution?.durationMs ?? 0), 0);
      const totalDelegationTokens = chainRecords.reduce(
        (sum, r) => sum + (r.execution?.inputTokens ?? 0) + (r.execution?.outputTokens ?? 0),
        0,
      );
      const cleanReadonlyReview = chainRecords.length > 0 && chainRecords.every(r =>
        r.mode === 'readonly'
        && r.status === 'completed'
        && !r.faultKind
        && (!r.readonlyVerification || r.readonlyVerification === 'clean'),
      );
      const correction = ep.correctionExcerpt ? detectNaturalLanguageCorrection(ep.correctionExcerpt) : undefined;
      const attr = attributeCollaborationEpisode({
        routedTier: ep.routedTier,
        taskKind: ep.taskKind,
        delegationsCount,
        adoptedFindingsCount,
        rejectedFindingsCount,
        cancelledOrWaivedCount,
        manualDispatchCount,
        reworkRounds: ep.reworkRounds,
        totalDelegationMs,
        totalDelegationTokens,
        readonlyReview: cleanReadonlyReview,
        correction,
      });
      const prevLabel = ep.outcomeLabel;
      this.brainStore.updateEpisode(ep.id, {
        delegationsCount,
        adoptedFindingsCount,
        rejectedFindingsCount,
        cancelledOrWaivedCount,
        manualDispatchCount,
        totalDelegationMs,
        totalDelegationTokens,
        outcomeLabel: attr.label,
        rewardScore: attr.reward,
      });
      if (ep.appliedRuleIds.length > 0 && attr.label !== prevLabel && (attr.label === 'tp' || attr.label === 'fp' || attr.label === 'fn')) {
        this.brainStore.recordRuleHits(ep.appliedRuleIds, attr.label === 'tp' ? 'positive' : 'negative');
      }
      // 3. 每个 (canaryId, episodeId) 最多记一次 Canary 观测，防止同一次任务多次回执/取消提前晋升或误回滚
      const canary = this.brainStore.getActiveCanaryMutation('router_weights', parent.projectId);
      if (canary && (opts.userCancelled || opts.waived || opts.manualDispatched || d.status === 'completed')) {
        const obsKey = `${canary.id}:${ep.id}`;
        if (!this.recordedCanaryEpisodes.has(obsKey)) {
          this.recordedCanaryEpisodes.add(obsKey);
          this.dreamRunner?.recordCanaryObservation(parent.projectId, {
            cancelled: cancelledOrWaivedCount > 0 || Boolean(opts.userCancelled || opts.waived),
            manualDispatched: manualDispatchCount > 0 || Boolean(opts.manualDispatched),
          });
        }
      }
    } catch { /* telemetry must never fail core delegation flow */ }
  }

  /** 返回 false 时保留待投递批次，由值守调度器拿到执行槽后再次调用 maybeWakeParent。 */
  setWakeupGuard(guard: ParentWakeupGuard): void {
    this.wakeupGuard = guard;
  }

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

  routesForProject(projectId: string): Route[] {
    if (this.runtime.listRoutes) return this.runtime.listRoutes(projectId);
    return this.runtime.listAgents(projectId).filter(a => a.ready !== false && (!a.projectIds || a.projectIds.includes(projectId))).map(a => ({
      id: `${a.id}|${a.model ?? 'default'}`, agentId: a.id, engine: a.engine, model: a.model ?? 'default', name: a.name,
      accountLabel: '本机默认', routeLabel: '本机配置', tier: 3, channel: 'native', unverified: true,
    }));
  }

  routesForParent(id: string): Route[] {
    const parent = this.store.getWorkItem(id);
    if (!parent || parent.archivedAt || parent.parentWorkItemId) return [];
    const routes = this.routesForProject(parent.projectId);
    const chain = this.store.getLatestDelegationChain(id);
    if (!chain) return routes;
    const failures = [...this.store.chainAttempts(chain.chainId), ...this.store.listDelegationsForParent(id)]
      .filter(d => d.chainId === chain.chainId && d.task && (d.faultKind === 'client_not_allowed' || d.faultKind === 'model_unavailable'));
    if (!failures.length) return routes;
    return routes.map(r => {
      const denied = failures.find(d => affected(d.faultKind!, d.task!.route, r));
      return denied ? { ...r, unavailable: `本链受限 · ${denied.faultKind}`, restrictedSince: denied.finishedAt } : r;
    });
  }

  private matchNamedAgent(agents: readonly DelegationTargetAgent[], rawKey: string): DelegationTargetAgent | undefined {
    const key = rawKey.trim().toLowerCase();
    if (!key) return undefined;
    const exact = agents.find(a => a.id.toLowerCase() === key);
    if (exact) return exact;
    const engineAlias =
      key === 'gpt' || key === 'codex' ? 'codex'
        : key === 'claude' || key === 'claude-code' ? 'claude-code'
          : key === 'gemini' || key === 'agy' || key === 'antigravity' ? 'agy'
            : key;
    return agents.find(a => a.engine.toLowerCase() === engineAlias || a.name.toLowerCase() === key);
  }

  private directive(parent: WorkItem, text: string, initialTree?: string): DelegationChainState['directive'] {
    const first = text.trim().split('\n')[0].slice(0, 240);
    const command = first.match(/(?:^|[，,。；;]\s*)(?:(?:然后|再|并|顺便)\s*)?(?:请你?|麻烦你?)?\s*(让|找|交给|委派给?|叫|用|派|调用)\s*([^，。；：,：]{1,100}?)(?:来|帮我|做|进行|负责)?\s*(复核|校验|检查|审查|验证|协作|实现|修复|排查|帮忙)/i);
    const negated = command ? /(?:不要|别|勿|无需|不用|禁止|并非|不是)\s*$/.test(first.slice(0, command.index ?? 0)) : false;
    let requested = false;
    const locks: RouteLock = {};
    let ambiguous = false;
    if (command && !negated) {
      const verb = command[1];
      const key = command[2].trim().toLowerCase();
      const routes = this.routesForProject(parent.projectId);
      const allProjectAgents = this.runtime.listAgents(parent.projectId)
        .filter(a => a.ready !== false && (!a.projectIds || a.projectIds.includes(parent.projectId)));
      const named = this.resolveTargetAgent(parent.id, key) ?? this.matchNamedAgent(allProjectAgents, key);
      const model = routes.find(r => r.model.toLowerCase() === key);
      const genericAgent = /^(其他|另一个|别的|其他的)?\s*agent$/i.test(key);
      // 「用 … 检查」常用于普通工具/方法，仅当目标明确指向已接入 Agent、已知模型或「Agent」时按点名协作处理。
      if (verb !== '用' || named || model || genericAgent) {
        requested = true;
        if (named) locks.agentId = named.id;
        else if (model) locks.model = model.model;
        else if (!genericAgent) ambiguous = true;
        const labels = { model: '模型', effort: '强度', accountLabel: '账号', routeLabel: '渠道' } as const;
        for (const field of Object.keys(labels) as (keyof typeof labels)[]) {
          const value = first.match(new RegExp(`${labels[field]}(?:\\s*(?:为|用|是|[:：])\\s*|\\s*)([^，,；;。\\s]+)`))?.[1];
          if (!value) continue;
          const candidates = routes.filter(r => (!locks.agentId || r.agentId === locks.agentId) && r[field]?.toLowerCase() === value.toLowerCase());
          const match = candidates[0];
          if (!match) { ambiguous = true; continue; }
          if (field === 'accountLabel') {
            if (!match.accountId || candidates.some(c => c.accountId !== match.accountId)) ambiguous = true;
            else locks.accountId = match.accountId;
          } else locks[field] = match[field];
        }
      }
    }
    return { requested, locks, ambiguous,
      substantive: !/^(?:请问|现在)?\s*(进度|状态|还要多久|做完了吗|解释|介绍|什么是|为什么|怎么用|有没有|继续说|谢谢|好的|status\b)/i.test(first),
      initialTree };
  }

  private planTask(parent: WorkItem, p: SessionCollaborationPolicy, chainId: string, target: DelegationTargetAgent,
    params: DelegationIpcDelegateParams, manual?: RouteLock): CollaborationTask {
    const directive = this.store.getDelegationChain(chainId)?.directive;
    const slots = p.strategy === 'auto' ? [] : p.reviewers?.slice(0, p.strategy === 'verify' ? 1 : 2) ?? [];
    const slot = params.mode !== 'write' && (!params.intent || params.intent === '验证') ? slots.findIndex(r => r.agentId === target.id) : -1;
    const review = slots[slot];
    if (!manual && !p.processEnabled && !review) throw new WorkItemControlError(409, 'REVIEW_ONLY:自主协作已关闭，只允许指定的只读复核');
    // 第二个指定槽位独立履约，既不能继承第一个槽位的点名，也不能代替它。
    const separateSlot = review && directive?.locks?.agentId && directive.locks.agentId !== target.id;
    const locks: RouteLock = { ...(manual ?? (directive?.requested && !separateSlot ? directive.locks : {})) };
    if (review) {
      for (const k of ['agentId', 'model', 'accountId', 'effort', 'routeLabel'] as const) {
        if (!review[k]) continue;
        if (locks[k] && locks[k] !== review[k]) throw new WorkItemControlError(409, '点名与复核设置冲突，请调整复核对象');
        locks[k] = review[k];
      }
    }
    const requested = { agentId: target.id, model: params.model, effort: params.effort };
    const route = this.rankAuthorizedRoutes(parent, p, locks, chainId).find(r => matchesLocks(r, requested));
    if (!route) throw new WorkItemControlError(409, 'TARGET_NOT_ALLOWED:当前模型、账号或渠道不在可用范围内，请检查点名与授权');
    return {
      revision: 1, runNo: 1, attemptNo: 1, recoveries: 0, owner: 'agent', policyRevision: p.revision!, route, minProtection: route.tier,
      origin: review ? 'review' : manual ? 'manual' : directive?.requested ? 'user' : 'auto', locks,
      ...(review ? { slot, reviewKey: reviewSlotKey(review) } : {}), startedCount: 0,
      ...(directive?.ambiguous && !manual ? { hold: '点名对象不明确，请确认拟用组合' } : {}),
      intent: review ? '验证' : params.intent?.slice(0, 32) || (params.mode === 'write' ? '执行' : '探索'),
      expected: params.expected?.trim().slice(0, 500) || review?.focus || params.task.trim().slice(0, 500),
      evidence: params.evidence?.trim().slice(0, 500),
    };
  }

  private parentPermission(parentId: string): UnifiedCockpitPermissionMode {
    const ctx = this.runtime.getParentContext(parentId);
    if (!ctx) throw new WorkItemControlError(409, '无法确认主会话当前权限');
    return ctx.parentPermissionMode;
  }

  validateChild(stageId: string, agentId?: string, approving = false): void {
    const d = this.store.getDelegationByChildStage(stageId);
    if (!d || (agentId && d.targetAgentId !== agentId)) throw new WorkItemControlError(409, '不是当前执行尝试');
    const p = this.effectivePolicy(d.parentWorkItemId);
    if (!allowedAgent(p, d.targetAgentId)) throw new WorkItemControlError(409, '该 Agent 已被排除');
    if (this.stoppingChildren.has(d.id)) throw new WorkItemControlError(409, '子任务正在停止');
    if (d.mode === 'write' && !approving) {
      const bound = !!writePlanOf(d);
      if (bound) {
        const chain = this.store.getLatestDelegationChain(d.parentWorkItemId);
        if (!validWritePlan(d, p, chain && this.store.getCollaborationLifecycle(chain.chainId)))
          throw new WorkItemControlError(409, 'PLAN_CHANGED:方案版本或写入范围已变化，请重新委派');
      }
      if (d.startApprovalStatus !== 'approved' && (d.task || p.lifecycleMode === 'full_cycle')) {
        const full = d.effectivePermissionMode === 'bypassPermissions' && this.parentPermission(d.parentWorkItemId) === 'bypassPermissions';
        const first = !d.continuedFromRun && (!d.task || d.task.attemptNo === 1);
        if (p.lifecycleMode === 'full_cycle' ? !bound || !p.allowPlanWriteDelegation || (!first && !full) : !full)
          throw new WorkItemControlError(409, '方案授权或主会话权限已变化，请重新确认');
      }
    }
    if (!d.task) {
      if (p.version === 3) throw new WorkItemControlError(409, '旧任务缺少组合凭据，请重新委派');
      return;
    }
    const t = d.task;
    const route = choices(p, this.routesForParent(d.parentWorkItemId), t.locks).find(r => r.id === t.route.id && r.tier <= t.minProtection);
    const review = t.slot !== undefined ? p.reviewers?.[t.slot] : undefined;
    if (!route || t.stopping || d.status === 'stop_unconfirmed' || d.status === 'cancelled' || t.stopped
      || (!p.processEnabled && t.origin === 'auto') || (t.origin === 'review' && (p.strategy === 'auto' || !review || !matchesLocks(route, {
        agentId: review.agentId, model: review.model, effort: review.effort, accountId: review.accountId, routeLabel: review.routeLabel,
      }))) || (!approving && (d.startApprovalStatus === 'pending' || (confirmRoute(p, route) && t.approvedRevision !== p.revision))))
      throw new WorkItemControlError(409, '启动前授权或组合已变化，请重新确认');
  }

  /** 验收和整链还原共用。仅在停轮/验收时采集工作区，SSE 不跑 git。 */
  deliveryGap(id: string, checkTree = false): string | undefined {
    const p = this.effectivePolicy(id);
    if (p.version !== 3) return;
    const chain = this.store.getLatestDelegationChain(id);
    const records = this.store.listDelegationsForParent(id);
    const lifecycle = chain ? this.store.getCollaborationLifecycle(chain.chainId) : undefined;
    const ctx = checkTree && this.runtime.getParentContext(id);
    return evaluateDelivery(p, chain, records, {
      ...(checkTree ? { tree: ctx ? this.runtime.captureWorktreeTree(ctx.worktree) : undefined } : {}),
      ...(lifecycle ? { lifecycle } : {}),
    });
  }

  /**
   * 供 ST-06 复用已采集的单一工作区树快照做纯只读协作交付评估（不触发 getParentContext、不污染回放缓存）。
   * 当协作策略不是 v3 时明确返回 active=false，绝不将 undefined 误判为「已全部验证」。
   */
  assessDeliveryWithSnapshot(id: string, tree?: string): {
    active: boolean;
    policyVersion?: number;
    phase?: string;
    gap?: string;
    reviewRequired: number;
    reviewCompleted: number;
    unresolvedFindingsCount: number;
    selfReportedTests: Array<{ command: string; passed: boolean; summary?: string }>;
    verificationWaiverReason?: string;
  } {
    const p = this.effectivePolicy(id);
    const chain = this.store.getLatestDelegationChain(id);
    const records = this.store.listDelegationsForParent(id);
    const lifecycle = chain ? this.store.getCollaborationLifecycle(chain.chainId) : undefined;
    const deliveryReport = lifecycle?.deliveryReport;
    const selfReportedTests = deliveryReport?.testCommands?.map(t => ({
      command: t.command, passed: t.passed, ...(t.summary ? { summary: t.summary } : {}),
    })) ?? [];
    if (p.version !== 3) {
      return {
        active: false,
        ...(p.version !== undefined ? { policyVersion: p.version } : {}),
        ...(lifecycle ? { phase: lifecycle.phase } : {}),
        reviewRequired: 0,
        reviewCompleted: 0,
        unresolvedFindingsCount: 0,
        selfReportedTests,
        ...(deliveryReport?.verificationWaiverReason ? { verificationWaiverReason: deliveryReport.verificationWaiverReason } : {}),
      };
    }
    const assessment = assessDelivery(p, chain, records, {
      tree,
      ...(lifecycle ? { lifecycle } : {}),
    });
    const req = reviewRequirement(p, chain);
    const chainRecords = records.filter(d => d.task && d.chainId === chain?.chainId);
    const completedEngines = new Set<string>();
    for (let i = 0; i < req.count; i++) {
      const slot = req.reviewers?.[i];
      if (!slot) continue;
      const proof = chainRecords.find(d => !completedEngines.has(d.targetEngine) && reviewEvidence(d, slot, tree));
      if (proof) completedEngines.add(proof.targetEngine);
    }
    const unresolved = unresolvedFindings(records.filter(d => d.task && !d.task.waived));
    return {
      active: Boolean(p.enabled || chain || lifecycle),
      policyVersion: p.version,
      ...(lifecycle ? { phase: lifecycle.phase } : {}),
      ...(assessment.gap ? { gap: assessment.gap } : {}),
      reviewRequired: req.count,
      reviewCompleted: completedEngines.size,
      unresolvedFindingsCount: unresolved.length,
      selfReportedTests,
      ...(deliveryReport?.verificationWaiverReason ? { verificationWaiverReason: deliveryReport.verificationWaiverReason } : {}),
    };
  }

  private async replaceAttempt(d: DelegationRecord, route: Route, cmd: TaskCommand, automatic: boolean, reason: string): Promise<DelegationRecord> {
    const ctx = this.runtime.getParentContext(d.parentWorkItemId);
    if (!ctx) throw new WorkItemControlError(409, '父会话工作区不可用');
    const t = d.task!;
    const p = this.effectivePolicy(d.parentWorkItemId);
    if (!choices(p, this.routesForParent(d.parentWorkItemId), automatic ? t.locks : {}).some(r => r.id === route.id && r.tier <= t.minProtection))
      throw new WorkItemControlError(409, '拟用组合不可用或会降低保护等级');
    const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
    if (automatic && ctx.goalActive && (route.accountId !== t.route.accountId || route.engine !== t.route.engine))
      throw new WorkItemControlError(409, '目标模式下不能自动切换账号或引擎');
    if (automatic && (!beforeTree || beforeTree !== d.beforeTree)) throw new WorkItemControlError(409, '停止期间工作区发生变化，请核对后处理');
    const next: CollaborationTask = { ...t, route, previousInput: undefined, policyRevision: p.revision!, lastAction: reason, lastFault: d.faultKind,
      stopped: false, stopping: false, hold: undefined, safeToRepeat: undefined, approvedRevision: undefined,
      ...(!automatic ? { locks: { agentId: route.agentId, model: route.model, effort: route.effort, accountId: route.accountId, routeLabel: route.routeLabel } } : {}) };
    const prompt = this.store.getWorkItem(d.childWorkItemId)!.goal;
    const updated = this.store.commitControl(d.id, cmd, automatic ? 'core' : 'admin', next, {
      prompt: `${prompt}\n\n[摘要接续 · 第 ${t.attemptNo + 1} 次尝试] ${reason}。只处理当前范围，已完成的工作不要重复。\n当前要求：${d.instruction}${t.supplements?.map(s => `\n用户补充：${s.text}`).join('') ?? ''}`,
      beforeTree, permission: ctx.parentPermissionMode, automatic,
    });
    if (updated.status === 'queued') await this.launchChild(updated, ctx.worktree, prompt, false);
    return this.store.getDelegation(d.id)!;
  }

  private async settleManagedFailure(d: DelegationRecord): Promise<void> {
    const id = d.id;
    const t = d.task!;
    const fault = d.faultKind!;
    const notify = () => this.runtime.notifyParentChanged(d.parentWorkItemId, d.parentStageId);
    const finish = async (reason: string, mustHold = false) => {
      const current = this.store.getDelegation(id)!;
      if (current.childStageId !== d.childStageId || current.status === 'cancelled') return;
      const state = current.task!;
      const autoHandback = !mustHold && canAutoHandbackOnExhausted(state, current);
      const wait = !autoHandback;
      this.store.updateDelegation(id, { status: 'failed', task: { ...state, revision: state.revision + 1, stopping: false,
        hold: wait ? reason : undefined, lastAction: reason } });
      notify();
      if (!wait) await this.maybeWakeParent(d.parentWorkItemId);
    };
    if (!t.safeToRepeat || t.owner === 'user') {
      const reason = t.owner === 'user'
        ? '由你接管，自动接力与回传已暂停'
        : fault === 'network'
          ? '上游连接中断或流无响应，因本轮可能已有副作用，请先核对后重试或改派'
          : '副作用或审批状态未确认，请先核对';
      return finish(reason, true);
    }
    if (d.consecutiveFailures >= 2) {
      return finish('同一对象已连续失败两次，已停止自动接力', !canAutoHandbackOnExhausted(t, d));
    }
    if (t.relayStopped || fault === 'forbidden' || fault === 'process_fatal') return finish('未完成，已停止自动接力');
    try {
      await this.stopChild(d, '故障接力前确认原执行停止');
    } catch {
      const latest = this.store.getDelegation(id)!;
      this.store.updateDelegation(id, { status: 'stop_unconfirmed', task: { ...latest.task!, stopping: false, hold: '停止未确认，不能启动下一次尝试' } });
      notify(); return;
    }
    const stopped = this.store.getDelegation(id)!;
    if (stopped.childStageId !== d.childStageId || stopped.status === 'cancelled') return;
    this.store.updateDelegation(id, { task: { ...stopped.task!, stopped: true, stopping: false } });
    if (fault === 'network') await new Promise(resolve => setTimeout(resolve, 350 * (t.recoveries + 1)));
    const current = this.store.getDelegation(id)!;
    if (current.childStageId !== d.childStageId || current.status === 'cancelled') return;
    const state = current.task!;
    const p = this.effectivePolicy(d.parentWorkItemId);
    if (state.owner === 'user' || state.relayStopped || !p.enabled && state.origin === 'auto'
      || (state.origin === 'auto' && !p.processEnabled) || (state.origin === 'review' && p.strategy === 'auto')) return finish('已暂停自动接力');
    const plan = decideRelay(p, this.routesForParent(d.parentWorkItemId), state.route, fault, state.locks, state.recoveries, state.minProtection as Route['tier']);
    if (!plan.next) return finish(plan.reason);
    try {
      await this.replaceAttempt(current, plan.next, { requestId: `relay:${state.runNo}:${state.attemptNo}`, revision: state.revision,
        runNo: state.runNo, attemptNo: state.attemptNo, action: 'reassign', routeId: plan.next.id, reason: plan.reason }, true, plan.reason);
    } catch (error) { return finish((error as Error).message, true); }
    notify();
  }

  async control(id: string, cmd: TaskCommand, actor = 'admin'): Promise<DelegationRecord> {
    const replay = this.store.controlResult(id, cmd);
    if (replay) return replay;
    const d = this.store.getDelegation(id);
    const t = d?.task;
    const conflict = (reason: string) => new WorkItemControlError(409, reason);
    if (!d || !t || cmd.revision !== t.revision || cmd.runNo !== t.runNo || cmd.attemptNo !== t.attemptNo)
      throw conflict('执行已变化，请刷新后操作');
    if (this.store.listPendingDelegationDeliveries(d.parentWorkItemId).some(batch => batch.delegationIds.includes(id))) throw conflict('结果正在送达，请等回执后操作');
    const action = cmd.action;
    const next = { ...t };
    const p = this.effectivePolicy(d.parentWorkItemId);
    const terminal = isTerminalDelegationStatus(d.status);
    if (d.deliveredToParent && action !== 'process' && action !== 'waive') throw conflict('本轮已回传，不能重复控制');
    if (t.waived || (t.stopping && !['takeover', 'stop-relay'].includes(action))) throw conflict('正在停止或要求已撤销');
    if (action === 'reassign') {
      if (this.stoppingChildren.has(id)) throw conflict('正在停止，请稍后重试');
      const r = choices(p, this.routesForParent(d.parentWorkItemId)).find(r => r.id === cmd.routeId && r.tier <= t.minProtection);
      if (!r) throw conflict('目标组合不在授权范围内');
      if (d.status === 'cancelled' || d.status === 'completed') throw conflict('本轮已结束');
      if (t.slot !== undefined && !matchesLocks(r, t.locks)) throw conflict('请先在交付复核中明确修改指定对象');
      if (!t.stopped && d.startApprovalStatus !== 'pending') {
        if (this.runtime.listChildPendingApprovals(d.parentWorkItemId).some(a => a.delegationId === id)) throw conflict('请先处理工具审批');
        try { await this.stopChild(d, '用户确认本次改派'); }
        catch {
          this.store.updateDelegation(id, { status: 'stop_unconfirmed', task: { ...t, revision: t.revision + 1, hold: '原执行停止未确认' } });
          throw conflict('停止未确认，未启动新的执行');
        }
        const latest = this.store.getDelegation(id)!;
        if (latest.task!.revision !== t.revision) throw conflict('停止期间控制权发生变化');
        this.store.updateDelegation(id, { task: { ...t, stopped: true } });
      }
      const result = await this.replaceAttempt(d, r, cmd, false, `你改派至 ${r.name} · ${r.model}`);
      this.runtime.notifyParentChanged(d.parentWorkItemId, d.parentStageId);
      return result;
    }
    switch (action) {
      case 'takeover':
        if (t.owner === 'user' || d.status === 'cancelled') throw conflict('当前不可接管');
        next.owner = 'user'; break;
      case 'handback': case 'return':
        if (t.owner !== 'user') throw conflict('此任务尚未接管');
        if (action === 'return' && (d.status !== 'completed' || !d.conclusion?.trim() || !d.execution || t.hold
          || d.mode === 'readonly' && d.readonlyVerification !== 'clean')) throw conflict('仅可回传已完成且可核实的结果');
        next.owner = 'agent';
        if (terminal && d.status !== 'completed' && t.origin !== 'auto') next.hold = '指定任务尚未完成，请改派或明确撤销要求';
        else if (terminal) next.hold = undefined;
        break;
      case 'stop-relay': next.relayStopped = true; break;
      case 'cancel':
        if (terminal) throw conflict('本次执行已结束');
        next.owner = 'agent'; next.relayStopped = true; next.hold = undefined; break;
      case 'approve': case 'deny':
        if (d.startApprovalStatus !== 'pending' || d.status !== 'waiting_approval') throw conflict('该审批已处理');
        if (action === 'approve') {
          this.validateChild(d.childStageId, undefined, true);
          next.approvedRevision = p.revision;
        } else { next.relayStopped = true; next.owner = 'agent'; }
        next.hold = undefined;
        break;
      case 'waive':
        if (!terminal || !cmd.reason?.trim()) throw conflict('请先结束执行并说明撤销原因');
        next.waived = true; next.owner = 'agent'; next.hold = undefined; break;
      case 'process':
        if (!d.deliveredToParent || !cmd.findings?.length || d.status !== 'completed') throw conflict('只能处理已回传的结果，请填写处理依据');
        // 单条 CLI 更新不覆盖其他未决发现；同一证据位置的修订可由控制日志追溯。
        next.findings = [...(t.findings ?? []).filter(f => !cmd.findings!.some(item => item.evidence === f.evidence)), ...cmd.findings];
        break;
    }
    let result = this.store.commitControl(id, cmd, actor, next);
    if (action === 'approve' || action === 'deny') result = await this.afterStartDecision(result, action === 'approve');
    else if (action === 'cancel') result = await this.cancelDelegation(id, cmd.reason);
    else if (action === 'handback' && result.status === 'waiting_approval' && result.effectivePermissionMode === 'bypassPermissions') {
      // 用户交还后，重新检查接管期间留下的方向题和普通写确认。
      await this.syncChildPermission(result, this.parentPermission(d.parentWorkItemId));
      result = this.store.getDelegation(id)!;
    } else if (action === 'return' || action === 'handback' || action === 'waive') await this.maybeWakeParent(d.parentWorkItemId);
    if (action === 'process' || action === 'waive') this.maybeRevertTurnScopedStrategy(d.parentWorkItemId);
    if (action === 'process') {
      const hasAdopted = Boolean(cmd.findings?.some(f => f.decision === 'adopted' && Boolean(f.verification?.trim())));
      this.recordBrainTelemetry(result, { adopted: hasAdopted, fromReceipt: true });
    } else if (action === 'waive') {
      this.recordBrainTelemetry(result, { waived: true });
    }
    this.runtime.notifyParentChanged(d.parentWorkItemId, d.parentStageId);
    return result;
  }

  /** 新工作指令建链。未兑现的点名、在途的单轮复核不会被普通追问冲掉；v5 确定性 L0 指令走直通快车道。 */
  beginUserChain(parentWorkItemId: string, text?: string, binding?: { attempt: number; roundNumber: number }, seed?: RoutingSeed): string {
    const policy = this.effectivePolicy(parentWorkItemId);
    const item = this.store.getWorkItem(parentWorkItemId);
    const promptText = text ?? item?.goal ?? '';
    // 检测上一轮的自然语言纠偏反馈并归因
    if (this.brainStore && item && text?.trim()) {
      try {
        const corr = detectNaturalLanguageCorrection(text);
        const prevEp = corr ? this.brainStore.getLatestEpisodeForWorkItem(parentWorkItemId) : undefined;
        if (corr && prevEp && !prevEp.correctionExcerpt) {
          const attr = attributeCollaborationEpisode({
            routedTier: prevEp.routedTier,
            taskKind: prevEp.taskKind,
            delegationsCount: prevEp.delegationsCount,
            adoptedFindingsCount: prevEp.adoptedFindingsCount,
            rejectedFindingsCount: prevEp.rejectedFindingsCount,
            cancelledOrWaivedCount: prevEp.cancelledOrWaivedCount,
            manualDispatchCount: prevEp.manualDispatchCount,
            reworkRounds: prevEp.reworkRounds,
            totalDelegationMs: prevEp.totalDelegationMs,
            totalDelegationTokens: prevEp.totalDelegationTokens,
            correction: corr,
          });
          this.brainStore.updateEpisode(prevEp.id, {
            correctionExcerpt: corr.excerpt,
            outcomeLabel: attr.label,
            rewardScore: attr.reward,
          });
        }
      } catch { /* best-effort */ }
    }
    const prepared = item && this.prepareRouting(item, promptText, policy, undefined, seed);
    const routingDecision = prepared?.decision;
    const isL0FastPath = Boolean(routingDecision?.fastPathExempt);
    let directive: DelegationChainState['directive'];
    if (policy.version === 3 && item) {
      directive = prepared?.directive;
      if (routingDecision && directive) {
        directive.routing = {
          tier: routingDecision.tier,
          taskKind: routingDecision.features.taskKind,
          ...(routingDecision.fastPathExempt ? { fastPathExempt: true } : {}),
          ...(routingDecision.appliedRuleIds.length ? { appliedRuleIds: routingDecision.appliedRuleIds } : {}),
        };
      }
      const previous = this.store.getLatestDelegationChain(parentWorkItemId);
      if (previous && !directive?.requested) {
        const records = this.store.listDelegationsForParent(parentWorkItemId);
        const prevLifecycle = this.store.getCollaborationLifecycle(previous.chainId);
        // 只有在途生命周期处于未交付状态，且不是确定性运维 L0 Fast-Path（或已提交方案），才必须复用旧链，绝不因纯问答/进度查询冲掉分析态闭环
        const activeFullCycle = Boolean(prevLifecycle && prevLifecycle.phase !== 'delivered') && (!isL0FastPath || Boolean(prevLifecycle?.plan));
        if (policy.turnBinding || pendingUserRequest(previous, records) || activeFullCycle
          || (!isL0FastPath && !directive?.substantive && evaluateDelivery(policy, previous, records, prevLifecycle ? { lifecycle: prevLifecycle } : undefined))) {
          if (binding) this.store.bindCollaborationTurn(parentWorkItemId, binding);
          this.activeChains.set(parentWorkItemId, previous.chainId);
          return previous.chainId;
        }
      }
    }
    if (routingDecision) {
      this.lastRoutingByParent.set(parentWorkItemId, routingDecision);
      this.syncTurnPolicyFile(parentWorkItemId, routingDecision);
    }
    const chainId = `ch_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
    this.store.ensureDelegationChain(chainId, parentWorkItemId, policy.maxDelegationsPerChain, directive, binding);
    const shouldCreateLifecycle = policy.lifecycleMode === 'full_cycle' && !isL0FastPath && routingDecision?.tier !== 'L0';
    if (shouldCreateLifecycle) {
      this.store.upsertCollaborationLifecycle(parentWorkItemId, {
        chainId,
        phase: 'analyze',
        updatedAt: new Date(this.now()).toISOString(),
      }, 'core');
    }
    const ctxForTree = prepared?.ctx;
    const curTree = prepared?.tree;
    if (curTree) this.lastSeenTreeByParent.set(parentWorkItemId, curTree);
    if (this.brainStore && item && routingDecision) {
      try {
        const ctx = ctxForTree;
        const primaryAgent = this.runtime.listAgents(item.projectId).find(a => a.id === ctx?.parentAgentId);
        this.brainStore.recordEpisode({
          projectId: item.projectId,
          workItemId: parentWorkItemId,
          chainId,
          roundNumber: binding?.roundNumber ?? ctx?.parentRoundNumber ?? 1,
          primaryEngine: primaryAgent?.engine ?? 'unknown',
          taskKind: routingDecision.features.taskKind,
          features: routingDecision.features,
          routedTier: routingDecision.tier,
          manualOverride: routingDecision.manualOverride,
          appliedRuleIds: routingDecision.appliedRuleIds,
        });
        if (routingDecision.appliedRuleIds.length > 0) {
          this.brainStore.recordRuleHits(routingDecision.appliedRuleIds);
        }
      } catch { /* best-effort */ }
    }
    this.store.archiveStaleFailedDelegationsForNewChain(parentWorkItemId, chainId);
    this.activeChains.set(parentWorkItemId, chainId);
    this.loopBlockedByParent.delete(parentWorkItemId);
    return chainId;
  }

  /** 归档或删除父会话时释放内存中的活跃协作链缓存 */
  clearActiveChain(parentWorkItemId: string): void {
    this.activeChains.delete(parentWorkItemId);
    this.lastRoutingByParent.delete(parentWorkItemId);
    this.lastSeenTreeByParent.delete(parentWorkItemId);
    this.loopBlockedByParent.delete(parentWorkItemId);
    this.loopReleasesByParent.delete(parentWorkItemId);
  }

  /** 这次操作是否已被用户放行过熔断（键见 continueLoopKey / repeatLoopKey） */
  private loopReleased(parentWorkItemId: string, key: string): boolean {
    return this.loopReleasesByParent.get(parentWorkItemId)?.has(key) ?? false;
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
    return all.filter(a => (!a.projectIds || a.projectIds.includes(parent.projectId)) && allowedAgent(policy, a.id));
  }

  /** 将 CLI 传入的 --to（精确 agentId 或引擎别名 codex/gpt/claude/agy/gemini）解析为目标 Agent */
  resolveTargetAgent(parentWorkItemId: string, rawTarget: string): DelegationTargetAgent | undefined {
    const allowed = this.resolveAllowedAgents(parentWorkItemId);
    const key = rawTarget.trim().toLowerCase();
    if (!key) return undefined;
    const exact = allowed.find(a => a.id.toLowerCase() === key);
    if (exact) return exact;
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (parent && this.runtime.listAgents(parent.projectId).some(a => a.id.toLowerCase() === key)) return undefined;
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
    if (req.action === 'receipt') {
      const parsed = ReceiptSchema.safeParse(req.params);
      if (!parsed.success) return { ok: false, code: 'INVALID_RECEIPT', error: '请提供有效的版本、工作轮、尝试编号及逐项处理依据' };
      const { delegationId, ...fields } = parsed.data;
      const d = this.store.getDelegation(delegationId);
      if (!d?.task || d.parentWorkItemId !== parent.id) return { ok: false, code: 'NOT_FOUND', error: '该任务不属于当前会话' };
      try {
        const actor = this.runtime.getParentContext(parent.id)?.parentAgentId;
        if (!actor) throw new WorkItemControlError(409, '主会话不可用');
        const updated = await this.control(delegationId, { ...fields, requestId: `receipt:${req.requestId}`, action: 'process' }, `agent:${actor}`);
        // 回执按 evidence 原文合并：措辞一变就会追加新条目、旧的待处理条目原样保留。
        // 把仍卡住交付的条目连同原文 evidence 一起返回，主 Agent 照抄即可覆盖，不必再猜。
        const unresolved = unresolvedFindings(this.store.listDelegationsForParent(parent.id))
          .map(f => ({ ...f, reason: f.reason.length > 160 ? `${f.reason.slice(0, 160)}…` : f.reason }));
        return { ok: true, data: { delegationId, revision: updated.task!.revision, handled: handled(updated.task!), deliveryGap: this.deliveryGap(parent.id),
          ...(unresolved.length ? { unresolved, nextAction: RECEIPT_OVERWRITE_RULE } : {}) } };
      } catch (error) { return this.formatStoreError(error); }
    }
    if (!policy.enabled) {
      return { ok: false, code: 'COLLAB_DISABLED', error: '当前会话尚未开启协作开关' };
    }

    if (req.action === 'agents') {
      const ctx = this.runtime.getParentContext(parentWorkItemId);
      const allowed = this.resolveAllowedAgents(parentWorkItemId).filter(a => policy.version !== 3 || policy.processEnabled || policy.reviewers?.some(r => r.agentId === a.id));
      const allRoutes = this.routesForParent(parentWorkItemId).filter(r => !r.unavailable && allowedRoute(policy, r));
      const rawStats = this.brainStore ? this.brainStore.listRouteStats(parent.projectId) : [];
      const nowMs = this.now();
      const currentChainId = this.activeChains.get(parentWorkItemId) ?? this.store.getLatestDelegationChain(parentWorkItemId)?.chainId;
      const currentChain = currentChainId ? this.store.getDelegationChain(currentChainId) : undefined;
      const agents = allowed.map(a => {
        const matchedIdx = policy.reviewers?.findIndex(r => r.agentId === a.id) ?? -1;
        const matchedSpec = matchedIdx >= 0 ? policy.reviewers?.[matchedIdx] : undefined;
        const agentRoutes = allRoutes.filter(r => r.agentId === a.id);
        const seenModelKeys = new Set<string>();
        const availableRoutes = agentRoutes
          .filter(r => {
            const k = `${r.model || ''}::${r.effort || ''}`;
            if (seenModelKeys.has(k)) return false;
            seenModelKeys.add(k);
            return true;
          })
          .slice(0, 6)
          .map(r => ({
            ...(r.model ? { model: r.model } : {}),
            ...(r.effort ? { effort: r.effort } : {}),
            ...(r.routeLabel ? { routeLabel: r.routeLabel } : {}),
          }));
        const engineStats = rawStats
          .filter(s => s.engine === a.engine)
          .sort((x, y) => Number(y.scope === 'project') - Number(x.scope === 'project') || y.sampleCount - x.sampleCount);
        const primaryStat = engineStats.find(s => !a.model || s.model === a.model) ?? engineStats[0];
        const coolingDown = engineStats.some(s => s.cooldownUntil && Date.parse(s.cooldownUntil) > nowMs);
        return {
          id: a.id,
          name: a.name,
          engine: a.engine,
          isCurrentParent: ctx?.parentAgentId === a.id,
          ...(a.model ? { defaultModel: a.model } : {}),
          permissionMode: a.permissionMode,
          ...(availableRoutes.length > 0 ? { availableRoutes } : {}),
          ...(primaryStat ? {
            stats: {
              samples: primaryStat.sampleCount,
              reliability: Math.round(primaryStat.ewmaReliability * 100) / 100,
              hitRate: Math.round(primaryStat.ewmaHitRate * 100) / 100,
              latencyMs: Math.round(primaryStat.ewmaLatencyMs),
              coolingDown,
            },
          } : coolingDown ? { stats: { samples: 0, reliability: 1, hitRate: 0, latencyMs: 0, coolingDown: true } } : {}),
          ...(matchedSpec ? {
            preferredRole: matchedSpec.focus || (matchedIdx === 0 ? 'primary_reviewer' : `reviewer_${matchedIdx + 1}`),
            ...(matchedSpec.model ? { preferredModel: matchedSpec.model } : {}),
            ...(matchedSpec.effort ? { preferredEffort: matchedSpec.effort } : {}),
          } : {}),
        };
      });
      const parentAgent = ctx ? this.runtime.listAgents(parent.projectId).find(a => a.id === ctx.parentAgentId) : undefined;
      return {
        ok: true,
        data: {
          agents,
          context: {
            ...(ctx?.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            ...(parentAgent?.engine ? { parentEngine: parentAgent.engine } : {}),
            ...(ctx?.parentRoundNumber ? { currentRoundNumber: ctx.parentRoundNumber } : {}),
            activeChainUsed: currentChain?.usedCount ?? 0,
            activeChainLimit: currentChain?.maxLimit ?? policy.maxDelegationsPerChain,
            ...(currentChain?.directive?.routing?.tier ? { routingTier: currentChain.directive.routing.tier } : {}),
          },
          policy: {
            strategy: policy.strategy,
            ...(policy.strategyScope ? { strategyScope: policy.strategyScope } : {}),
            maxDelegationsPerChain: policy.maxDelegationsPerChain,
            maxParallelReadonly: policy.maxParallelReadonly,
          },
        },
      };
    }

    if (req.action === 'decide') {
      return this.handleDecideIpc(parent, req.params);
    }

    if (req.action === 'status') {
      const params = req.params as DelegationIpcStatusParams | undefined;
      const list = this.store.listDelegationsForParent(parentWorkItemId);
      const filtered = params?.delegationId ? list.filter(d => d.id === params.delegationId) : list;
      const currentChain = this.activeChains.get(parentWorkItemId) ?? this.store.getLatestDelegationChain(parentWorkItemId)?.chainId;
      const lifecycle = currentChain ? this.store.getCollaborationLifecycle(currentChain) : undefined;
      return {
        ok: true,
        data: {
          ...(lifecycle ? { lifecycle } : {}),
          delegations: filtered.map(d => ({
            id: d.id,
            targetAgentId: d.targetAgentId,
            targetEngine: d.targetEngine,
            targetModel: d.targetModel,
            targetEffort: d.targetEffort,
            execution: d.execution,
            faultKind: d.faultKind,
            mode: d.mode,
            title: d.title,
            status: d.status,
            continuedFromRun: d.continuedFromRun,
            deliveredToParent: d.deliveredToParent,
            ...(d.task ? { revision: d.task.revision, runNo: d.task.runNo, attemptNo: d.task.attemptNo,
              held: d.task.owner === 'user' || !!d.task.hold, findings: d.task.findings, handled: handled(d.task) } : {}),
            conclusion: d.conclusion?.slice(0, 1000),
            error: d.error,
          })),
        },
      };
    }

    if (req.action === 'plan') {
      return this.handlePlanIpc(parent, policy, req.params);
    }

    if (req.action === 'plan_step') {
      return this.handlePlanStepIpc(parent, policy, req.params);
    }

    if (req.action === 'deliver') {
      return this.handleDeliverIpc(parent, policy, req.params);
    }

    if (req.action === 'delegate') {
      try { return await this.handleDelegateIpc(parent, policy, req.requestId, (req.params ?? {}) as DelegationIpcDelegateParams); }
      catch (error) { return this.formatStoreError(error); }
    }

    return { ok: false, code: 'UNKNOWN_ACTION', error: `不支持的协作动作：${String(req.action)}` };
  }

  private handleDecideIpc(
    parent: WorkItem,
    rawParams: unknown,
  ): Omit<DelegationIpcResponse, 'requestId'> {
    const parsed = DecisionIpcSchema.safeParse(rawParams);
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_DECISION',
        error: `决策参数校验失败：${parsed.error.issues[0]?.message ?? '请提供 stage、decision 与 rationale'}`,
      };
    }
    const ctx = this.runtime.getParentContext(parent.id);
    const chainId = this.currentChainId(parent.id);
    const roundNumber = ctx?.parentRoundNumber ?? 1;
    const allAgents = this.runtime.listAgents(parent.projectId);
    const enrichedChoices: CollaborationAgentChoice[] | undefined = parsed.data.agentChoices?.map(c => {
      const matched = allAgents.find(a => a.id === c.agentId || a.engine === c.agentId);
      return {
        agentId: matched?.id ?? c.agentId,
        agentName: c.agentName ?? matched?.name,
        engine: c.engine ?? matched?.engine,
        model: c.model ?? matched?.model,
        ...(c.role ? { role: c.role } : {}),
        reason: c.reason,
        selected: c.selected ?? true,
      };
    });
    const saved = this.store.appendCollaborationDecision({
      chainId,
      parentWorkItemId: parent.id,
      roundNumber,
      stage: parsed.data.stage,
      decision: parsed.data.decision,
      ...(parsed.data.complexity ? { complexity: parsed.data.complexity } : {}),
      rationale: parsed.data.rationale,
      ...(enrichedChoices?.length ? { agentChoices: enrichedChoices } : {}),
      ...(parsed.data.evidence?.length ? { evidence: parsed.data.evidence } : {}),
      ...(parsed.data.delegationId ? { delegationId: parsed.data.delegationId } : {}),
      source: 'model',
    });
    if (ctx) this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    return {
      ok: true,
      data: { decision: saved },
    };
  }

  private tryAutoAppendDecision(input: Parameters<TaskStore['appendCollaborationDecision']>[0]): void {
    try {
      this.store.appendCollaborationDecision({ ...input, source: 'auto' });
    } catch { /* best-effort: never fail primary collaboration flow */ }
  }

  private handlePlanIpc(
    parent: WorkItem,
    policy: SessionCollaborationPolicy,
    rawParams: unknown,
  ): Omit<DelegationIpcResponse, 'requestId'> {
    const activeChainId = this.activeChains.get(parent.id) ?? this.store.getLatestDelegationChain(parent.id)?.chainId;
    const activeChain = activeChainId ? this.store.getDelegationChain(activeChainId) : undefined;
    const isAutoL3 = activeChain?.directive?.routing?.tier === 'L3';
    if (policy.lifecycleMode !== 'full_cycle' && !isAutoL3) {
      return { ok: false, code: 'LIFECYCLE_NOT_ENABLED', error: '当前会话未开启全流程闭环（lifecycleMode: full_cycle），无需提交结构化方案' };
    }
    if (activeChain?.directive?.routing?.fastPathExempt) {
      return {
        ok: false,
        code: 'L0_FAST_PATH',
        error: '本轮已路由为 L0 直通（确定性运维命令），无需跨引擎方案质疑或提交审批方案，请直接处理或在涉及外部操作时向用户确认。',
      };
    }
    const parsed = PlanSubmitIpcSchema.safeParse(rawParams);
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_PLAN', error: `方案结构校验失败：${parsed.error.issues[0]?.message ?? '请提供 goalSummary、subtasks 与 riskLevel'}` };
    }
    const ctx = this.runtime.getParentContext(parent.id);
    if (!ctx) return { ok: false, code: 'PARENT_CONTEXT_UNAVAILABLE', error: '无法获取父会话当前执行上下文' };
    const chainId = this.currentChainId(parent.id);
    const existing = this.store.getCollaborationLifecycle(chainId);
    if (existing?.phase === 'delivered') {
      return { ok: false, code: 'ALREADY_DELIVERED', error: '本轮全流程闭环已完成交付' };
    }
    const records = this.store.listDelegationsForParent(parent.id);
    const routes = this.routesForParent(parent.id).filter(r => !r.unavailable && allowedRoute(policy, r));
    const allowedAgents = this.resolveAllowedAgents(parent.id);
    const availableEngines = routes.length > 0 ? routes.map(r => r.engine) : allowedAgents.map(a => a.engine);
    const parentAgent = this.runtime.listAgents(parent.projectId).find(a => a.id === ctx.parentAgentId);
    const challengeCheck = validatePlanChallengeEvidence({
      policy,
      chainId,
      delegations: records,
      parentEngine: parentAgent?.engine,
      availableEngines,
      requestedChallengeDelegationId: parsed.data.challengeDelegationId,
      requestedVerdict: parsed.data.challengeVerdict,
    });
    if (!challengeCheck.ok) {
      return {
        ok: false,
        code: challengeCheck.code ?? 'PLAN_CHALLENGE_REQUIRED',
        error: challengeCheck.error ?? '缺少有效的跨引擎只读方案质疑',
        ...(challengeCheck.hint ? { data: { hint: challengeCheck.hint } } : {}),
      };
    }
    const gate = evaluatePlanRiskGate({
      policy,
      params: parsed.data,
      challengeVerdict: challengeCheck.challengeVerdict,
    });
    const nowIso = new Date(this.now()).toISOString();
    const plan = buildCollaborationPlanRecord({
      previousPlan: existing?.plan,
      params: parsed.data,
      challengeDelegationId: challengeCheck.challengeDelegationId,
      challengeVerdict: challengeCheck.challengeVerdict,
      gate,
      nowIso,
    });
    const saved = this.store.upsertCollaborationLifecycle(parent.id, {
      chainId,
      phase: gate.nextPhase,
      plan,
      updatedAt: nowIso,
    }, `agent:${ctx.parentAgentId}`);
    this.tryAutoAppendDecision({
      chainId,
      parentWorkItemId: parent.id,
      roundNumber: ctx.parentRoundNumber,
      stage: 'plan',
      decision: `提交执行方案 v${plan.version}：${plan.goalSummary.slice(0, 120)}`,
      complexity: plan.riskLevel === 'high' ? 'complex' : plan.riskLevel === 'medium' ? 'moderate' : 'simple',
      rationale: plan.architectureSummary?.trim() || `拆解为 ${plan.subtasks.length} 项子任务（风险等级：${plan.riskLevel}）`,
      evidence: [
        `${plan.subtasks.length} 项子任务`,
        ...plan.affectedAreas.slice(0, 4),
        ...(plan.escalationReasons.length ? [`门控提示：${plan.escalationReasons[0]}`] : []),
      ],
    });
    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    const isPendingUser = gate.approvalStatus === 'pending_user';
    return {
      ok: true,
      data: {
        chainId,
        phase: saved.phase,
        planVersion: plan.version,
        gate: isPendingUser ? 'awaiting_user_approval' : 'auto_approved',
        approvalStatus: plan.approvalStatus,
        challengeVerdict: plan.challengeVerdict,
        escalationReasons: plan.escalationReasons,
        subtasksCount: plan.subtasks.length,
        nextAction: isPendingUser
          ? '方案触发风险门控或存在待决问题，已暂停等待用户审批。请向用户简洁汇报方案摘要与待确认问题，然后直接结束本轮，等待用户拍板后自动唤醒你进入执行阶段。'
          : '方案风险可控且无待决问题，已自动放行进入阶段 2「执行落地」。请按子任务清单逐步落地，并用 yanshi-collab plan-step 实时更新进度。',
      },
    };
  }

  private handlePlanStepIpc(
    parent: WorkItem,
    policy: SessionCollaborationPolicy,
    rawParams: unknown,
  ): Omit<DelegationIpcResponse, 'requestId'> {
    const stepChainId = this.activeChains.get(parent.id) ?? this.store.getLatestDelegationChain(parent.id)?.chainId;
    const stepChain = stepChainId ? this.store.getDelegationChain(stepChainId) : undefined;
    if (policy.lifecycleMode !== 'full_cycle' && stepChain?.directive?.routing?.tier !== 'L3') {
      return { ok: false, code: 'LIFECYCLE_NOT_ENABLED', error: '当前会话未开启全流程闭环' };
    }
    const parsed = PlanStepIpcSchema.safeParse(rawParams);
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_PLAN_STEP', error: `子任务进度参数无效：${parsed.error.issues[0]?.message ?? '请提供 subtaskId 与 status'}` };
    }
    const ctx = this.runtime.getParentContext(parent.id);
    if (!ctx) return { ok: false, code: 'PARENT_CONTEXT_UNAVAILABLE', error: '无法获取父会话当前执行上下文' };
    const chainId = this.currentChainId(parent.id);
    const existing = this.store.getCollaborationLifecycle(chainId);
    if (!existing?.plan) {
      return { ok: false, code: 'PLAN_REQUIRED', error: '尚未提交执行方案，请先调用 yanshi-collab plan 提交方案' };
    }
    if (existing.phase === 'delivered') {
      return { ok: false, code: 'ALREADY_DELIVERED', error: '本轮全流程闭环已完成交付' };
    }
    const isApproved = existing.plan.approvalStatus === 'auto_approved' || existing.plan.approvalStatus === 'approved_by_user';
    if (!isApproved || (existing.phase !== 'execute' && existing.phase !== 'verify')) {
      return { ok: false, code: 'PLAN_NOT_APPROVED', error: '当前方案尚未获得批准（或已被要求修订），请先重新提交方案并通过风险门控后再推进执行' };
    }
    const idx = existing.plan.subtasks.findIndex(s => s.id === parsed.data.subtaskId);
    if (idx < 0) {
      return {
        ok: false,
        code: 'SUBTASK_NOT_FOUND',
        error: `未找到方案子任务 ${parsed.data.subtaskId}（有效列表：${existing.plan.subtasks.map(s => s.id).join(', ')}）`,
      };
    }
    const nowIso = new Date(this.now()).toISOString();
    const nextSubtasks = existing.plan.subtasks.map((s, i) => i === idx ? {
      ...s,
      status: parsed.data.status,
      ...(parsed.data.verification !== undefined ? { verification: parsed.data.verification } : {}),
      ...(parsed.data.delegationId !== undefined ? { delegationId: parsed.data.delegationId } : {}),
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      updatedAt: nowIso,
    } : s);
    const doneCount = nextSubtasks.filter(s => s.status === 'done').length;
    const allDone = doneCount === nextSubtasks.length;
    const nextPhase = allDone ? 'verify' : 'execute';
    const nextPlan = { ...existing.plan, subtasks: nextSubtasks, updatedAt: nowIso };
    const saved = this.store.upsertCollaborationLifecycle(parent.id, {
      ...existing,
      phase: nextPhase,
      plan: nextPlan,
      updatedAt: nowIso,
    }, `agent:${ctx.parentAgentId}`);
    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    return {
      ok: true,
      data: {
        chainId,
        phase: saved.phase,
        subtaskId: parsed.data.subtaskId,
        status: parsed.data.status,
        doneCount,
        totalCount: nextSubtasks.length,
        nextAction: allDone
          ? '全部子任务已完成，已进入阶段 3「独立验收与交付」。请运行验证命令、完成必需的独立只读复核并处理所有发现回执后，调用 yanshi-collab deliver 提交最终交付报告。'
          : `子任务进度已更新（${doneCount}/${nextSubtasks.length} 已完成），请继续推进剩余子任务。`,
      },
    };
  }

  private handleDeliverIpc(
    parent: WorkItem,
    policy: SessionCollaborationPolicy,
    rawParams: unknown,
  ): Omit<DelegationIpcResponse, 'requestId'> {
    const delivChainId = this.activeChains.get(parent.id) ?? this.store.getLatestDelegationChain(parent.id)?.chainId;
    const delivChain = delivChainId ? this.store.getDelegationChain(delivChainId) : undefined;
    if (policy.lifecycleMode !== 'full_cycle' && delivChain?.directive?.routing?.tier !== 'L3') {
      return { ok: false, code: 'LIFECYCLE_NOT_ENABLED', error: '当前会话未开启全流程闭环' };
    }
    const parsed = DeliverIpcSchema.safeParse(rawParams);
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_DELIVERY', error: `交付报告参数无效：${parsed.error.issues[0]?.message ?? '请提供 summary'}` };
    }
    const ctx = this.runtime.getParentContext(parent.id);
    if (!ctx) return { ok: false, code: 'PARENT_CONTEXT_UNAVAILABLE', error: '无法获取父会话当前执行上下文' };
    const chainId = this.currentChainId(parent.id);
    const existing = this.store.getCollaborationLifecycle(chainId);
    if (!existing?.plan) {
      return { ok: false, code: 'PLAN_REQUIRED', error: '尚未提交执行方案，请先完成分析与执行阶段' };
    }
    if (existing.phase === 'delivered') {
      return { ok: false, code: 'ALREADY_DELIVERED', error: '本轮全流程闭环已完成交付' };
    }
    const isApproved = existing.plan.approvalStatus === 'auto_approved' || existing.plan.approvalStatus === 'approved_by_user';
    if (!isApproved || (existing.phase !== 'execute' && existing.phase !== 'verify')) {
      return { ok: false, code: 'PLAN_NOT_APPROVED', error: '执行方案尚未获批（或已被要求修订），请先重新提交方案并完成执行阶段后再交付' };
    }
    const unfinished = existing.plan.subtasks.filter(s => s.status !== 'done');
    if (unfinished.length > 0) {
      return {
        ok: false,
        code: 'SUBTASKS_INCOMPLETE',
        error: `尚有 ${unfinished.length} 项子任务未完成（${unfinished.map(s => `${s.id}:${s.status}`).join('、')}），请先完成并用 plan-step 标为 done`,
      };
    }
    const testCommands = parsed.data.testCommands ?? [];
    const verificationWaiverReason = parsed.data.verificationWaiverReason?.trim() || undefined;
    if (testCommands.length === 0 && !verificationWaiverReason) {
      return {
        ok: false,
        code: 'VERIFICATION_REQUIRED',
        error: '提交交付报告必须提供至少一条通过的测试/构建命令实证（testCommands），或显式填写免测试依据（verificationWaiverReason）',
      };
    }
    const failedTests = testCommands.filter(t => !t.passed);
    if (failedTests.length > 0) {
      return {
        ok: false,
        code: 'TESTS_FAILED',
        error: `存在未通过的验证命令（${failedTests.map(t => t.command).join('、')}），修复通过前不可交付`,
      };
    }
    const chain = this.store.getDelegationChain(chainId);
    const records = this.store.listDelegationsForParent(parent.id);
    const tree = this.runtime.captureWorktreeTree(ctx.worktree);
    const v3Assessment = assessDelivery(policy, chain, records, { tree });
    if (v3Assessment.gap) {
      return {
        ok: false,
        code: 'DELIVERY_BLOCKED',
        error: v3Assessment.gap,
        ...(v3Assessment.delegationIds?.length ? { data: { delegationIds: v3Assessment.delegationIds } } : {}),
      };
    }
    const changedFilesCount = ctx.baseRef && tree
      ? this.runtime.diffWorktreeFiles(ctx.worktree, ctx.baseRef, tree).length
      : undefined;
    const reviewDelegationIds = records
      .filter(d => d.chainId === chainId && d.mode === 'readonly' && d.status === 'completed' && d.deliveredToParent && !d.task?.waived
        && (d.task?.origin === 'review' || d.task?.intent === '验证'))
      .map(d => d.id);
    let commitResult: { branchName: string; commitSha?: string; note: string } | undefined;
    if (policy.deliveryAction === 'commit_branch') {
      const targetBranch = sanitizeDeliveryBranchName(parsed.data.branchSlug, parent.title);
      const commitMsg = parsed.data.commitMessage ?? `chore(armil): ${existing.plan.goalSummary.slice(0, 72)}`;
      try {
        if (!this.runtime.commitDeliveryToLocalBranch) throw new Error('当前执行器不支持隔离分支提交');
        commitResult = this.runtime.commitDeliveryToLocalBranch(ctx.worktree, targetBranch, commitMsg, parent);
      } catch (error) {
        return {
          ok: false,
          code: 'LOCAL_COMMIT_FAILED',
          error: `整理本地交付分支失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const nowIso = new Date(this.now()).toISOString();
    const deliveryReport: CollaborationDeliveryReport = {
      summary: parsed.data.summary,
      testCommands,
      ...(verificationWaiverReason ? { verificationWaiverReason } : {}),
      reviewDelegationIds,
      ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
      ...(commitResult?.branchName ? { branchName: commitResult.branchName } : {}),
      ...(commitResult?.commitSha ? { commitSha: commitResult.commitSha } : {}),
      ...(commitResult?.note ? { commitNote: commitResult.note } : {}),
      readyForAccept: true,
      deliveredAt: nowIso,
    };
    const saved = this.store.upsertCollaborationLifecycle(parent.id, {
      ...existing,
      phase: 'delivered',
      deliveryReport,
      updatedAt: nowIso,
    }, `agent:${ctx.parentAgentId}`);
    this.tryAutoAppendDecision({
      chainId,
      parentWorkItemId: parent.id,
      roundNumber: ctx.parentRoundNumber,
      stage: 'deliver',
      decision: '闭环验证通过并完成交付',
      rationale: parsed.data.summary.slice(0, 400),
      evidence: [
        ...testCommands.slice(0, 5).map(t => `${t.passed ? '✓' : '✗'} ${t.command}`),
        ...(verificationWaiverReason ? [`免测依据：${verificationWaiverReason.slice(0, 80)}`] : []),
      ],
    });
    // P2-3：交付完成后即时尝试回收单轮全流程策略（运行中轮次安全跳过，待停轮 onParentRoundSettled 兜底回收）
    this.maybeRevertTurnScopedStrategy(parent.id);
    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    return {
      ok: true,
      data: {
        chainId,
        phase: saved.phase,
        deliveryReport,
        nextAction: '全流程闭环交付报告已确认并落盘（未执行任何 git push）。请向用户呈现清晰的交付总结与验收要点。',
      },
    };
  }

  /** 用户审批、要求修改或拒绝处于风险门控暂停态的执行方案（桌面 / iOS 伴侣 / 远端桌面通用） */
  async decidePlan(
    parentWorkItemId: string,
    input: PlanDecisionInput,
    actor = 'admin',
  ): Promise<SessionCollaborationState> {
    // 读当前链、核对卡片、写决定与唤醒批次共用一个 BEGIN IMMEDIATE；提交后才通知运行时。
    this.store.runInTransaction(() => this.recordPlanDecision(parentWorkItemId, input, actor));
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    if (ctx) {
      this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
      if ((input.action === 'approve' || input.action === 'request_changes') && !ctx.isRunningTurn) {
        try {
          await this.maybeWakeParent(parentWorkItemId);
        } catch {
          // 瞬态唤醒失败保留待投递批次，待下次停轮或重启对账重试
        }
      }
    }
    return this.buildCollaborationState(parentWorkItemId);
  }

  private recordPlanDecision(parentWorkItemId: string, input: PlanDecisionInput, actor: string): void {
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (!parent || parent.archivedAt || parent.parentWorkItemId) {
      throw new WorkItemControlError(409, '父会话不可用');
    }
    const current = this.store.getLatestDelegationChain(parentWorkItemId);
    if (!current || current.chainId !== input.chainId) {
      throw new WorkItemControlError(409, '协作链已变化，请刷新后再审批');
    }
    const lifecycle = this.store.getCollaborationLifecycle(current.chainId);
    if (!lifecycle?.plan || lifecycle.phase !== 'awaiting_plan_approval' || lifecycle.plan.approvalStatus !== 'pending_user') {
      throw new WorkItemControlError(409, '当前没有等待你审批的执行方案');
    }
    if (input.planVersion !== lifecycle.plan.version) {
      throw new WorkItemControlError(409, '方案版本已变化，请刷新后再审批');
    }
    const nowIso = new Date(this.now()).toISOString();
    const answers = input.answers ?? {};
    const updatedQuestions = lifecycle.plan.openQuestions.map(q => {
      const provided = typeof answers[q.id] === 'string' ? answers[q.id].trim() : '';
      return provided ? { ...q, answer: provided } : q;
    });
    const note = input.note?.trim() || undefined;
    let nextPhase: CollaborationLifecycleState['phase'];
    let nextPlan = { ...lifecycle.plan, openQuestions: updatedQuestions, updatedAt: nowIso, ...(note ? { userNote: note } : {}) };
    if (input.action === 'approve') {
      nextPhase = 'execute';
      nextPlan = {
        ...nextPlan,
        approvalStatus: 'approved_by_user',
        escalationReasons: [],
        approvedBy: actor,
        approvedAt: nowIso,
      };
    } else if (input.action === 'request_changes') {
      nextPhase = 'analyze';
      nextPlan = {
        ...nextPlan,
        approvalStatus: 'changes_requested',
      };
    } else {
      nextPhase = 'analyze';
      nextPlan = {
        ...nextPlan,
        approvalStatus: 'rejected_by_user',
      };
    }
    this.store.upsertCollaborationLifecycle(parentWorkItemId, {
      ...lifecycle,
      phase: nextPhase,
      plan: nextPlan,
      updatedAt: nowIso,
    }, actor);
    if (input.action !== 'reject') {
      const parentStageId = this.store.listStageTasks(parentWorkItemId)[0]?.id;
      if (!parentStageId) throw new WorkItemControlError(409, '父会话阶段不可用');
      this.store.enqueuePendingParentWakeup({
        batchKey: `plan_decision:${lifecycle.chainId}:v${nextPlan.version}:${input.action}`,
        parentWorkItemId,
        parentStageId,
        callbackMessage: buildPlanDecisionWakeupMessage({ action: input.action, plan: nextPlan, answers, note }),
      });
    }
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
      if (existing.task || policy.version === 3) {
        if (!existing.task || existing.task.owner === 'user' || !existing.deliveredToParent || existing.task.hold || existing.task.waived || existing.status === 'failed')
          return { ok: false, code: 'CONTROL_HELD', error: '当前不可追加复检，请等待回传或用户处理' };
        this.validateChild(existing.childStageId, undefined, true);
        if (params.model && params.model !== existing.targetModel || params.effort && params.effort !== existing.targetEffort || params.to && params.to !== existing.targetAgentId)
          return { ok: false, code: 'TARGET_NOT_ALLOWED', error: '复检不可更换原执行组合' };
      }
      // 红线 6：同一子任务连续复检超过阈值仍未收敛时触发循环熔断（除非用户已显式放行这一次）。
      // 旧实现在用户解除后清掉熔断记录，判断反而落到「没有记录也熔断」，放行从未生效。
      const loopKey = continueLoopKey(existing.id, existing.continuedFromRun);
      if (existing.continuedFromRun >= MAX_CONSECUTIVE_CONTINUE_PER_DELEGATION && !this.loopReleased(parent.id, loopKey)) {
        const detail = `子任务「${existing.title}」已连续复检 ${existing.continuedFromRun} 次仍未收口，已触发循环委派熔断，等待用户确认是否继续`;
        this.loopBlockedByParent.set(parent.id, { chainId, detail, key: loopKey, kind: 'continue', title: existing.title });
        this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
        // 只给主 Agent 的补充说明：此前为「发起复检」写的待处理回执不会被新一轮清掉，放弃复检时必须原样收口。
        const pending = (existing.task?.findings ?? []).filter(f => f.decision === 'pending').length;
        const hint = pending > 0
          ? `。请等用户在界面点「解除循环熔断」后再复检；若决定不再复检，须先用 receipt 按原 evidence 逐字改写本任务的 ${pending} 条待处理发现，否则交付仍受阻`
          : '。请等用户在界面点「解除循环熔断」后再复检';
        return { ok: false, code: 'LOOP_DETECTED', error: `${detail}${hint}` };
      }
      const prevAfterTree = existing.afterTree;
      const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
      const evidence = params.evidence?.trim().slice(0, 500);
      if (existing.task && existing.chainId === chainId && (!beforeTree || beforeTree === existing.afterTree)
        && existing.status !== 'needs_clarification' && (!evidence || this.store.delegationHistory(existing.id).some(a => a.task.evidence === evidence)))
        return { ok: false, code: 'NO_NEW_EVIDENCE', error: '版本未变，请提供新增证据或具体缺口（--evidence）' };
      // 子任务权限严格跟随主对话当前权限，不再被旧子任务或引擎默认值暗中降级
      const effectivePermissionMode = ctx.parentPermissionMode;
      let continuedRes;
      try {
        continuedRes = this.store.continueDelegationAtomic({
          evidence,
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
          subtaskId: params.subtaskId,
          effectivePermissionMode,
          focusFiles: params.files,
          clientRequestId: requestId,
          actor: `agent:${ctx.parentAgentId}`,
          beforeTree,
        });
      } catch (error) {
        return this.formatStoreError(error);
      }
      if (continuedRes.continued && continuedRes.delegation.startApprovalStatus !== 'pending') {
        const incrementalFiles = prevAfterTree && beforeTree && prevAfterTree !== beforeTree
          ? this.runtime.diffWorktreeFiles(ctx.worktree, prevAfterTree, beforeTree)
          : undefined;
        const prompt = buildChildContinuePrompt({
          delegationId: continuedRes.delegation.id,
          runNumber: continuedRes.delegation.continuedFromRun,
          instruction: evidence ? `${task}\n新增证据：${evidence}` : task,
          mode: continuedRes.delegation.mode,
          focusFiles: continuedRes.delegation.focusFiles,
          incrementalFiles,
          prevTree: prevAfterTree,
        });
        await this.launchChild(continuedRes.delegation, ctx.worktree, prompt, true);
      }
      if (continuedRes.continued) {
        this.tryAutoAppendDecision({
          chainId,
          parentWorkItemId: parent.id,
          roundNumber: ctx.parentRoundNumber,
          stage: 'execute',
          decision: `复检续接：${continuedRes.delegation.title}（第 ${continuedRes.delegation.continuedFromRun} 次）`,
          rationale: (evidence || task).slice(0, 300),
          delegationId: continuedRes.delegation.id,
          evidence: [
            ...(continuedRes.delegation.focusFiles?.slice(0, 4) ?? []),
            ...(evidence ? [`新增证据：${evidence.slice(0, 80)}`] : []),
          ],
        });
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
          effectivePermissionMode,
          ...(continuedRes.delegation.startApprovalStatus === 'pending' ? { awaitingUserApproval: true } : {}),
          status: this.store.getDelegation(continuedRes.delegation.id)?.status ?? 'running',
          chainUsed: continuedRes.chain.usedCount,
          chainLimit: continuedRes.chain.maxLimit,
          nextAction: '复检任务已派发至原校验子会话。若本轮不再派发其他子任务，请直接结束本轮等待底座自动回传复检结果。',
        },
      };
    }

    // 2. 新建协作子任务
    // v5 宿主层强守卫：本轮为 L0 直通且非用户显式点名时，拒绝主动发起新委派
    const currentChain = this.store.getDelegationChain(chainId);
    if (currentChain?.directive?.routing?.tier === 'L0' && !currentChain.directive.requested) {
      return {
        ok: false,
        code: 'L0_DELEGATION_BLOCKED',
        error: '本轮已路由为 L0 直通（确定性运维或纯问答），禁止主动委派其他 Agent，请直接处理或在涉及外部操作时向用户确认。',
      };
    }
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
    let resolvedModel = params.model?.trim() && params.model.trim().toLowerCase() !== 'default'
      ? params.model.trim()
      : matchedReviewer?.model;
    let resolvedEffort = params.effort?.trim() && params.effort.trim().toLowerCase() !== 'default'
      ? params.effort.trim()
      : matchedReviewer?.effort;
    const managed = policy.version === 3 ? this.planTask(parent, policy, chainId, target, params) : undefined;
    if (managed) { resolvedModel = managed.route.model; resolvedEffort = managed.route.effort; }
    const triggerReason = typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim().slice(0, 160)
      : undefined;
    const title = (params.title?.trim() || `${target.name} ${mode === 'readonly' ? '校验' : '协作'}：${task.split('\n')[0]}`).slice(0, 120);

    // 门控先于同文案复用；不同版本、子任务或文件集不能冒用旧结果。
    const lifecycle = mode === 'write' && policy.lifecycleMode === 'full_cycle'
      ? this.store.getCollaborationLifecycle(chainId) : undefined;
    if (lifecycle?.phase === 'awaiting_plan_approval')
      return { ok: false, code: 'PLAN_NOT_APPROVED', error: '请先审批当前执行方案' };
    const focusFiles = params.files?.length ? params.files
      : lifecycle?.plan?.subtasks.find(s => s.id === params.subtaskId)?.files;
    // 红线 6：同链同目标重复循环委派检测（避免失控死循环消耗额度）；用户放行只对被拦下的这一次生效
    const candidateFingerprint = normalizeLoopFingerprint(target.id, mode, title, task);
    const sameChainRepeats = this.store
      .listDelegationsForParent(parent.id)
      .filter(d => d.chainId === chainId && normalizeLoopFingerprint(d.targetAgentId, d.mode, d.title, d.instruction) === candidateFingerprint);
    const repeatKey = repeatLoopKey(chainId, candidateFingerprint, sameChainRepeats.length);
    if (sameChainRepeats.length >= MAX_IDENTICAL_DELEGATIONS_PER_CHAIN && !this.loopReleased(parent.id, repeatKey)) {
      const detail = `检测到对 ${target.name} 连续重复派发相同任务「${title}」（已重复 ${sameChainRepeats.length} 次），已触发循环委派熔断并交由用户确认`;
      this.loopBlockedByParent.set(parent.id, { chainId, detail, key: repeatKey, kind: 'repeat', title });
      this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
      return { ok: false, code: 'LOOP_DETECTED', error: detail };
    }

    const beforeTree = this.runtime.captureWorktreeTree(ctx.worktree);
    if (managed) {
      const records = this.store.listDelegationsForParent(parent.id).filter(d => d.chainId === chainId && d.task && !d.task.waived);
      const review = managed.slot === undefined ? undefined : policy.reviewers?.[managed.slot];
      const previous = records.find(d => {
        if (managed.evidence && managed.evidence !== d.task!.evidence) return false;
        if (review && reviewEvidence(d, review, beforeTree)) return true;
        if (d.mode !== mode || d.task!.slot !== managed.slot || d.task!.intent !== managed.intent) return false;
        if (mode === 'write' && !sameWriteScope(d, params.subtaskId, focusFiles, policy, lifecycle)) return false;
        const sameScope = review ? d.task!.reviewKey === managed.reviewKey : d.instruction.trim() === task && d.task!.expected === managed.expected;
        return sameScope && (isActiveDelegationStatus(d.status) || d.beforeTree === beforeTree);
      });
      if (previous) {
        if (!beforeTree || previous.status === 'failed' || previous.status === 'cancelled')
          return { ok: false, code: 'NO_NEW_EVIDENCE', error: '请核对原任务，不能把失败、取消或未核验结果当作有效复核' };
        return { ok: true, data: { delegationId: previous.id, status: previous.status, reused: true, nextAction: '已存在同版任务；有新证据时使用 --continue 和 --evidence' } };
      }
    }
    const changedFiles = ctx.baseRef && beforeTree
      ? this.runtime.diffWorktreeFiles(ctx.worktree, ctx.baseRef, beforeTree)
      : undefined;
    const parentContextBriefing = params.includeContext && this.runtime.buildParentContextBriefing
      ? await this.runtime.buildParentContextBriefing(parent.id)
      : undefined;
    if (lifecycle && this.store.getCollaborationLifecycle(chainId)?.plan?.version !== lifecycle.plan?.version)
      return { ok: false, code: 'PLAN_CHANGED', error: '准备任务期间方案已变化，请按新方案重新委派' };
    const delegationId = shortDelegationId();
    const childGoalPrompt = buildChildDelegationPrompt({
      delegationId,
      parentAgentLabel: ctx.parentAgentLabel,
      mode,
      title,
      instruction: managed ? `${task}\n结束条件：${managed.expected}${managed.evidence ? `\n新增证据：${managed.evidence}` : ''}` : task,
      worktree: ctx.worktree,
      baseRef: ctx.baseRef,
      changedFiles,
      focusFiles,
      parentContextBriefing,
    });

    let createdRes;
    try {
      createdRes = this.store.createDelegationAtomic({
        task: managed,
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
        effectivePermissionMode: this.parentPermission(parent.id),
        subtaskId: params.subtaskId,
        mode,
        title,
        instruction: task,
        ...(triggerReason ? { triggerReason } : {}),
        focusFiles,
        includeParentContext: Boolean(params.includeContext),
        clientRequestId: requestId,
        actor: `agent:${ctx.parentAgentId}`,
        beforeTree,
        childGoalPrompt,
      });
    } catch (error) {
      return this.formatStoreError(error);
    }

    if (createdRes.created && createdRes.delegation.startApprovalStatus !== 'pending') {
      await this.launchChild(createdRes.delegation, ctx.worktree, childGoalPrompt, false);
    }
    if (createdRes.created) {
      const choiceReason = triggerReason || params.intent?.trim() || task.split('\n')[0].slice(0, 160);
      this.tryAutoAppendDecision({
        chainId,
        parentWorkItemId: parent.id,
        roundNumber: ctx.parentRoundNumber,
        stage: 'delegate',
        decision: `委派 ${target.name}：${title}`,
        rationale: triggerReason || params.intent?.trim() || task.slice(0, 300),
        agentChoices: [{
          agentId: target.id,
          agentName: target.name,
          engine: target.engine,
          ...(resolvedModel || target.model ? { model: resolvedModel ?? target.model } : {}),
          role: mode === 'write' ? '可写执行' : '只读校验',
          reason: choiceReason,
          selected: true,
        }],
        evidence: [
          ...(focusFiles?.slice(0, 4) ?? []),
          ...(params.expected?.trim() ? [`预期：${params.expected.trim().slice(0, 80)}`] : []),
        ],
        delegationId: createdRes.delegation.id,
      });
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
        status: latestDelegation?.status ?? createdRes.delegation.status,
        ...(latestDelegation?.startApprovalStatus === 'pending' ? { awaitingUserApproval: true } : {}),
        chainUsed: createdRes.chain.usedCount,
        chainLimit: createdRes.chain.maxLimit,
        nextAction: '子任务已受理并在后台运行。若本轮还需并发派发其他只读校验请继续调用；派发完毕后请直接结束本轮，等待底座自动回传结果唤醒你。',
      },
    };
  }

  private async launchChild(delegation: DelegationRecord, worktree: string, prompt: string, isContinue: boolean): Promise<void> {
    // 续接要先同步复用的进程；等待期间可能被取消、降档或替换，不能再以旧快照启动。
    try {
      if (isContinue) await this.runtime.syncChildPermissionMode?.(delegation, delegation.effectivePermissionMode);
      const live = this.store.getDelegation(delegation.id);
      if (this.stoppingChildren.has(delegation.id) || live?.status !== 'queued' || live.childStageId !== delegation.childStageId
        || live.continuedFromRun !== delegation.continuedFromRun || live.startApprovalStatus === 'pending') return;
      this.validateChild(live.childStageId);
      this.store.updateDelegation(live.id, { status: 'running', startedAt: new Date(this.now()).toISOString() });
      if (isContinue) {
        await this.runtime.continueChildSession(live, worktree, prompt);
      } else {
        await this.runtime.startChildSession(live, worktree, prompt);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.onChildRoundSettled(delegation.childStageId, childFailure(`启动子会话失败：${msg}`));
    }
  }

  /** 用户在右侧协作工作台向已完结子会话手动追问时：恢复为运行中以便新一轮结束后刷新结论与改动统计（保持原 deliveredToParent 标记） */
  onManualChildInput(childStageId: string, body?: string, messageId?: string): void {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || delegation.status === 'cancelled') return;
    const task = delegation.task;
    if (task) {
      if (!body?.trim() || task.supplements?.some(s => s.id === messageId) || delegation.deliveredToParent) return;
      const entry = { id: messageId ?? randomBytes(12).toString('hex'), text: body.trim(), at: new Date(this.now()).toISOString() };
      const restartTakeoverTurn = task.owner === 'user' && (delegation.status === 'completed' || delegation.status === 'needs_clarification');
      const parentCtx = restartTakeoverTurn ? this.runtime.getParentContext(delegation.parentWorkItemId) : undefined;
      const freshBeforeTree = parentCtx ? this.runtime.captureWorktreeTree(parentCtx.worktree) : undefined;
      const nextTask: CollaborationTask = {
        ...task,
        revision: task.revision + 1,
        supplements: [...(task.supplements ?? []), entry],
        ...(restartTakeoverTurn ? {
          previousInput: delegation.execution && { stageAttempt: delegation.execution.stageAttempt, inputSeq: delegation.execution.inputSeq },
          findings: undefined,
        } : {}),
      };
      this.store.updateDelegation(delegation.id, {
        task: nextTask,
        ...(restartTakeoverTurn ? {
          status: 'running',
          ...(freshBeforeTree ? { beforeTree: freshBeforeTree } : {}),
          afterTree: null,
          readonlyBreachFiles: null,
          readonlyVerification: null,
          changedFilesCount: 0,
          execution: null,
          faultKind: null,
          conclusion: null,
          error: null,
          finishedAt: null,
        } : {}),
      });
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
      return;
    }
    if (isTerminalDelegationStatus(delegation.status) || delegation.status === 'rate_limited') {
      const parentCtx = this.runtime.getParentContext(delegation.parentWorkItemId);
      const freshBeforeTree = parentCtx ? this.runtime.captureWorktreeTree(parentCtx.worktree) : undefined;
      this.store.updateDelegation(delegation.id, {
        status: 'running',
        ...(freshBeforeTree ? { beforeTree: freshBeforeTree } : {}),
        afterTree: null,
        readonlyBreachFiles: null,
        readonlyVerification: null,
        changedFilesCount: 0,
        execution: null,
        faultKind: null,
        conclusion: null,
        error: null,
        finishedAt: null,
      });
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    }
  }

  onChildExecution(childStageId: string, execution: DelegationExecution): void {
    const d = this.store.getDelegationByChildStage(childStageId);
    if (!d || isTerminalDelegationStatus(d.status) || d.status === 'stop_unconfirmed' || this.stoppingChildren.has(d.id)) return;
    if (previousInput(d, execution) || d.task?.stopping || d.task?.stopped) return;
    if (this.store.getStageTask(childStageId)?.attempts !== execution.stageAttempt) return;
    const merged = mergeDelegationExecution(d.execution, execution)!;
    let metricsOnly = false;
    if (d.execution?.stageAttempt === execution.stageAttempt) {
      // 工作轮内追加的输入不是新调用，不能把原请求或回执挤掉；复检和人工追问会先清空 execution。
      if (d.execution.inputSeq !== execution.inputSeq) return;
      metricsOnly = d.execution.reportedModel === merged.reportedModel
        && d.execution.reportedEffort === merged.reportedEffort
        && d.execution.requestedModel === merged.requestedModel
        && d.execution.requestedEffort === merged.requestedEffort
        && d.execution.accountLabel === merged.accountLabel
        && d.execution.routeLabel === merged.routeLabel;
      if (metricsOnly && d.execution.inputTokens === merged.inputTokens
        && d.execution.outputTokens === merged.outputTokens
        && d.execution.durationMs === merged.durationMs) return;
    }
    // 纯用量变化仍落库、唤醒父会话增量流，不广播整条 work_item.updated。
    this.store.updateDelegation(d.id, {
      execution: merged,
      ...(d.task && !d.execution ? { task: { ...d.task, startedCount: d.task.startedCount + 1 } } : {}),
    }, metricsOnly ? { emitWorkItemEvent: false } : undefined);
    this.runtime.notifyParentChanged(d.parentWorkItemId, d.parentStageId);
  }

  /** 仅宿主未处理的审批或提问进入待决；启动确认不能被旧进程的回调清除。 */
  onChildApprovalChanged(childStageId: string, hasPendingApproval: boolean): void {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || isTerminalDelegationStatus(delegation.status) || delegation.status === 'stop_unconfirmed'
      || delegation.startApprovalStatus === 'pending') return;
    if (delegation.status === 'rate_limited' || delegation.status === 'queued') return;
    const nextStatus = hasPendingApproval ? 'waiting_approval' : 'running';
    if (delegation.status !== nextStatus) {
      this.store.updateDelegation(delegation.id, { status: nextStatus });
      this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    }
  }

  /** 子会话撞 429 且账号池无备用号（Q14：冒泡进等我，支持改派或重试） */
  onChildRateLimited(childStageId: string, detail: string): void {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || isTerminalDelegationStatus(delegation.status) || delegation.status === 'stop_unconfirmed'
      || delegation.startApprovalStatus === 'pending') return;
    this.store.updateDelegation(delegation.id, { status: 'rate_limited', faultKind: 'quota', error: detail });
    this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
  }

  /** 子会话一轮结束（正常完成 / 文本提问 / 失败 / 取消）：执行事后快照核验与父会话唤醒屏障判定 */
  async onChildRoundSettled(childStageId: string, outcome: ChildTurnSettlement): Promise<void> {
    const delegation = this.store.getDelegationByChildStage(childStageId);
    if (!delegation || isTerminalDelegationStatus(delegation.status) || delegation.status === 'stop_unconfirmed'
      || delegation.startApprovalStatus === 'pending') return;
    if (previousInput(delegation, outcome.execution) || delegation.task?.stopping || delegation.task?.stopped) return;
    if (this.stoppingChildren.has(delegation.id)) return;
    if (outcome.execution && this.store.getStageTask(childStageId)?.attempts !== outcome.execution.stageAttempt) return;
    if (outcome.execution && delegation.execution?.stageAttempt === outcome.execution.stageAttempt
      && delegation.execution.inputSeq > outcome.execution.inputSeq) return;
    if (delegation.status === 'rate_limited') {
      if (outcome.execution && outcome.faultKind === 'quota') {
        this.store.updateDelegation(delegation.id, { execution: outcome.execution });
        this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
      }
      return;
    }

    const finishedAt = new Date(this.now()).toISOString();
    if (outcome.rateLimited && !delegation.task) {
      this.store.updateDelegation(delegation.id, {
        status: 'rate_limited',
        faultKind: 'quota',
        execution: outcome.execution,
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
    if (outcome.faultKind === 'user_cancelled') {
      status = 'cancelled';
    } else if (outcome.sessionState === 'failed' || outcome.sessionState === 'interrupted' || outcome.faultKind) {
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
    } else if (outcome.sessionState === 'question' || outcome.sessionState === 'waiting') {
      // Q15：子会话文本停轮提问或漏写状态行，归类 needs_clarification 交父 Agent 自治处理
      status = 'needs_clarification';
    } else {
      status = 'completed';
    }

    const managed = delegation.task;
    const failing = managed && status === 'failed';
    const safe = !!outcome.effectsClear && outcome.pendingApproval === false && !delegation.task?.stopping
      && diffVerified && !changed.length && delegation.beforeTree === afterTree && delegation.status !== 'waiting_approval'
      && !this.runtime.listChildPendingApprovals(delegation.parentWorkItemId).some(a => a.delegationId === delegation.id);
    if (managed && failing) {
      const previous = this.store.chainAttempts(delegation.chainId).filter(a => a.childStageId !== childStageId && a.task.route.id === managed.route.id).at(-1);
      if (previous?.status === 'failed' || previous?.faultKind) consecutiveFailures = Math.max(2, consecutiveFailures);
    }
    const mergedExecution = mergeDelegationExecution(delegation.execution, outcome.execution);
    const settled = this.store.updateDelegation(delegation.id, {
      status: failing ? 'running' : status,
      ...(managed ? { task: { ...managed, revision: managed.revision + 1, safeToRepeat: safe,
        startedCount: managed.startedCount + Number(!!outcome.execution && !delegation.execution),
        stopping: !!failing && safe && managed.owner !== 'user' && !managed.relayStopped && consecutiveFailures < 2,
        hold: failing ? '正在核对接力条件' : readonlyVerification && readonlyVerification !== 'clean' ? '只读快照异常，请核对变更' : undefined } } : {}),
      afterTree: afterTree ?? null,
      changedFilesCount: changed.length,
      readonlyBreachFiles,
      readonlyVerification,
      execution: mergedExecution,
      faultKind: outcome.faultKind ?? (status === 'failed' ? 'process_fatal' : null),
      conclusion: status === 'failed' || status === 'cancelled' ? null : outcome.conclusion ?? null,
      error: outcome.error ?? (status === 'failed' ? '子任务异常中断，未收到完成回执' : null),
      consecutiveFailures,
      finishedAt,
    });

    this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    if (settled) {
      this.recordBrainTelemetry(settled, { userCancelled: status === 'cancelled' });
    }
    if (failing && settled) return this.settleManagedFailure(settled);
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
    const hasTurnStrategy = policy.enabled && policy.strategy !== 'auto' && policy.strategyScope === 'turn';
    const hasTurnLifecycle = policy.enabled && policy.lifecycleMode === 'full_cycle' && policy.lifecycleScope === 'turn';
    if ((!hasTurnStrategy && !hasTurnLifecycle) || !policy.turnBinding) {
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

    if (policy.version === 3) {
      const chain = this.store.getLatestDelegationChain(parentWorkItemId);
      const lifecycle = chain ? this.store.getCollaborationLifecycle(chain.chainId) : undefined;
      const tree = ctx && this.runtime.captureWorktreeTree(ctx.worktree);
      if (evaluateDelivery(policy, chain, this.store.listDelegationsForParent(parentWorkItemId), { tree, ...(lifecycle ? { lifecycle } : {}) })) return false;
      if (chain && hasTurnStrategy) this.store.setChainDirective(chain.chainId, { ...chain.directive, reviewedTree: tree, reviewers: policy.reviewers,
        reviewCount: policy.strategy === 'dual_review' ? 2 : 1 });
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

  private async deliverParentBatch(
    parentId: string,
    stageId: string,
    batch: { batchKey: string; callbackMessage: string; delegationIds: readonly string[] },
  ): Promise<boolean> {
    const deliver = async () => {
      await this.runtime.wakeParentSession(parentId, stageId, batch.callbackMessage, batch.delegationIds, batch.batchKey);
    };
    if (this.wakeupGuard) {
      if (!await this.wakeupGuard(parentId, deliver)) return false;
    } else {
      await deliver();
    }
    this.store.confirmDelegationDeliveryBatch(batch.batchKey);
    this.runtime.notifyParentChanged(parentId, stageId);
    return true;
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

      // 1. 先补投已持久化待投递批次（含核心重启前已认领的子任务回传与方案审批唤醒），
      //    绝不因其他历史链残留的 hold 记录阻断已确认待投递消息（Bug-CB1 / P1-05）。
      let deliveredAny = false;
      const pendingBatches = this.store.listPendingDelegationDeliveries(parentWorkItemId);
      for (const batch of pendingBatches) {
        if (!await this.deliverParentBatch(parentWorkItemId, ctx.parentStageId, batch)) return deliveredAny;
        deliveredAny = true;
      }

      // 2. 按协作链隔离挂起/活跃/暂停/连败拦截（Bug-CB1）：
      //    同一链内任一子任务被 hold / user 接管 / 正在运行 / 暂停续跑 / 连败阻塞时，仅暂缓该链，
      //    绝不允许旧链残留的失败 hold 跨链锁死新链已完成子任务的自动回传。
      const undeliveredAll = this.store.listUndeliveredDelegations(parentWorkItemId)
        .filter(d => !d.task?.waived);
      const active = this.store.listActiveDelegations(parentWorkItemId);
      const blockedChainIds = new Set<string>();
      for (const d of undeliveredAll) {
        if (d.task && (d.task.owner === 'user' || d.task.hold || d.task.stopping)) {
          blockedChainIds.add(d.chainId);
        }
      }
      for (const d of active) {
        blockedChainIds.add(d.chainId);
      }

      const terminalByChain = new Map<string, DelegationRecord[]>();
      for (const d of undeliveredAll) {
        if (!isTerminalDelegationStatus(d.status)) continue;
        if (blockedChainIds.has(d.chainId)) continue;
        const arr = terminalByChain.get(d.chainId) ?? [];
        arr.push(d);
        terminalByChain.set(d.chainId, arr);
      }
      if (terminalByChain.size === 0) return deliveredAny;

      const deliverable: DelegationRecord[] = [];
      let notifiedRepeatedFailure = false;

      for (const [cid, chainRecords] of terminalByChain.entries()) {
        if (this.store.getDelegationChain(cid)?.autoResumePaused) continue;
        // Q14：若该链存在仍需人工介入的连败 >= 2 记录，停止该链自动续跑进入「等我」
        if (chainRecords.some(isBlockingRepeatedFailure)) {
          notifiedRepeatedFailure = true;
          continue;
        }
        // 若该链全部待回传子任务均为手动取消，认领后把控制权留给人
        if (chainRecords.every(d => d.status === 'cancelled')) {
          this.store.claimUndeliveredDelegationsForWakeup(parentWorkItemId, chainRecords.map(d => d.id));
          this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
          continue;
        }
        deliverable.push(...chainRecords);
      }

      if (notifiedRepeatedFailure) {
        this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
      }
      if (deliverable.length === 0) return deliveredAny;
      const undelivered = deliverable;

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

      return await this.deliverParentBatch(parentWorkItemId, ctx.parentStageId, batch) || deliveredAny;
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
    return this.afterStartDecision(res.delegation, res.approved);
  }

  private async afterStartDecision(delegation: DelegationRecord, approved: boolean): Promise<DelegationRecord> {
    const ctx = this.runtime.getParentContext(delegation.parentWorkItemId);
    if (approved) {
      if (ctx) {
        const resume = delegation.continuedFromRun > 0 && (!delegation.task || delegation.task.attemptNo === 1);
        const childPrompt = resume ? buildChildContinuePrompt({
          delegationId: delegation.id, runNumber: delegation.continuedFromRun, mode: delegation.mode, focusFiles: delegation.focusFiles,
          instruction: delegation.task?.evidence ? `${delegation.instruction}\n新增证据：${delegation.task.evidence}` : delegation.instruction,
        }) : this.store.getWorkItem(delegation.childWorkItemId)?.goal ?? delegation.instruction;
        await this.launchChild(delegation, ctx.worktree, childPrompt, resume);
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

  /** 停机中的回调和复检均不得接管执行。重叠的停止操作只释放自己的保护。 */
  private async withStopGuard<T>(id: string, action: () => T | Promise<T>): Promise<T> {
    this.stoppingChildren.set(id, (this.stoppingChildren.get(id) ?? 0) + 1);
    try { return await action(); }
    finally {
      const remaining = this.stoppingChildren.get(id)! - 1;
      if (remaining) this.stoppingChildren.set(id, remaining);
      else this.stoppingChildren.delete(id);
    }
  }

  private stopChild(d: DelegationRecord, reason: string): Promise<void> {
    return this.withStopGuard(d.id, () => this.runtime.stopChildSession(d, reason));
  }

  /** 单项和级联取消共用。保护持续到 cancelled 或 stop_unconfirmed 落库，不能在收到停机回执时提前释放。 */
  private cancelChildExecution(d: DelegationRecord, reason: string): Promise<DelegationRecord> {
    return this.withStopGuard(d.id, async () => {
      const pending = d.status === 'waiting_approval' && d.startApprovalStatus === 'pending';
      try {
        if (pending) this.store.stopChildDelegationWorkItem(d.childWorkItemId, reason);
        else await this.runtime.stopChildSession(d, reason);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return this.store.updateDelegation(d.id, {
          status: 'stop_unconfirmed', error: `停止未确认：${detail}`,
        })!;
      }
      const latest = this.store.getDelegation(d.id) ?? d;
      const captured = pending ? undefined : this.runtime.captureChildExecution?.(latest);
      const execution = mergeDelegationExecution(latest.execution, captured);
      return this.store.updateDelegation(d.id, {
        status: 'cancelled', faultKind: 'user_cancelled', error: reason,
        ...(execution ? { execution } : {}),
        finishedAt: new Date(this.now()).toISOString(),
      })!;
    });
  }

  /** 取消单个排队中或运行中（含停止未确认或待启动确认）的子任务 */
  async cancelDelegation(delegationId: string, reason = '用户取消子任务'): Promise<DelegationRecord> {
    const delegation = this.store.getDelegation(delegationId);
    if (!delegation) throw new WorkItemControlError(404, '协作子任务不存在');
    if (isTerminalDelegationStatus(delegation.status)) return delegation;
    const updated = await this.cancelChildExecution(delegation, reason);
    if (updated.status === 'cancelled') {
      this.recordBrainTelemetry(updated, { userCancelled: true });
    }
    this.runtime.notifyParentChanged(delegation.parentWorkItemId, delegation.parentStageId);
    if (updated.status === 'stop_unconfirmed') {
      throw new WorkItemControlError(409, `STOP_UNCONFIRMED:${updated.error}；已保留工作区占用，确认进程退出前不会放行新任务或归档/删除`);
    }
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
    const unconfirmed: DelegationRecord[] = [];
    for (const d of active) {
      const updated = await this.cancelChildExecution(d, reason);
      if (updated.status === 'stop_unconfirmed') unconfirmed.push(updated);
      else stopped.push(updated);
    }
    if (stopped.length > 0) {
      this.store.claimUndeliveredDelegationsForWakeup(parentWorkItemId, stopped.map(d => d.id));
    }
    if (stopped.length > 0 || unconfirmed.length > 0) {
      const ctx = this.runtime.getParentContext(parentWorkItemId);
      if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
    }
    if (unconfirmed.length > 0) {
      const summary = unconfirmed.map(d => `${d.title}（${d.error}）`).join('；');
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
      await this.stopChild(prev, cancelReason);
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
      effectivePermissionMode: this.parentPermission(parent.id),
      cancelReason,
      clientRequestId: `reassign_${prev.id}_${Date.now()}`,
      actor: 'admin',
      beforeTree,
      childGoalPrompt,
    });
    if (reassigned.delegation.startApprovalStatus !== 'pending') await this.launchChild(reassigned.delegation, ctx.worktree, childGoalPrompt, false);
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
    const allReady = this.resolveAllowedAgents(parent.id);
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
        const target = spec ? allReady.find(a => a.id === spec.agentId) : pickHetero(used);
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
      const target = spec ? allReady.find(a => a.id === spec.agentId) : pickHetero(new Set());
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

    if (policy.version === 3 && input.preset === 'dual_review' && new Set(plans.map(plan => plan.target.engine)).size !== 2)
      throw new WorkItemControlError(409, '双引擎复核需要两个不同且获准的引擎');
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
      const effectivePermissionMode = this.parentPermission(parent.id);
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
      const managed = policy.version === 3 ? this.planTask(parent, this.effectivePolicy(parent.id), chainId, plan.target,
        { task: plan.task, mode: plan.mode, model: plan.model, effort: plan.effort },
        { agentId: plan.target.id, model: input.targetModel, effort: input.targetEffort }) : undefined;
      if (managed) { plan.model = managed.route.model; plan.effort = managed.route.effort; }
      const res = this.store.createDelegationAtomic({
        id: delegationId,
        task: managed,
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
      if (res.created && res.delegation.startApprovalStatus !== 'pending') {
        await this.launchChild(res.delegation, ctx.worktree, childGoalPrompt, false);
      }
      created.push(this.store.getDelegation(res.delegation.id) ?? res.delegation);
    }

    if (created.length > 0) {
      this.recordBrainTelemetry(created[0], { manualDispatched: true });
    }
    this.runtime.notifyParentChanged(parent.id, ctx.parentStageId);
    return {
      delegations: created,
      collaboration: this.buildCollaborationState(parent.id),
    };
  }

  /**
   * 结案当前协作终止/阻塞态（连续失败 / 429 额度不足 / 单链额度用尽 / 循环熔断 / 挂起失败项）：
   * - 绝不绕过安全红线（stop_unconfirmed 与 pending 启动/工具审批不可跳过）；
   * - v3 强制复核或点名任务走标准 `waive` 审计提交（自动写入结构化原因，绝不伪装成通过）；
   * - 结案后按需唤醒主会话交付同轮其他已完成结果或告知主 Agent 独立继续（主会话运行中不插队打扰）。
   */
  async dismissCollaborationBlock(
    parentWorkItemId: string,
    input: {
      kind?: 'consecutive_failures' | 'rate_limited' | 'limit_reached' | 'loop_detected' | 'held_tasks';
      delegationIds?: readonly string[];
      reason?: string;
      resumeParent?: boolean;
    } = {},
    actor = 'admin',
  ): Promise<SessionCollaborationState> {
    const parent = this.store.getWorkItem(parentWorkItemId);
    if (!parent || parent.archivedAt || parent.parentWorkItemId) {
      throw new WorkItemControlError(409, '父会话不可用');
    }
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    const currentState = this.buildCollaborationState(parentWorkItemId);
    const effectiveKind = input.kind ?? (
      currentState.blockedReason && currentState.blockedReason !== 'stop_unconfirmed'
        ? currentState.blockedReason
        : 'held_tasks'
    );

    if (effectiveKind === 'limit_reached') {
      const chainId = currentState.activeChainId ?? this.currentChainId(parentWorkItemId);
      this.store.acknowledgeDelegationChainLimit(chainId, currentState.activeChainLimit, actor);
      if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
      return this.buildCollaborationState(parentWorkItemId);
    }

    if (effectiveKind === 'loop_detected') {
      this.loopBlockedByParent.delete(parentWorkItemId);
      if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
      return this.buildCollaborationState(parentWorkItemId);
    }

    const all = this.store.listDelegationsForParent(parentWorkItemId);
    const requestedIds = input.delegationIds?.length ? new Set(input.delegationIds) : undefined;
    const isUnsafeToDismiss = (d: DelegationRecord) =>
      d.status === 'stop_unconfirmed' || d.startApprovalStatus === 'pending';

    if (requestedIds) {
      const blockedSafety = all.find(d => requestedIds.has(d.id) && isUnsafeToDismiss(d));
      if (blockedSafety) {
        throw new WorkItemControlError(409, blockedSafety.status === 'stop_unconfirmed'
          ? '子任务停止未确认，请先确认进程已退出后再处理'
          : '待审批任务请明确批准或拒绝');
      }
    }

    const targets = all.filter(d => {
      if (isUnsafeToDismiss(d)) return false;
      if (d.task?.waived) return false;
      if (requestedIds) {
        return requestedIds.has(d.id) && (d.status === 'rate_limited' || isTerminalDelegationStatus(d.status));
      }
      if (effectiveKind === 'rate_limited') {
        return d.status === 'rate_limited'
          || (d.status === 'failed' && d.faultKind === 'quota' && !d.deliveredToParent && Boolean(d.task?.hold));
      }
      if (effectiveKind === 'consecutive_failures') {
        if (currentState.blockedDelegationIds?.length) return currentState.blockedDelegationIds.includes(d.id);
        return !d.deliveredToParent && isBlockingRepeatedFailure(d);
      }
      // held_tasks：覆盖当前所有已终态失败或因异常挂起的未结案子任务（排除用户正在主动接管的正常已完成/运行中项）
      return d.status === 'rate_limited'
        || (d.status === 'failed' && (!d.deliveredToParent || Boolean(d.task?.hold)));
    });

    const dismissedTitles: string[] = [];
    for (const initial of targets) {
      let current = this.store.getDelegation(initial.id);
      if (!current || current.task?.waived || isUnsafeToDismiss(current)) continue;
      const defaultReason = input.reason?.trim() || (
        current.status === 'rate_limited' || current.faultKind === 'quota'
          ? '账号额度不足，用户选择放弃该项并继续'
          : current.consecutiveFailures >= DEFAULT_CONSECUTIVE_FAILURE_LIMIT
            ? `连续失败 ${current.consecutiveFailures} 次，用户选择放弃该项并继续`
            : '子任务执行失败，用户选择放弃该项并继续'
      );

      if (current.status === 'rate_limited') {
        try {
          await this.stopChild(current, defaultReason);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const stopMsg = `停止未确认：${detail}`;
          this.store.updateDelegation(current.id, {
            status: 'stop_unconfirmed',
            ...(current.task ? { task: { ...current.task, revision: current.task.revision + 1, stopping: false, hold: stopMsg } } : {}),
            error: stopMsg,
          });
          if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
          throw new WorkItemControlError(409, `STOP_UNCONFIRMED:${stopMsg}`);
        }
        const stoppedAt = new Date(this.now()).toISOString();
        current = this.store.updateDelegation(current.id, {
          status: 'cancelled',
          faultKind: current.faultKind ?? 'quota',
          error: current.error ? `${current.error}（${defaultReason}）` : defaultReason,
          finishedAt: stoppedAt,
        })!;
      }

      if (current.task) {
        const nextTask: CollaborationTask = {
          ...current.task,
          waived: true,
          owner: 'agent',
          hold: undefined,
          stopping: false,
          relayStopped: true,
          lastAction: defaultReason,
        };
        const waivedRecord = this.store.commitControl(
          current.id,
          {
            requestId: `dismiss:${Date.now()}:${randomBytes(3).toString('hex')}`,
            revision: current.task.revision,
            runNo: current.task.runNo,
            attemptNo: current.task.attemptNo,
            action: 'waive',
            reason: defaultReason,
          },
          actor,
          nextTask,
        );
        this.recordBrainTelemetry(waivedRecord, { waived: true });
      } else if (!current.deliveredToParent) {
        this.store.claimUndeliveredDelegationsForWakeup(parentWorkItemId, [current.id]);
      }
      dismissedTitles.push(current.title);
    }

    // 若本链无活跃子任务且此前处于自动续跑暂停态，同步解除暂停避免再留空停靠条
    if (dismissedTitles.length > 0 && this.store.listActiveDelegations(parentWorkItemId).length === 0) {
      const chainId = currentState.activeChainId ?? this.store.getLatestDelegationChain(parentWorkItemId)?.chainId;
      if (chainId && this.store.getDelegationChain(chainId)?.autoResumePaused) {
        this.store.setDelegationChainPaused(chainId, false);
      }
    }

    this.maybeRevertTurnScopedStrategy(parentWorkItemId);
    if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);

    if (ctx && !ctx.isRunningTurn && this.store.listActiveDelegations(parentWorkItemId).length === 0) {
      const woke = await this.maybeWakeParent(parentWorkItemId);
      if (!woke && input.resumeParent === true && dismissedTitles.length > 0) {
        const names = dismissedTitles.slice(0, 3).map(t => `「${t}」`).join('、');
        const suffix = dismissedTitles.length > 3 ? ` 等 ${dismissedTitles.length} 项` : '';
        await this.resumeWithMessage(
          parentWorkItemId,
          ctx.parentStageId,
          `[协作已放弃] 用户已放弃异常终止的子任务${names}${suffix}，请直接独立继续，切勿宣称已完成这些未通过的校验。`,
        );
      }
    }

    return this.buildCollaborationState(parentWorkItemId);
  }

  /** 控制动作产生的补充提醒也走持久化回传，不能绕过暂停或并发上限。 */
  private async resumeWithMessage(parentWorkItemId: string, parentStageId: string, callbackMessage: string): Promise<void> {
    if (this.store.listPendingDelegationDeliveries(parentWorkItemId).length) return;
    this.store.enqueuePendingParentWakeup({
      batchKey: `resume:${parentWorkItemId}:${this.now()}:${randomBytes(3).toString('hex')}`,
      parentWorkItemId, parentStageId, callbackMessage,
    });
    await this.maybeWakeParent(parentWorkItemId);
  }

  /**
   * 暂停或恢复自动续跑（Q12：恢复时若子任务已跑完则立即唤醒父会话）。
   * 停靠条「解除循环熔断」也走这里：把被拦下的那次操作记为已放行，并在主会话空闲时提醒它继续。
   */
  async setAutoResumePaused(parentWorkItemId: string, paused: boolean): Promise<SessionCollaborationState> {
    const chainId = this.currentChainId(parentWorkItemId);
    this.store.setDelegationChainPaused(chainId, paused);
    const released = paused ? undefined : this.loopBlockedByParent.get(parentWorkItemId);
    if (!paused) {
      if (released) {
        const keys = this.loopReleasesByParent.get(parentWorkItemId) ?? new Set<string>();
        keys.add(released.key);
        this.loopReleasesByParent.set(parentWorkItemId, keys);
      }
      this.loopBlockedByParent.delete(parentWorkItemId);
    }
    const ctx = this.runtime.getParentContext(parentWorkItemId);
    if (ctx) this.runtime.notifyParentChanged(parentWorkItemId, ctx.parentStageId);
    if (!paused) {
      const woke = await this.maybeWakeParent(parentWorkItemId);
      // 熔断时主 Agent 通常已结束本轮在等用户；只清提示不唤醒，用户还得再打字催一次。
      if (released && !woke && ctx && !ctx.isRunningTurn && this.store.listActiveDelegations(parentWorkItemId).length === 0) {
        const message = released.kind === 'continue'
          ? `[循环熔断已解除] 用户已放行子任务「${released.title}」再复检一轮（仅此一次，之后再超限仍会熔断），请按原计划继续；若决定不再复检，请先用 receipt 按原 evidence 收口该任务的待处理发现。`
          : `[循环熔断已解除] 用户已放行重复派发「${released.title}」一次，请按原计划继续。`;
        await this.resumeWithMessage(parentWorkItemId, ctx.parentStageId, message);
      }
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
          await this.resumeWithMessage(
            parentWorkItemId,
            ctx.parentStageId,
            `[协作额度已追加] 用户已将本次协作上限提升至 ${updatedChain.maxLimit} 次（当前已用 ${updatedChain.usedCount} 次），请继续推进未完成的协作与任务。`,
          );
        }
      }
    }
    return this.buildCollaborationState(parentWorkItemId);
  }

  private async syncChildPermission(d: DelegationRecord, mode: UnifiedCockpitPermissionMode): Promise<void> {
    const current = this.store.getDelegation(d.id);
    if (current?.childStageId !== d.childStageId || current.status === 'cancelled'
      || current.effectivePermissionMode !== mode) return;
    await this.runtime.syncChildPermissionMode?.(current, mode);
    if (mode !== 'bypassPermissions' || current.startApprovalStatus !== 'pending' || current.mode !== 'write') return;
    const waiting = this.store.getDelegation(d.id);
    if (waiting?.childStageId !== d.childStageId || waiting.startApprovalStatus !== 'pending'
      || !(waiting.task ?? waiting.legacyStart)?.waitingForWritePermission || this.parentPermission(d.parentWorkItemId) !== mode) return;
    this.validateChild(waiting.childStageId, undefined, true);
    await this.resolveStartApproval(waiting.id, true, '跟随主会话全量放开', 'core');
  }

  /** 主会话切档后，先同步持久化上限，再更新各自进程。 */
  async syncChildPermissionsFromParent(
    parentWorkItemId: string,
    parentPermissionMode: UnifiedCockpitPermissionMode,
  ): Promise<number> {
    const targets = this.store.syncChildDelegationsPermissionMode(parentWorkItemId, parentPermissionMode);
    if (targets.length === 0) return 0;
    for (const d of targets) {
      try {
        await this.syncChildPermission(d, parentPermissionMode);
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
    // 主进程可能在切档成功、子任务镜像尚未更新之间退出。先按父会话对齐数据库，
    // 工具请求仍由执行器追平撤回/停轮日志后重评，不能在这里抢答。
    const active = this.store.listActiveDelegations();
    const modes = new Map<string, UnifiedCockpitPermissionMode | undefined>();
    const updated = new Map<string, DelegationRecord>();
    for (const d of active) {
      const parentId = d.parentWorkItemId;
      if (updated.has(d.id)) continue;
      if (!modes.has(parentId)) modes.set(parentId, this.runtime.getParentContext(parentId)?.parentPermissionMode);
      const mode = modes.get(parentId);
      if (mode && d.effectivePermissionMode !== mode) {
        for (const child of this.store.syncChildDelegationsPermissionMode(parentId, mode)) updated.set(child.id, child);
      }
    }
    const candidates = [
      ...active.map(d => updated.get(d.id) ?? d),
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
      // 升档已落库但未启动就退出：仅重评明确标记的普通写等待，不代替显式确认。
      if (d.status === 'waiting_approval' && d.startApprovalStatus === 'pending') {
        if (d.effectivePermissionMode === 'bypassPermissions' && (d.task ?? d.legacyStart)?.waitingForWritePermission) {
          try { await this.syncChildPermission(d, d.effectivePermissionMode); }
          catch { /* 主会话尚未恢复或授权已变化时保留原待决项 */ }
        }
        continue;
      }
      if (isActiveDelegationStatus(d.status) && this.runtime.inspectChildAfterRestart) {
        const inspected = await this.runtime.inspectChildAfterRestart(d);
        if (!inspected.alive || d.task?.stopped) {
          if (d.status === 'stop_unconfirmed' || d.task?.stopping || d.task?.stopped) {
            const inspectedFailure = inspected.settled?.sessionState === 'failed' && inspected.settled.faultKind
              && inspected.settled.faultKind !== 'process_fatal' ? inspected.settled : undefined;
            const stopped = d.error ? `${d.error}（核心重启后已确认进程退出）` : '核心重启后已确认进程退出';
            // stop_unconfirmed / stopping / stopped 可能是在已记录故障后确认停机失败或接力退避期间重启。
            // 不能把该故障覆写成 user_cancelled，也不能采纳随后出现的矛盾成功回执；交由用户核对后再决定是否重试。
            const knownFailure = (!!d.faultKind && d.faultKind !== 'user_cancelled') || Boolean(d.task?.stopping || d.task?.stopped);
            // 已存在的接力故障说明是系统恢复中的停止，必须保留 failed；若停止来自用户取消，
            // 退出时才发现的故障只补记故障事实，不反转用户已选择的 cancelled 终态。
            const failed = knownFailure;
            const settledExec = mergeDelegationExecution(d.execution, inspected.settled?.execution) ?? d.execution;
            this.store.updateDelegation(d.id, {
              status: failed ? 'failed' : 'cancelled',
              ...(d.task ? { task: { ...d.task, revision: d.task.revision + 1, stopping: false, stopped: true,
                startedCount: d.task.startedCount + Number(!!inspected.settled?.execution && !d.execution),
                hold: failed ? '停机已确认，但故障结果需核对；自动接力已暂停' : undefined } } : {}),
              execution: settledExec,
              faultKind: knownFailure ? (d.faultKind ?? inspectedFailure?.faultKind ?? 'process_fatal') : inspectedFailure?.faultKind ?? 'user_cancelled',
              error: knownFailure ? stopped : inspectedFailure?.error ? `${stopped}；停止前：${inspectedFailure.error}` : stopped,
              finishedAt: new Date(this.now()).toISOString(),
            });
          } else {
            await this.onChildRoundSettled(d.childStageId, inspected.settled ?? {
              sessionState: 'failed',
              error: '核心重启时子会话进程已退出',
            });
          }
        } else if (d.task?.stopping) {
          this.store.updateDelegation(d.id, {
            status: 'stop_unconfirmed',
            task: { ...d.task, revision: d.task.revision + 1, stopping: false, hold: '停止未确认，不能启动下一次尝试' },
          });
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
    options?: ChildApprovalReadOptions,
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
          tool: d.mode === 'write' ? 'write_delegation' : 'delegation_start',
          detail,
          kind: d.mode === 'write' ? 'write_delegation' as const : 'delegation_start' as const,
          safetyHits: d.mode === 'readonly' ? [] : [{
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
      ? (this.runtime.listChildPendingApprovals?.(parentWorkItemId, options) ?? [])
      : [];
    return [...writeStartCards, ...runtimeApprovals];
  }

  /** 构造挂入侧栏未选中会话的轻量协作摘要：只保留状态、计数、阻塞与待审批摘要，不读取子日志预览、不携带长正文 */
  buildCollaborationSummary(parentWorkItemId: string, preloaded?: {
    approvalRead?: ChildApprovalReadOptions;
    workItem?: WorkItem;
    delegations?: DelegationRecord[];
    latestChain?: DelegationChainState;
    chainsById?: ReadonlyMap<string, DelegationChainState>;
    lifecyclesByChainId?: ReadonlyMap<string, CollaborationLifecycleState>;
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
    const lifecycle = chain
      ? (preloaded?.lifecyclesByChainId
        ? preloaded.lifecyclesByChainId.get(chain.chainId)
        : this.store.getCollaborationLifecycle(chain.chainId))
      : undefined;
    const activeDelegations = delegations.filter(d => isActiveDelegationStatus(d.status));
    const undeliveredTerminal = delegations.filter(d => !d.deliveredToParent && isTerminalDelegationStatus(d.status) && !d.task?.waived);
    const anyUndeliveredPaused = undeliveredTerminal.some(d => lookupChain(d.chainId)?.autoResumePaused);
    const isPaused = Boolean(chain?.autoResumePaused || anyUndeliveredPaused);
    const waitingForDelegations = activeDelegations.length > 0 || (undeliveredTerminal.length > 0 && !isPaused);

    const block = computeCollaborationBlockState({
      chain,
      activeDelegations,
      undeliveredTerminal,
      loopBlock: this.loopBlockedByParent.get(parentWorkItemId),
      verbose: false,
    });

    const pendingApprovals = this.collectPendingApprovals(parentWorkItemId, activeDelegations, preloaded?.approvalRead);

    // 侧栏仅需子任务元数据（id/status/title/targetAgentId/readonlyBreachFiles 等），裁掉大段 instruction/conclusion 正文
    const compactDelegations = delegations.map(({ conclusion: _c, instruction: _i, livePreview: _p, ...rest }) => ({
      ...rest,
      instruction: '',
    }));

    const summaryChainId = chainIdForSummary(chain, delegations);
    const activeChainSummary = summaryChainId
      ? this.buildChainSummary(parentWorkItemId, summaryChainId, { chain: summaryChainId === chain?.chainId ? chain : lookupChain(summaryChainId), delegations })
      : undefined;
    const delivery = assessDelivery(policy, chain, delegations, lifecycle ? { lifecycle } : undefined);

    return {
      policy,
      ...(chain ? { activeChainId: chain.chainId } : {}),
      activeChainUsed: chain?.usedCount ?? 0,
      activeChainLimit: chain?.maxLimit ?? policy.maxDelegationsPerChain,
      ...(activeChainSummary ? { activeChainSummary } : {}),
      waitingForDelegations,
      autoResumePaused: isPaused,
      ...(block.blockedReason ? { blockedReason: block.blockedReason, blockedDetail: block.blockedDetail } : {}),
      ...(block.blockedDelegationIds?.length ? { blockedDelegationIds: block.blockedDelegationIds } : {}),
      ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
      delegations: compactDelegations,
      ...(lifecycle ? { lifecycle } : {}),
      ...(chain?.directive?.routing ? { lastRouting: chain.directive.routing } : {}),
      deliveryGap: delivery.gap,
      ...(delivery.delegationIds?.length ? { deliveryGapDelegationIds: delivery.delegationIds } : {}),
    };
  }

  /** 批量构造首页侧栏的轻量协作摘要，将 N×4 SQL 查询压缩为固定 2~3 次批量查询 */
  buildCollaborationSummariesBatch(workItems: readonly WorkItem[], approvalRead?: ChildApprovalReadOptions): Map<string, SessionCollaborationState> {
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
    const lifecycleChainIds: string[] = [];
    for (const w of eligible) {
      const latest = latestChains.get(w.id);
      const activeCid = this.activeChains.get(w.id);
      const effectiveCid = activeCid ?? latest?.chainId;
      if (effectiveCid) lifecycleChainIds.push(effectiveCid);
      if (activeCid && activeCid !== latest?.chainId) extraChainIds.push(activeCid);
      const list = delegationsByParent.get(w.id) ?? [];
      for (const d of list) {
        if (!d.deliveredToParent && isTerminalDelegationStatus(d.status) && d.chainId !== latest?.chainId) {
          extraChainIds.push(d.chainId);
        }
      }
      // 最新链还空着时，头部汇总回退到卡片所在的链；一并批量预取，避免逐会话单查。
      const summaryCid = (!activeCid || activeCid === latest?.chainId) ? chainIdForSummary(latest, list) : undefined;
      if (summaryCid && summaryCid !== latest?.chainId) extraChainIds.push(summaryCid);
    }
    const extraChains = extraChainIds.length ? this.store.listDelegationChainsByIds(extraChainIds) : undefined;
    const lifecyclesByChainId = lifecycleChainIds.length
      ? this.store.listCollaborationLifecyclesByChainIds(lifecycleChainIds)
      : new Map<string, CollaborationLifecycleState>();
    for (const w of eligible) {
      result.set(w.id, this.buildCollaborationSummary(w.id, {
        approvalRead,
        workItem: w,
        delegations: delegationsByParent.get(w.id) ?? [],
        latestChain: latestChains.get(w.id),
        chainsById: extraChains,
        lifecyclesByChainId,
      }));
    }
    return result;
  }

  /** 汇总指定协作链的实际启动量与已知/未知用量（Spec §3.2） */
  buildChainSummary(
    parentWorkItemId: string,
    chainId: string,
    preloaded?: { chain?: DelegationChainState; delegations?: DelegationRecord[] },
  ): ChainExecutionSummary | undefined {
    const chain = preloaded?.chain ?? this.store.getDelegationChain(chainId);
    const archived = this.store.chainAttempts(chainId);
    const delegations = (preloaded?.delegations ?? this.store.listDelegationsForParent(parentWorkItemId))
      .filter(d => d.chainId === chainId);
    if (!chain && archived.length === 0 && delegations.length === 0) return undefined;
    const effectiveChain = chain ?? {
      chainId,
      usedCount: delegations.length,
      maxLimit: this.effectivePolicy(parentWorkItemId).maxDelegationsPerChain,
    };
    return summarizeChainExecution(effectiveChain, archived, delegations);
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
    const undeliveredTerminal = delegations.filter(d => !d.deliveredToParent && isTerminalDelegationStatus(d.status) && !d.task?.waived);
    const anyUndeliveredPaused = undeliveredTerminal.some(d =>
      (chain && d.chainId === chain.chainId ? chain : this.store.getDelegationChain(d.chainId))?.autoResumePaused,
    );
    const isPaused = Boolean(chain?.autoResumePaused || anyUndeliveredPaused);
    const waitingForDelegations = activeDelegations.length > 0 || (undeliveredTerminal.length > 0 && !isPaused);

    const block = computeCollaborationBlockState({
      chain,
      activeDelegations,
      undeliveredTerminal,
      loopBlock: this.loopBlockedByParent.get(parentWorkItemId),
      verbose: true,
    });

    const pendingApprovals = this.collectPendingApprovals(parentWorkItemId, activeDelegations);
    const ctx = this.runtime.getParentEnvStatus
      ? this.runtime.getParentEnvStatus(parentWorkItemId, policy.enabled)
      : this.runtime.getParentContext(parentWorkItemId);

    const enrichedDelegations = delegations.map(d => {
      if (!isActiveDelegationStatus(d.status)) return d;
      const preview = this.runtime.childLivePreview?.(d);
      return preview ? { ...d, livePreview: preview } : d;
    });

    const summaryChainId = chainIdForSummary(chain, delegations);
    const activeChainSummary = summaryChainId
      ? this.buildChainSummary(parentWorkItemId, summaryChainId, { chain: summaryChainId === chain?.chainId ? chain : undefined, delegations })
      : undefined;
    const lifecycle = chain ? this.store.getCollaborationLifecycle(chain.chainId) : undefined;
    const decisions = this.store.listCollaborationDecisions(parentWorkItemId);
    const delivery = assessDelivery(policy, chain, delegations, lifecycle ? { lifecycle } : undefined);

    return {
      policy,
      ...(chain ? { activeChainId: chain.chainId } : {}),
      activeChainUsed: chain?.usedCount ?? 0,
      activeChainLimit: chain?.maxLimit ?? policy.maxDelegationsPerChain,
      ...(activeChainSummary ? { activeChainSummary } : {}),
      waitingForDelegations,
      autoResumePaused: isPaused,
      ...(block.blockedReason ? { blockedReason: block.blockedReason, blockedDetail: block.blockedDetail } : {}),
      ...(block.blockedDelegationIds?.length ? { blockedDelegationIds: block.blockedDelegationIds } : {}),
      ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
      delegations: enrichedDelegations,
      ...(decisions.length > 0 ? { decisions } : {}),
      ...(lifecycle ? { lifecycle } : {}),
      ...(chain?.directive?.routing ? { lastRouting: chain.directive.routing } : {}),
      deliveryGap: delivery.gap,
      ...(delivery.delegationIds?.length ? { deliveryGapDelegationIds: delivery.delegationIds } : {}),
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

function mergeDelegationExecution(prev?: DelegationExecution, next?: DelegationExecution): DelegationExecution | undefined {
  if (!next) return undefined;
  if (!prev || prev.stageAttempt !== next.stageAttempt || prev.inputSeq !== next.inputSeq) return next;
  return {
    ...prev,
    ...(next.requestedModel !== undefined ? { requestedModel: next.requestedModel } : {}),
    ...(next.requestedEffort !== undefined ? { requestedEffort: next.requestedEffort } : {}),
    ...(next.reportedModel !== undefined ? { reportedModel: next.reportedModel } : {}),
    ...(next.reportedEffort !== undefined ? { reportedEffort: next.reportedEffort } : {}),
    ...(next.accountLabel !== undefined ? { accountLabel: next.accountLabel } : {}),
    ...(next.routeLabel !== undefined ? { routeLabel: next.routeLabel } : {}),
    ...(next.inputTokens !== undefined ? { inputTokens: next.inputTokens } : {}),
    ...(next.outputTokens !== undefined ? { outputTokens: next.outputTokens } : {}),
    ...(next.durationMs !== undefined ? { durationMs: next.durationMs } : {}),
  };
}
