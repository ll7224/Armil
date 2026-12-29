/**
 * 偃师驾驶舱：三引擎自主协作与主从子会话委派核心领域类型与纯规则（CD-01）。
 *
 * 保持纯函数与零副作用，供核心编排、CLI 校验、HTTP 契约与单测共用。
 */
import type { ChainExecutionSummary, CollaborationSettings, CollaborationTask, CollaborationUsageSummary } from './collaboration-v3.js';
export type { ChainExecutionSummary, CollaborationUsageSummary };
import type { CollabTaskKind, CollabTier } from './collab-router.js';
import {
  normalizeDeliveryAction,
  normalizeHighRiskTriggers,
  normalizeLifecycleMode,
  normalizePlanApprovalPolicy,
  type CollaborationLifecycleMode,
  type CollaborationLifecycleState,
} from './collaboration-v4.js';
import type { UnifiedCockpitPermissionMode } from './permission.js';
import type { ApprovalQuestion } from './live-input.js';
import type { SafetyRedlineHit } from './delegation-safety.js';
import type { SessionFaultKind } from './session.js';

export const DELEGATION_MODES = ['readonly', 'write'] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

export const COLLABORATION_DECISION_STAGES = [
  'assess',
  'plan',
  'delegate',
  'execute',
  'verify',
  'deliver',
  'skip',
] as const;
export type CollaborationDecisionStage = (typeof COLLABORATION_DECISION_STAGES)[number];

export const COLLABORATION_COMPLEXITIES = ['simple', 'moderate', 'complex'] as const;
export type CollaborationComplexity = (typeof COLLABORATION_COMPLEXITIES)[number];

export interface CollaborationAgentChoice {
  agentId: string;
  agentName?: string;
  engine?: string;
  model?: string;
  role?: string;
  reason: string;
  /** true 表示选中由该 Agent 承担；false 表示评估后放弃/不选 */
  selected?: boolean;
}

export interface CollaborationDecisionNode {
  id: string;
  chainId: string;
  parentWorkItemId: string;
  roundNumber: number;
  seq: number;
  stage: CollaborationDecisionStage;
  decision: string;
  complexity?: CollaborationComplexity;
  rationale: string;
  agentChoices?: CollaborationAgentChoice[];
  evidence?: string[];
  delegationId?: string;
  source: 'model' | 'auto';
  createdAt: string;
}

export const COLLABORATION_STRATEGIES = ['auto', 'verify', 'dual_review'] as const;
export type CollaborationStrategy = (typeof COLLABORATION_STRATEGIES)[number];

export const COLLABORATION_STRATEGY_SCOPES = ['turn', 'session'] as const;
export type CollaborationStrategyScope = (typeof COLLABORATION_STRATEGY_SCOPES)[number];

export interface CollaborationReturnTarget {
  reviewers?: CollaborationReviewerSpec[];
  strategyScope?: CollaborationStrategyScope;
  lifecycleMode?: CollaborationLifecycleMode;
  lifecycleScope?: CollaborationStrategyScope;
  enabled: boolean;
  strategy: CollaborationStrategy;
}

export interface CollaborationTurnBinding {
  attempt: number;
  roundNumber: number;
  consumedAt: string;
}

export interface CollaborationReviewerSpec {
  accountId?: string;
  routeLabel?: string;
  agentId: string;
  /** 指定用于兜底校验/复核的强模型；省略或 default 表示沿用该 Agent 默认模型 */
  model?: string;
  /** 指定该校验模型的推理强度（如 high / xhigh / max）；省略或 default 表示默认 */
  effort?: string;
  /** 双引擎复核等场景下该评审位的聚焦方向（如「边界与回归」「架构与简洁性」） */
  focus?: string;
}

export const DELEGATION_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'rate_limited',
  'stop_unconfirmed',
  'completed',
  'needs_clarification',
  'failed',
  'cancelled',
] as const;
export type DelegationStatus = (typeof DELEGATION_STATUSES)[number];

export const TERMINAL_DELEGATION_STATUSES: ReadonlySet<DelegationStatus> = new Set([
  'completed',
  'needs_clarification',
  'failed',
  'cancelled',
]);

export const ACTIVE_DELEGATION_STATUSES: ReadonlySet<DelegationStatus> = new Set([
  'queued',
  'running',
  'waiting_approval',
  'rate_limited',
  'stop_unconfirmed',
]);

export type DelegationBlockedReason =
  | 'limit_reached'
  | 'consecutive_failures'
  | 'rate_limited'
  | 'stop_unconfirmed'
  | 'loop_detected';

export type DelegationStartApprovalStatus = 'pending' | 'approved' | 'denied';

export interface SessionCollaborationPolicy extends CollaborationSettings {
  enabled: boolean;
  /** 协作工作流策略：auto=按需自主、verify=单引擎兜底校验、dual_review=双引擎并行复核 */
  strategy: CollaborationStrategy;
  /** verify / dual_review 生效粒度：turn=仅本轮（默认，用完自动还原 returnAfterTurn）、session=持续每轮锁定 */
  strategyScope?: CollaborationStrategyScope;
  /** strategyScope==='turn' 时记录切换前的原始底盘状态，供本轮闭环结束后自动还原 */
  returnAfterTurn?: CollaborationReturnTarget;
  /** strategyScope==='turn' 已被某轮用户输入消费注入后的绑定记录（防未发送误回退、支持重启幂等还原） */
  turnBinding?: CollaborationTurnBinding;
  /** 指定兜底/复核专家清单（Agent + 强模型 + 推理强度）；verify 取首位，dual_review 取前两位 */
  reviewers?: CollaborationReviewerSpec[];
  /** 策略最近一次开启或切换为 verify/dual_review 的时间戳（ISO），用于避免误把策略生效前的历史轮标为漏检 */
  strategyActivatedAt?: string;
  /** 允许委派的目标驾驶舱 Agent ID 列表；未指定表示继承，v3 空数组表示明确禁止全部 */
  allowedAgentIds?: string[];
  /** 单次用户指令链允许的最大自动委派次数（默认 6） */
  maxDelegationsPerChain: number;
  /** 同轮 readonly 最大并发数（默认 3） */
  maxParallelReadonly: number;
  /** 最大嵌套深度（首版强制为 1） */
  maxDepth: 1;
  /** 子任务长时运行提醒阈值（分钟，0 表示关闭，默认 30） */
  longRunRemindMinutes: number;
}

export const DEFAULT_COLLABORATION_MAX_PER_CHAIN = 6;
export const DEFAULT_COLLABORATION_MAX_PARALLEL_READONLY = 3;
export const DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES = 30;
export const DEFAULT_CONSECUTIVE_FAILURE_LIMIT = 2;

export function normalizeCollaborationStrategy(raw?: unknown): CollaborationStrategy {
  return raw === 'verify' || raw === 'dual_review' ? raw : 'auto';
}

export function normalizeCollaborationStrategyScope(
  raw?: unknown,
  fallback: CollaborationStrategyScope = 'session',
): CollaborationStrategyScope {
  if (raw === 'turn' || raw === 'session') return raw;
  return fallback;
}

function normalizeCollaborationReturnTarget(
  raw?: unknown,
  opts: { defaultStrategyScope?: CollaborationStrategyScope } = {},
): CollaborationReturnTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as {
    enabled?: unknown;
    strategy?: unknown;
    strategyScope?: unknown;
    reviewers?: unknown;
    lifecycleMode?: unknown;
    lifecycleScope?: unknown;
  };
  const enabled = Boolean(obj.enabled);
  const rawStrategy = enabled ? normalizeCollaborationStrategy(obj.strategy) : 'auto';
  const targetScope = rawStrategy !== 'auto'
    ? normalizeCollaborationStrategyScope(obj.strategyScope, opts.defaultStrategyScope ?? 'session')
    : undefined;
  // 只有显式长期复核（session）才可作为恢复目标；嵌套 turn 或默认 turn 下缺省范围均降级为 auto，防止升级为持续复核
  const strategy = rawStrategy !== 'auto' && targetScope === 'session' ? rawStrategy : 'auto';
  const reviewers = strategy !== 'auto'
    ? normalizeCollaborationReviewers(obj.reviewers as CollaborationReviewerSpec[] | undefined)
    : undefined;
  const rawLifecycleMode = enabled ? normalizeLifecycleMode(obj.lifecycleMode) : 'standard';
  const rawLifecycleScope = rawLifecycleMode === 'full_cycle'
    ? normalizeCollaborationStrategyScope(obj.lifecycleScope, opts.defaultStrategyScope ?? 'session')
    : undefined;
  const lifecycleMode = rawLifecycleMode === 'full_cycle' && rawLifecycleScope === 'session' ? 'full_cycle' : undefined;
  return {
    enabled,
    strategy,
    ...(strategy !== 'auto' ? { strategyScope: 'session' as const } : {}),
    ...(reviewers ? { reviewers } : {}),
    ...(lifecycleMode ? { lifecycleMode, lifecycleScope: 'session' as const } : {}),
  };
}

function normalizeCollaborationTurnBinding(raw?: unknown): CollaborationTurnBinding | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as { attempt?: unknown; roundNumber?: unknown; consumedAt?: unknown };
  const attempt = Number(obj.attempt);
  const roundNumber = Number(obj.roundNumber);
  const consumedAt = typeof obj.consumedAt === 'string' && obj.consumedAt.trim() ? obj.consumedAt.trim() : '';
  if (!Number.isInteger(attempt) || attempt < 1 || !Number.isInteger(roundNumber) || roundNumber < 1 || !consumedAt) {
    return undefined;
  }
  return { attempt, roundNumber, consumedAt };
}

function normalizeOptionalToken(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'default') return undefined;
  return trimmed;
}

export function normalizeCollaborationReviewers(
  raw?: ReadonlyArray<Partial<CollaborationReviewerSpec>> | null,
): CollaborationReviewerSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CollaborationReviewerSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const agentId = typeof item.agentId === 'string' ? item.agentId.trim() : '';
    if (!agentId) continue;
    const model = normalizeOptionalToken(item.model);
    const effort = normalizeOptionalToken(item.effort);
    const focus = typeof item.focus === 'string' && item.focus.trim() ? item.focus.trim().slice(0, 120) : undefined;
    out.push({
      agentId,
      ...(item.accountId ? { accountId: item.accountId } : {}),
      ...(item.routeLabel ? { routeLabel: item.routeLabel } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(focus ? { focus } : {}),
    });
    if (out.length >= 4) break;
  }
  return out.length > 0 ? out : undefined;
}

export function collaborationPolicySignature(policy: SessionCollaborationPolicy): string {
  return JSON.stringify([
    policy.enabled,
    policy.version, policy.revision, policy.processEnabled,
    policy.strategy,
    policy.strategyScope ?? '',
    policy.reviewers ?? [],
    policy.allowedAgentIds ?? [],
    policy.lifecycleMode ?? 'standard',
    policy.lifecycleScope ?? '',
    policy.planApprovalPolicy ?? 'auto_unless_high_risk',
    policy.planChallengeRequired ?? true,
    policy.deliveryAction ?? 'ready_for_review',
    policy.allowPlanWriteDelegation ?? false,
  ]);
}

export function normalizeCollaborationPolicy(
  raw?: Partial<SessionCollaborationPolicy> | null,
  opts: { defaultStrategyScope?: CollaborationStrategyScope } = {},
): SessionCollaborationPolicy {
  const maxPerChain = Number.isInteger(raw?.maxDelegationsPerChain)
    ? Math.max(1, Math.min(50, raw!.maxDelegationsPerChain!))
    : DEFAULT_COLLABORATION_MAX_PER_CHAIN;
  const maxParallel = Number.isInteger(raw?.maxParallelReadonly)
    ? Math.max(1, Math.min(6, raw!.maxParallelReadonly!))
    : DEFAULT_COLLABORATION_MAX_PARALLEL_READONLY;
  const longRun = Number.isInteger(raw?.longRunRemindMinutes)
    ? Math.max(0, Math.min(1440, raw!.longRunRemindMinutes!))
    : DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES;
  const allowedAgentIds = Array.isArray(raw?.allowedAgentIds)
    ? [...new Set(raw!.allowedAgentIds.map(id => String(id).trim()).filter(Boolean))]
    : undefined;
  const v3 = raw?.version === 3;
  const lifecycleMode = raw?.lifecycleMode !== undefined ? normalizeLifecycleMode(raw.lifecycleMode) : undefined;
  const isFullCycle = lifecycleMode === 'full_cycle';
  const strategy = normalizeCollaborationStrategy(raw?.strategy);
  const processEnabled = isFullCycle
    ? true
    : (raw?.processEnabled ?? (Boolean(raw?.enabled) && strategy === 'auto'));
  const enabled = isFullCycle ? true : (v3 ? processEnabled || strategy !== 'auto' : Boolean(raw?.enabled));
  const hasScopedStrategy = enabled && strategy !== 'auto';
  const strategyScope = hasScopedStrategy
    ? normalizeCollaborationStrategyScope(raw?.strategyScope, opts.defaultStrategyScope ?? 'session')
    : undefined;
  const lifecycleScope = isFullCycle
    ? normalizeCollaborationStrategyScope(raw?.lifecycleScope, opts.defaultStrategyScope ?? 'turn')
    : undefined;
  const needsTurnReturn = (hasScopedStrategy && strategyScope === 'turn') || (isFullCycle && lifecycleScope === 'turn');
  const returnAfterTurn = needsTurnReturn
    ? (normalizeCollaborationReturnTarget(raw?.returnAfterTurn, opts) ?? { enabled: v3 ? processEnabled : true, strategy: 'auto' as const })
    : undefined;
  const turnBinding = needsTurnReturn
    ? normalizeCollaborationTurnBinding(raw?.turnBinding)
    : undefined;
  const reviewers = normalizeCollaborationReviewers(raw?.reviewers);
  const strategyActivatedAt = hasScopedStrategy
    && typeof raw?.strategyActivatedAt === 'string' && raw.strategyActivatedAt.trim()
    ? raw.strategyActivatedAt.trim()
    : undefined;
  const planApprovalPolicy = raw?.planApprovalPolicy !== undefined
    ? normalizePlanApprovalPolicy(raw.planApprovalPolicy)
    : undefined;
  const planChallengeRequired = typeof raw?.planChallengeRequired === 'boolean'
    ? raw.planChallengeRequired
    : undefined;
  const highRiskTriggers = normalizeHighRiskTriggers(raw?.highRiskTriggers);
  const deliveryAction = raw?.deliveryAction !== undefined
    ? normalizeDeliveryAction(raw.deliveryAction)
    : undefined;
  const allowPlanWriteDelegation = typeof raw?.allowPlanWriteDelegation === 'boolean'
    ? raw.allowPlanWriteDelegation
    : undefined;
  return {
    enabled,
    strategy,
    ...(strategyScope ? { strategyScope } : {}),
    ...(returnAfterTurn ? { returnAfterTurn } : {}),
    ...(turnBinding ? { turnBinding } : {}),
    ...(reviewers ? { reviewers } : {}),
    ...(strategyActivatedAt ? { strategyActivatedAt } : {}),
    ...(lifecycleMode ? { lifecycleMode } : {}),
    ...(lifecycleScope ? { lifecycleScope } : {}),
    ...(planApprovalPolicy ? { planApprovalPolicy } : {}),
    ...(planChallengeRequired !== undefined ? { planChallengeRequired } : {}),
    ...(highRiskTriggers !== undefined ? { highRiskTriggers } : {}),
    ...(deliveryAction ? { deliveryAction } : {}),
    ...(allowPlanWriteDelegation !== undefined ? { allowPlanWriteDelegation } : {}),
    ...(v3 ? {
      version: 3 as const, processEnabled, revision: raw.revision ?? 1,
      excludedAgentIds: raw.excludedAgentIds ?? [], allowedRoutes: raw.allowedRoutes ?? {}, preferredRoutes: raw.preferredRoutes ?? {},
      confirmation: raw.confirmation ?? 'never', confirmModels: raw.confirmModels ?? [],
      relayLimit: Math.max(-1, Math.min(4, raw.relayLimit ?? 4)), maxRecoveries: Math.max(0, Math.min(6, raw.maxRecoveries ?? 2)),
    } : {}),
    ...(allowedAgentIds && (v3 || allowedAgentIds.length > 0) ? { allowedAgentIds } : {}),
    maxDelegationsPerChain: maxPerChain,
    maxParallelReadonly: v3 ? Math.min(3, maxParallel) : maxParallel,
    maxDepth: 1,
    longRunRemindMinutes: longRun,
  };
}

/** 本轮实际发送和收到的字段。stageAttempt 是执行器编号，不是协作重试计数。 */
export interface DelegationExecution {
  stageAttempt: number;
  inputSeq: number;
  requestedModel?: string;
  requestedEffort?: string;
  reportedModel?: string;
  reportedEffort?: string;
  accountLabel?: string;
  routeLabel?: string;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
}

export interface DelegationRecord {
  task?: CollaborationTask;
  /** 兼容无 v3 任务单的委派。只持久化宿主的启动依据，不改变旧控制接口。 */
  legacyStart?: Pick<CollaborationTask, 'writePlan' | 'waitingForWritePermission'>;
  id: string;
  parentWorkItemId: string;
  parentStageId: string;
  parentAttempt: number;
  parentRoundNumber: number;
  chainId: string;
  chainSeq: number;
  depth: 1;

  childWorkItemId: string;
  childStageId: string;
  targetAgentId: string;
  targetEngine: string;
  targetModel?: string;
  targetEffort?: string;
  execution?: DelegationExecution;
  faultKind?: SessionFaultKind;
  effectivePermissionMode: UnifiedCockpitPermissionMode;
  mode: DelegationMode;

  title: string;
  instruction: string;
  /** 模型按需自主介入时的简短触发原因（--reason） */
  triggerReason?: string;
  /** 红线 6：自主 write 委派的启动前用户确认状态 */
  startApprovalStatus?: DelegationStartApprovalStatus;
  /** 自主 write 委派启动前审批结果说明（如用户拒绝原因） */
  startApprovalReason?: string;
  focusFiles?: string[];
  includeParentContext?: boolean;
  continuedFromRun: number;

  status: DelegationStatus;
  deliveredToParent: boolean;
  deliveredAt?: string;

  beforeTree?: string;
  afterTree?: string;
  changedFilesCount: number;
  readonlyBreachFiles?: string[];
  /** 只读核验结论：clean=零改动；breach=独享快照确认越权；shared_dirty=共享工作区同期并发变动、归因不确定；unverifiable=快照缺失或比对失败 */
  readonlyVerification?: 'clean' | 'breach' | 'shared_dirty' | 'unverifiable';

  conclusion?: string;
  error?: string;
  consecutiveFailures: number;

  clientRequestId: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  longRunRemindedAt?: string;
  /** 仅运行时填充：running 状态下供主对话内联卡片展示的 1-2 行步骤预览 */
  livePreview?: string;
}

export interface DelegationChainState {
  directive?: {
    locks?: import('./collaboration-v3.js').RouteLock;
    requested?: boolean;
    ambiguous?: boolean;
    substantive?: boolean;
    initialTree?: string;
    reviewedTree?: string;
    reviewers?: CollaborationReviewerSpec[];
    reviewCount?: number;
    /** 用户已确认本链不再追加额度（仅当 chain.maxLimit <= acknowledgedLimit 时不再报 limit_reached） */
    acknowledgedLimit?: number;
    /** v5 每轮自适应协作路由决策（L0～L3、任务类型与 L0 快速直通标记） */
    routing?: {
      tier: CollabTier;
      taskKind: CollabTaskKind;
      fastPathExempt?: boolean;
      appliedRuleIds?: string[];
    };
  };
  chainId: string;
  parentWorkItemId: string;
  usedCount: number;
  maxLimit: number;
  autoResumePaused: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DelegationPendingApproval {
  delegationId: string;
  childStageId: string;
  childWorkItemId: string;
  childAttempt?: number;
  targetAgentId: string;
  targetEngine: string;
  title: string;
  approvalId: string;
  tool: string;
  detail?: string;
  kind?: 'approval' | 'question' | 'write_delegation' | 'delegation_start';
  questions?: ApprovalQuestion[];
  safetyHits?: SafetyRedlineHit[];
  createdAt: string;
}

export interface SessionCollaborationState {
  deliveryGap?: string;
  /** 缺口来自未处理完的发现时，指出是哪几个协作任务（界面据此点名，不必再翻透视页） */
  deliveryGapDelegationIds?: string[];
  policy: SessionCollaborationPolicy;
  activeChainId?: string;
  activeChainUsed: number;
  activeChainLimit: number;
  /** 全链执行汇总；当前链还没启动过任何委派时，改为汇总最近一条有委派的链（与时间线卡片一致） */
  activeChainSummary?: ChainExecutionSummary;
  waitingForDelegations: boolean;
  autoResumePaused: boolean;
  blockedReason?: DelegationBlockedReason;
  blockedDetail?: string;
  /** 造成当前阻塞的具体协作子任务 ID（供停靠条直达透视改派、一键放弃或指纹收起） */
  blockedDelegationIds?: string[];
  pendingApprovals?: DelegationPendingApproval[];
  delegations: DelegationRecord[];
  /** 主 Agent 自主决策链路节点（含任务研判、选人依据、验证与收口决策，供可视化展示） */
  decisions?: CollaborationDecisionNode[];
  /** v4 全流程弹性闭环的当前链阶段、方案、子任务进度与交付报告 */
  lifecycle?: CollaborationLifecycleState;
  /** v5 当前链最新一轮的自适应协作路由摘要（L0～L3 与直通标记） */
  lastRouting?: {
    tier: CollabTier;
    taskKind: CollabTaskKind;
    fastPathExempt?: boolean;
    appliedRuleIds?: string[];
  };
  /** 当前存活父进程是否已注入协作环境（true=本轮已就绪，false=需等当前轮结束下轮生效） */
  envReady?: boolean;
  /** 运行中首次开启协作但当前轮尚未结束时，提示下一轮生效 */
  pendingRestartNotice?: string;
}

export function isTerminalDelegationStatus(status: DelegationStatus): boolean {
  return TERMINAL_DELEGATION_STATUSES.has(status);
}

export function isActiveDelegationStatus(status: DelegationStatus): boolean {
  return ACTIVE_DELEGATION_STATUSES.has(status);
}

const PERMISSION_RANK: Record<UnifiedCockpitPermissionMode, number> = {
  default: 0,
  auto: 1,
  bypassPermissions: 2,
};

/** 子会话默认继承当前主档位。只有显式收紧的上限参与求交，不能把引擎默认值或旧镜像当成上限。 */
export function capDelegationPermission(
  requestedLimit: UnifiedCockpitPermissionMode | undefined,
  parentCurrent: UnifiedCockpitPermissionMode,
): UnifiedCockpitPermissionMode {
  return requestedLimit && PERMISSION_RANK[requestedLimit] <= PERMISSION_RANK[parentCurrent]
    ? requestedLimit
    : parentCurrent;
}

/**
 * Q7 / agy 窄白名单校验（实测 agy 1.5.24 对 run_command 发 session/request_permission）：
 * 仅允许严格的单条 `yanshi-collab` 调用，彻底拒绝一切 shell 串联、管道、命令替换、重定向、换行或后台符。
 */
const FORBIDDEN_SHELL_META = /[;&|`$<>()\r\n\\]/;
const ALLOWED_SUBCOMMANDS = new Set(['delegate', 'agents', 'status', 'receipt', 'plan', 'plan-step', 'deliver', 'decide']);

export function isSafeYanshiCollabCommand(
  commandLine: string | undefined,
  expectedCollabBinPath?: string,
): boolean {
  if (typeof commandLine !== 'string') return false;
  const trimmed = commandLine.trim();
  if (!trimmed || trimmed.length > 16_384) return false;
  // 禁止一切可能导致命令拼接/替换/重定向的 shell 元字符（支持纯单/双引号包裹参数值）
  // 注意：为防双引号内发生 $(...) 或 `...` 或 $VAR 扩展，先检查原始串中的危险字符
  if (FORBIDDEN_SHELL_META.test(trimmed)) return false;
  const tokens = splitSimpleArgs(trimmed);
  if (!tokens || tokens.length < 2) return false;
  const [bin, sub] = tokens;
  const allowedBin = bin === 'yanshi-collab'
    || (typeof expectedCollabBinPath === 'string' && expectedCollabBinPath.length > 0 && bin === expectedCollabBinPath);
  if (!allowedBin) return false;
  return ALLOWED_SUBCOMMANDS.has(sub);
}

function splitSimpleArgs(input: string): string[] | undefined {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) return undefined;
  if (current.length > 0) args.push(current);
  return args;
}
