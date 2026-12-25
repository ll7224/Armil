/**
 * 驾驶舱自主协作 v4：全流程弹性闭环领域模型、风险门控与提示词构造器（纯函数、零副作用）。
 *
 * 三段式闭环：
 * 1. 分析与方案论证（analyze → awaiting_plan_approval）：跨引擎方案质疑 + 结构化风险评估 + 机械风险门控；
 * 2. 执行落地（execute）：主 Agent 单 Worktree 串行主导 + 结构化子任务进度推进；
 * 3. 独立验收与交付（verify → delivered）：测试实证 + v3 独立复核 + 本地验证态或本地独立分支整理（绝不 push）。
 */
import { z } from 'zod/v4';
import type { DelegationRecord, SessionCollaborationPolicy } from './delegation.js';

export const COLLABORATION_LIFECYCLE_MODES = ['standard', 'full_cycle'] as const;
export type CollaborationLifecycleMode = (typeof COLLABORATION_LIFECYCLE_MODES)[number];

export const COLLABORATION_PLAN_APPROVAL_POLICIES = ['auto_unless_high_risk', 'always_ask'] as const;
export type CollaborationPlanApprovalPolicy = (typeof COLLABORATION_PLAN_APPROVAL_POLICIES)[number];

export const COLLABORATION_DELIVERY_ACTIONS = ['ready_for_review', 'commit_branch'] as const;
export type CollaborationDeliveryAction = (typeof COLLABORATION_DELIVERY_ACTIONS)[number];

export const HIGH_RISK_TRIGGERS = [
  'db_migration',
  'breaking_api',
  'auth_security',
  'destructive_change',
  'wide_refactor',
] as const;
export type HighRiskTrigger = (typeof HIGH_RISK_TRIGGERS)[number];

export const DEFAULT_HIGH_RISK_TRIGGERS: readonly HighRiskTrigger[] = [...HIGH_RISK_TRIGGERS];

export const HIGH_RISK_TRIGGER_LABELS: Record<HighRiskTrigger, string> = {
  db_migration: '数据库迁移/结构变更',
  breaking_api: '破坏性接口变更',
  auth_security: '认证/权限/安全边界变更',
  destructive_change: '破坏性删除或不可逆操作',
  wide_refactor: '大范围跨模块重构',
};

export const COLLABORATION_LIFECYCLE_PHASES = [
  'analyze',
  'awaiting_plan_approval',
  'execute',
  'verify',
  'delivered',
] as const;
export type CollaborationLifecyclePhase = (typeof COLLABORATION_LIFECYCLE_PHASES)[number];

export const PLAN_SUBTASK_STATUSES = ['pending', 'in_progress', 'done', 'blocked'] as const;
export type PlanSubtaskStatus = (typeof PLAN_SUBTASK_STATUSES)[number];

export const PLAN_RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type PlanRiskLevel = (typeof PLAN_RISK_LEVELS)[number];

export const PLAN_CHALLENGE_VERDICTS = [
  'approved',
  'concerns_resolved',
  'blocking_objection',
  'skipped_single_engine',
  'not_required',
] as const;
export type PlanChallengeVerdict = (typeof PLAN_CHALLENGE_VERDICTS)[number];

export const PLAN_APPROVAL_STATUSES = [
  'auto_approved',
  'pending_user',
  'approved_by_user',
  'changes_requested',
  'rejected_by_user',
] as const;
export type PlanApprovalStatus = (typeof PLAN_APPROVAL_STATUSES)[number];

export interface PlanSubtask {
  id: string;
  title: string;
  status: PlanSubtaskStatus;
  owner?: string;
  delegationId?: string;
  files?: string[];
  verification?: string;
  note?: string;
  updatedAt?: string;
}

export interface PlanOpenQuestion {
  id: string;
  question: string;
  options?: string[];
  recommendation?: string;
  answer?: string;
}

export interface CollaborationPlan {
  version: number;
  goalSummary: string;
  architectureSummary?: string;
  subtasks: PlanSubtask[];
  affectedAreas: string[];
  riskLevel: PlanRiskLevel;
  riskFactors: string[];
  triggeredHighRisks: HighRiskTrigger[];
  openQuestions: PlanOpenQuestion[];
  challengeDelegationId?: string;
  challengeVerdict?: PlanChallengeVerdict;
  challengeSummary?: string;
  approvalStatus: PlanApprovalStatus;
  escalationReasons: string[];
  approvedBy?: string;
  approvedAt?: string;
  userNote?: string;
  submittedAt: string;
  updatedAt: string;
}

export interface CollaborationDeliveryTestResult {
  command: string;
  passed: boolean;
  summary?: string;
}

export interface CollaborationDeliveryReport {
  summary: string;
  testCommands: CollaborationDeliveryTestResult[];
  verificationWaiverReason?: string;
  reviewDelegationIds: string[];
  changedFilesCount?: number;
  branchName?: string;
  commitSha?: string;
  commitNote?: string;
  readyForAccept: boolean;
  deliveredAt: string;
}

export interface CollaborationLifecycleState {
  chainId: string;
  phase: CollaborationLifecyclePhase;
  plan?: CollaborationPlan;
  deliveryReport?: CollaborationDeliveryReport;
  updatedAt: string;
}

export const PlanSubtaskInputSchema = z.object({
  id: z.string().trim().min(1).max(32),
  title: z.string().trim().min(1).max(200),
  owner: z.string().trim().min(1).max(64).optional(),
  files: z.array(z.string().trim().min(1).max(260)).max(30).optional(),
  verification: z.string().trim().max(400).optional(),
}).strict();

export const PlanOpenQuestionInputSchema = z.object({
  id: z.string().trim().min(1).max(32),
  question: z.string().trim().min(1).max(600),
  options: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
  recommendation: z.string().trim().max(300).optional(),
}).strict();

export const PlanSubmitIpcSchema = z.object({
  goalSummary: z.string().trim().min(1).max(1000),
  architectureSummary: z.string().trim().max(3000).optional(),
  subtasks: z.array(PlanSubtaskInputSchema).min(1).max(30)
    .refine(steps => new Set(steps.map(s => s.id)).size === steps.length, '同一方案内子任务 ID 不能重复'),
  affectedAreas: z.array(z.string().trim().min(1).max(260)).max(60).optional(),
  riskLevel: z.enum(PLAN_RISK_LEVELS),
  riskFactors: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  triggeredHighRisks: z.array(z.enum(HIGH_RISK_TRIGGERS)).max(10).optional(),
  openQuestions: z.array(PlanOpenQuestionInputSchema).max(12).optional(),
  challengeDelegationId: z.string().trim().min(1).max(128).optional(),
  challengeVerdict: z.enum(['approved', 'concerns_resolved', 'blocking_objection']).optional(),
  challengeSummary: z.string().trim().max(1500).optional(),
}).strict();
export type PlanSubmitIpcParams = z.infer<typeof PlanSubmitIpcSchema>;

export const PlanStepIpcSchema = z.object({
  subtaskId: z.string().trim().min(1).max(32),
  status: z.enum(PLAN_SUBTASK_STATUSES),
  verification: z.string().trim().max(600).optional(),
  delegationId: z.string().trim().min(1).max(128).optional(),
  note: z.string().trim().max(600).optional(),
}).strict();
export type PlanStepIpcParams = z.infer<typeof PlanStepIpcSchema>;

export const DeliveryTestCommandInputSchema = z.object({
  command: z.string().trim().min(1).max(400),
  passed: z.boolean(),
  summary: z.string().trim().max(400).optional(),
}).strict();

export const DeliverIpcSchema = z.object({
  summary: z.string().trim().min(1).max(3000),
  testCommands: z.array(DeliveryTestCommandInputSchema).max(30).optional(),
  verificationWaiverReason: z.string().trim().min(1).max(400).optional(),
  branchSlug: z.string().trim().min(1).max(64).optional(),
  commitMessage: z.string().trim().min(1).max(200).optional(),
}).strict();
export type DeliverIpcParams = z.infer<typeof DeliverIpcSchema>;

export const PlanDecisionActionSchema = z.enum(['approve', 'request_changes', 'reject']);
export type PlanDecisionAction = z.infer<typeof PlanDecisionActionSchema>;

export interface PlanDecisionInput {
  action: PlanDecisionAction;
  chainId: string;
  planVersion: number;
  answers?: Record<string, string>;
  note?: string;
}

export function normalizeHighRiskTriggers(raw?: ReadonlyArray<unknown> | null): HighRiskTrigger[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const valid = new Set<string>(HIGH_RISK_TRIGGERS);
  const out = [...new Set(raw.filter((item): item is HighRiskTrigger => typeof item === 'string' && valid.has(item)))];
  return out;
}

export function normalizeLifecycleMode(raw?: unknown): CollaborationLifecycleMode {
  return raw === 'full_cycle' ? 'full_cycle' : 'standard';
}

export function normalizePlanApprovalPolicy(raw?: unknown): CollaborationPlanApprovalPolicy {
  return raw === 'always_ask' ? 'always_ask' : 'auto_unless_high_risk';
}

export function normalizeDeliveryAction(raw?: unknown): CollaborationDeliveryAction {
  return raw === 'commit_branch' ? 'commit_branch' : 'ready_for_review';
}

/** 判定一条委派记录是否为当前链内有效的只读跨引擎方案质疑 */
export function isPlanChallengeDelegation(
  d: DelegationRecord,
  chainId: string,
  parentEngine?: string,
  requireDifferentEngine = false,
): boolean {
  if (d.chainId !== chainId) return false;
  if (d.mode !== 'readonly' || d.status !== 'completed' || !d.deliveredToParent) return false;
  if (d.readonlyVerification && d.readonlyVerification !== 'clean') return false;
  if (d.task?.waived) return false;
  if (requireDifferentEngine && parentEngine && d.targetEngine === parentEngine) return false;
  const intent = d.task?.intent?.trim().toLowerCase() ?? '';
  const title = d.title.trim().toLowerCase();
  return intent === '方案质疑'
    || intent === 'challenge'
    || intent === 'plan_challenge'
    || title.includes('方案质疑')
    || title.includes('plan challenge')
    || title.includes('红队');
}

export interface PlanChallengeValidationResult {
  ok: boolean;
  code?: 'PLAN_CHALLENGE_REQUIRED' | 'INVALID_CHALLENGE_DELEGATION';
  error?: string;
  hint?: string;
  challengeDelegationId?: string;
  challengeVerdict: PlanChallengeVerdict;
}

/**
 * 校验 Phase 1 跨引擎方案质疑证据：
 * - 策略关闭 `planChallengeRequired === false` 时直接放行；
 * - 若可用引擎仅剩与主会话同引擎（无异构引擎可选），优雅降级为 `skipped_single_engine`；
 * - 若有异构引擎可用，则要求本链内存在已完结、已回传、只读干净的跨引擎方案质疑委派。
 */
export function validatePlanChallengeEvidence(input: {
  policy: SessionCollaborationPolicy;
  chainId: string;
  delegations: readonly DelegationRecord[];
  parentEngine?: string;
  availableEngines: readonly string[];
  requestedChallengeDelegationId?: string;
  requestedVerdict?: 'approved' | 'concerns_resolved' | 'blocking_objection';
}): PlanChallengeValidationResult {
  const { policy, chainId, delegations, parentEngine, availableEngines, requestedChallengeDelegationId, requestedVerdict } = input;
  const required = policy.planChallengeRequired !== false;
  const distinctEngines = [...new Set(availableEngines.filter(Boolean))];
  const alternateEngines = parentEngine
    ? distinctEngines.filter(e => e !== parentEngine)
    : distinctEngines;

  if (requestedChallengeDelegationId) {
    const matched = delegations.find(d => d.id === requestedChallengeDelegationId);
    if (!matched || matched.chainId !== chainId || matched.mode !== 'readonly' || matched.status !== 'completed' || !matched.deliveredToParent || matched.task?.waived) {
      return {
        ok: false,
        code: 'INVALID_CHALLENGE_DELEGATION',
        error: `指定的方案质疑子任务 ${requestedChallengeDelegationId} 不存在、尚未完结回传或非只读任务`,
        challengeVerdict: 'not_required',
      };
    }
    if (matched.readonlyVerification && matched.readonlyVerification !== 'clean') {
      return {
        ok: false,
        code: 'INVALID_CHALLENGE_DELEGATION',
        error: `方案质疑子任务 ${requestedChallengeDelegationId} 只读核验异常（${matched.readonlyVerification}），不能作为方案质疑依据`,
        challengeVerdict: 'not_required',
      };
    }
    if (required && alternateEngines.length > 0 && parentEngine && matched.targetEngine === parentEngine) {
      return {
        ok: false,
        code: 'PLAN_CHALLENGE_REQUIRED',
        error: `当前存在异构引擎（${alternateEngines.join(' / ')}），方案质疑需由异构引擎执行而非与主会话相同的 ${parentEngine}`,
        hint: `请先派发只读方案质疑：yanshi-collab delegate --to ${alternateEngines[0]} --mode readonly --intent 方案质疑 --title "方案质疑" --task "..."`,
        challengeVerdict: 'not_required',
      };
    }
    if (!isPlanChallengeDelegation(matched, chainId, parentEngine, required && alternateEngines.length > 0)) {
      return {
        ok: false,
        code: 'INVALID_CHALLENGE_DELEGATION',
        error: `指定的子任务 ${requestedChallengeDelegationId} 未标注为方案质疑（需 --intent 方案质疑 或标题含「方案质疑」/「红队」），不能冒充方案质疑证据`,
        hint: `请使用 --intent 方案质疑 派发专门的只读方案质疑任务后再提交 plan。`,
        challengeVerdict: 'not_required',
      };
    }
    return {
      ok: true,
      challengeDelegationId: matched.id,
      challengeVerdict: requestedVerdict ?? 'approved',
    };
  }

  if (!required) {
    return { ok: true, challengeVerdict: 'not_required' };
  }

  const autoMatched = delegations.find(d =>
    isPlanChallengeDelegation(d, chainId, parentEngine, alternateEngines.length > 0),
  );
  if (autoMatched) {
    return {
      ok: true,
      challengeDelegationId: autoMatched.id,
      challengeVerdict: requestedVerdict ?? 'approved',
    };
  }

  if (alternateEngines.length === 0) {
    return { ok: true, challengeVerdict: 'skipped_single_engine' };
  }

  return {
    ok: false,
    code: 'PLAN_CHALLENGE_REQUIRED',
    error: `全流程闭环要求在提交方案前先完成至少一次跨引擎只读方案质疑（可用异构引擎：${alternateEngines.join(' / ')}）`,
    hint: `请先调用 yanshi-collab delegate --to ${alternateEngines[0]} --mode readonly --intent 方案质疑 --title "方案质疑" --task "请以红队视角审视拟定实现方案的边界、依赖与风险" 并等待回传后再提交 plan。`,
    challengeVerdict: 'not_required',
  };
}

export interface RiskGateEvaluation {
  approvalStatus: 'auto_approved' | 'pending_user';
  nextPhase: 'execute' | 'awaiting_plan_approval';
  escalationReasons: string[];
  triggeredHighRisks: HighRiskTrigger[];
}

const WIDE_REFACTOR_AREAS_THRESHOLD = 10;

/**
 * Phase 1 机械风险门控（用户确认方案 2A）：
 * - 默认低/中风险 + 无待决问题 + 无阻塞质疑 + 未命中高风险触发器 → 自动放行进入执行；
 * - 任一高风险条件命中或策略为 always_ask → 暂停进入 awaiting_plan_approval 等待人类拍板。
 */
export function evaluatePlanRiskGate(input: {
  policy: SessionCollaborationPolicy;
  params: PlanSubmitIpcParams;
  challengeVerdict: PlanChallengeVerdict;
}): RiskGateEvaluation {
  const { policy, params, challengeVerdict } = input;
  const configuredTriggers = new Set<HighRiskTrigger>(
    policy.highRiskTriggers ?? DEFAULT_HIGH_RISK_TRIGGERS,
  );
  const affectedAreas = params.affectedAreas ?? [];
  const rawTriggers = new Set<HighRiskTrigger>(params.triggeredHighRisks ?? []);
  if (affectedAreas.length >= WIDE_REFACTOR_AREAS_THRESHOLD && configuredTriggers.has('wide_refactor')) {
    rawTriggers.add('wide_refactor');
  }
  const triggeredHighRisks = [...rawTriggers].filter(t => configuredTriggers.has(t));

  const escalationReasons: string[] = [];
  if (normalizePlanApprovalPolicy(policy.planApprovalPolicy) === 'always_ask') {
    escalationReasons.push('当前策略要求每次执行前先由你确认方案');
  }
  if ((params.openQuestions?.length ?? 0) > 0) {
    escalationReasons.push(`存在 ${params.openQuestions!.length} 个待确认问题需要你拍板`);
  }
  if (params.riskLevel === 'high') {
    escalationReasons.push('方案整体风险评估为高风险');
  }
  if (triggeredHighRisks.length > 0) {
    const labels = triggeredHighRisks.map(t => HIGH_RISK_TRIGGER_LABELS[t]).join('、');
    escalationReasons.push(`命中高风险范围：${labels}`);
  }
  if (challengeVerdict === 'blocking_objection') {
    escalationReasons.push('跨引擎方案质疑存在未解决的阻塞性异议');
  }

  if (escalationReasons.length > 0) {
    return {
      approvalStatus: 'pending_user',
      nextPhase: 'awaiting_plan_approval',
      escalationReasons,
      triggeredHighRisks,
    };
  }
  return {
    approvalStatus: 'auto_approved',
    nextPhase: 'execute',
    escalationReasons: [],
    triggeredHighRisks,
  };
}

/** 根据已有方案与本次提交构造最新 CollaborationPlan 与目标阶段 */
export function buildCollaborationPlanRecord(input: {
  previousPlan?: CollaborationPlan;
  params: PlanSubmitIpcParams;
  challengeDelegationId?: string;
  challengeVerdict: PlanChallengeVerdict;
  gate: RiskGateEvaluation;
  nowIso: string;
}): CollaborationPlan {
  const { previousPlan, params, challengeDelegationId, challengeVerdict, gate, nowIso } = input;
  // 子任务 ID 只在当前方案内有效。新版本不能继承旧版本的进度、执行人或验证证据。
  const subtasks: PlanSubtask[] = params.subtasks.map(s => ({
    id: s.id,
    title: s.title,
    status: 'pending',
    owner: s.owner ?? 'primary',
    ...(s.files?.length ? { files: s.files } : {}),
    ...(s.verification ? { verification: s.verification } : {}),
    updatedAt: nowIso,
  }));
  const openQuestions: PlanOpenQuestion[] = (params.openQuestions ?? []).map(q => ({
    id: q.id,
    question: q.question,
    ...(q.options?.length ? { options: q.options } : {}),
    ...(q.recommendation ? { recommendation: q.recommendation } : {}),
  }));
  return {
    version: (previousPlan?.version ?? 0) + 1,
    goalSummary: params.goalSummary,
    ...(params.architectureSummary ? { architectureSummary: params.architectureSummary } : {}),
    subtasks,
    affectedAreas: params.affectedAreas ?? [],
    riskLevel: params.riskLevel,
    riskFactors: params.riskFactors ?? [],
    triggeredHighRisks: gate.triggeredHighRisks,
    openQuestions,
    ...(challengeDelegationId ? { challengeDelegationId } : {}),
    challengeVerdict,
    ...(params.challengeSummary ? { challengeSummary: params.challengeSummary } : {}),
    approvalStatus: gate.approvalStatus,
    escalationReasons: gate.escalationReasons,
    ...(gate.approvalStatus === 'auto_approved' ? { approvedBy: 'auto_risk_gate', approvedAt: nowIso } : {}),
    submittedAt: previousPlan?.submittedAt ?? nowIso,
    updatedAt: nowIso,
  };
}

/** 在全流程闭环下评估当前生命周期本身是否仍有未收口交付缺口（叠加在 v3 assessDelivery 之上） */
export function evaluateLifecycleDeliveryGap(
  policy: SessionCollaborationPolicy,
  lifecycle: CollaborationLifecycleState | undefined,
): string | undefined {
  if (policy.lifecycleMode !== 'full_cycle' && !lifecycle) return undefined;
  if (!lifecycle) return undefined;
  switch (lifecycle.phase) {
    case 'analyze':
      return '全流程闭环仍在分析论证阶段，尚未提交可执行方案';
    case 'awaiting_plan_approval':
      return '执行方案触发风险门控，等待你审批确认';
    case 'execute': {
      const remaining = (lifecycle.plan?.subtasks ?? []).filter(s => s.status !== 'done').length;
      return remaining > 0
        ? `全流程闭环尚有 ${remaining} 项拆解子任务未完成`
        : '全流程闭环仍在执行阶段，尚未转入验收';
    }
    case 'verify':
      return '全流程闭环尚未提交最终交付报告（yanshi-collab deliver）';
    case 'delivered':
      return undefined;
  }
}

/** 将交付分支 slug 归一化为安全的本地 `armil/<slug>` 分支名 */
export function sanitizeDeliveryBranchName(rawSlug?: string, fallbackTitle?: string): string {
  const source = (rawSlug?.trim() || fallbackTitle?.trim() || 'delivery')
    .toLowerCase()
    .replace(/^armil\//, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const safe = source || `delivery-${Date.now().toString(36).slice(-5)}`;
  return `armil/${safe}`;
}

/** 构造注入主会话的全流程闭环（v4）规则说明 */
export function buildFullCycleParentHint(
  policy: SessionCollaborationPolicy,
  availableAgents: ReadonlyArray<{ id: string; name: string; engine: string; model?: string }>,
): string {
  const isTurn = policy.lifecycleScope !== 'session';
  const scopeText = isTurn ? '仅本轮（交付完成后自动恢复轻量模式）' : '持续生效';
  const approvalText = normalizePlanApprovalPolicy(policy.planApprovalPolicy) === 'always_ask'
    ? '每次执行前均须暂停等待用户批准方案'
    : '低/中风险且无未决问题时自动放行；高风险、命中高风险范围、存在未决问题或存在阻塞性方案质疑时暂停等待用户确认';
  const deliveryText = normalizeDeliveryAction(policy.deliveryAction) === 'commit_branch'
    ? '验收通过后自动整理到本地 `armil/<slug>` 分支提交（严禁执行 `git push`）'
    : '验收通过后保持本机已验证工作区就绪（不自动提交、严禁 `git push`）';
  const challengeLine = policy.planChallengeRequired !== false
    ? '- **跨引擎方案质疑（硬约束）**：提交方案前，若可用目标中存在异构引擎，须先调用 `yanshi-collab delegate --to <异构引擎> --mode readonly --intent 方案质疑 --title "方案质疑" --task "..."`（或 MCP `collab_delegate`）进行只读红队质疑并等待回传。'
    : '- **方案质疑**：当前策略未强制要求跨引擎方案质疑，可按需自行决定。';
  const writeOptIn = policy.allowPlanWriteDelegation
    ? '- **方案内写委派**：已开启，用 `--subtask <id>` 绑定当前已批子任务可直接派发受控 `--mode write`。全量放开时复检与接力可沿用同版同范围授权；显式预确认和安全红线仍生效。'
    : '- **执行主导权**：阶段 2 默认由你（主 Agent）在单工作区内串行负责全部代码改动，按需并发只读排查。';
  const agentsPreview = availableAgents.length > 0
    ? availableAgents.map(a => `${a.id}(${a.engine})`).join(', ')
    : '请运行 yanshi-collab agents 查看';

  return [
    `【全流程自主闭环已开启（${scopeText}）】请严格按以下三阶段推进，不要跳过阶段：`,
    `- 可用协作目标：${agentsPreview}`,
    '1. **阶段 1 · 分析与方案论证**：先阅读相关代码理清需求与影响范围，拆解可执行子任务并评估风险。',
    `   ${challengeLine}`,
    '   - 论证完毕后，必须调用 `yanshi-collab plan`（或 MCP `collab_plan`）提交结构化方案（`goalSummary`、`subtasks`、`affectedAreas`、`riskLevel`、`riskFactors`、`triggeredHighRisks`、`openQuestions`、`challengeVerdict`、`challengeSummary`）。',
    `   - **风险门控规则**：${approvalText}。若 \`plan\` 返回 \`gate: "awaiting_user_approval"\`，请向用户简洁说明方案摘要与待确认项并**立即结束本轮**，等待用户审批唤醒后再动代码！`,
    '2. **阶段 2 · 执行落地**：获得 `auto_approved` 或用户批准后进入执行；每推进一项子任务调用 `yanshi-collab plan-step --subtask <id> --status in_progress|done|blocked [--verification "..."]`（或 MCP `collab_plan_step`）实时同步进度。',
    `   ${writeOptIn}`,
    '3. **阶段 3 · 独立验收与交付**：全部子任务完成后运行真实编译/测试命令，完成必需的独立只读复核并处理完所有发现回执，最后调用 `yanshi-collab deliver`（或 MCP `collab_deliver`）提交最终交付报告（含测试命令实证与总结）。',
    `   - **交付边界**：${deliveryText}。`,
  ].join('\n');
}

/** 构造用户审批/修改方案后唤醒主会话的结构化提示 */
export function buildPlanDecisionWakeupMessage(input: {
  action: 'approve' | 'request_changes';
  plan: CollaborationPlan;
  answers?: Record<string, string>;
  note?: string;
}): string {
  const { action, plan, answers, note } = input;
  const answeredLines = plan.openQuestions
    .map(q => {
      const ans = answers?.[q.id]?.trim() || q.answer?.trim();
      return ans ? `- 问题「${q.question}」→ 用户回答：${ans}` : '';
    })
    .filter(Boolean);
  if (action === 'approve') {
    const lines = [
      `[方案已批准 · 进入阶段 2 执行落地] 用户已批准你的执行方案 v${plan.version}（${plan.goalSummary}），请立即按已确认的子任务清单开始落地执行，并在推进时调用 \`yanshi-collab plan-step\` 更新进度：`,
      ...answeredLines,
      ...(note?.trim() ? [`- 用户补充说明：${note.trim()}`] : []),
      '',
      '待执行子任务：',
      ...plan.subtasks.map(s => `- [${s.id}] ${s.title}（当前：${s.status}）`),
    ];
    return lines.join('\n');
  }
  const lines = [
    `[方案需修订 · 返回阶段 1 分析论证] 用户对你的执行方案 v${plan.version} 提出了修改意见，请先调整方案（必要时重新发起跨引擎方案质疑），再调用 \`yanshi-collab plan\` 重新提交：`,
    ...answeredLines,
    ...(note?.trim() ? [`- 用户修改意见：${note.trim()}`] : []),
  ];
  return lines.join('\n');
}
