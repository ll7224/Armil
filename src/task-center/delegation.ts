/**
 * 偃师驾驶舱：三引擎自主协作与主从子会话委派核心领域类型与纯规则（CD-01）。
 *
 * 保持纯函数与零副作用，供核心编排、CLI 校验、HTTP 契约与单测共用。
 */
import type { UnifiedCockpitPermissionMode } from './permission.js';
import type { ApprovalQuestion } from './live-input.js';

export const DELEGATION_MODES = ['readonly', 'write'] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

export const COLLABORATION_STRATEGIES = ['auto', 'verify', 'dual_review'] as const;
export type CollaborationStrategy = (typeof COLLABORATION_STRATEGIES)[number];

export interface CollaborationReviewerSpec {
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
  | 'stop_unconfirmed';

export interface SessionCollaborationPolicy {
  enabled: boolean;
  /** 协作工作流策略：auto=按需自主、verify=单引擎兜底校验、dual_review=双引擎并行复核 */
  strategy: CollaborationStrategy;
  /** 指定兜底/复核专家清单（Agent + 强模型 + 推理强度）；verify 取首位，dual_review 取前两位 */
  reviewers?: CollaborationReviewerSpec[];
  /** 策略最近一次开启或切换为 verify/dual_review 的时间戳（ISO），用于避免误把策略生效前的历史轮标为漏检 */
  strategyActivatedAt?: string;
  /** 允许委派的目标驾驶舱 Agent ID 列表；空数组或未指定表示允许当前项目全部已就绪本地 Agent */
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
    policy.strategy,
    policy.reviewers ?? [],
    policy.allowedAgentIds ?? [],
  ]);
}

export function normalizeCollaborationPolicy(
  raw?: Partial<SessionCollaborationPolicy> | null,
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
  const strategy = normalizeCollaborationStrategy(raw?.strategy);
  const reviewers = normalizeCollaborationReviewers(raw?.reviewers);
  const strategyActivatedAt = Boolean(raw?.enabled) && strategy !== 'auto'
    && typeof raw?.strategyActivatedAt === 'string' && raw.strategyActivatedAt.trim()
    ? raw.strategyActivatedAt.trim()
    : undefined;
  return {
    enabled: Boolean(raw?.enabled),
    strategy,
    ...(reviewers ? { reviewers } : {}),
    ...(strategyActivatedAt ? { strategyActivatedAt } : {}),
    ...(allowedAgentIds && allowedAgentIds.length > 0 ? { allowedAgentIds } : {}),
    maxDelegationsPerChain: maxPerChain,
    maxParallelReadonly: maxParallel,
    maxDepth: 1,
    longRunRemindMinutes: longRun,
  };
}

export interface DelegationRecord {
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
  effectivePermissionMode: UnifiedCockpitPermissionMode;
  mode: DelegationMode;

  title: string;
  instruction: string;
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
  kind?: 'approval' | 'question';
  questions?: ApprovalQuestion[];
  createdAt: string;
}

export interface SessionCollaborationState {
  policy: SessionCollaborationPolicy;
  activeChainId?: string;
  activeChainUsed: number;
  activeChainLimit: number;
  waitingForDelegations: boolean;
  autoResumePaused: boolean;
  blockedReason?: DelegationBlockedReason;
  blockedDetail?: string;
  pendingApprovals?: DelegationPendingApproval[];
  delegations: DelegationRecord[];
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

/**
 * Q12 权限封顶：子会话权限取目标默认权限，但绝不高于父会话当前权限。
 */
export function capDelegationPermission(
  targetDefault: UnifiedCockpitPermissionMode,
  parentCurrent: UnifiedCockpitPermissionMode,
): UnifiedCockpitPermissionMode {
  return PERMISSION_RANK[targetDefault] <= PERMISSION_RANK[parentCurrent]
    ? targetDefault
    : parentCurrent;
}

/**
 * Q7 / agy 窄白名单校验（实测 agy 1.5.24 对 run_command 发 session/request_permission）：
 * 仅允许严格的单条 `yanshi-collab` 调用，彻底拒绝一切 shell 串联、管道、命令替换、重定向、换行或后台符。
 */
const FORBIDDEN_SHELL_META = /[;&|`$<>()\r\n\\]/;
const ALLOWED_SUBCOMMANDS = new Set(['delegate', 'agents', 'status']);

export function isSafeYanshiCollabCommand(commandLine: string | undefined): boolean {
  if (typeof commandLine !== 'string') return false;
  const trimmed = commandLine.trim();
  if (!trimmed || trimmed.length > 16_384) return false;
  // 禁止一切可能导致命令拼接/替换/重定向的 shell 元字符（支持纯单/双引号包裹参数值）
  // 注意：为防双引号内发生 $(...) 或 `...` 或 $VAR 扩展，先检查原始串中的危险字符
  if (FORBIDDEN_SHELL_META.test(trimmed)) return false;
  const tokens = splitSimpleArgs(trimmed);
  if (!tokens || tokens.length < 2) return false;
  const [bin, sub] = tokens;
  if (bin !== 'yanshi-collab' && !bin.endsWith('/yanshi-collab')) return false;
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
