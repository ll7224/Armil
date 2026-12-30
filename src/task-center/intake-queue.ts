/**
 * 24 小时无人值守异步会话任务队列与项目路由引擎（支柱 3）。
 *
 * 核心原则：
 * 1. 每条出队任务都创建真实的本机驾驶舱 `template: 'session'` 会话（默认独立 Worktree + v4 全流程闭环），
 *    实时呈现在左侧项目栏，全程可追溯、可审批、可人工接管；
 * 2. 项目锚定支持三层解析：显式 `projectId` → `projectMatch`（名称/目录/Git 仓库）→ 持久化外部路由规则；
 * 3. `awaiting_human`（方案待批 / 工具审批 / 提问）不占用活跃并发执行槽，避免单条高风险任务饿死整夜队列；
 * 4. 关键状态流转统一触发通用出站 Webhook 原语（`queue.dispatched` / `session.needs_human` / `session.delivered` / `session.failed`）。
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from './config.js';
import { DEFAULT_HIGH_RISK_TRIGGERS, normalizeDeliveryAction } from './collaboration-v4.js';
import type { CollaborationDeliveryAction, CollaborationDeliveryReport, CollaborationLifecycleMode, CollaborationLifecycleState, CollaborationPlanApprovalPolicy } from './collaboration-v4.js';
import { toCollaborationDefaultInput } from './collaboration-defaults.js';
import type { SessionCollaborationPolicy } from './delegation.js';
import type { OutboundWebhookService } from './outbound-webhooks.js';
import type { CockpitPermissionMode } from './permission.js';
import { STEWARD_DISPATCH_KEY_PREFIX, finishStewardDispatch, stewardWebhookAllowed, type StewardDispatchService } from './steward/dispatch.js';
import type { TaskStore, WorkItem } from './store.js';

export const INTAKE_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type IntakePriority = (typeof INTAKE_PRIORITIES)[number];

export const INTAKE_QUEUE_STATUSES = [
  'needs_routing',
  'queued',
  'running',
  'awaiting_human',
  'completed',
  'failed',
  'cancelled',
] as const;
export type IntakeQueueStatus = (typeof INTAKE_QUEUE_STATUSES)[number];

export const INTAKE_ROUTE_MATCH_KINDS = ['channel_group', 'repo', 'keyword', 'channel'] as const;
export type IntakeRouteMatchKind = (typeof INTAKE_ROUTE_MATCH_KINDS)[number];

const PRIORITY_RANK: Record<IntakePriority, number> = {
  urgent: 0,
  high: 10,
  normal: 20,
  low: 30,
};

export interface IntakeQueueSettings {
  paused: boolean;
  maxConcurrentSessions: number;
  maxConcurrentPerProject: number;
  defaultWorkspaceMode: 'worktree' | 'local';
  defaultLifecycleMode: CollaborationLifecycleMode;
  defaultDeliveryAction: CollaborationDeliveryAction;
  defaultPlanApprovalPolicy: CollaborationPlanApprovalPolicy;
  autoKeepAwake: boolean;
  updatedAt: string;
}

export interface IntakeQueueSettingsPatch {
  paused?: boolean;
  maxConcurrentSessions?: number;
  maxConcurrentPerProject?: number;
  defaultWorkspaceMode?: 'worktree' | 'local';
  defaultLifecycleMode?: CollaborationLifecycleMode;
  defaultDeliveryAction?: CollaborationDeliveryAction;
  defaultPlanApprovalPolicy?: CollaborationPlanApprovalPolicy;
  autoKeepAwake?: boolean;
}

export interface IntakeRoutingRule {
  id: string;
  label: string;
  matchKind: IntakeRouteMatchKind;
  matchValue: string;
  projectId: string;
  agentId?: string;
  workspaceMode?: 'worktree' | 'local';
  lifecycleMode?: CollaborationLifecycleMode;
  deliveryAction?: CollaborationDeliveryAction;
  planApprovalPolicy?: CollaborationPlanApprovalPolicy;
  priority: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IntakeRoutingRuleInput {
  id?: string;
  label: string;
  matchKind: IntakeRouteMatchKind;
  matchValue: string;
  projectId: string;
  agentId?: string | null;
  workspaceMode?: 'worktree' | 'local' | null;
  lifecycleMode?: CollaborationLifecycleMode | null;
  deliveryAction?: CollaborationDeliveryAction | null;
  planApprovalPolicy?: CollaborationPlanApprovalPolicy | null;
  priority?: number;
  enabled?: boolean;
}

export interface IntakeTaskSource {
  channel?: string;
  externalId?: string;
  groupId?: string;
  repo?: string;
  url?: string;
  requester?: string;
  threadId?: string;
  tags?: string[];
  meta?: Record<string, string | number | boolean | null>;
}

export interface IntakeAuthContext {
  kind: 'admin' | 'device';
  scope?: 'mobile_cockpit' | 'remote_desktop';
}

export interface IntakeQueueItem {
  id: string;
  idempotencyKey?: string;
  status: IntakeQueueStatus;
  priority: IntakePriority;
  title: string;
  goal: string;
  projectId?: string;
  projectHint?: string;
  agentId?: string;
  model?: string;
  effort?: string;
  permissionMode?: CockpitPermissionMode;
  workspaceMode?: 'worktree' | 'local';
  workspaceBaseRef?: string;
  collaboration?: Partial<SessionCollaborationPolicy>;
  source?: IntakeTaskSource;
  workItemId?: string;
  stageId?: string;
  resultSummary?: string;
  deliveryReport?: CollaborationDeliveryReport;
  lastError?: string;
  createdBy: string;
  createdAt: string;
  dispatchedAt?: string;
  finishedAt?: string;
  updatedAt: string;
}

export interface EnqueueTaskInput {
  idempotencyKey?: string;
  title: string;
  goal: string;
  priority?: IntakePriority;
  projectId?: string;
  projectMatch?: string;
  allowPendingRoute?: boolean;
  agentId?: string;
  model?: string;
  effort?: string;
  permissionMode?: CockpitPermissionMode;
  workspaceMode?: 'worktree' | 'local';
  workspaceBaseRef?: string;
  lifecycleMode?: CollaborationLifecycleMode;
  deliveryAction?: CollaborationDeliveryAction;
  planApprovalPolicy?: CollaborationPlanApprovalPolicy;
  source?: IntakeTaskSource;
}

export interface IntakeQueueSessionSnapshot {
  workItem: WorkItem;
  stageId: string;
  stageStatus: string;
  stageError?: string;
  sessionState: string;
  hibernated?: boolean;
  hasPendingApproval?: boolean;
  pendingApprovalId?: string;
  pendingQuestionId?: string;
  roundNumber?: number;
  activeGoal?: boolean;
  waitingForDelegations?: boolean;
  deliveryGap?: string;
  lifecycle?: CollaborationLifecycleState;
  /** v5：本轮已明确命中 L0 运维直通豁免，允许无生命周期闭环直接完成 */
  fastPathExempt?: boolean;
  lastConclusion?: string;
}

export class IntakeQueueError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'IntakeQueueError';
  }
}

export interface IntakeResolvedAgent {
  id: string;
  engine: string;
  permissionMode?: CockpitPermissionMode;
}

export type IntakePermissionResolution =
  | { ok: true; permissionMode: CockpitPermissionMode }
  | { ok: false; status: number; code: string; error: string };

export interface IntakeQueueServiceOptions {
  db: DatabaseSync;
  store: TaskStore;
  listProjects: () => readonly ProjectConfig[];
  listEligibleAgents?: (projectId: string) => readonly IntakeResolvedAgent[];
  listAgentIds?: (projectId: string) => readonly string[];
  resolveAgent?: (projectId: string, preferredAgentId?: string) => IntakeResolvedAgent | undefined;
  capRemotePermission?: (
    engine: string,
    requestedMode: CockpitPermissionMode | undefined,
    agentDefaultMode: CockpitPermissionMode | undefined,
    auth: IntakeAuthContext,
  ) => IntakePermissionResolution;
  nudgeScheduler?: () => void;
  stopWorkItem?: (workItemId: string, reason: string) => Promise<void> | void;
  webhooks?: OutboundWebhookService;
  hostIdentity?: { getHostId: () => string; getDisplayName: () => string };
  keepAwake?: { status: () => { enabled: boolean }; setEnabled: (enabled: boolean) => unknown };
  now?: () => number;
}

interface SettingsRow {
  paused: number;
  max_concurrent_sessions: number;
  max_concurrent_per_project: number;
  default_workspace_mode: 'worktree' | 'local';
  default_lifecycle_mode: CollaborationLifecycleMode;
  default_delivery_action: CollaborationDeliveryAction;
  default_plan_approval_policy: CollaborationPlanApprovalPolicy;
  auto_keep_awake: number;
  updated_at: string;
}

interface RuleRow {
  id: string;
  label: string;
  match_kind: IntakeRouteMatchKind;
  match_value: string;
  project_id: string;
  agent_id: string | null;
  workspace_mode: 'worktree' | 'local' | null;
  lifecycle_mode: CollaborationLifecycleMode | null;
  delivery_action: CollaborationDeliveryAction | null;
  plan_approval_policy: CollaborationPlanApprovalPolicy | null;
  priority: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface QueueRow {
  id: string;
  idempotency_key: string | null;
  status: IntakeQueueStatus;
  priority: IntakePriority;
  priority_rank: number;
  title: string;
  goal: string;
  project_id: string | null;
  project_hint: string | null;
  agent_id: string | null;
  model: string | null;
  effort: string | null;
  workspace_mode: 'worktree' | 'local' | null;
  workspace_base_ref: string | null;
  collaboration_json: string | null;
  source_json: string | null;
  work_item_id: string | null;
  stage_id: string | null;
  result_summary: string | null;
  delivery_json: string | null;
  last_error: string | null;
  created_by: string;
  created_at: string;
  dispatched_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

function normalizeRepoSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/^git@[^:]+:/, '')
    .replace(/\.git$/, '')
    .replace(/^\/+|\/+$/g, '');
}

/** 根据显式提示词（ID / 名称 / 目录名 / 仓库路径）匹配已注册本机项目 */
export function matchProjectByHint(
  projects: readonly ProjectConfig[],
  hint: string,
): ProjectConfig | undefined {
  const clean = hint.trim().toLowerCase();
  if (!clean) return undefined;
  const normalizedSlug = normalizeRepoSlug(clean);
  return projects.find(p => p.id.toLowerCase() === clean)
    ?? projects.find(p => p.name.toLowerCase() === clean)
    ?? projects.find(p => p.workspaceDir && basename(p.workspaceDir).toLowerCase() === clean)
    ?? projects.find(p => {
      if (!p.repository) return false;
      const slug = normalizeRepoSlug(`${p.repository.owner}/${p.repository.repo}`);
      return slug === normalizedSlug || slug.endsWith(`/${normalizedSlug}`);
    });
}

/** 按优先级顺序评估外部来源路由规则 */
export function matchRoutingRule(
  rules: readonly IntakeRoutingRule[],
  input: { title: string; goal: string; source?: IntakeTaskSource },
): IntakeRoutingRule | undefined {
  const enabled = rules.filter(r => r.enabled).sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt));
  const channel = input.source?.channel?.trim().toLowerCase() ?? '';
  const groupId = input.source?.groupId?.trim().toLowerCase() ?? '';
  const repo = input.source?.repo ? normalizeRepoSlug(input.source.repo) : '';
  const corpus = `${input.title}\n${input.goal}\n${(input.source?.tags ?? []).join(' ')}`.toLowerCase();

  for (const rule of enabled) {
    const val = rule.matchValue.trim().toLowerCase();
    if (!val) continue;
    if (rule.matchKind === 'channel_group') {
      if (!groupId) continue;
      if (val === groupId || (channel && val === `${channel}:${groupId}`)) return rule;
    } else if (rule.matchKind === 'repo') {
      if (!repo) continue;
      const ruleSlug = normalizeRepoSlug(val);
      if (repo === ruleSlug || repo.endsWith(`/${ruleSlug}`)) return rule;
    } else if (rule.matchKind === 'keyword') {
      if (corpus.includes(val)) return rule;
    } else if (rule.matchKind === 'channel') {
      if (channel && channel === val) return rule;
    }
  }
  return undefined;
}

type ExecutionPolicy = Pick<EnqueueTaskInput, 'workspaceMode' | 'lifecycleMode' | 'deliveryAction' | 'planApprovalPolicy'>;

function isMobile(auth: IntakeAuthContext): boolean {
  return auth.kind === 'device' && auth.scope !== 'remote_desktop';
}

function policyDefaults(settings: IntakeQueueSettings): ExecutionPolicy {
  return {
    workspaceMode: settings.defaultWorkspaceMode,
    lifecycleMode: settings.defaultLifecycleMode,
    deliveryAction: settings.defaultDeliveryAction,
    planApprovalPolicy: settings.defaultPlanApprovalPolicy,
  };
}

/** 手机可以收紧策略，不能通过换工作区、跳过全流程或单任务覆盖放松宿主机约束。 */
function assertMobileIntakePolicy(next: ExecutionPolicy, ceiling: ExecutionPolicy): void {
  if (next.workspaceMode === 'local'
    || (next.lifecycleMode === 'standard' && (ceiling.lifecycleMode === 'full_cycle' || ceiling.planApprovalPolicy === 'always_ask'))
    || (next.deliveryAction === 'commit_branch' && ceiling.deliveryAction === 'ready_for_review')
    || (next.planApprovalPolicy === 'auto_unless_high_risk' && ceiling.planApprovalPolicy === 'always_ask')) {
    throw new IntakeQueueError(403, '移动端仅允许隔离 Worktree，不能放宽值守审批或启用自动提交', 'DESKTOP_ONLY');
  }
}

/** 出队后仍须保护同一审批门槛，不能经会话 PATCH 缩短生效期或裁掉风险触发器。 */
export function assertMobileIntakeSessionPatch(
  patch: ExecutionPolicy & Pick<SessionCollaborationPolicy,
    'lifecycleScope' | 'planChallengeRequired' | 'allowPlanWriteDelegation' | 'highRiskTriggers'>,
  current: SessionCollaborationPolicy,
): void {
  assertMobileIntakePolicy(patch, { ...current, deliveryAction: normalizeDeliveryAction(current.deliveryAction) });
  const triggers = current.highRiskTriggers ?? DEFAULT_HIGH_RISK_TRIGGERS;
  const nextTriggers = patch.highRiskTriggers;
  if ((patch.lifecycleScope === 'turn' && current.lifecycleScope === 'session')
    || (patch.planChallengeRequired === false && current.planChallengeRequired !== false)
    || (patch.allowPlanWriteDelegation && !current.allowPlanWriteDelegation)
    || (nextTriggers && triggers.some(trigger => !nextTriggers.includes(trigger)))) {
    throw new IntakeQueueError(403, '移动端不能降低值守会话的方案审核要求或放开写委派', 'DESKTOP_ONLY');
  }
}

interface AuthConstraintRow {
  queue_item_id: string;
  actor_kind: 'admin' | 'device';
  actor_scope: 'mobile_cockpit' | 'remote_desktop' | null;
  requested_permission_mode: CockpitPermissionMode | null;
}

export class IntakeQueueService {
  private readonly db: DatabaseSync;
  private readonly store: TaskStore;
  private readonly listProjects: () => readonly ProjectConfig[];
  readonly listEligibleAgents: (projectId: string) => readonly IntakeResolvedAgent[];
  private stewardDispatchGuard?: StewardDispatchService;
  private readonly stewardKeyByQueueId;
  private readonly listAgentIds?: (projectId: string) => readonly string[];
  private readonly resolveAgent?: (projectId: string, preferredAgentId?: string) => IntakeResolvedAgent | undefined;
  private readonly capRemotePermission?: IntakeQueueServiceOptions['capRemotePermission'];
  private readonly nudgeScheduler?: () => void;
  private readonly stopWorkItem?: (workItemId: string, reason: string) => Promise<void> | void;
  private readonly webhooks?: OutboundWebhookService;
  private readonly hostIdentity?: { getHostId: () => string; getDisplayName: () => string };
  private readonly keepAwake?: { status: () => { enabled: boolean }; setEnabled: (enabled: boolean) => unknown };
  private readonly now: () => number;
  /** 记录防休眠是否由本队列自动开启，避免误关用户手动开启的防休眠 */
  private managedKeepAwake = false;
  /** 同步调度非重入锁：防止 store.onEvents 同步回调递归重入 dispatchAvailable 重复建会话（P0-01） */
  private dispatching = false;
  private dispatchPending = false;
  private resumeParent?: (workItemId: string) => void;
  private readonly sendingInput = new Set<string>();

  constructor(options: IntakeQueueServiceOptions) {
    this.db = options.db;
    this.store = options.store;
    this.listProjects = options.listProjects;
    this.listEligibleAgents = options.listEligibleAgents ?? (() => []);
    this.stewardKeyByQueueId = this.db.prepare('SELECT action_key FROM steward_dispatches WHERE queue_item_id=? LIMIT 1');
    this.listAgentIds = options.listAgentIds;
    this.resolveAgent = options.resolveAgent;
    this.capRemotePermission = options.capRemotePermission;
    this.nudgeScheduler = options.nudgeScheduler;
    this.stopWorkItem = options.stopWorkItem;
    this.webhooks = options.webhooks;
    this.hostIdentity = options.hostIdentity;
    this.keepAwake = options.keepAwake;
    this.now = options.now ?? (() => Date.now());
  }

  getSettings(): IntakeQueueSettings {
    const row = this.db.prepare('SELECT * FROM intake_queue_settings WHERE id = 1').get() as SettingsRow | undefined;
    if (!row) {
      return {
        paused: false,
        maxConcurrentSessions: 2,
        maxConcurrentPerProject: 1,
        defaultWorkspaceMode: 'worktree',
        defaultLifecycleMode: 'full_cycle',
        defaultDeliveryAction: 'commit_branch',
        defaultPlanApprovalPolicy: 'auto_unless_high_risk',
        autoKeepAwake: true,
        updatedAt: new Date(this.now()).toISOString(),
      };
    }
    return {
      paused: Boolean(row.paused),
      maxConcurrentSessions: row.max_concurrent_sessions,
      maxConcurrentPerProject: row.max_concurrent_per_project,
      defaultWorkspaceMode: row.default_workspace_mode,
      defaultLifecycleMode: row.default_lifecycle_mode,
      defaultDeliveryAction: row.default_delivery_action,
      defaultPlanApprovalPolicy: row.default_plan_approval_policy,
      autoKeepAwake: Boolean(row.auto_keep_awake),
      updatedAt: row.updated_at,
    };
  }

  updateSettings(patch: IntakeQueueSettingsPatch, auth: IntakeAuthContext = { kind: 'admin' }): IntakeQueueSettings {
    const prev = this.getSettings();
    if (isMobile(auth)) {
      assertMobileIntakePolicy({
        workspaceMode: patch.defaultWorkspaceMode,
        lifecycleMode: patch.defaultLifecycleMode,
        deliveryAction: patch.defaultDeliveryAction,
        planApprovalPolicy: patch.defaultPlanApprovalPolicy,
      }, policyDefaults(prev));
    }
    const next: IntakeQueueSettings = {
      paused: patch.paused ?? prev.paused,
      maxConcurrentSessions: patch.maxConcurrentSessions !== undefined
        ? Math.max(1, Math.min(8, Math.trunc(patch.maxConcurrentSessions)))
        : prev.maxConcurrentSessions,
      maxConcurrentPerProject: patch.maxConcurrentPerProject !== undefined
        ? Math.max(1, Math.min(4, Math.trunc(patch.maxConcurrentPerProject)))
        : prev.maxConcurrentPerProject,
      defaultWorkspaceMode: patch.defaultWorkspaceMode ?? prev.defaultWorkspaceMode,
      defaultLifecycleMode: patch.defaultLifecycleMode ?? prev.defaultLifecycleMode,
      defaultDeliveryAction: patch.defaultDeliveryAction ?? prev.defaultDeliveryAction,
      defaultPlanApprovalPolicy: patch.defaultPlanApprovalPolicy ?? prev.defaultPlanApprovalPolicy,
      autoKeepAwake: patch.autoKeepAwake ?? prev.autoKeepAwake,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.db.prepare(
      `INSERT INTO intake_queue_settings (
         id, paused, max_concurrent_sessions, max_concurrent_per_project,
         default_workspace_mode, default_lifecycle_mode, default_delivery_action,
         default_plan_approval_policy, auto_keep_awake, updated_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         paused = excluded.paused,
         max_concurrent_sessions = excluded.max_concurrent_sessions,
         max_concurrent_per_project = excluded.max_concurrent_per_project,
         default_workspace_mode = excluded.default_workspace_mode,
         default_lifecycle_mode = excluded.default_lifecycle_mode,
         default_delivery_action = excluded.default_delivery_action,
         default_plan_approval_policy = excluded.default_plan_approval_policy,
         auto_keep_awake = excluded.auto_keep_awake,
         updated_at = excluded.updated_at`,
    ).run(
      next.paused ? 1 : 0,
      next.maxConcurrentSessions,
      next.maxConcurrentPerProject,
      next.defaultWorkspaceMode,
      next.defaultLifecycleMode,
      next.defaultDeliveryAction,
      next.defaultPlanApprovalPolicy,
      next.autoKeepAwake ? 1 : 0,
      next.updatedAt,
    );
    if (!next.paused) {
      this.dispatchAvailable();
    } else {
      this.reconcileKeepAwake();
    }
    return next;
  }

  private toRule(row: RuleRow): IntakeRoutingRule {
    return {
      id: row.id,
      label: row.label,
      matchKind: row.match_kind,
      matchValue: row.match_value,
      projectId: row.project_id,
      ...(row.agent_id ? { agentId: row.agent_id } : {}),
      ...(row.workspace_mode ? { workspaceMode: row.workspace_mode } : {}),
      ...(row.lifecycle_mode ? { lifecycleMode: row.lifecycle_mode } : {}),
      ...(row.delivery_action ? { deliveryAction: row.delivery_action } : {}),
      ...(row.plan_approval_policy ? { planApprovalPolicy: row.plan_approval_policy } : {}),
      priority: row.priority,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listRoutingRules(): IntakeRoutingRule[] {
    const rows = this.db
      .prepare('SELECT * FROM intake_routing_rules ORDER BY priority ASC, created_at ASC, rowid ASC')
      .all() as unknown as RuleRow[];
    return rows.map(r => this.toRule(r));
  }

  upsertRoutingRule(input: IntakeRoutingRuleInput): IntakeRoutingRule {
    const label = input.label.trim().slice(0, 80);
    const matchValue = input.matchValue.trim().slice(0, 200);
    const projectId = input.projectId.trim();
    if (!label || !matchValue || !projectId) {
      throw new IntakeQueueError(400, '路由规则的 label、matchValue 与 projectId 不能为空');
    }
    if (!this.listProjects().some(p => p.id === projectId)) {
      throw new IntakeQueueError(400, `目标项目不存在：${projectId}`);
    }
    const id = input.id?.trim() || `rr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const existing = this.db.prepare('SELECT created_at FROM intake_routing_rules WHERE id = ?').get(id) as { created_at?: string } | undefined;
    const at = new Date(this.now()).toISOString();
    const priority = Number.isInteger(input.priority) ? Math.max(0, Math.min(9999, input.priority!)) : 100;
    const enabled = input.enabled !== false ? 1 : 0;
    this.db.prepare(
      `INSERT INTO intake_routing_rules (
         id, label, match_kind, match_value, project_id, agent_id,
         workspace_mode, lifecycle_mode, delivery_action, plan_approval_policy,
         priority, enabled, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         match_kind = excluded.match_kind,
         match_value = excluded.match_value,
         project_id = excluded.project_id,
         agent_id = excluded.agent_id,
         workspace_mode = excluded.workspace_mode,
         lifecycle_mode = excluded.lifecycle_mode,
         delivery_action = excluded.delivery_action,
         plan_approval_policy = excluded.plan_approval_policy,
         priority = excluded.priority,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      label,
      input.matchKind,
      matchValue,
      projectId,
      input.agentId?.trim() || null,
      input.workspaceMode ?? null,
      input.lifecycleMode ?? null,
      input.deliveryAction ?? null,
      input.planApprovalPolicy ?? null,
      priority,
      enabled,
      existing?.created_at ?? at,
      at,
    );
    const row = this.db.prepare('SELECT * FROM intake_routing_rules WHERE id = ?').get(id) as unknown as RuleRow;
    return this.toRule(row);
  }

  deleteRoutingRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM intake_routing_rules WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private toItem(row: QueueRow): IntakeQueueItem {
    return {
      id: row.id,
      ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
      status: row.status,
      priority: row.priority,
      title: row.title,
      goal: row.goal,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.project_hint ? { projectHint: row.project_hint } : {}),
      ...(row.agent_id ? { agentId: row.agent_id } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.effort ? { effort: row.effort } : {}),
      ...(row.workspace_mode ? { workspaceMode: row.workspace_mode } : {}),
      ...(row.workspace_base_ref ? { workspaceBaseRef: row.workspace_base_ref } : {}),
      ...(row.collaboration_json ? { collaboration: JSON.parse(row.collaboration_json) as Partial<SessionCollaborationPolicy> } : {}),
      ...(row.source_json ? { source: JSON.parse(row.source_json) as IntakeTaskSource } : {}),
      ...(row.work_item_id ? { workItemId: row.work_item_id } : {}),
      ...(row.stage_id ? { stageId: row.stage_id } : {}),
      ...(row.result_summary ? { resultSummary: row.result_summary } : {}),
      ...(row.delivery_json ? { deliveryReport: JSON.parse(row.delivery_json) as CollaborationDeliveryReport } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      createdBy: row.created_by,
      createdAt: row.created_at,
      ...(row.dispatched_at ? { dispatchedAt: row.dispatched_at } : {}),
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      updatedAt: row.updated_at,
    };
  }

  getItem(id: string): IntakeQueueItem | undefined {
    const row = this.db.prepare('SELECT * FROM session_intake_queue WHERE id = ?').get(id) as QueueRow | undefined;
    return row ? this.toItem(row) : undefined;
  }

  getItemByWorkItemId(workItemId: string): IntakeQueueItem | undefined {
    const row = this.db
      .prepare('SELECT * FROM session_intake_queue WHERE work_item_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(workItemId) as QueueRow | undefined;
    return row ? this.toItem(row) : undefined;
  }

  listItems(options: { status?: IntakeQueueStatus; projectId?: string; limit?: number } = {}): IntakeQueueItem[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options.status) {
      clauses.push('status = ?');
      args.push(options.status);
    }
    if (options.projectId) {
      clauses.push('project_id = ?');
      args.push(options.projectId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
    const rows = this.db
      .prepare(`SELECT * FROM session_intake_queue ${where} ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'awaiting_human' THEN 1 WHEN 'needs_routing' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END, priority_rank ASC, created_at DESC LIMIT ?`)
      .all(...args, limit) as unknown as QueueRow[];
    return rows.map(r => this.toItem(r));
  }

  counts(): Record<IntakeQueueStatus, number> {
    const out: Record<IntakeQueueStatus, number> = {
      needs_routing: 0,
      queued: 0,
      running: 0,
      awaiting_human: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM session_intake_queue GROUP BY status')
      .all() as Array<{ status: IntakeQueueStatus; cnt: number }>;
    for (const row of rows) {
      if (row.status in out) out[row.status] = Number(row.cnt);
    }
    return out;
  }

  // The queue id remains bound even if the untrusted key is removed or replaced with another action's key.
  private stewardKey(id: string, key?: string | null): string | undefined {
    const binding = this.stewardKeyByQueueId.get(id);
    return binding ? String(binding.action_key) : key?.startsWith(STEWARD_DISPATCH_KEY_PREFIX) ? key : undefined;
  }

  // Hand the private intake capability only to the installed ledger owner. No actor/source string grants it.
  installStewardDispatchGuard(guard: StewardDispatchService) {
    this.stewardDispatchGuard = guard;
    return (input: EnqueueTaskInput) => {
      if (guard !== this.stewardDispatchGuard || !input.idempotencyKey?.startsWith(STEWARD_DISPATCH_KEY_PREFIX)
        || this.db.isTransaction) throw new IntakeQueueError(409,'管家派发入口不可用');
      return this.enqueueTask(input,'admin',{kind:'admin'});
    };
  }

  removeStewardDispatchGuard(guard: StewardDispatchService): void {
    if (this.stewardDispatchGuard !== guard) return;
    this.stewardDispatchGuard = undefined;
    // Teardown may follow database shutdown. Never restart a stopped host service on disposal.
    if (this.managedKeepAwake && this.db.isOpen) this.reconcileKeepAwake();
  }

  /** 入队新任务（支持 idempotencyKey 幂等去重、三层项目路由锚定与调用主体权限约束持久化） */
  enqueue(
    input: EnqueueTaskInput,
    actor = 'admin',
    authContext: IntakeAuthContext = { kind: 'admin' },
  ): { item: IntakeQueueItem; deduplicated: boolean; dispatched: boolean } {
    if (input.idempotencyKey?.trim().startsWith(STEWARD_DISPATCH_KEY_PREFIX))
      throw new IntakeQueueError(400, '管家保留的派发键不可用于普通入队');
    return this.enqueueTask(input,actor,authContext);
  }

  private enqueueTask(input: EnqueueTaskInput, actor: string, authContext: IntakeAuthContext) {
    const title = input.title.trim().slice(0, 200);
    const goal = input.goal.trim().slice(0, 10_000);
    if (!title || !goal) {
      throw new IntakeQueueError(400, '入队任务必须提供非空的 title 与 goal');
    }
    const idempotencyKey = input.idempotencyKey?.trim().slice(0, 200) || undefined;
    if (idempotencyKey) {
      const existing = this.db
        .prepare(idempotencyKey.startsWith(STEWARD_DISPATCH_KEY_PREFIX)
          ? "SELECT * FROM session_intake_queue WHERE idempotency_key = ? LIMIT 1"
          : "SELECT * FROM session_intake_queue WHERE idempotency_key = ? AND status != 'cancelled' LIMIT 1")
        .get(idempotencyKey) as QueueRow | undefined;
      if (existing) {
        return { item: this.toItem(existing), deduplicated: true, dispatched: false };
      }
    }

    const projects = this.listProjects();
    const projectIds = new Set(projects.map(p => p.id));
    const settings = this.getSettings();
    let matchedProject: ProjectConfig | undefined;
    let matchedRule: IntakeRoutingRule | undefined;

    if (input.projectId?.trim()) {
      matchedProject = projects.find(p => p.id === input.projectId!.trim());
      if (!matchedProject) {
        throw new IntakeQueueError(404, `指定的项目不存在：${input.projectId}`);
      }
    }
    if (!matchedProject && input.projectMatch?.trim()) {
      matchedProject = matchProjectByHint(projects, input.projectMatch);
    }
    if (!matchedProject) {
      // 过滤已删除/不可见项目的陈旧路由规则，避免遮挡后续有效规则
      const activeRules = this.listRoutingRules().filter(r => projectIds.has(r.projectId));
      matchedRule = matchRoutingRule(activeRules, { title, goal, source: input.source });
      if (matchedRule) {
        matchedProject = projects.find(p => p.id === matchedRule!.projectId);
      }
    }

    // 来源仓库只是隐式提示，不能覆盖用户配置的路由及审批/交付策略。
    if (!matchedProject && input.source?.repo?.trim()) {
      matchedProject = matchProjectByHint(projects, input.source.repo);
    }
    if (!matchedProject && !input.allowPendingRoute) {
      throw new IntakeQueueError(
        400,
        '无法自动锚定目标项目：请传入有效的 projectId / projectMatch、配置路由规则，或设置 allowPendingRoute=true 等待人工指派',
        'UNROUTED_PROJECT',
      );
    }

    const agentId = input.agentId?.trim() || matchedRule?.agentId || undefined;
    this.checkDeviceRequest(authContext, matchedProject?.id, agentId, input.permissionMode);
    const priority: IntakePriority = input.priority ?? 'normal';
    const mobile = isMobile(authContext);
    const workspaceMode = input.workspaceMode ?? (mobile ? 'worktree' : matchedRule?.workspaceMode ?? settings.defaultWorkspaceMode);
    const lifecycleMode = input.lifecycleMode ?? matchedRule?.lifecycleMode ?? settings.defaultLifecycleMode;
    const deliveryAction = input.deliveryAction ?? matchedRule?.deliveryAction ?? settings.defaultDeliveryAction;
    const planApprovalPolicy = input.planApprovalPolicy ?? matchedRule?.planApprovalPolicy ?? settings.defaultPlanApprovalPolicy;
    if (mobile) {
      const effective = { workspaceMode, lifecycleMode, deliveryAction, planApprovalPolicy };
      assertMobileIntakePolicy(effective, policyDefaults(settings));
      if (matchedRule) assertMobileIntakePolicy(effective, matchedRule);
    }
    const projectHint = input.projectMatch?.trim() || input.source?.repo?.trim() || input.source?.groupId?.trim() || undefined;
    // P1-03：不在此硬编码 strategy: 'auto'，出队时保留项目→全局默认策略中的独立复核专家配置
    const collaboration: Partial<SessionCollaborationPolicy> = {
      version: 3,
      enabled: true,
      processEnabled: true,
      lifecycleMode,
      ...(lifecycleMode === 'full_cycle' ? {
        lifecycleScope: 'session',
        planApprovalPolicy,
        planChallengeRequired: true,
        deliveryAction,
      } : idempotencyKey?.startsWith(STEWARD_DISPATCH_KEY_PREFIX) ? {
        // Keep the admission-time ceiling even when standard mode omits lifecycle fields.
        planApprovalPolicy,
        deliveryAction: 'ready_for_review',
      } : {}),
    };

    const id = `iq_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const at = new Date(this.now()).toISOString();
    const status: IntakeQueueStatus = matchedProject ? 'queued' : 'needs_routing';
    this.store.runInTransaction(() => {
      this.db.prepare(
        `INSERT INTO session_intake_queue (
           id, idempotency_key, status, priority, priority_rank, title, goal,
           project_id, project_hint, agent_id, model, effort,
           workspace_mode, workspace_base_ref, collaboration_json, source_json,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        idempotencyKey ?? null,
        status,
        priority,
        PRIORITY_RANK[priority],
        title,
        goal,
        matchedProject?.id ?? null,
        projectHint ?? null,
        agentId ?? null,
        input.model?.trim() || null,
        input.effort?.trim() || null,
        workspaceMode,
        input.workspaceBaseRef?.trim() || null,
        JSON.stringify(collaboration),
        input.source ? JSON.stringify(input.source) : null,
        actor,
        at,
        at,
      );
      this.saveAuthConstraint(id, authContext, input.permissionMode, at);
      // Bind identity before anyone can observe the queue row. State remains pending until the receipt or dequeue.
      if (idempotencyKey?.startsWith(STEWARD_DISPATCH_KEY_PREFIX)) {
        const bound = this.db.prepare(`UPDATE steward_dispatches SET queue_item_id=?
          WHERE action_key=? AND state='pending' AND queue_item_id IS NULL`).run(id,idempotencyKey);
        if (!bound.changes) throw new IntakeQueueError(409,'没有可绑定的待派发记录');
      }
    });

    const dispatchedItems = status === 'queued' ? this.dispatchAvailable() : [];
    const latest = this.getItem(id)!;
    return {
      item: latest,
      deduplicated: false,
      dispatched: dispatchedItems.some(d => d.id === id),
    };
  }

  /** 为 needs_routing 的任务手工锚定项目并立即加入待执行队列 */
  routeItem(id: string, input: { projectId: string; agentId?: string; workspaceMode?: 'worktree' | 'local' },
    actor: IntakeAuthContext = { kind: 'admin' }): IntakeQueueItem {
    const item = this.getItem(id);
    if (!item) throw new IntakeQueueError(404, `队列任务不存在：${id}`);
    if (this.stewardKey(item.id,item.idempotencyKey)) throw new IntakeQueueError(409,'请从管家重新派发');
    if (item.dispatchedAt || (item.status !== 'needs_routing' && item.status !== 'queued')) {
      throw new IntakeQueueError(409, '仅尚未创建会话的任务可更改锚定项目');
    }
    const projectId = input.projectId.trim();
    if (!this.listProjects().some(p => p.id === projectId)) {
      throw new IntakeQueueError(404, `指定的项目不存在：${projectId}`);
    }
    const at = new Date(this.now()).toISOString();
    const agentId = input.agentId?.trim() || item.agentId;
    const workspaceMode = input.workspaceMode ?? item.workspaceMode;
    this.store.runInTransaction(() => {
      this.reauthorize({ ...item, projectId, agentId, workspaceMode }, actor, at);
      this.db.prepare(
        `UPDATE session_intake_queue
         SET project_id = ?, agent_id = ?, workspace_mode = ?, status = 'queued', updated_at = ?
         WHERE id = ?`,
      ).run(projectId, agentId ?? null, workspaceMode ?? null, at, id);
    });
    this.dispatchAvailable();
    return this.getItem(id)!;
  }

  async cancelItem(id: string, reason = '用户取消队列任务', stopWorkItem = this.stopWorkItem): Promise<IntakeQueueItem> {
    const item = this.getItem(id);
    if (!item) throw new IntakeQueueError(404, `队列任务不存在：${id}`);
    if (item.status === 'completed' || item.status === 'cancelled') return item;
    if (item.status === 'running' || item.status === 'awaiting_human' || (item.status === 'queued' && item.workItemId)) {
      if (!item.workItemId || !stopWorkItem) {
        throw new IntakeQueueError(409, '无法确认关联会话已停止', 'CANCEL_STOP_FAILED');
      }
      try {
        await stopWorkItem(item.workItemId, reason);
        const archived = this.store.getWorkItem(item.workItemId);
        if (!archived?.archivedAt || this.store.listStageTasks(item.workItemId)
          .some(stage => stage.status === 'claimed' || stage.status === 'ready')) {
          throw new IntakeQueueError(409, '关联会话尚未停止并归档', 'CANCEL_STOP_FAILED');
        }
      } catch (error) {
        if (error instanceof IntakeQueueError) throw error;
        throw new IntakeQueueError(409, `停止关联会话失败，取消未完成：${error instanceof Error ? error.message : String(error)}`, 'CANCEL_STOP_FAILED');
      }
    }
    // 归档事件可能已同步收口；旧取消请求不能覆盖并发重试创建的新会话。
    const at = new Date(this.now()).toISOString();
    this.store.runInTransaction(() => {
      const result = this.db.prepare(`UPDATE session_intake_queue
        SET status = 'cancelled', last_error = ?, finished_at = ?, updated_at = ?
        WHERE id = ? AND work_item_id IS ? AND status != 'completed'`)
        .run(reason.slice(0,500),at,at,id,item.workItemId ?? null);
      if (!result.changes) throw new IntakeQueueError(409, '队列任务已变化，请刷新后确认');
      const key = this.stewardKey(id,item.idempotencyKey);
      if (key) finishStewardDispatch(this.store,key,id,'cancelled',reason.slice(0,500));
    });
    this.dispatchAvailable();
    this.reconcileKeepAwake();
    return this.getItem(id)!;
  }

  retryItem(id: string, actor: IntakeAuthContext = { kind: 'admin' }): IntakeQueueItem {
    const item = this.getItem(id);
    if (!item) throw new IntakeQueueError(404, `队列任务不存在：${id}`);
    if (this.stewardKey(item.id,item.idempotencyKey)) throw new IntakeQueueError(409,'请从管家重新派发');
    if (item.status !== 'failed' && item.status !== 'cancelled') {
      throw new IntakeQueueError(409, '仅失败或已取消的队列任务支持重新入队');
    }
    // P0-3c：若取消后已有同 idempotencyKey 的新活跃任务，返回清晰 409 而非未捕获唯一键 500
    if (item.idempotencyKey) {
      const conflict = this.db
        .prepare("SELECT id FROM session_intake_queue WHERE idempotency_key = ? AND id != ? AND status != 'cancelled' LIMIT 1")
        .get(item.idempotencyKey, id) as { id: string } | undefined;
      if (conflict) {
        throw new IntakeQueueError(409, `已存在同幂等键的新任务（${conflict.id}），不可重复入队该已取消任务`, 'IDEMPOTENCY_CONFLICT');
      }
    }
    const at = new Date(this.now()).toISOString();
    const nextStatus: IntakeQueueStatus = item.projectId ? 'queued' : 'needs_routing';
    this.store.runInTransaction(() => {
      this.reauthorize(item, actor, at);
      this.db.prepare(
        `UPDATE session_intake_queue
         SET status = ?, work_item_id = NULL, stage_id = NULL, last_error = NULL,
             result_summary = NULL, delivery_json = NULL, dispatched_at = NULL, finished_at = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(nextStatus, at, id);
    });
    if (nextStatus === 'queued') this.dispatchAvailable();
    return this.getItem(id)!;
  }

  /**
   * 关联驾驶舱会话在外部被软删除或归档时立即收口队列项并释放并发槽位（P1-02）。
   */
  /** 内部统一计槽（队列 running 与管家续办占位按 work_item_id 去重合并，对外 counts().running 语义不变）。 */
  private activeSlotUsage(): { globalRunning: number; perProjectRunning: Map<string, number>; runningWorkItemIds: Set<string> } {
    const runningWorkItemIds = new Set<string>();
    const perProjectRunning = new Map<string, number>();
    const countOne = (workItemId: string | null, projectId: string | null, fallbackKey: string) => {
      const key = workItemId || fallbackKey;
      if (runningWorkItemIds.has(key)) return;
      runningWorkItemIds.add(key);
      if (projectId) perProjectRunning.set(projectId, (perProjectRunning.get(projectId) ?? 0) + 1);
    };
    const queueRows = this.db
      .prepare("SELECT id, work_item_id, project_id FROM session_intake_queue WHERE status = 'running'")
      .all() as Array<{ id: string; work_item_id: string | null; project_id: string | null }>;
    for (const r of queueRows) countOne(r.work_item_id, r.project_id, `q:${r.id}`);
    const contRows = this.db
      .prepare('SELECT work_item_id, project_id FROM steward_continuation_slots')
      .all() as Array<{ work_item_id: string; project_id: string }>;
    for (const r of contRows) countOne(r.work_item_id, r.project_id, `c:${r.work_item_id}`);
    return { globalRunning: runningWorkItemIds.size, perProjectRunning, runningWorkItemIds };
  }

  activeContinuationCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM steward_continuation_slots').get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  hasContinuationSlot(workItemId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM steward_continuation_slots WHERE work_item_id = ?').get(workItemId));
  }

  listContinuationSlots(ownerKind?: 'rework' | 'result_feedback'): Array<{
    workItemId: string;
    mandateId: string;
    projectId: string;
    stageId: string;
    attempt: number;
    actionKey: string;
    epoch: number;
    revision: number;
    state: 'reserved' | 'active';
    ownerKind: 'rework' | 'result_feedback';
    acquiredAt: string;
    activatedAt?: string;
  }> {
    const rows = (ownerKind
      ? this.db.prepare('SELECT * FROM steward_continuation_slots WHERE owner_kind = ? ORDER BY acquired_at ASC').all(ownerKind)
      : this.db.prepare('SELECT * FROM steward_continuation_slots ORDER BY acquired_at ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      workItemId: String(r.work_item_id),
      mandateId: String(r.mandate_id),
      projectId: String(r.project_id),
      stageId: String(r.stage_id),
      attempt: Number(r.attempt),
      actionKey: String(r.action_key),
      epoch: Number(r.epoch),
      revision: Number(r.revision),
      state: r.state as 'reserved' | 'active',
      ownerKind: (r.owner_kind === 'result_feedback' ? 'result_feedback' : 'rework') as 'rework' | 'result_feedback',
      acquiredAt: String(r.acquired_at),
      ...(typeof r.activated_at === 'string' && r.activated_at ? { activatedAt: r.activated_at } : {}),
    }));
  }

  /**
   * 为管家 ST-07 续办申请容量占位（遵循同一全局暂停、全局并发、单项目并发规则，绝不篡改 completed/failed/cancelled 队列历史）。
   * - 活动队列项在 awaiting_human 时复用 sendingInput 与待投递检查转为 running；
   * - 手工会话或已完成队列项写入 steward_continuation_slots(state='reserved')，写入 inbox 前经 activateContinuationSlot 切为 active。
   */
  acquireContinuationSlot(input: {
    workItemId: string;
    mandateId: string;
    projectId: string;
    stageId: string;
    attempt: number;
    actionKey: string;
    epoch: number;
    revision: number;
    ownerKind?: 'rework' | 'result_feedback';
    /** 成功后保持 sendingInput 锁直到发送完毕或回滚，杜绝 queue_promoted 在 await liveState 期间被 syncSessionState 翻回导致并发超限 */
    holdSending?: boolean;
  }): { ok: true; source: 'queue_promoted' | 'continuation_slot'; queueItemId?: string; holdingSending: boolean }
    | { ok: false; code: 'QUEUE_PAUSED' | 'INTAKE_CAPACITY_BUSY' | 'QUEUE_BUSY'; reason: string } {
    if (this.sendingInput.has(input.workItemId)) {
      return { ok: false, code: 'QUEUE_BUSY', reason: '会话正在恢复或发送输入，请稍后重试' };
    }
    const keepHold = input.holdSending !== false;
    this.sendingInput.add(input.workItemId);
    let acquiredOk = false;
    try {
      const result = this.store.runInTransaction(() => {
        const settings = this.getSettings();
        if (settings.paused) {
          return { ok: false as const, code: 'QUEUE_PAUSED' as const, reason: '值守队列当前已全局暂停，不绕过暂停控制自动返工' };
        }
        const existingSlot = this.db.prepare('SELECT action_key, state FROM steward_continuation_slots WHERE work_item_id = ?')
          .get(input.workItemId) as { action_key?: string; state?: string } | undefined;
        if (existingSlot) {
          return { ok: false as const, code: 'QUEUE_BUSY' as const, reason: '当前会话已有在途的管家续办占位' };
        }
        const queueItem = this.getItemByWorkItemId(input.workItemId);
        if (queueItem && (queueItem.status === 'running' || queueItem.status === 'queued')) {
          return { ok: false as const, code: 'QUEUE_BUSY' as const, reason: '原会话正在队列执行或等待队列唤醒' };
        }
        if (this.store.listPendingDelegationDeliveries(input.workItemId).length > 0) {
          return { ok: false as const, code: 'QUEUE_BUSY' as const, reason: '原会话存在待送达的协作子任务回传' };
        }
        const usage = this.activeSlotUsage();
        const projRunning = usage.perProjectRunning.get(input.projectId) ?? 0;
        if (usage.globalRunning >= settings.maxConcurrentSessions || projRunning >= settings.maxConcurrentPerProject) {
          return { ok: false as const, code: 'INTAKE_CAPACITY_BUSY' as const, reason: '全局或项目并发槽位已满，暂停自动返工' };
        }
        const at = new Date(this.now()).toISOString();
        if (queueItem && queueItem.status === 'awaiting_human') {
          const promoted = this.db.prepare(`UPDATE session_intake_queue SET status = 'running', updated_at = ?
            WHERE id = ? AND work_item_id = ? AND status = 'awaiting_human'`).run(at, queueItem.id, input.workItemId);
          if (!promoted.changes) {
            return { ok: false as const, code: 'QUEUE_BUSY' as const, reason: '队列状态已变化，请稍后重试' };
          }
          return { ok: true as const, source: 'queue_promoted' as const, queueItemId: queueItem.id, holdingSending: keepHold };
        }
        // 手工会话或队列已 completed/failed/cancelled：写入独立续办占位表，绝不篡改队列历史
        const ownerKind = input.ownerKind ?? 'rework';
        this.db.prepare(`INSERT INTO steward_continuation_slots
          (work_item_id, mandate_id, project_id, stage_id, attempt, action_key, epoch, revision, state, owner_kind, acquired_at, activated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, NULL)`)
          .run(input.workItemId, input.mandateId, input.projectId, input.stageId, input.attempt, input.actionKey, input.epoch, input.revision, ownerKind, at);
        return { ok: true as const, source: 'continuation_slot' as const, holdingSending: keepHold };
      });
      acquiredOk = result.ok;
      return result;
    } finally {
      if (!acquiredOk || !keepHold) this.sendingInput.delete(input.workItemId);
      this.reconcileKeepAwake();
    }
  }

  /** 释放由 acquireContinuationSlot(holdSending=true) 持有的发送区独占锁。 */
  releaseSendingHold(workItemId: string): void {
    this.sendingInput.delete(workItemId);
  }

  /** 供 assertBeforeWrite 同步复检 queue_promoted 对应的队列行是否仍处于 running 状态。 */
  isQueueItemRunning(queueItemId: string, workItemId: string): boolean {
    const row = this.db.prepare('SELECT status FROM session_intake_queue WHERE id = ? AND work_item_id = ?')
      .get(queueItemId, workItemId) as { status?: string } | undefined;
    return row?.status === 'running';
  }

  /** 在紧贴 inbox.send 前同步把 reserved 占位晋升为 active，防止发送后因撤权/暂停触发器误删仍在运行的物理占位。 */
  activateContinuationSlot(workItemId: string, actionKey: string): boolean {
    const at = new Date(this.now()).toISOString();
    const res = this.db.prepare(`UPDATE steward_continuation_slots
      SET state = 'active', activated_at = ?
      WHERE work_item_id = ? AND action_key = ? AND state = 'reserved'`)
      .run(at, workItemId, actionKey);
    return Number(res.changes) > 0;
  }

  /** 释放续办占位（或在发送前失败时回滚由 awaiting_human 晋升的队列行），随后立刻尝试放行等待中的队列任务。 */
  releaseContinuationSlot(
    workItemId: string,
    opts?: { rollbackQueueFromWaiting?: boolean; queueItemId?: string; actionKey?: string; onlyActive?: boolean },
  ): boolean {
    let released = false;
    const stateFilter = opts?.onlyActive ? " AND state = 'active'" : '';
    if (opts?.actionKey) {
      const r = this.db.prepare(`DELETE FROM steward_continuation_slots WHERE work_item_id = ? AND action_key = ?${stateFilter}`).run(workItemId, opts.actionKey);
      released = Number(r.changes) > 0;
    } else {
      const r = this.db.prepare(`DELETE FROM steward_continuation_slots WHERE work_item_id = ?${stateFilter}`).run(workItemId);
      released = Number(r.changes) > 0;
    }
    if (opts?.rollbackQueueFromWaiting) {
      const at = new Date(this.now()).toISOString();
      const r = opts.queueItemId
        ? this.db.prepare(`UPDATE session_intake_queue SET status = 'awaiting_human', updated_at = ?
            WHERE id = ? AND work_item_id = ? AND status = 'running'`).run(at, opts.queueItemId, workItemId)
        : this.db.prepare(`UPDATE session_intake_queue SET status = 'awaiting_human', updated_at = ?
            WHERE work_item_id = ? AND status = 'running'`).run(at, workItemId);
      if (Number(r.changes) > 0) released = true;
    }
    if (released) {
      this.dispatchAvailable();
      this.reconcileKeepAwake();
    }
    return released;
  }

  handleWorkItemClosed(workItemId: string, kind: 'deleted' | 'archived'): IntakeQueueItem | undefined {
    const slotDeleted = Number(this.db.prepare('DELETE FROM steward_continuation_slots WHERE work_item_id = ?').run(workItemId).changes) > 0;
    const item = this.getItemByWorkItemId(workItemId);
    if (!item) {
      if (slotDeleted) {
        this.dispatchAvailable();
        this.reconcileKeepAwake();
      }
      return undefined;
    }
    if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') {
      if (slotDeleted) {
        this.dispatchAvailable();
        this.reconcileKeepAwake();
      }
      return item;
    }
    const at = new Date(this.now()).toISOString();
    const note = kind === 'deleted' ? '关联驾驶舱会话已被删除' : '关联驾驶舱会话已归档';
    this.db.prepare(
      `UPDATE session_intake_queue
       SET status = 'cancelled', last_error = ?, finished_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(note, at, at, item.id);
    this.dispatchAvailable();
    this.reconcileKeepAwake();
    return this.getItem(item.id);
  }

  /**
   * 核心启动全量对账（P1-02）：先巡检全部历史 `running` / `awaiting_human` 项（无条数上限），
   * 收口缺失/已删除/已归档/已终结会话，再触发新任务出队，防止重启后历史僵尸记录永久饿死队列。
   */
  reconcileActiveItems(
    inspect: (item: IntakeQueueItem) => IntakeQueueSessionSnapshot | 'missing' | 'deleted' | 'archived' | undefined,
  ): void {
    const rows = this.db
      .prepare(`SELECT * FROM session_intake_queue WHERE status IN ('running', 'awaiting_human')
        OR (status = 'queued' AND dispatched_at IS NOT NULL) ORDER BY created_at ASC`)
      .all() as unknown as QueueRow[];
    for (const row of rows) {
      const item = this.toItem(row);
      const outcome = inspect(item);
      if (!outcome) continue;
      if (outcome === 'missing' || outcome === 'deleted') {
        if (item.workItemId) {
          this.handleWorkItemClosed(item.workItemId, 'deleted');
        } else {
          const at = new Date(this.now()).toISOString();
          this.db.prepare(
            `UPDATE session_intake_queue SET status = 'failed', last_error = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
          ).run('核心重启对账发现缺少关联会话', at, at, item.id);
        }
        continue;
      }
      if (outcome === 'archived') {
        if (item.workItemId) this.handleWorkItemClosed(item.workItemId, 'archived');
        continue;
      }
      this.syncSessionState(outcome);
    }
    this.dispatchAvailable();
    this.reconcileKeepAwake();
  }

  private checkDeviceRequest(auth: IntakeAuthContext, projectId?: string, agentId?: string, mode?: CockpitPermissionMode): void {
    if (auth.kind !== 'device') return;
    if (!this.capRemotePermission) throw new IntakeQueueError(403, '无法确认远端权限上限', 'DESKTOP_ONLY');
    const agent = projectId ? this.resolveAgent?.(projectId, agentId) : undefined;
    const result = this.capRemotePermission(agent?.engine ?? 'claude-code', mode, agent?.permissionMode, auth);
    if (!result.ok) throw new IntakeQueueError(result.status, result.error, result.code);
  }

  private saveAuthConstraint(id: string, auth: IntakeAuthContext, mode: CockpitPermissionMode | undefined, at: string): void {
    this.db.prepare(
      `INSERT INTO session_intake_auth_constraints
       (queue_item_id, actor_kind, actor_scope, requested_permission_mode, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(queue_item_id) DO UPDATE SET actor_kind = excluded.actor_kind, actor_scope = excluded.actor_scope,
         requested_permission_mode = excluded.requested_permission_mode, updated_at = excluded.updated_at`,
    ).run(id, auth.kind, auth.kind === 'device' ? auth.scope ?? 'mobile_cockpit' : null, mode ?? null, at);
  }

  private getAuthConstraint(item: IntakeQueueItem): { auth: IntakeAuthContext; requestedPermissionMode?: CockpitPermissionMode } {
    const row = this.db.prepare('SELECT * FROM session_intake_auth_constraints WHERE queue_item_id = ?')
      .get(item.id) as AuthConstraintRow | undefined;
    // v74 旧记录只有 created_by，不能把缺失的设备约束解释成管理员授权。
    if (!row) return { auth: item.createdBy === 'admin' ? { kind: 'admin' }
      : { kind: 'device', scope: item.createdBy.startsWith('desktop:') ? 'remote_desktop' : 'mobile_cockpit' } };
    return {
      auth: { kind: row.actor_kind, ...(row.actor_scope ? { scope: row.actor_scope } : {}) },
      ...(row.requested_permission_mode ? { requestedPermissionMode: row.requested_permission_mode } : {}),
    };
  }

  /** 改派和重试也是新执行授权；保留原约束与本次操作者中更严格的一方。 */
  private reauthorize(item: IntakeQueueItem, actor: IntakeAuthContext, at: string): void {
    const { auth: original, requestedPermissionMode } = this.getAuthConstraint(item);
    const auth = isMobile(original) || actor.kind === 'admin' ? original : actor;
    if (isMobile(auth)) {
      assertMobileIntakePolicy({ ...item.collaboration, workspaceMode: item.workspaceMode }, policyDefaults(this.getSettings()));
    }
    this.checkDeviceRequest(auth, item.projectId, item.agentId, requestedPermissionMode);
    this.saveAuthConstraint(item.id, auth, requestedPermissionMode, at);
  }

  setResumeHandler(handler: (workItemId: string) => void): void {
    this.resumeParent = handler;
  }

  /** 先入队再唤醒。已派发的 queued 行只恢复原会话，不再创建 WorkItem。 */
  private requestResume(workItemId: string): boolean {
    const item = this.getItemByWorkItemId(workItemId);
    if (!item || item.status === 'running') return true;
    // 已交付的队列项是历史记录，不再调度或拦截用户在原会话新开的协作链。
    if (item.status === 'completed') {
      const session = this.store.getWorkItem(workItemId);
      return Boolean(session && !session.archivedAt && !session.stoppedAt);
    }
    if (item.status !== 'awaiting_human' && item.status !== 'queued') return false;
    this.db.prepare(`UPDATE session_intake_queue SET status = 'queued', updated_at = ?
      WHERE id = ? AND work_item_id = ? AND status = 'awaiting_human'`)
      .run(new Date(this.now()).toISOString(), item.id, workItemId);
    this.dispatchAvailable();
    return this.getItemByWorkItemId(workItemId)?.status === 'running';
  }

  private releaseResumeSlot(workItemId: string): void {
    const result = this.db.prepare(`UPDATE session_intake_queue SET status = 'awaiting_human', updated_at = ?
      WHERE work_item_id = ? AND status IN ('queued', 'running')`)
      .run(new Date(this.now()).toISOString(), workItemId);
    if (result.changes) this.dispatchAvailable();
  }

  /** 有持久化批次时允许排队；投递失败不确认批次，也不能一直占着空槽。 */
  async deliverWakeup(workItemId: string, deliver: () => Promise<void>): Promise<boolean> {
    if (!this.requestResume(workItemId)) return false;
    try {
      await deliver();
      return true;
    } catch (error) {
      this.releaseResumeSlot(workItemId);
      throw error;
    }
  }

  /** 人工输入/工具决策没有持久化回传批次，不能占不到槽却先写 inbox 或伪报受理。仅回退本次确实从 awaiting_human 获得的槽位。 */
  async withExecutionSlot<T>(workItemId: string, send: () => Promise<T>): Promise<T> {
    if (this.sendingInput.has(workItemId)) throw new IntakeQueueError(409, '会话正在恢复，请稍后重试', 'INTAKE_CAPACITY_BUSY');
    const item = this.getItemByWorkItemId(workItemId);
    if (!item || (item.status !== 'awaiting_human' && item.status !== 'queued')) return send();
    const busy = () => new IntakeQueueError(409, '值守队列已暂停或没有空闲执行槽，请稍后重试', 'INTAKE_CAPACITY_BUSY');
    if (item.status === 'queued' || this.store.listPendingDelegationDeliveries(workItemId).length) throw busy();
    this.sendingInput.add(workItemId);
    let transitionedFromWaiting = false;
    try {
      const changed = this.db.prepare(`UPDATE session_intake_queue SET status = 'queued', updated_at = ?
        WHERE id = ? AND work_item_id = ? AND status = 'awaiting_human'`)
        .run(new Date(this.now()).toISOString(), item.id, workItemId).changes;
      transitionedFromWaiting = Number(changed) > 0;
      if (!transitionedFromWaiting) throw busy();
      this.dispatchAvailable();
      if (this.getItemByWorkItemId(workItemId)?.status !== 'running') throw busy();
      return await send();
    } catch (error) {
      if (transitionedFromWaiting) this.releaseResumeSlot(workItemId);
      throw error;
    } finally {
      this.sendingInput.delete(workItemId);
    }
  }

  /**
   * 按全局与单项目并发上限把排队任务派发为真实的本机驾驶舱会话。
   * - P0-01：内置同步非重入锁 + Store 事务内原子领取/建会话/绑定，杜绝 `store.onEvents` 同步重入重复建会话；
   * - P0-02：派发前重新评估调用主体与最新远端权限封顶，显式写入 `permissionMode`；
   * - `awaiting_human` 不占用活跃执行槽，避免高风险方案待批阻塞其他任务。
   */
  dispatchAvailable(): IntakeQueueItem[] {
    if (this.dispatching) {
      this.dispatchPending = true;
      return [];
    }
    this.dispatching = true;
    const allDispatched: IntakeQueueItem[] = [];
    try {
      do {
        this.dispatchPending = false;
        const batch = this.dispatchPass();
        allDispatched.push(...batch);
      } while (this.dispatchPending);
    } finally {
      this.dispatching = false;
      this.dispatchPending = false;
    }
    return allDispatched;
  }

  private dispatchPass(): IntakeQueueItem[] {
    const settings = this.getSettings();
    if (settings.paused) {
      this.reconcileKeepAwake();
      return [];
    }
    const projectsById = new Map(this.listProjects().map(p => [p.id, p]));
    const usage = this.activeSlotUsage();
    let globalRunning = usage.globalRunning;
    const perProjectRunning = usage.perProjectRunning;

    if (globalRunning >= settings.maxConcurrentSessions) {
      this.reconcileKeepAwake();
      return [];
    }

    const queuedRows = this.db
      .prepare(`SELECT * FROM session_intake_queue WHERE status = 'queued'
        ORDER BY dispatched_at IS NULL, priority_rank ASC, created_at ASC, rowid ASC`)
      .all() as unknown as QueueRow[];
    const dispatched: IntakeQueueItem[] = [];

    for (const row of queuedRows) {
      if (globalRunning >= settings.maxConcurrentSessions) break;
      const key = this.stewardKey(row.id,row.idempotency_key);
      const guard = key ? this.stewardDispatchGuard : undefined;
      if (key && !guard) continue; // startup: ordinary rows may proceed, steward rows must wait for reconciliation
      const projectId = row.project_id ?? '';
      if ((!projectId || !projectsById.has(projectId)) && !guard) continue;
      const projCount = perProjectRunning.get(projectId) ?? 0;
      if (projCount >= settings.maxConcurrentPerProject) continue;

      if (row.dispatched_at) {
        // 即使外键在删除时被置空，也绝不把续跑变成第二次建会话。
        if (!row.work_item_id || (guard && (row.idempotency_key !== key || !guard.canResume(this.toItem(row))))) {
          const at = new Date(this.now()).toISOString();
          this.db.prepare(`UPDATE session_intake_queue SET status = 'cancelled', finished_at = ?, updated_at = ?
            WHERE id = ? AND status = 'queued'`).run(at, at, row.id);
          continue;
        }
        const claimed = this.db.prepare(`UPDATE session_intake_queue SET status = 'running', updated_at = ?
          WHERE id = ? AND status = 'queued' AND work_item_id = ?`)
          .run(new Date(this.now()).toISOString(), row.id, row.work_item_id);
        if (!claimed.changes) continue;
        globalRunning++;
        perProjectRunning.set(projectId, projCount + 1);
        if (this.store.listPendingDelegationDeliveries(row.work_item_id).length) this.resumeParent?.(row.work_item_id);
        continue;
      }

      if (key) guard?.beforeDequeue(key);
      try {
        const claimed = this.store.runInTransaction(() => {
          const latest = this.db.prepare("SELECT * FROM session_intake_queue WHERE id=? AND status='queued' AND dispatched_at IS NULL")
            .get(row.id) as QueueRow | undefined;
          if (!latest) return;
          if (latest.project_id !== row.project_id || latest.idempotency_key !== row.idempotency_key
            || guard !== (key ? this.stewardDispatchGuard : undefined)) {
            this.dispatchPending = true;
            return;
          }
          const item = this.toItem(latest);
          const decision = guard?.guard(item,key);
          if (decision && !decision.allow) {
            this.rejectDispatch(row,key,decision);
            return;
          }
          const inheritedDefault = this.store.getCollaborationDefault(projectId);
          const baseDefault = inheritedDefault ? toCollaborationDefaultInput(inheritedDefault.policy) : undefined;
          // Ordinary rows keep the default route; a steward decision is exact, with no fallback.
          const mergedCollab: Partial<SessionCollaborationPolicy> = {
            ...baseDefault,
            ...(item.collaboration ?? {}),
            version: 3,
            enabled: true,
            processEnabled: true,
            strategy: item.collaboration?.strategy ?? baseDefault?.strategy ?? 'auto',
          };
          const { auth, requestedPermissionMode } = this.getAuthConstraint(item);
          const workspaceMode = item.workspaceMode ?? settings.defaultWorkspaceMode;
          let chosenAgent: string | undefined, resolvedPermissionMode: CockpitPermissionMode | undefined;
          if (decision) {
            chosenAgent = decision.agent.id;
            resolvedPermissionMode = decision.permissionMode;
            mergedCollab.allowedAgentIds = decision.allowedAgentIds.filter(id =>
              (!baseDefault?.allowedAgentIds || baseDefault.allowedAgentIds.includes(id)) && !baseDefault?.excludedAgentIds?.includes(id));
            mergedCollab.deliveryAction = 'ready_for_review';
            mergedCollab.planApprovalPolicy = [baseDefault?.planApprovalPolicy,settings.defaultPlanApprovalPolicy,
              item.collaboration?.planApprovalPolicy].includes('always_ask') ? 'always_ask' : 'auto_unless_high_risk';
            // In standard mode there is no plan gate, so an always_ask flag alone would be ineffective.
            if (mergedCollab.planApprovalPolicy === 'always_ask') {
              mergedCollab.lifecycleMode = 'full_cycle';
              mergedCollab.lifecycleScope = 'session';
              mergedCollab.planChallengeRequired = true;
            }
            const cap = this.capRemotePermission?.(decision.agent.engine, decision.permissionMode,decision.agent.permissionMode,auth);
            if (cap && !cap.ok) throw new Error(cap.error);
            if (cap?.permissionMode === 'default') resolvedPermissionMode = 'default';
          } else {
            const resolvedAgent = this.resolveAgent?.(projectId, item.agentId);
            const eligibleAgents = this.listAgentIds?.(projectId) ?? [];
            chosenAgent = resolvedAgent?.id ?? (item.agentId && (!eligibleAgents.length || eligibleAgents.includes(item.agentId))
              ? item.agentId : eligibleAgents[0]);
            if (isMobile(auth)) assertMobileIntakePolicy({ ...mergedCollab, workspaceMode }, policyDefaults(settings));
            if (auth.kind === 'device' && !this.capRemotePermission) throw new Error('无法确认远端权限上限');
            if (this.capRemotePermission) {
              const permCheck = this.capRemotePermission(
                resolvedAgent?.engine ?? 'claude-code', requestedPermissionMode, resolvedAgent?.permissionMode, auth,
              );
              if (!permCheck.ok) throw new Error(permCheck.error);
              resolvedPermissionMode = permCheck.permissionMode;
            }
          }
          const workItem = this.store.createWorkItem({
            projectId,
            template: 'session',
            title: item.title,
            goal: item.goal,
            workspaceMode,
            ...(item.workspaceBaseRef ? { workspaceBaseRef: item.workspaceBaseRef } : {}),
            ...(chosenAgent ? { requestedAgents: { develop: chosenAgent } } : {}),
            ...(resolvedPermissionMode ? { permissionMode: resolvedPermissionMode } : {}),
            ...(item.model ? { model: item.model } : {}),
            ...(item.effort ? { effort: item.effort } : {}),
            collaboration: mergedCollab,
          });
          const stageId = this.store.listStageTasks(workItem.id)[0]?.id;
          const at = new Date(this.now()).toISOString();
          const upd = this.db.prepare(
            `UPDATE session_intake_queue
             SET status = 'running', work_item_id = ?, stage_id = ?, dispatched_at = ?, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
          ).run(workItem.id, stageId ?? null, at, at, item.id);
          if (Number(upd.changes ?? 0) === 0) {
            throw new Error('队列项状态并发变更，取消重复派发');
          }
          if (guard) {
            if (!stageId) throw new Error('缺少派发会话的执行阶段');
            guard.bind(item,workItem,stageId);
          }
          return { workItem, stageId };
        });
        if (!claimed) continue;

        globalRunning += 1;
        perProjectRunning.set(projectId, projCount + 1);
        const updated = this.getItem(row.id)!;
        dispatched.push(updated);
        this.emitWebhook(updated,'queue.dispatched', `dispatched:${updated.id}:${claimed.workItem.id}`, {
          queueItemId: updated.id,
          projectId,
          title: updated.title,
          workItemId: claimed.workItem.id,
          stageId: claimed.stageId,
          deepLink: this.sessionDeepLink(claimed.workItem.id),
          ...(updated.source ? { source: updated.source } : {}),
        });
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        this.store.runInTransaction(() => this.rejectDispatch(row,key,{
          queueStatus:'failed', dispatchState:'failed', reason:('派发失败：'+errMsg).slice(0,500),
        }));
      }
    }

    if (dispatched.length > 0) {
      this.nudgeScheduler?.();
    }
    this.reconcileKeepAwake();
    return dispatched;
  }

  private rejectDispatch(row: QueueRow, key: string | undefined, result: {
    queueStatus: 'cancelled' | 'failed'; dispatchState: 'cancelled' | 'failed' | 'blocked'; reason: string;
  }) {
    const at = new Date(this.now()).toISOString();
    const updated = this.db.prepare(`UPDATE session_intake_queue SET status=?,last_error=?,finished_at=?,updated_at=?
      WHERE id=? AND status='queued' AND dispatched_at IS NULL`).run(result.queueStatus,result.reason,at,at,row.id);
    if (updated.changes && key) finishStewardDispatch(this.store,key,row.id,result.dispatchState,result.reason);
  }

  /** 将真实驾驶舱会话的最新状态同步回关联的队列项，并按需触发 Webhook 与下一条出队 */
  syncSessionState(snapshot: IntakeQueueSessionSnapshot): IntakeQueueItem | undefined {
    const item = this.getItemByWorkItemId(snapshot.workItem.id);
    if (!item) return undefined;
    if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') return item;

    const at = new Date(this.now()).toISOString();
    if (snapshot.workItem.archivedAt) {
      return this.handleWorkItemClosed(snapshot.workItem.id, 'archived');
    }

    const lifecycle = snapshot.lifecycle;
    const isL0Exempt = Boolean(snapshot.fastPathExempt && !lifecycle);
    const isFullCycle = !isL0Exempt && (snapshot.workItem.collaboration?.lifecycleMode === 'full_cycle' || Boolean(lifecycle));
    const planAwaiting = lifecycle?.phase === 'awaiting_plan_approval';
    const delivered = lifecycle?.phase === 'delivered';
    const isFailed = Boolean(snapshot.workItem.stoppedAt)
      || snapshot.stageStatus === 'failed'
      || (snapshot.sessionState === 'interrupted' && !snapshot.hibernated);
    // 审批事务已落盘、但引擎尚未消费回传时，快照仍是上一轮的 waiting/review。
    if (!isFailed && !delivered && snapshot.sessionState !== 'accepted'
      && (item.status === 'queued' || this.sendingInput.has(snapshot.workItem.id)
        || this.store.listPendingDelegationDeliveries(snapshot.workItem.id).length)) return item;
    const isCompleted = delivered
      || snapshot.sessionState === 'accepted'
      || (!isFullCycle && snapshot.sessionState === 'review' && !snapshot.waitingForDelegations && !snapshot.deliveryGap);
    // P1-04：full_cycle 停在 review 却未 deliver，或 standard 模式存在未闭合 deliveryGap，均转 awaiting_human 释放槽位并通知人
    const lifecycleIncomplete = isFullCycle
      && snapshot.sessionState === 'review'
      && !snapshot.waitingForDelegations
      && !delivered
      && !planAwaiting
      && !snapshot.hasPendingApproval;
    const standardDeliveryBlocked = !isFullCycle
      && snapshot.sessionState === 'review'
      && !snapshot.waitingForDelegations
      && Boolean(snapshot.deliveryGap)
      && !snapshot.hasPendingApproval;
    const idleWaiting = (snapshot.sessionState === 'waiting' || (snapshot.hibernated && snapshot.sessionState === 'interrupted'))
      && snapshot.stageStatus !== 'ready'
      && !snapshot.waitingForDelegations
      && !snapshot.activeGoal;
    const needsHuman = planAwaiting
      || Boolean(snapshot.hasPendingApproval)
      || snapshot.sessionState === 'question'
      || lifecycleIncomplete
      || standardDeliveryBlocked
      || idleWaiting;

    if (isFailed) {
      const errMsg = snapshot.stageError || snapshot.workItem.stopReason || '无人值守会话异常中断';
      this.db.prepare(
        `UPDATE session_intake_queue
         SET status = 'failed', last_error = ?, finished_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(errMsg.slice(0, 500), at, at, item.id);
      const updated = this.getItem(item.id)!;
      this.emitWebhook(updated,'session.failed', `failed:${updated.id}:${snapshot.workItem.id}`, {
        queueItemId: updated.id,
        projectId: updated.projectId,
        title: updated.title,
        workItemId: snapshot.workItem.id,
        stageId: snapshot.stageId,
        error: errMsg,
        deepLink: this.sessionDeepLink(snapshot.workItem.id),
        ...(updated.source ? { source: updated.source } : {}),
      });
      this.dispatchAvailable();
      return updated;
    }

    if (isCompleted) {
      const report = snapshot.lifecycle?.deliveryReport;
      const summary = report?.summary || snapshot.lastConclusion?.trim().slice(0, 1000) || '已完成并验证就绪';
      this.store.runInTransaction(() => {
        this.db.prepare(
          `UPDATE session_intake_queue
           SET status = 'completed', result_summary = ?, delivery_json = ?, finished_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(summary, report ? JSON.stringify(report) : null, at, at, item.id);
        if (this.stewardKey(item.id,item.idempotencyKey)) this.store.recordStewardChanged('dispatches');
      });
      const updated = this.getItem(item.id)!;
      this.emitWebhook(updated,'session.delivered', `delivered:${updated.id}:${snapshot.workItem.id}`, {
        queueItemId: updated.id,
        projectId: updated.projectId,
        title: updated.title,
        workItemId: snapshot.workItem.id,
        stageId: snapshot.stageId,
        summary,
        ...(report ? { deliveryReport: report } : {}),
        deepLink: this.sessionDeepLink(snapshot.workItem.id),
        ...(updated.source ? { source: updated.source } : {}),
      });
      this.dispatchAvailable();
      return updated;
    }

    if (needsHuman) {
      const transitionedToAwaiting = item.status !== 'awaiting_human';
      if (transitionedToAwaiting) {
        this.db.prepare(
          `UPDATE session_intake_queue SET status = 'awaiting_human', updated_at = ? WHERE id = ?`,
        ).run(at, item.id);
      }
      const plan = lifecycle?.plan;
      // P1-07：非方案类人工介入带上审批/提问 ID 与轮次，避免第二次审批或提问被去重静默吞掉
      const reason = planAwaiting
        ? 'plan_approval'
        : snapshot.hasPendingApproval
          ? 'tool_approval'
          : snapshot.sessionState === 'question'
            ? 'question'
            : lifecycleIncomplete
              ? 'lifecycle_incomplete'
              : idleWaiting ? 'waiting' : 'delivery_gap';
      const roundTag = `r${snapshot.roundNumber ?? 0}`;
      const eventBase = `needs_human:${item.id}:${snapshot.workItem.id}`;
      const eventKey = planAwaiting && plan
        ? `${eventBase}:plan:${lifecycle.chainId}:v${plan.version}`
        : snapshot.hasPendingApproval
          ? `${eventBase}:approval:${snapshot.pendingApprovalId ?? `${snapshot.stageId}:${roundTag}`}`
          : snapshot.sessionState === 'question'
            ? `${eventBase}:question:${snapshot.pendingQuestionId ?? `${snapshot.stageId}:${roundTag}`}`
            : `${eventBase}:${reason}:${snapshot.lifecycle?.phase ?? snapshot.sessionState}:${roundTag}`;
      this.emitWebhook(item,'session.needs_human', eventKey, {
        queueItemId: item.id,
        projectId: item.projectId,
        title: item.title,
        workItemId: snapshot.workItem.id,
        stageId: snapshot.stageId,
        reason,
        ...(snapshot.deliveryGap ? { deliveryGap: snapshot.deliveryGap } : {}),
        ...(planAwaiting && plan ? {
          chainId: lifecycle.chainId,
          planVersion: plan.version,
          riskLevel: plan.riskLevel,
          goalSummary: plan.goalSummary,
          escalationReasons: plan.escalationReasons,
          openQuestions: plan.openQuestions,
        } : {}),
        deepLink: this.sessionDeepLink(snapshot.workItem.id),
        ...(item.source ? { source: item.source } : {}),
      });
      // P0-01：仅在刚切入 awaiting_human 时释放槽位触发下一次出队，防止重复快照重入风暴
      if (transitionedToAwaiting) {
        this.dispatchAvailable();
      }
      return this.getItem(item.id)!;
    }

    if (item.status === 'awaiting_human' && snapshot.sessionState === 'running') {
      this.requestResume(snapshot.workItem.id);
      return this.getItem(item.id)!;
    }

    return item;
  }

  private sessionDeepLink(workItemId: string): string {
    const hostId = this.hostIdentity?.getHostId();
    const base = `armil://session/${encodeURIComponent(workItemId)}`;
    return hostId ? `${base}?host=${encodeURIComponent(hostId)}` : base;
  }

  private emitWebhook(
    item: IntakeQueueItem,
    eventType: 'queue.dispatched' | 'session.needs_human' | 'session.delivered' | 'session.failed',
    eventKey: string,
    data: Record<string, unknown>,
  ): void {
    if (!this.webhooks) return;
    const key = this.stewardKey(item.id,item.idempotencyKey);
    const allowed = key
      ? (hook: { id: string; url: string }) => key === item.idempotencyKey && stewardWebhookAllowed(this.db,key,hook) : undefined;
    void this.webhooks.dispatch({
      eventType,
      eventKey,
      hostId: this.hostIdentity?.getHostId(),
      hostName: this.hostIdentity?.getDisplayName(),
      data,
    }, allowed).catch(() => {});
  }

  reconcileKeepAwake(): void {
    if (!this.keepAwake) return;
    const settings = this.getSettings();
    // An uninstalled guard cannot run a new steward task. Keep public counts intact and exclude only
    // these dormant rows from the sleep decision, never existing sessions or ordinary intake.
    const hasActiveWork = !settings.paused && (Boolean(this.db.prepare(`SELECT 1 FROM session_intake_queue q
      WHERE status='running' OR (status='queued' AND (? OR dispatched_at IS NOT NULL OR
        (coalesce(idempotency_key,'') NOT GLOB ? AND NOT EXISTS (
          SELECT 1 FROM steward_dispatches d WHERE d.queue_item_id=q.id
        )))) LIMIT 1`).get(Number(!!this.stewardDispatchGuard),STEWARD_DISPATCH_KEY_PREFIX+'*'))
      || Boolean(this.db.prepare('SELECT 1 FROM steward_continuation_slots LIMIT 1').get()));
    if (settings.autoKeepAwake && hasActiveWork) {
      if (!this.keepAwake.status().enabled) {
        try {
          this.keepAwake.setEnabled(true);
          this.managedKeepAwake = true;
        } catch { /* best-effort */ }
      }
    } else if (this.managedKeepAwake) {
      this.managedKeepAwake = false;
      try {
        this.keepAwake.setEnabled(false);
      } catch { /* best-effort */ }
    }
  }
}
