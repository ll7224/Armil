/**
 * 任务中心存储 (Task Store)
 *
 * 职责：
 * 1. 持久化工作项（work_items）与其阶段任务（stage_tasks），所有状态转移都在 SQLite 事务内完成；
 * 2. 认领 / 续租 / 完成都带「持有者」条件，失去认领的一方无法再写入结果；
 * 3. 每次状态变更在同一事务内追加一条事件（events），提交后通知订阅者，供 SSE 推送与断线补发。
 */
import { stopTracking } from './steward/control-fence.js';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isBlockedStage, isBlockedStatus, WorkItemControlError, type WorkItemControlAction, type WorkItemControlInput } from './stage-control.js';
import type { SessionSwitch } from './executor.js';
import { confirmRoute, type CollaborationTask, type CollaborationSettings, type TaskCommand, type AttemptRecord } from './collaboration-v3.js';
import type { CollaborationDeliveryReport, CollaborationLifecyclePhase, CollaborationLifecycleState, CollaborationPlan } from './collaboration-v4.js';
import {
  listProjectCollaborationDefaultsFromDb,
  readCollaborationDefaultFromDb,
  sanitizeCollaborationDefaultPolicy,
  toCollaborationDefaultInput,
  writeCollaborationDefaultToDb,
  type CollaborationDefaultScope,
  type StoredCollaborationDefault,
} from './collaboration-defaults.js';
import type { AgentEngine, ModelRoute } from './config.js';
import type { CockpitPermissionMode, UnifiedCockpitPermissionMode } from './permission.js';
import { canInheritPendingStart, decideDelegationStart, validWritePlan, writePlanOf, type DelegationStart } from './delegation-permissions.js';
import {
  normalizeCollaborationPolicy,
  type CollaborationAgentChoice,
  type CollaborationComplexity,
  type CollaborationDecisionNode,
  type CollaborationDecisionStage,
  type CollaborationReturnTarget,
  type CollaborationReviewerSpec,
  type CollaborationStrategy,
  type CollaborationStrategyScope,
  type DelegationChainState,
  type DelegationMode,
  type DelegationRecord,
  type DelegationStatus,
  type SessionCollaborationPolicy,
} from './delegation.js';
import { publicAttachment, type AttachmentMeta } from './attachments.js';
import {
  CLASSIFY_STAGE,
  templateStages,
  TRIAGE_TEMPLATE,
  type StageDefinition,
  type StageTemplateId,
  type WorkItemTemplate,
} from './templates.js';

/**
 * 工作项状态：
 * - pending：已发布，尚无阶段被认领
 * - running：至少一个阶段开始执行
 * - needs_attention：某阶段待人处理（重启无法确认结果、上游 429 等），不会自动推进
 * - completed：完成；failed：失败（未被管理员停止且未进入清理时可手动重试）
 */
export type WorkItemStatus = 'pending' | 'running' | 'needs_attention' | 'completed' | 'failed';

/**
 * 阶段任务状态：
 * - blocked：前一阶段未完成
 * - ready：可被认领
 * - claimed：已被某核心认领、执行中（受租约保护）
 * - needs_attention：待人处理，原因见 attentionReason
 * - completed：完成；failed：失败（未被管理员停止且未进入清理时可手动重试）
 */
export type StageTaskStatus = 'blocked' | 'ready' | 'claimed' | 'needs_attention' | 'completed' | 'failed';

/** 一件要完成的事，由手动发布或 Issue 准入产生 */
export interface WorkItem {
  id: string;
  projectId: string;
  inputRevision: number;
  controlVersion: number;
  /** 套用的内置阶段模板；尚未分类时为 triage */
  template: WorkItemTemplate;
  title: string;
  goal: string;
  background?: string;
  status: WorkItemStatus;
  /** 交付阶段创建或更新的草稿 PR（兼容历史字段） */
  pullRequest?: PullRequestRef;
  /** 已自动退回研发的次数（测试 / CI 失败），人工批准继续后清零 */
  repairRounds: number;
  /** 最近一次退回研发的原因，下一轮研发的提示词会带上它 */
  reworkFeedback?: string;
  /** 管理员批准的方案（产品产物 id）；研发等后续阶段以这一版为输入 */
  approvedPlanId?: string;
  projectPlanId?: string;
  dependencies?: string[];
  /** 来源：由 Issue 准入时记录；手动发布的工作项没有 */
  source?: WorkItemSource;
  /** 发布时按阶段能力指定的执行 Agent（能力 → Agent id）；只用于该能力阶段的第一次认领 */
  requestedAgents?: Record<string, string>;
  /** 驾驶舱会话使用的 Claude 权限模式；旧工作项与非会话工作项缺省 */
  permissionMode?: CockpitPermissionMode;
  /** 驾驶舱会话初始请求的模型（'default' 或具体模型 ID）；旧工作项与非会话工作项缺省 */
  model?: string;
  /** 驾驶舱会话初始请求的思考强度（'default' 或 low/medium/high/xhigh/max/ultra）；旧工作项与非会话工作项缺省 */
  effort?: string;
  /** 驾驶舱会话初始请求的速度档位（'default' 或 priority/fast/ultrafast 等）；旧工作项与非会话工作项缺省 */
  serviceTier?: string;
  /** 驾驶舱手动转交的固定来源；首次执行从该提交创建新 worktree。 */
  sessionSource?: SessionHandoffSource;
  /** 驾驶舱会话开始时带的附件（只有公开信息）；认领时复制进工作项的附件目录交给 Agent */
  attachments?: AttachmentMeta[];
  /** 驾驶舱会话开始时显式调用的 Skill（经核心校验后的合法 Skill 引用） */
  skills?: Array<{ name: string; path: string; displayName?: string; scope?: string }>;
  /** 本机驾驶舱会话工作区模式（WT-01）：local 直接在项目目录运行，worktree 在隔离托管目录运行；历史 NULL 按 worktree 处理 */
  workspaceMode?: 'local' | 'worktree';
  /** 新建 Worktree 会话时可选指定的起始基准分支/提交；空表示主仓库当前 HEAD */
  workspaceBaseRef?: string;
  /** 是否锁定该会话的托管 Worktree，豁免后台 LRU 自动卸载 */
  worktreePinned?: boolean;
  /** 驾驶舱会话绑定的账号 ID（AP-01）；空表示跟随引擎账号池调度 */
  accountId?: string;
  /** 是否锁定本会话使用 accountId（不随全局切号或自动轮换切换） */
  accountPinned?: boolean;
  /** 新建驾驶舱会话时的初始目标模式配置（GM-02） */
  goalMode?: WorkItemGoalMode;
  /** 驾驶舱会话自主协作策略配置（CD-01） */
  collaboration?: SessionCollaborationPolicy;
  /** 若为协作子会话，指向父会话工作项 ID（CD-01） */
  parentWorkItemId?: string;
  /** 「来源已更新」：开工后来源 Issue 有变化的时间；只是标记，不改变工作项的输入 */
  sourceUpdatedAt?: string;
  /** 发布人：在飞书发布的为 feishu:<显示名>（#105）；桌面端发布与旧记录没有 */
  publishedBy?: string;
  /** 会话发起来源（ST-10）：仅 local_admin 发起的普通会话允许接收共享背景记忆 */
  sessionOrigin?: 'local_admin' | 'device' | 'remote_admin' | 'steward_dispatch';
  /** 进入终态（completed / failed）的时间；清理按它计时 */
  endedAt?: string;
  /** 被管理员停止或拒绝的时间与原因；据此关闭草稿 PR、按期删除远端分支 */
  stoppedAt?: string;
  stopReason?: string;
  /** 归档时间：已结束的任务从看板收起；不改变状态与清理计时，重新进入执行时自动取消 */
  archivedAt?: string;
  /** 正在应用的运行中纠正（指令 id）：有值时任务不能被认领，旧尝试的结果也不能推进（PC-02） */
  pausedByInstruction?: string;
  /** 已应用的纠正次数；与故障重试分开统计 */
  correctionCount: number;
  /** 修正任务的来源：已合并 / 已完成后才收到纠正的原任务 */
  correctsWorkItemId?: string;
  /** 绑定的远端机器（PC-04）：CLI 阶段只派给它，离线时等待；没有表示按现有策略放置 */
  machineId?: string;
  /** ISO 8601 时间 */
  createdAt: string;
  updatedAt: string;
}

export interface WorkItemGoalMode {
  enabled: boolean;
  objective?: string;
  tokenBudget?: number | null;
}

export interface SessionHandoffSource {
  requestId: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  round: number;
  controlVersion: number;
  agentId?: string;
  tree: string;
  commit: string;
  instruction: string;
  workspaceMode?: 'worktree';
  includeLocalDirty?: boolean;
}

/** 工作项中的一个阶段；同一时刻最多一个持有者 */
export interface StageTask {
  id: string;
  workItemId: string;
  /** 在模板中的顺序，从 0 开始；前一阶段完成后才解锁下一阶段 */
  seq: number;
  /** 阶段标识，例如 classify / test / report */
  stageKey: string;
  /** 执行该阶段所需的能力，用于匹配 Agent */
  capability: string;
  status: StageTaskStatus;
  /** 当前或最后一个持有者（核心实例 id） */
  owner?: string;
  /** 租约到期时间（毫秒时间戳）；过期后由调度器核对并接管 */
  leaseExpiresAt?: number;
  /** 已认领次数，每次认领 +1 */
  attempts: number;
  /** 最近一次认领时依据的输入版本与控制版本（PC-02）；迁移前的认领没有，按 1 处理 */
  inputRevision?: number;
  controlVersion?: number;
  /** 最近一次手动重试时的认领次数；自动重试上限只统计这之后的尝试。没有手动重试过时缺省 */
  retryBase?: number;
  /** 最近一次认领该阶段的 Agent */
  agentId?: string;
  retryAgentId?: string;
  /** 就绪却无法开始的原因（例如没有合适 Agent）；开始执行后清空 */
  waitingReason?: string;
  /** 完成时的输出 */
  result?: string;
  /** 失败时的错误信息 */
  error?: string;
  /** 转为待人处理的原因 */
  attentionReason?: string;
  /** 人正在直接接管这次执行（PC-07）：只在接管的那次尝试仍在执行时出现；期间总管只旁观 */
  takeover?: StageTakeover;
  /** 这次尝试接着第几次尝试的会话（PC-07 第五片） */
  resumedFrom?: number;
  /** 等待认领的续接请求：接着第 attempt 次的会话，认领时由 by 直接接管 */
  resumeRequest?: { attempt: number; by: string };
  createdAt: string;
  updatedAt: string;
}

/** 人直接接管一次执行（PC-07）：谁、何时 */
export interface StageTakeover {
  by: string;
  at: string;
}

/** 人直接接管一次执行的每一步（PC-07）：接管、打断这一步、交还、接管没有生效（执行刚好结束输入） */
export type TakeoverAction = 'taken' | 'interrupted' | 'handed_back' | 'cancelled';

/** 交还时核对的现场（PC-07）：头提交、这次尝试新增的提交与未提交的已跟踪文件 */
export interface TakeoverSnapshot {
  head: string;
  commits: Array<{ sha: string; subject: string }>;
  modified: string[];
}

/** 工作项的来源：准入时的 Issue 快照 */
export interface WorkItemSource {
  kind: 'issue';
  candidateId: string;
  platform: string;
  /** owner/repo */
  repo: string;
  number: number;
  url: string;
  /** 生成工作项时的源版本；之后来源变化只打「来源已更新」标记 */
  sourceVersion: string;
}

/** 发布工作项的入参 */
export interface NewWorkItem {
  projectId: string;
  /** 指定模板则跳过分类；缺省时先由分类 Agent 判断 */
  template?: StageTemplateId;
  title: string;
  goal: string;
  background?: string;
  /** 仅对「开发」模板有效：在研发前插入产品阶段（含糊的需求） */
  needsProduct?: boolean;
  source?: WorkItemSource;
  /** 按阶段能力指定执行 Agent；只对各阶段的第一次认领有效，之后恢复自动选择 */
  requestedAgents?: Record<string, string>;
  /** 发布人：在飞书发布的为 feishu:<显示名>；桌面端发布不填 */
  publishedBy?: string;
  /** 会话发起来源（ST-10）：由 HTTP 层按认证身份与回环校验写入，不信任客户端传参 */
  sessionOrigin?: 'local_admin' | 'device' | 'remote_admin' | 'steward_dispatch';
  /** 绑定的远端机器（PC-04）；调用方先核对机器存在、未吊销且允许该项目 */
  machineId?: string;
  /** 新建本机会话时固定的 Claude 权限模式；不填则由 Agent 默认决定 */
  permissionMode?: CockpitPermissionMode;
  /** 新建本机会话时选择的初始模型；不填则沿用 Agent 默认 */
  model?: string;
  /** 新建本机会话时选择的初始思考强度；不填则沿用模型默认 */
  effort?: string;
  /** 新建本机会话时选择的初始速度档位；不填则沿用标准/默认 */
  serviceTier?: string;
  /** 驾驶舱会话开始时带的附件；调用方先经 AttachmentStore.resolve 核对存在 */
  attachments?: AttachmentMeta[];
  /** 驾驶舱会话开始时显式调用的 Skill；调用方先经 LocalSkillCatalog.resolveAllowedSkills 核对 */
  skills?: Array<{ name: string; path: string; displayName?: string; scope?: string }>;
  /** 新建本机会话的工作区模式（local / worktree） */
  workspaceMode?: 'local' | 'worktree';
  /** 新建 Worktree 会话的可选起始基准分支/提交 */
  workspaceBaseRef?: string;
  /** 是否初始锁定 Worktree 防自动淘汰 */
  worktreePinned?: boolean;
  /** 新建本机会话时可选指定的账号 ID */
  accountId?: string;
  /** 是否锁定该会话使用指定账号 */
  accountPinned?: boolean;
  /** 新建本机会话时是否直接以原生目标模式启动（GM-02） */
  goalMode?: WorkItemGoalMode;
  /** 新建本机会话时是否开启自主协作及策略配置（CD-01） */
  collaboration?: Partial<SessionCollaborationPolicy>;
  /** 内部使用：协作子会话所属的父会话工作项 ID（CD-01） */
  parentWorkItemId?: string;
}

/** 工作项在代码平台上的草稿 PR */
export interface PullRequestRef {
  number: number;
  url: string;
  /** PR 的源分支，即工作项分支 agent-os/<id> */
  branch: string;
  /** 最近一次推送的提交 */
  headSha: string;
  /** CI 核对阶段发现的预览环境地址 */
  previewUrl?: string;
  /** 合并门禁批准后，PR 合并产生的提交 */
  mergedSha?: string;
}

/** 清理操作的种类：关闭草稿 PR、删除远端分支、删除 worktree */
export type CleanupKind = 'close_pr' | 'delete_branch' | 'remove_worktrees';

/** 一条清理操作；业务键为「种类:工作项」，重复登记不会产生第二条 */
export interface CleanupTask {
  key: string;
  workItemId: string;
  kind: CleanupKind;
  /** 到期时间（ISO 8601），到期后才执行 */
  dueAt: string;
  status: 'pending' | 'done';
  attempts: number;
  lastError?: string;
  /** 执行进度与结果 */
  result?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** 工作项的提交与 diff 摘要，worktree 删除后仍可查看 */
export interface DiffSummary {
  workItemId: string;
  branch: string;
  base: string;
  head: string;
  commits: Array<{ sha: string; subject: string }>;
  files: Array<{ status: string; path: string }>;
  /** git diff --stat 的输出 */
  stat: string;
  recordedAt: string;
}

/** 看板事件：每条带单调递增的 seq，payload 为变更后的完整实体，客户端直接覆盖即可 */
export type TaskEvent =
  | { seq: number; type: 'work_item.created'; createdAt: string; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; type: 'work_item.updated'; createdAt: string; payload: { workItem: WorkItem; collaborationOnly?: boolean; actor?: string } }
  | { seq: number; type: 'stage_task.updated'; createdAt: string; payload: { stageTask: StageTask; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; type: 'work_item.controlled'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; action: WorkItemControlAction | 'switch'; actor: string; note?: string; oldAgentId?: string; newAgentId?: string; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; type: 'work_item.archived'; createdAt: string; payload: { workItemId: string; archived: boolean; actor: string } }
  | { seq: number; type: 'work_item.deleted'; createdAt: string; payload: { workItemId: string; actor: string } }
  /** 人在执行中补充的消息（PC-07 第一片）：写进了这次尝试的控制目录 */
  | { seq: number; type: 'stage_task.input'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; inputSeq: number; body: string; actor: string } }
  /** 人直接接管一次执行的每一步（PC-07）：接管、打断这一步、交还（带核对的现场）、接管没有生效 */
  | { seq: number; type: 'stage_task.takeover'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; action: TakeoverAction; actor: string; inputSeq?: number; snapshot?: TakeoverSnapshot; reason?: string; resumedFrom?: number } }
  /** 接管的人对一次工具调用的审批（PC-07 第三片）：允许这一次或拒绝；无人接管时核心按白名单拒绝的不记 */
  | { seq: number; type: 'stage_task.approval'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; requestId: string; tool: string; detail: string; scope?: 'turn'; allowed: boolean; actor: string; inputSeq: number } }
  /** 驾驶舱中会话权限模式的变更；不计入人工介入 */
  | { seq: number; type: 'stage_task.permission_mode'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; from: CockpitPermissionMode; to: CockpitPermissionMode; inputSeq?: number; actor: string } }
  /** 驾驶舱中会话模型的变更；不计入人工介入 */
  | { seq: number; type: 'stage_task.model'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; from?: string; to: string; inputSeq?: number; actor: string } }
  /** 驾驶舱中会话思考强度的变更；不计入人工介入 */
  | { seq: number; type: 'stage_task.effort'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; from?: string; to: string; inputSeq?: number; actor: string } }
  /** 驾驶舱中会话速度档位的变更；不计入人工介入 */
  | { seq: number; type: 'stage_task.service_tier'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; from?: string; to: string; inputSeq?: number; actor: string } }
  /** 驾驶舱人工介入记录；权限模式切换与查看不产生此事件 */
  | { seq: number; type: 'intervention.recorded'; createdAt: string; payload: { intervention: Intervention } }
  /** 旧尝试迟到的结果：只留作历史证据，不推进工作项 */
  | { seq: number; type: 'stage_task.stale_result'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; outcome: 'completed' | 'failed' | 'needs_attention' | 'rework' | 'released'; detail?: string } }
  /** 驾驶舱本地项目列表变更（LP-01）：添加、恢复、更新、重排或软移除，经 SSE 同步各桌面窗口 */
  | { seq: number; type: 'cockpit.projects.updated'; createdAt: string; payload: { action: CockpitProjectsEventAction; projectIds: string[] } }
  | { seq: number; type: 'steward.settings.updated'; createdAt: string; payload: { version: number } }
  | { seq: number; type: 'steward.changed'; createdAt: string; payload: { area: 'messages' | 'mandates' | 'evidence' | 'dispatches' | 'decisions' | 'rework' | 'acceptance' | 'memory' | 'results' | 'attention' | 'learning' | 'directives' | 'capacity' | 'charters' | 'companion' } }
  | { seq: number; type: 'companion.result.updated'; createdAt: string; payload: { hostId: string; resultId: string; projectId: string; workItemId: string; artifactVersion: string; resultSeq: number; action: 'published' | 'decided' | 'revoked'; resolvedByScope?: 'local_admin' | 'remote_desktop' | 'mobile_cockpit' } }
  /** 驾驶舱本机引擎配置或扫描状态变更（AP-01） */
  | { seq: number; type: 'cockpit.engines.updated'; createdAt: string; payload: { action: CockpitEnginesEventAction; engines: string[] } }
  /** 驾驶舱多账号池状态变更（AP-01） */
  | { seq: number; type: 'cockpit.accounts.updated'; createdAt: string; payload: { action: CockpitAccountsEventAction; engines: string[]; accountIds: string[] } }
  /** 自主协作全局或项目默认策略变更通知（仅记作用域与操作人，不经 SSE 历史回放外泄已移除项目的策略明细） */
  | { seq: number; type: 'collaboration_defaults.updated'; createdAt: string; payload: { scope: CollaborationDefaultScope; projectId?: string; actor?: string } };

/** 驾驶舱本地项目变更事件类型 */
export type CockpitProjectsEventAction = 'added' | 'restored' | 'updated' | 'reordered' | 'removed';
/** 驾驶舱引擎变更事件类型 */
export type CockpitEnginesEventAction = 'scanned' | 'updated' | 'updates_checked';
/** 驾驶舱账号池变更事件类型 */
export type CockpitAccountsEventAction = 'added' | 'updated' | 'removed' | 'reordered' | 'activated' | 'cooling' | 'auth_expired' | 'policy_updated';

export type TaskEventType = TaskEvent['type'];

export const INTERVENTION_CATEGORIES = ['called', 'proactive', 'acceptance', 'handoff', 'escape', 'auto_delegation'] as const;
export type InterventionCategory = (typeof INTERVENTION_CATEGORIES)[number];
export interface Intervention {
  id: number;
  sourceKey: string;
  projectId: string;
  workItemId: string;
  stageId?: string;
  attempt?: number;
  agentId?: string;
  category: InterventionCategory;
  subtype: string;
  permissionMode?: CockpitPermissionMode;
  actor: string;
  reason?: string;
  supersedesId?: number;
  createdAt: string;
}
export interface NewIntervention {
  sourceKey: string;
  projectId: string;
  workItemId: string;
  stageId?: string;
  attempt?: number;
  agentId?: string;
  category: InterventionCategory;
  subtype: string;
  permissionMode?: CockpitPermissionMode;
  actor: string;
  reason?: string;
  supersedesId?: number;
  createdAt?: string;
}
export interface InterventionFilters {
  projectId?: string;
  workItemId?: string;
  from?: string;
  to?: string;
}
export interface InterventionCounts {
  called: number;
  proactive: number;
  acceptance: number;
  handoff: number;
  escape: number;
  /** 自动协作委派单列计数（不计入北极星 called + proactive；为 0 时省略以保持旧契约兼容） */
  auto_delegation?: number;
}
/** 驾驶舱介入统计的项目范围：单个项目，或一组本机项目（多项目驾驶舱；空数组即没有项目） */
export type InterventionProjectScope = string | readonly string[];
export interface InterventionSummary {
  /** 按单个项目统计时的项目 id；按一组项目统计时不给 */
  projectId?: string;
  from?: string;
  to?: string;
  totals: InterventionCounts;
  averagePerTask: { called: number; proactive: number; northStarTotal: number; taskCount: number };
  byCategory: Array<{ category: InterventionCategory; count: number }>;
  bySubtype: Array<{ category: InterventionCategory; subtype: string; count: number }>;
  byPermissionMode: Array<{ mode: CockpitPermissionMode | 'unknown'; called: number; proactive: number; count: number }>;
  byAgent: Array<{ agentId: string | 'unknown'; called: number; proactive: number; count: number }>;
  perWorkItem: Array<{ workItemId: string; projectId?: string; title: string; agentId?: string; counts: InterventionCounts; northStarTotal: number }>;
}
function emptyInterventionCounts(): InterventionCounts {
  return { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 };
}
function addInterventionCount(counts: InterventionCounts, category: InterventionCategory, delta = 1): void {
  if (category === 'auto_delegation') {
    const next = (counts.auto_delegation ?? 0) + delta;
    if (next > 0) counts.auto_delegation = next;
  } else {
    counts[category] += delta;
  }
}
/** 项目范围 → `project_id IN (?, …)` 及其参数；空范围返回 undefined，由调用方直接给出空结果（不拼 `IN ()`） */
function projectScopeClause(scope: InterventionProjectScope): { sql: string; values: string[] } | undefined {
  const ids = typeof scope === 'string' ? [scope] : [...new Set(scope)];
  if (ids.length === 0) return undefined;
  return { sql: `project_id IN (${ids.map(() => '?').join(', ')})`, values: ids };
}

/** 看板快照：workItems 反映的正是 seq 之前（含）全部事件后的状态 */
export interface Snapshot {
  /** 快照对应的最新事件序号；订阅 SSE 时以此为 Last-Event-ID */
  seq: number;
  workItems: Array<WorkItem & { stages: StageTask[] }>;
}

/** SQLite 返回的原始行 */
type Row = Record<string, unknown>;

/** 数据库行 → WorkItem；NULL 列转为缺省字段（单对象直接赋值避免 27 次中间 spread 分配） */
function toWorkItem(row: Row): WorkItem {
  const item: WorkItem = {
    id: row.id as string,
    projectId: row.project_id as string,
    template: row.template as WorkItemTemplate,
    inputRevision: (row.input_revision as number) ?? 1,
    controlVersion: (row.control_version as number) ?? 1,
    title: row.title as string,
    goal: row.goal as string,
    status: row.status as WorkItemStatus,
    repairRounds: (row.repair_rounds as number | undefined) ?? 0,
    correctionCount: (row.correction_count as number | undefined) ?? 0,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
  if (row.background != null) item.background = row.background as string;
  if (row.pull_request != null) item.pullRequest = JSON.parse(row.pull_request as string) as PullRequestRef;
  if (row.rework_feedback != null) item.reworkFeedback = row.rework_feedback as string;
  if (row.approved_plan_id != null) item.approvedPlanId = row.approved_plan_id as string;
  if (row.project_plan_id != null) item.projectPlanId = row.project_plan_id as string;
  if (row.dependencies != null) item.dependencies = JSON.parse(row.dependencies as string) as string[];
  if (row.source != null) item.source = JSON.parse(row.source as string) as WorkItemSource;
  if (row.requested_agents != null) item.requestedAgents = JSON.parse(row.requested_agents as string) as Record<string, string>;
  if (row.permission_mode != null) item.permissionMode = row.permission_mode as CockpitPermissionMode;
  if (row.model != null) item.model = row.model as string;
  if (row.effort != null) item.effort = row.effort as string;
  if (row.service_tier != null) item.serviceTier = row.service_tier as string;
  if (row.session_source != null) item.sessionSource = JSON.parse(row.session_source as string) as SessionHandoffSource;
  if (row.attachments != null) item.attachments = JSON.parse(row.attachments as string) as AttachmentMeta[];
  if (row.skills != null) item.skills = JSON.parse(row.skills as string) as Array<{ name: string; path: string; displayName?: string; scope?: string }>;
  if (row.workspace_mode != null) item.workspaceMode = row.workspace_mode as 'local' | 'worktree';
  if (row.workspace_base_ref != null) item.workspaceBaseRef = row.workspace_base_ref as string;
  if (row.worktree_pinned) item.worktreePinned = true;
  if (row.account_id != null) item.accountId = row.account_id as string;
  if (row.account_pinned) item.accountPinned = true;
  if (row.goal_mode_json != null) item.goalMode = JSON.parse(row.goal_mode_json as string) as WorkItemGoalMode;
  if (row.collaboration_json != null) item.collaboration = normalizeCollaborationPolicy(JSON.parse(row.collaboration_json as string) as Partial<SessionCollaborationPolicy>);
  if (row.parent_work_item_id != null) item.parentWorkItemId = row.parent_work_item_id as string;
  if (row.published_by != null) item.publishedBy = row.published_by as string;
  if (row.session_origin != null) item.sessionOrigin = row.session_origin as WorkItem['sessionOrigin'];
  if (row.source_updated_at != null) item.sourceUpdatedAt = row.source_updated_at as string;
  if (row.ended_at != null) item.endedAt = row.ended_at as string;
  if (row.stopped_at != null) item.stoppedAt = row.stopped_at as string;
  if (row.stop_reason != null) item.stopReason = row.stop_reason as string;
  if (row.archived_at != null) item.archivedAt = row.archived_at as string;
  if (row.paused_by_instruction != null) item.pausedByInstruction = row.paused_by_instruction as string;
  if (row.corrects_work_item_id != null) item.correctsWorkItemId = row.corrects_work_item_id as string;
  if (row.machine_id != null) item.machineId = row.machine_id as string;
  return item;
}

function toIntervention(row: Row): Intervention {
  return {
    id: row.id as number,
    sourceKey: row.source_key as string,
    projectId: row.project_id as string,
    workItemId: row.work_item_id as string,
    ...(row.stage_id != null ? { stageId: row.stage_id as string } : {}),
    ...(row.attempt != null ? { attempt: row.attempt as number } : {}),
    ...(row.agent_id != null ? { agentId: row.agent_id as string } : {}),
    category: row.category as InterventionCategory,
    subtype: row.subtype as string,
    ...(row.permission_mode != null ? { permissionMode: row.permission_mode as CockpitPermissionMode } : {}),
    ...(row.model != null ? { model: row.model as string } : {}),
    actor: row.actor as string,
    ...(row.reason != null ? { reason: row.reason as string } : {}),
    ...(row.supersedes_id != null ? { supersedesId: row.supersedes_id as number } : {}),
    createdAt: row.created_at as string,
  };
}

/** 数据库行 → CleanupTask */
/** 尚未到期的 worktree 删除登记：清理扫描只执行到期的条目，磁盘超限时也会先把到期时间提前到当前，因此它一定还没开始执行 */
function isRevocableCleanup(cleanup: CleanupTask, now: string): boolean {
  return cleanup.kind === 'remove_worktrees' && cleanup.status === 'pending' && cleanup.dueAt > now;
}

function toCleanup(row: Row): CleanupTask {
  return {
    key: row.key as string,
    workItemId: row.work_item_id as string,
    kind: row.kind as CleanupKind,
    dueAt: row.due_at as string,
    status: row.status as CleanupTask['status'],
    attempts: row.attempts as number,
    ...(row.last_error != null ? { lastError: row.last_error as string } : {}),
    ...(row.result != null ? { result: JSON.parse(row.result as string) as Record<string, unknown> } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

/** 数据库行 → StageTask；NULL 列转为缺省字段（单对象直接赋值避免高频 spread 分配） */
function toStageTask(row: Row): StageTask {
  const stage: StageTask = {
    id: row.id as string,
    workItemId: row.work_item_id as string,
    seq: row.seq as number,
    stageKey: row.stage_key as string,
    capability: row.capability as string,
    status: row.status as StageTaskStatus,
    attempts: row.attempts as number,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
  if (row.owner != null) stage.owner = row.owner as string;
  if (row.lease_expires_at != null) stage.leaseExpiresAt = row.lease_expires_at as number;
  if (row.input_revision != null) stage.inputRevision = row.input_revision as number;
  if (row.control_version != null) stage.controlVersion = row.control_version as number;
  if (row.retry_base) stage.retryBase = row.retry_base as number;
  if (row.agent_id != null) stage.agentId = row.agent_id as string;
  if (row.retry_agent_id != null) stage.retryAgentId = row.retry_agent_id as string;
  if (row.waiting_reason != null) stage.waitingReason = row.waiting_reason as string;
  if (row.result != null) stage.result = row.result as string;
  if (row.error != null) stage.error = row.error as string;
  if (row.attention_reason != null) stage.attentionReason = row.attention_reason as string;
  // 接管只对那次尝试有效：尝试结束（离开执行中）或开始了新尝试，接管自然失效
  if (row.takeover_by != null && row.status === 'claimed' && row.takeover_attempt === row.attempts) {
    stage.takeover = { by: row.takeover_by as string, at: row.takeover_at as string };
  }
  if (row.resumed_from != null) stage.resumedFrom = row.resumed_from as number;
  if (row.resume_request_attempt != null) {
    stage.resumeRequest = { attempt: row.resume_request_attempt as number, by: row.resume_request_by as string };
  }
  return stage;
}

/** 可被 claimStage 认领的条件：就绪，或已认领但租约过期（需配合 :now 参数） */
const CLAIMABLE = `(status = 'ready' OR (status = 'claimed' AND lease_expires_at < :now))`;

/**
 * 认领时依据的控制版本仍是工作项当前的控制版本（PC-02）：运行中纠正建立阻挡后，旧尝试的写回一律不生效。
 * 迁移前的认领没有记录，按初始版本 1 处理。只用于 UPDATE stage_tasks 语句。
 */
const CURRENT_CONTROL = `COALESCE(control_version, 1) = (SELECT w.control_version FROM work_items w WHERE w.id = stage_tasks.work_item_id)`;

export class TaskStore {
  /** 事件订阅者：在追加了事件的事务提交后调用 */
  private readonly listeners = new Set<() => void>();
  /** 当前事务是否追加过事件，决定提交后是否通知订阅者 */
  private appendedInTransaction = false;
  /** 事务重入深度（0 表示未在事务中） */
  private transactionDepth = 0;
  private savepointCounter = 0;
  /** 预处理语句缓存：避免高频查询每次重新解析 SQL 与生成 VDBE 字节码 */
  private readonly stmtCache = new Map<string, StatementSync>();

  /**
   * @param db 已完成迁移的数据库连接
   * @param now 时钟，测试中可注入以模拟租约过期
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  getDatabase(): DatabaseSync {
    return this.db;
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      if (this.stmtCache.size >= 512) {
        const oldest = this.stmtCache.keys().next().value;
        if (oldest !== undefined) this.stmtCache.delete(oldest);
      }
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  /**
   * 创建工作项：指定了模板则直接生成模板阶段，否则只生成一个分类阶段（模板记为 triage）。
   * 第一个阶段为 ready，其余 blocked。
   */
  createWorkItem(input: NewWorkItem): WorkItem {
    const at = new Date(this.now()).toISOString();
    let id!: string;
    this.transaction(() => {
      id = this.insertWorkItem(input, at);
    });
    return this.getWorkItem(id)!;
  }

  sessionHandoffByRequest(requestId: string): WorkItem | undefined {
    const row = this.stmt("SELECT * FROM work_items WHERE deleted_at IS NULL AND session_source IS NOT NULL AND json_extract(session_source, '$.requestId') = ?").get(requestId) as Row | undefined;
    return row ? toWorkItem(row) : undefined;
  }

  sessionHandoffRecordByRequest(requestId: string): { workItem: WorkItem; deleted: boolean } | undefined {
    const row = this.stmt("SELECT * FROM work_items WHERE session_source IS NOT NULL AND json_extract(session_source, '$.requestId') = ?").get(requestId) as Row | undefined;
    if (!row) return undefined;
    return { workItem: toWorkItem(row), deleted: Boolean(row.deleted_at) };
  }

  /** Target creation, lineage and the single handoff intervention commit together. */
  createSessionHandoff(
    input: NewWorkItem,
    source: SessionHandoffSource,
    permissionMode: CockpitPermissionMode,
    actor: string,
    options?: { allowSameAgent?: boolean; inheritCollaboration?: boolean },
  ): { workItem: WorkItem; created: boolean } {
    let result!: WorkItem; let created = false;
    this.transaction(() => {
      const existingRecord = this.sessionHandoffRecordByRequest(source.requestId);
      if (existingRecord) {
        if (existingRecord.deleted) {
          throw new WorkItemControlError(409, '该转交请求对应的会话已被删除，请发起新的转交');
        }
        const existing = existingRecord.workItem;
        const keys = new Set<keyof SessionHandoffSource>([
          ...(Object.keys(source) as Array<keyof SessionHandoffSource>),
          ...(Object.keys(existing.sessionSource ?? {}) as Array<keyof SessionHandoffSource>),
        ]);
        const mismatch = [...keys].some(key => existing.sessionSource?.[key] !== source[key]);
        if (
          mismatch
          || existing.requestedAgents?.develop !== input.requestedAgents?.develop
          || existing.model !== input.model
          || existing.effort !== input.effort
        )
          throw new WorkItemControlError(409, '转交请求标识已用于另一项操作，请刷新后重试');
        result = existing; return;
      }
      const item = this.getWorkItem(source.workItemId);
      const stage = this.getStageTask(source.stageId);
      if (!item || item.template !== 'session' || item.projectId !== input.projectId || input.template !== 'session'
        || !stage || stage.workItemId !== item.id || stage.attempts !== source.attempt || item.controlVersion !== source.controlVersion || item.pausedByInstruction)
        throw new WorkItemControlError(409, '来源会话或执行要求已变化，请刷新后重新转交');
      if (!input.requestedAgents?.develop || (!options?.allowSameAgent && input.requestedAgents.develop === source.agentId))
        throw new WorkItemControlError(409, '请选择另一个已接入的 Agent');
      const at = new Date(this.now()).toISOString();
      const inheritedCollaboration = input.collaboration === undefined && options?.inheritCollaboration
        ? (item.collaboration
          ? toCollaborationDefaultInput(sanitizeCollaborationDefaultPolicy(item.collaboration))
          : (() => {
              const def = readCollaborationDefaultFromDb(this.db, item.projectId);
              return def ? toCollaborationDefaultInput(def.policy) : undefined;
            })())
        : undefined;
      const effectiveInput: NewWorkItem = inheritedCollaboration
        ? { ...input, collaboration: inheritedCollaboration }
        : input;
      result = this.getWorkItem(this.insertWorkItem(effectiveInput, at, source))!;
      const intervention = this.insertIntervention({ sourceKey: `handoff:${source.requestId}`, projectId: item.projectId, workItemId: item.id,
        stageId: stage.id, attempt: stage.attempts, agentId: source.agentId, category: 'handoff', subtype: 'agent_handoff', permissionMode,
        actor, ...(source.instruction ? { reason: source.instruction } : {}), createdAt: at });
      if (!intervention) throw new WorkItemControlError(409, '转交记录已存在，请核对来源会话');
      created = true;
    });
    return { workItem: result, created };
  }

  /** 记下人在执行中补充的消息（PC-07）：只是记录，送达由转发进程的回执说明 */
  /** 检查指定阶段尝试是否已存在人工验收记录（用于 ST-08 区分人工结案与管家代验，绝不追写管家验证通过）。 */
  hasHumanAcceptanceIntervention(stageId: string, attempt: number): boolean {
    const row = this.stmt(`SELECT 1 FROM interventions
      WHERE stage_id = ? AND attempt = ? AND category = 'acceptance' AND actor <> 'steward' LIMIT 1`).get(stageId, attempt);
    return Boolean(row);
  }

  recordStageInput(stage: StageTask, inputSeq: number, body: string, actor: string, intervention?: Omit<NewIntervention, 'createdAt'>): void {
    this.transaction(() => {
      const at = new Date(this.now()).toISOString();
      this.appendEvent('stage_task.input', { workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts, inputSeq, body, actor }, at);
      if (intervention) this.insertIntervention({ ...intervention, createdAt: at });
    });
  }

  /** 记下驾驶舱会话的权限模式切换；模式变化不属于介入计数。 */
  recordPermissionModeChange(stage: StageTask, from: CockpitPermissionMode, to: CockpitPermissionMode, inputSeq: number | undefined, actor: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const current = this.getStageTask(stage.id);
      if (!current || !['claimed', 'needs_attention', 'failed'].includes(current.status) || current.attempts !== stage.attempts)
        throw new WorkItemControlError(409, '执行尝试已变化，权限模式没有应用');
      if (from !== to) this.appendEvent('stage_task.permission_mode', {
        workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts, from, to, inputSeq, actor,
      }, at);
    });
  }

  /** 记下驾驶舱会话的模型切换；模型变化不属于介入计数。 */
  recordModelChange(stage: StageTask, from: string | undefined, to: string, inputSeq: number | undefined, actor: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const current = this.getStageTask(stage.id);
      if (!current || !['claimed', 'needs_attention', 'failed'].includes(current.status) || current.attempts !== stage.attempts)
        throw new WorkItemControlError(409, '执行尝试已变化，模型设置没有应用');
      if (from !== to) this.appendEvent('stage_task.model', {
        workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts,
        ...(from !== undefined ? { from } : {}), to, ...(inputSeq !== undefined ? { inputSeq } : {}), actor,
      }, at);
    });
  }

  /** 记下驾驶舱会话的思考强度切换；思考强度变化不属于介入计数。 */
  recordEffortChange(stage: StageTask, from: string | undefined, to: string, inputSeq: number | undefined, actor: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const current = this.getStageTask(stage.id);
      if (!current || !['claimed', 'needs_attention', 'failed'].includes(current.status) || current.attempts !== stage.attempts)
        throw new WorkItemControlError(409, '执行尝试已变化，思考强度设置没有应用');
      if (from !== to) this.appendEvent('stage_task.effort', {
        workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts,
        ...(from !== undefined ? { from } : {}), to, ...(inputSeq !== undefined ? { inputSeq } : {}), actor,
      }, at);
    });
  }

  /** 记下驾驶舱会话的速度档位切换；速度档位变化不属于介入计数。 */
  recordServiceTierChange(stage: StageTask, from: string | undefined, to: string, inputSeq: number | undefined, actor: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const current = this.getStageTask(stage.id);
      if (!current || !['claimed', 'needs_attention', 'failed'].includes(current.status) || current.attempts !== stage.attempts)
        throw new WorkItemControlError(409, '执行尝试已变化，速度档位设置没有应用');
      if (from !== to) this.appendEvent('stage_task.service_tier', {
        workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts,
        ...(from !== undefined ? { from } : {}), to, ...(inputSeq !== undefined ? { inputSeq } : {}), actor,
      }, at);
    });
  }

  /**
   * 人直接接管一次执行（PC-07）：只对指定的、仍在执行的那次尝试有效。同一个人重复接管返回原来的接管、不重复记事件。
   * 接管期间总管与运行中纠正不再向这个任务发指令（见 receiveInstructionIn），交还前不会自动结束。
   * @throws WorkItemControlError 阶段不在执行、尝试已换、或已被别人接管
   */
  takeOver(stageId: string, attempt: number, actor: string): StageTask {
    let result!: StageTask;
    this.transaction(() => {
      const stage = this.getStageTask(stageId);
      if (!stage) throw new WorkItemControlError(404, `阶段不存在: ${stageId}`);
      if (stage.status !== 'claimed' || stage.attempts !== attempt) throw new WorkItemControlError(409, '这次执行已经结束或换了一次尝试，请看最新状态');
      if (stage.takeover) {
        if (stage.takeover.by !== actor) throw new WorkItemControlError(409, `这次执行已由 ${stage.takeover.by} 接管`);
        result = stage;
        return;
      }
      const at = new Date(this.now()).toISOString();
      this.stmt('UPDATE stage_tasks SET takeover_by = ?, takeover_at = ?, takeover_attempt = ?, updated_at = ? WHERE id = ?').run(actor, at, attempt, at, stageId);
      result = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: result }, at);
      this.appendEvent('stage_task.takeover', { workItemId: stage.workItemId, stageId, attempt, action: 'taken', actor }, at);
    });
    return result;
  }

  /**
   * 结束接管（PC-07）：交还时带上核对过的现场；接管没有生效时（执行刚好结束输入）记下原因。
   * 接管已经失效（尝试结束了）也照样清空并记下，保证历史里每次接管都有结尾。
   */
  endTakeover(stageId: string, attempt: number, actor: string, action: 'handed_back' | 'cancelled', detail: { snapshot?: TakeoverSnapshot; reason?: string } = {}): StageTask {
    let result!: StageTask;
    this.transaction(() => {
      const stage = this.getStageTask(stageId);
      if (!stage) throw new WorkItemControlError(404, `阶段不存在: ${stageId}`);
      const at = new Date(this.now()).toISOString();
      const { changes } = this.stmt(`UPDATE stage_tasks SET takeover_by = NULL, takeover_at = NULL, takeover_attempt = NULL, updated_at = ?
        WHERE id = ? AND attempts = ? AND takeover_attempt = ? AND takeover_by = ?`).run(at, stageId, attempt, attempt, actor);
      if (changes !== 1) throw new WorkItemControlError(409, '接管状态或执行尝试已变化，请刷新');
      result = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: result }, at);
      this.appendEvent('stage_task.takeover', { workItemId: stage.workItemId, stageId, attempt, action, actor, ...detail }, at);
    });
    return result;
  }

  /** 记下接管期间「打断这一步」（PC-07）：控制请求的输入序号，送达与这一轮的结束见执行日志 */
  recordTakeoverInterrupt(stage: StageTask, inputSeq: number, actor: string, intervention?: Omit<NewIntervention, 'createdAt'>): void {
    this.transaction(() => {
      const at = new Date(this.now()).toISOString();
      this.appendEvent('stage_task.takeover', { workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts, action: 'interrupted', actor, inputSeq }, at);
      if (intervention) this.insertIntervention({ ...intervention, createdAt: at });
    });
  }

  /** 记下接管的人对一次工具调用的审批（PC-07 第三片）；回答本身已写进控制目录 */
  recordApproval(stage: StageTask, decision: { requestId: string; tool: string; detail: string; scope?: 'turn'; allowed: boolean; inputSeq: number }, actor: string,
    intervention?: Omit<NewIntervention, 'createdAt'>): void {
    this.transaction(() => {
      const at = new Date(this.now()).toISOString();
      this.appendEvent('stage_task.approval', { workItemId: stage.workItemId, stageId: stage.id, attempt: stage.attempts, ...decision, actor }, at);
      if (intervention) this.insertIntervention({ ...intervention, createdAt: at });
    });
  }

  /** 新增驾驶舱人工行为记录；sourceKey 防止同一请求因重试被计数两次。 */
  recordSessionIntervention(input: NewIntervention): Intervention | undefined {
    let result: Intervention | undefined;
    this.transaction(() => { result = this.insertIntervention(input); });
    return result;
  }

  private insertIntervention(input: NewIntervention): Intervention | undefined {
    const item = this.getWorkItem(input.workItemId);
    if (!item || item.template !== 'session' || item.projectId !== input.projectId) return undefined;
    const at = input.createdAt ?? new Date(this.now()).toISOString();
    const inserted = this.stmt(`INSERT OR IGNORE INTO interventions
      (source_key, project_id, work_item_id, stage_id, attempt, agent_id, category, subtype, permission_mode, actor, reason, supersedes_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.sourceKey, input.projectId, input.workItemId, input.stageId ?? null, input.attempt ?? null, input.agentId ?? null,
        input.category, input.subtype, input.permissionMode ?? null, input.actor, input.reason ?? null, input.supersedesId ?? null, at);
    if (!Number(inserted.changes)) return undefined;
    const intervention = toIntervention(this.stmt('SELECT * FROM interventions WHERE source_key = ?').get(input.sourceKey) as Row);
    this.appendEvent('intervention.recorded', { intervention }, at);
    return intervention;
  }

  listInterventions(filters: InterventionFilters = {}): Intervention[] {
    const clauses: string[] = [];
    const values: string[] = [];
    if (filters.projectId) { clauses.push('project_id = ?'); values.push(filters.projectId); }
    if (filters.workItemId) { clauses.push('work_item_id = ?'); values.push(filters.workItemId); }
    if (filters.from) { clauses.push('created_at >= ?'); values.push(filters.from); }
    if (filters.to) { clauses.push('created_at < ?'); values.push(filters.to); }
    const rows = this.stmt(`SELECT * FROM interventions${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at, id`).all(...values) as Row[];
    return rows.map(toIntervention);
  }

  /**
   * 返回当前有效分类；被更正的原始记录仍可通过 listInterventions 读取。
   * @param filters projectIds 给出时按这组项目过滤（空数组返回空列表），优先于 projectId
   */
  private listEffectiveInterventions(filters: InterventionFilters & { projectIds?: readonly string[] } = {}): Intervention[] {
    const clauses: string[] = [
      'NOT EXISTS (SELECT 1 FROM interventions s WHERE s.supersedes_id = interventions.id)',
      'EXISTS (SELECT 1 FROM work_items w WHERE w.id = interventions.work_item_id AND w.deleted_at IS NULL)',
    ];
    const values: string[] = [];
    const scope = filters.projectIds ?? filters.projectId;
    if (scope !== undefined) {
      const projects = projectScopeClause(scope);
      if (!projects) return [];
      clauses.push(projects.sql); values.push(...projects.values);
    }
    if (filters.workItemId) { clauses.push('work_item_id = ?'); values.push(filters.workItemId); }
    if (filters.from) { clauses.push('created_at >= ?'); values.push(filters.from); }
    if (filters.to) { clauses.push('created_at < ?'); values.push(filters.to); }
    return (this.stmt(`SELECT * FROM interventions WHERE ${clauses.join(' AND ')} ORDER BY created_at, id`).all(...values) as Row[]).map(toIntervention);
  }

  /** 按 ID 查询单条介入记录（用于对象级归属鉴权） */
  getIntervention(id: number): Intervention | undefined {
    const row = this.stmt('SELECT * FROM interventions WHERE id = ?').get(id) as Row | undefined;
    return row ? toIntervention(row) : undefined;
  }

  /** 更正一条当前有效的介入分类；原记录不变，统计切换到新记录。 */
  correctIntervention(id: number, category: InterventionCategory, subtype: string, actor: string, reason?: string): Intervention {
    let result!: Intervention;
    this.transaction(() => {
      const original = this.stmt('SELECT * FROM interventions WHERE id = ?').get(id) as Row | undefined;
      if (!original) throw new WorkItemControlError(404, `介入记录不存在: ${id}`);
      const replaced = this.stmt('SELECT 1 FROM interventions WHERE supersedes_id = ? LIMIT 1').get(id);
      if (replaced) throw new WorkItemControlError(409, '这条介入记录已经更正，请刷新后再操作');
      const sourceKey = `correction:${id}:${category}:${subtype}:${reason ?? ''}`;
      const existing = this.stmt('SELECT * FROM interventions WHERE source_key = ?').get(sourceKey) as Row | undefined;
      if (existing) { result = toIntervention(existing); return; }
      result = this.insertIntervention({
        sourceKey, projectId: original.project_id as string, workItemId: original.work_item_id as string,
        ...(original.stage_id != null ? { stageId: original.stage_id as string } : {}), ...(original.attempt != null ? { attempt: original.attempt as number } : {}),
        ...(original.agent_id != null ? { agentId: original.agent_id as string } : {}), category, subtype,
        ...(original.permission_mode != null ? { permissionMode: original.permission_mode as CockpitPermissionMode } : {}), actor, reason, supersedesId: id,
      })!;
    });
    return result;
  }

  /**
   * 驾驶舱今天（本机时区）各类介入的次数。
   * @param projects 单个项目，或多项目驾驶舱的一组本机项目（合计）；空数组返回全零
   */
  cockpitTodayInterventionCounts(projects: InterventionProjectScope): InterventionCounts {
    const date = new Date(this.now());
    const from = new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
    const to = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).toISOString();
    const counts = emptyInterventionCounts();
    const scope = projectScopeClause(projects);
    if (!scope) return counts;
    const rows = this.stmt(`SELECT category, COUNT(*) AS count FROM interventions WHERE ${scope.sql} AND created_at >= ? AND created_at < ? AND NOT EXISTS (SELECT 1 FROM interventions s WHERE s.supersedes_id = interventions.id) AND EXISTS (SELECT 1 FROM work_items w WHERE w.id = interventions.work_item_id AND w.deleted_at IS NULL) GROUP BY category`)
      .all(...scope.values, from, to) as Row[];
    for (const row of rows) addInterventionCount(counts, row.category as InterventionCategory, row.count as number);
    return counts;
  }

  /**
   * 驾驶舱介入汇总：按类别、子类、权限模式、Agent 与会话。
   * @param projects 单个项目（结果带 projectId），或多项目驾驶舱的一组本机项目（合计）；空数组返回全零
   */
  cockpitInterventionSummary(projects: InterventionProjectScope, filters: Omit<InterventionFilters, 'projectId'> = {}): InterventionSummary {
    const projectIds = typeof projects === 'string' ? [projects] : projects;
    const interventions = this.listEffectiveInterventions({ ...filters, projectIds });
    const totals = emptyInterventionCounts();
    const categories = new Map<InterventionCategory, number>();
    const subtypes = new Map<string, number>();
    const modes = new Map<string, { called: number; proactive: number; count: number }>();
    const agents = new Map<string, { called: number; proactive: number; count: number }>();
    const perTask = new Map<string, { projectId: string; title: string; agentId?: string; counts: InterventionCounts }>();
    for (const intervention of interventions) {
      addInterventionCount(totals, intervention.category);
      categories.set(intervention.category, (categories.get(intervention.category) ?? 0) + 1);
      const subtypeKey = `${intervention.category}\u0000${intervention.subtype}`;
      subtypes.set(subtypeKey, (subtypes.get(subtypeKey) ?? 0) + 1);
      if (intervention.category !== 'auto_delegation') {
        const modeKey = intervention.permissionMode ?? 'unknown';
        const mode = modes.get(modeKey) ?? { called: 0, proactive: 0, count: 0 };
        if (intervention.category === 'called') mode.called++;
        if (intervention.category === 'proactive') mode.proactive++;
        mode.count++;
        modes.set(modeKey, mode);
        const agentKey = intervention.agentId ?? 'unknown';
        const agent = agents.get(agentKey) ?? { called: 0, proactive: 0, count: 0 };
        if (intervention.category === 'called') agent.called++;
        if (intervention.category === 'proactive') agent.proactive++;
        agent.count++;
        agents.set(agentKey, agent);
      }
      if (!perTask.has(intervention.workItemId)) {
        const item = this.getWorkItem(intervention.workItemId);
        perTask.set(intervention.workItemId, { projectId: intervention.projectId, title: item?.title ?? intervention.workItemId, agentId: intervention.agentId, counts: emptyInterventionCounts() });
      }
      addInterventionCount(perTask.get(intervention.workItemId)!.counts, intervention.category);
    }
    const scope = projectScopeClause(projectIds);
    const taskRows = scope ? this.stmt(`SELECT id, project_id, title FROM work_items WHERE ${scope.sql} AND template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL
      ${filters.from ? 'AND created_at >= ?' : ''} ${filters.to ? 'AND created_at < ?' : ''} ORDER BY created_at, id`)
      .all(...scope.values, ...(filters.from ? [filters.from] : []), ...(filters.to ? [filters.to] : [])) as Row[] : [];
    for (const row of taskRows) if (!perTask.has(row.id as string)) perTask.set(row.id as string, { projectId: row.project_id as string, title: row.title as string, counts: emptyInterventionCounts() });
    const taskCount = taskRows.length;
    const called = totals.called;
    const proactive = totals.proactive;
    const groupedModes = [...modes].map(([mode, count]) => ({ mode: mode as CockpitPermissionMode | 'unknown', ...count }));
    const groupedAgents = [...agents].map(([agentId, count]) => ({ agentId, ...count }));
    return {
      ...(typeof projects === 'string' ? { projectId: projects } : {}),
      ...(filters.from ? { from: filters.from } : {}), ...(filters.to ? { to: filters.to } : {}), totals,
      averagePerTask: { called: taskCount ? called / taskCount : 0, proactive: taskCount ? proactive / taskCount : 0,
        northStarTotal: taskCount ? (called + proactive) / taskCount : 0, taskCount },
      byCategory: [...categories].map(([category, count]) => ({ category, count })),
      bySubtype: [...subtypes].map(([key, count]) => { const [category, subtype] = key.split('\u0000'); return { category: category as InterventionCategory, subtype, count }; }),
      byPermissionMode: groupedModes, byAgent: groupedAgents,
      perWorkItem: [...perTask].map(([workItemId, item]) => ({ workItemId, projectId: item.projectId, title: item.title, ...(item.agentId ? { agentId: item.agentId } : {}), counts: item.counts,
        northStarTotal: item.counts.called + item.counts.proactive })),
    };
  }

  /** createWorkItem 的事务内实现；返回新工作项 id */
  private insertWorkItem(
    input: NewWorkItem,
    at: string,
    sessionSource?: SessionHandoffSource,
    opts?: { initialStageStatus?: 'ready' | 'blocked' },
  ): string {
    const id = randomUUID();
    const stages = input.template ? templateStages(input.template, { needsProduct: input.needsProduct }) : [CLASSIFY_STAGE];
    this.stmt(`
      INSERT INTO work_items (id, project_id, template, title, goal, background, status, classification, source, requested_agents, published_by, machine_id, permission_mode, model, effort, service_tier, session_source, attachments, skills, workspace_mode, workspace_base_ref, worktree_pinned, account_id, account_pinned, goal_mode_json, collaboration_json, parent_work_item_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.projectId, input.template ?? TRIAGE_TEMPLATE, input.title, input.goal, input.background ?? null,
      input.source ? JSON.stringify(input.source) : null,
      input.requestedAgents && Object.keys(input.requestedAgents).length ? JSON.stringify(input.requestedAgents) : null, input.publishedBy ?? null,
      input.machineId ?? null, input.permissionMode ?? null, input.model ?? null, input.effort ?? null, input.serviceTier ?? null, sessionSource ? JSON.stringify(sessionSource) : null,
      input.attachments?.length ? JSON.stringify(input.attachments.map(publicAttachment)) : null,
      input.skills?.length ? JSON.stringify(input.skills) : null,
      input.workspaceMode ?? null, input.workspaceBaseRef ?? null, input.worktreePinned ? 1 : 0,
      input.accountId ?? null, input.accountPinned ? 1 : 0, input.goalMode ? JSON.stringify(input.goalMode) : null,
      input.collaboration
        ? JSON.stringify(normalizeCollaborationPolicy({
          ...input.collaboration,
          ...((input.collaboration.enabled || input.collaboration.version === 3) && input.collaboration.strategy && input.collaboration.strategy !== 'auto' && !input.collaboration.strategyActivatedAt
            ? { strategyActivatedAt: at }
            : {}),
        }, { defaultStrategyScope: 'turn' }))
        : null,
      input.parentWorkItemId ?? null, at, at);
    if (input.sessionOrigin) {
      this.stmt('UPDATE work_items SET session_origin = ? WHERE id = ?').run(input.sessionOrigin, id);
    }
    this.insertStages(id, 0, stages, at, opts?.initialStageStatus ?? 'ready');
    this.appendEvent('work_item.created', { workItem: this.getWorkItem(id)!, stages: this.listStageTasks(id) }, at);
    return id;
  }

  getWorkItem(id: string, options: { includeDeleted?: boolean } = {}): WorkItem | undefined {
    const row = this.stmt(options.includeDeleted
      ? 'SELECT * FROM work_items WHERE id = ?'
      : 'SELECT * FROM work_items WHERE id = ? AND deleted_at IS NULL').get(id) as Row | undefined;
    return row ? toWorkItem(row) : undefined;
  }

  /** 按创建时间列出顶级工作项（默认排除协作子会话；传 includeChildren: true 时包含） */
  listWorkItems(projectId?: string | { includeChildren?: boolean }, options?: { includeChildren?: boolean }): WorkItem[] {
    const proj = typeof projectId === 'string' ? projectId : undefined;
    const includeChildren = typeof projectId === 'object' && projectId !== null
      ? Boolean(projectId.includeChildren)
      : Boolean(options?.includeChildren);
    const childClause = includeChildren ? '' : ' AND parent_work_item_id IS NULL';
    const rows = proj
      ? this.stmt(`SELECT * FROM work_items WHERE project_id = ? AND deleted_at IS NULL${childClause} ORDER BY created_at, id`).all(proj)
      : this.stmt(`SELECT * FROM work_items WHERE deleted_at IS NULL${childClause} ORDER BY created_at, id`).all();
    return (rows as Row[]).map(toWorkItem);
  }

  /** 多项目驾驶舱：这组项目里未删除的顶级会话（session 模板，排除协作子会话），按创建时间；空数组返回空列表 */
  listSessionWorkItems(projectIds: readonly string[]): WorkItem[] {
    const scope = projectScopeClause(projectIds);
    if (!scope) return [];
    const rows = this.stmt(`SELECT * FROM work_items WHERE ${scope.sql} AND template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL ORDER BY created_at, id`).all(...scope.values);
    return (rows as Row[]).map(toWorkItem);
  }

  /** 按归档状态分页查询顶级会话：活跃列表按创建时间升序，已归档列表按更新时间/创建时间倒序便于分页浏览 */
  listSessionWorkItemsPaged(
    projectIds: readonly string[],
    options: { archived: boolean; limit?: number; offset?: number },
  ): WorkItem[] {
    const scope = projectScopeClause(projectIds);
    if (!scope) return [];
    const archiveClause = options.archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL';
    const orderClause = options.archived
      ? 'ORDER BY COALESCE(archived_at, updated_at, created_at) DESC, id DESC'
      : 'ORDER BY created_at ASC, id ASC';
    if (options.limit !== undefined) {
      const limit = Math.max(0, Math.floor(options.limit));
      const offset = Math.max(0, Math.floor(options.offset ?? 0));
      const rows = this.stmt(
        `SELECT * FROM work_items WHERE ${scope.sql} AND template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL AND ${archiveClause} ${orderClause} LIMIT ? OFFSET ?`,
      ).all(...scope.values, limit, offset);
      return (rows as Row[]).map(toWorkItem);
    }
    const rows = this.stmt(
      `SELECT * FROM work_items WHERE ${scope.sql} AND template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL AND ${archiveClause} ${orderClause}`,
    ).all(...scope.values);
    return (rows as Row[]).map(toWorkItem);
  }

  /** 统计这组项目下未删除的已归档顶级会话总数 */
  countArchivedSessionWorkItems(projectIds: readonly string[]): number {
    const scope = projectScopeClause(projectIds);
    if (!scope) return 0;
    const row = this.stmt(
      `SELECT COUNT(*) AS cnt FROM work_items WHERE ${scope.sql} AND template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL AND archived_at IS NOT NULL`,
    ).get(...scope.values) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** 列出指定父会话下未删除的协作子会话工作项 */
  listChildWorkItems(parentWorkItemId: string): WorkItem[] {
    const rows = this.stmt(`SELECT * FROM work_items WHERE parent_work_item_id = ? AND deleted_at IS NULL ORDER BY created_at, id`).all(parentWorkItemId);
    return (rows as Row[]).map(toWorkItem);
  }

  /** 按 seq 顺序列出某工作项的全部阶段 */
  listStageTasks(workItemId: string): StageTask[] {
    const rows = this.stmt('SELECT * FROM stage_tasks WHERE work_item_id = ? ORDER BY seq').all(workItemId);
    return (rows as Row[]).map(toStageTask);
  }

  /** 批量获取一组工作项的主阶段（seq 最小），消除驾驶舱首页 N+1 查询 */
  listPrimaryStageTasksByWorkItemIds(workItemIds: readonly string[]): Map<string, StageTask> {
    const result = new Map<string, StageTask>();
    if (!workItemIds.length) return result;
    const CHUNK = 400;
    for (let i = 0; i < workItemIds.length; i += CHUNK) {
      const slice = workItemIds.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      const rows = this.stmt(`SELECT * FROM stage_tasks WHERE work_item_id IN (${placeholders}) ORDER BY work_item_id, seq`).all(...slice) as Row[];
      for (const row of rows) {
        const wid = row.work_item_id as string;
        if (!result.has(wid)) result.set(wid, toStageTask(row));
      }
    }
    return result;
  }

  getStageTask(id: string): StageTask | undefined {
    const row = this.stmt('SELECT * FROM stage_tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? toStageTask(row) : undefined;
  }

  /** 只允许处理当前受阻阶段，不允许把审批、已停止任务或运行中的租约当作重试入口。 */
  blockedStage(workItemId: string, input: WorkItemControlInput): StageTask {
    const item = this.getWorkItem(workItemId);
    if (!item) throw new WorkItemControlError(404, '工作项不存在');
    if (item.stoppedAt || !isBlockedStatus(item.status)) {
      throw new WorkItemControlError(409, '任务已不在可处理的受阻状态，请刷新后重试');
    }
    if (item.pausedByInstruction) throw new WorkItemControlError(409, '任务正在应用追加的执行要求，请等它重新开始后再操作');
    const stages = this.listStageTasks(workItemId);
    const stage = stages.find(s => s.status !== 'completed');
    if (!stage || stage.id !== input.stageId || stage.attempts !== input.attempt || !isBlockedStage(stage)
      || stages.some(s => s.status === 'claimed')) {
      throw new WorkItemControlError(409, '阶段或执行尝试已变化，请刷新后重试');
    }
    return stage;
  }

  retryBlockReason(stage: StageTask): string | undefined {
    const id = stage.workItemId;
    // 结束后清理扫描会给 worktree 登记延期删除；尚未到期的这一条可以随重试撤销，其余清理（含已到期、可能正在执行的）不能回退
    const now = new Date(this.now()).toISOString();
    if (this.listCleanups({ workItemId: id }).some(c => !isRevocableCleanup(c, now))) return '任务已进入清理流程，无法安全重试；请重新发布任务';
    return undefined;
  }

  /** 执行器确认旧尝试已退出后调用；状态、审计事件与停止标记在同一事务提交。 */
  controlWorkItem(workItemId: string, action: WorkItemControlAction, input: WorkItemControlInput, actor: string, route?: { provider: string; model: string; engine: string; connectionId?: string }): WorkItem {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const stage = this.blockedStage(workItemId, input);
      const item = this.getWorkItem(workItemId)!;
      if (action === 'retry' || action === 'resume') {
        const reason = this.retryBlockReason(stage);
        if (reason) throw new WorkItemControlError(409, reason);
        // 续接（PC-07 第五片）：沿用原来的 Agent，登记续接哪次尝试、由谁接管；
        // 驾驶舱会话重启（retry）未显式指定 Agent 时也固定沿用原 Agent，避免多 Agent 池下漂移到另一引擎
        const resume = action === 'resume';
        if (resume && !stage.agentId) throw new WorkItemControlError(409, '这个阶段还没有由 Agent 执行过，没有可以接着的会话');
        const retryAgentId = resume
          ? stage.agentId!
          : input.agentId ?? (item.template === 'session' ? (stage.agentId ?? item.requestedAgents?.[stage.capability] ?? null) : null);
        this.stmt(`UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, retry_base = attempts,
          attention_reason = NULL, waiting_reason = NULL, error = NULL, result = NULL, retry_agent_id = ?,
          resume_request_attempt = ?, resume_request_by = ?, updated_at = ? WHERE id = ?`)
          .run(retryAgentId, resume ? stage.attempts : null, resume ? actor : null, at, stage.id);
        // 撤销未到期的 worktree 删除，并丢弃旧 diff 摘要，任务再次结束时按新提交重新登记
        this.stmt(`DELETE FROM cleanup_tasks WHERE work_item_id = ? AND kind = 'remove_worktrees' AND status = 'pending' AND due_at > ?`)
          .run(workItemId, at);
        this.stmt('DELETE FROM work_item_diffs WHERE work_item_id = ?').run(workItemId);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
        this.setWorkItemStatus(workItemId, 'running', at);
      } else {
        const reason = `管理员停止了任务${input.note ? `：${input.note}` : ''}`;
        for (const pending of this.listStageTasks(workItemId).filter(s => s.status !== 'completed')) {
          this.stmt(`UPDATE stage_tasks SET status = 'failed', owner = NULL, lease_expires_at = NULL,
            attention_reason = NULL, waiting_reason = NULL, error = ?, updated_at = ? WHERE id = ?`).run(reason, at, pending.id);
          this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(pending.id)! }, at);
        }
        this.stopWorkItem(workItemId, reason, at);
      }
      this.appendEvent('work_item.controlled', { workItemId, stageId: stage.id, attempt: stage.attempts, action, actor, ...(input.note ? { note: input.note } : {}),
        ...(action === 'retry' && input.agentId ? { ...(stage.agentId ? { oldAgentId: stage.agentId } : {}), newAgentId: input.agentId, ...(route ? { route } : {}) } : {}),
        ...(action === 'resume' && stage.agentId ? { newAgentId: stage.agentId } : {}) }, at);
    });
    return this.getWorkItem(workItemId)!;
  }

  /**
   * 原子认领：仅当阶段就绪、或上一个租约已过期时成功；靠条件 UPDATE 的影响行数判断是否抢到。
   * 首次认领时把工作项从 pending 推进到 running。
   * @returns 认领后的阶段；未抢到返回 undefined
   */
  claimStage(stageId: string, owner: string, leaseMs: number, agentId?: string, route?: { provider: string; model: string; engine: string; connectionId?: string }): StageTask | undefined {
    const now = this.now();
    let claimed = false;
    this.transaction(() => {
      const target = this.getStageTask(stageId);
      if (!target) return;
      const item = this.getWorkItem(target.workItemId)!;
      if (item.pausedByInstruction) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks
        SET status = 'claimed', owner = :owner, lease_expires_at = :expires, agent_id = :agent, retry_agent_id = NULL,
            waiting_reason = NULL, attempts = attempts + 1, input_revision = :revision, control_version = :control, updated_at = :at,
            -- 续接请求（PC-07 第五片）只用于这一次认领：这次尝试接着那次的会话，并由申请人直接接管
            resumed_from = resume_request_attempt,
            takeover_by = CASE WHEN :session THEN 'admin' WHEN resume_request_by IS NOT NULL THEN resume_request_by ELSE takeover_by END,
            takeover_at = CASE WHEN :session OR resume_request_by IS NOT NULL THEN :at ELSE takeover_at END,
            takeover_attempt = CASE WHEN :session OR resume_request_by IS NOT NULL THEN attempts + 1 ELSE takeover_attempt END,
            resume_request_attempt = NULL, resume_request_by = NULL
        WHERE id = :id AND ${CLAIMABLE} AND (retry_agent_id IS NULL OR retry_agent_id = :agent)
      `).run({ id: stageId, owner, expires: now + leaseMs, agent: agentId ?? null, now, at: new Date(now).toISOString(),
        revision: item.inputRevision, control: item.controlVersion, session: item.template === 'session' ? 1 : 0 });
      claimed = changes === 1;
      if (!claimed) return;
      const at = new Date(now).toISOString();
      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage, ...(route ? { route } : {}) }, at);
      if (stage.takeover && (stage.resumedFrom || item.template === 'session'))
        this.appendEvent('stage_task.takeover', { workItemId: stage.workItemId, stageId, attempt: stage.attempts, action: 'taken', actor: stage.takeover.by, resumedFrom: stage.resumedFrom }, at);
      const { changes: started } = this.stmt(`
        UPDATE work_items SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'
      `).run(at, stage.workItemId);
      if (started === 1) this.appendEvent('work_item.updated', { workItem: this.getWorkItem(stage.workItemId)! }, at);
    });
    return claimed ? this.getStageTask(stageId) : undefined;
  }

  /**
   * 认领最早的就绪阶段，可限定项目。这里不接管租约过期的认领：
   * 那些要经过 listInterruptedClaims，由执行器先核对上一次尝试留下了什么。
   */
  claimNext(owner: string, leaseMs: number, projectId?: string): StageTask | undefined {
    const candidates = this.stmt(`
      SELECT s.id FROM stage_tasks s JOIN work_items w ON w.id = s.work_item_id
      WHERE s.status = 'ready' AND (:project IS NULL OR w.project_id = :project) AND w.paused_by_instruction IS NULL AND w.deleted_at IS NULL
      ORDER BY s.created_at, s.seq
    `).all({ project: projectId ?? null }) as Array<{ id: string }>;
    for (const { id } of candidates) {
      const claimed = this.claimStage(id, owner, leaseMs);
      if (claimed) return claimed;
    }
    return undefined;
  }

  /** 某项目的就绪阶段，先发布的工作项优先 */
  listReadyStages(projectId: string, limit = -1): StageTask[] {
    const rows = this.stmt(`
      SELECT s.* FROM stage_tasks s JOIN work_items w ON w.id = s.work_item_id
      WHERE s.status = 'ready' AND w.project_id = ? AND w.paused_by_instruction IS NULL AND w.deleted_at IS NULL
      ORDER BY s.created_at, s.seq LIMIT ?
    `).all(projectId, limit) as Row[];
    return rows.map(toStageTask);
  }

  /**
   * 设置或清除就绪阶段的等待原因；与现值相同时不写库也不产生事件，避免每轮调度刷屏。
   * @returns 是否实际发生了变化
   */
  setWaitingReason(stageId: string, reason: string | undefined): boolean {
    const at = new Date(this.now()).toISOString();
    let changed = false;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET waiting_reason = ?, updated_at = ?
        WHERE id = ? AND status = 'ready' AND waiting_reason IS NOT ?
      `).run(reason ?? null, at, stageId, reason ?? null);
      changed = changes === 1;
      if (changed) this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stageId)! }, at);
    });
    return changed;
  }

  /**
   * 需要核对的中断认领：由其他（已死的）核心实例持有，或租约已过期。
   * 有核心锁保证单实例，因此「其他实例持有」一定是孤儿。
   */
  listInterruptedClaims(currentOwner: string): StageTask[] {
    const rows = this.stmt(`
      SELECT * FROM stage_tasks
      WHERE status = 'claimed' AND (owner IS NOT ? OR lease_expires_at < ?)
        AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.id = stage_tasks.work_item_id AND (w.paused_by_instruction IS NOT NULL OR w.deleted_at IS NOT NULL))
      ORDER BY created_at, seq
    `).all(currentOwner, this.now()) as Row[];
    return rows.map(toStageTask);
  }

  /**
   * 把中断的阶段放回队列；下一次认领记为新的一次尝试。
   * @param expectedOwner 必须仍是该持有者，防止释放别人刚接手的认领
   */
  releaseStage(ref: string | StageTask, expectedOwner: string): boolean {
    const stageId = typeof ref === 'string' ? ref : ref.id;
    const at = new Date(this.now()).toISOString();
    let released = false;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(at, stageId, expectedOwner);
      released = changes === 1;
      if (released) this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stageId)! }, at);
    });
    return released;
  }

  /**
   * 把阶段与所属工作项转为「待人处理」，记录原因；之后不会再被自动认领。
   * @param expectedOwner 必须仍是该持有者
   */
  markNeedsAttention(ref: string | StageTask, expectedOwner: string, reason: string): boolean {
    const stageId = typeof ref === 'string' ? ref : ref.id;
    const at = new Date(this.now()).toISOString();
    let marked = false;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'needs_attention', attention_reason = ?, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(reason, at, stageId, expectedOwner);
      marked = changes === 1;
      if (!marked) return;
      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      this.setWorkItemStatus(stage.workItemId, 'needs_attention', at);
      // ST-08：若管家已发出验收关闭（accepted）但阶段落入 needs_attention，诚实标为 failed 防永久卡死
      const failedAcc = this.stmt(`UPDATE steward_acceptances SET outcome = 'failed', error = ?, updated_at = ?
        WHERE stage_id = ? AND attempt = ? AND outcome = 'accepted'`).run(reason.slice(0, 400), at, stage.id, stage.attempts);
      if (failedAcc.changes) this.appendEvent('steward.changed', { area: 'acceptance' }, at);
    });
    return marked;
  }

  /**
   * 本会话交接：执行器已确认当前 Agent 退出后，把阶段放回就绪、指定目标 Agent 接着这次尝试
   * （复用续接通道：认领时 resume_request_attempt 转成 resumed_from），同事务记一条「转交 · 本会话」介入。
   * @returns 是否生效；尝试已不归这个持有者或控制版本已变时不生效
   */
  switchSessionAgent(ref: StageTask, expectedOwner: string, request: SessionSwitch, permissionMode?: CockpitPermissionMode): boolean {
    const at = new Date(this.now()).toISOString();
    let switched = false;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, retry_base = attempts,
          attention_reason = NULL, waiting_reason = NULL, error = NULL, result = NULL, retry_agent_id = ?,
          resume_request_attempt = attempts, resume_request_by = ?, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(request.agentId, request.actor, at, ref.id, expectedOwner);
      switched = changes === 1;
      if (!switched) return;
      const stage = this.getStageTask(ref.id)!;
      if (request.accountContinuation) this.stmt('UPDATE work_items SET account_id=? WHERE id=? AND account_pinned=0').run(request.accountContinuation, stage.workItemId);
      const item = this.getWorkItem(stage.workItemId)!;
      // 会话的「当前 Agent」改为目标：驾驶舱的头像、模型与权限选项都跟着它
      this.stmt('UPDATE work_items SET requested_agents = ? WHERE id = ?')
        .run(JSON.stringify({ ...(item.requestedAgents ?? {}), develop: request.agentId }), item.id);
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      this.setWorkItemStatus(stage.workItemId, 'running', at);
      // 带摘要新开会话是整理上下文（同 /compact），自动账号接力/断连重连同理，均不计入人工介入
      if (!request.fresh && !request.accountContinuation && !request.streamReconnect) this.insertIntervention({ sourceKey: `switch:${request.requestId}`, projectId: item.projectId, workItemId: item.id,
        stageId: stage.id, attempt: stage.attempts, ...(request.fromAgentId ? { agentId: request.fromAgentId } : {}), category: 'handoff', subtype: 'inplace_handoff',
        ...(permissionMode ? { permissionMode } : {}), actor: request.actor, ...(request.note ? { reason: request.note } : {}), createdAt: at });
      this.appendEvent('work_item.controlled', { workItemId: item.id, stageId: stage.id, attempt: stage.attempts, action: (request.accountContinuation || request.streamReconnect) ? 'resume' : 'switch', actor: request.actor,
        ...(request.note ? { note: request.note } : {}), ...(request.fromAgentId ? { oldAgentId: request.fromAgentId } : {}), newAgentId: request.agentId }, at);
    });
    return switched;
  }

  /**
   * 对已休眠（needs_attention）的驾驶舱会话直接执行本会话交接或带摘要新开会话，
   * 无需先拉起旧 Agent 进程再停机，原子把阶段放回就绪并指定目标 Agent。
   */
  switchParkedSession(stageId: string, attempt: number, request: SessionSwitch, permissionMode?: CockpitPermissionMode): boolean {
    const at = new Date(this.now()).toISOString();
    let switched = false;
    this.transaction(() => {
      const current = this.getStageTask(stageId);
      if (!current || current.status !== 'needs_attention' || current.attempts !== attempt) return;
      const item = this.getWorkItem(current.workItemId);
      if (!item || item.template !== 'session' || item.stoppedAt || item.archivedAt || item.pausedByInstruction) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, retry_base = attempts,
          attention_reason = NULL, waiting_reason = NULL, error = NULL, result = NULL, retry_agent_id = ?,
          resume_request_attempt = attempts, resume_request_by = ?, updated_at = ?
        WHERE id = ? AND status = 'needs_attention' AND attempts = ?
      `).run(request.agentId, request.actor, at, stageId, attempt);
      switched = changes === 1;
      if (!switched) return;
      const stage = this.getStageTask(stageId)!;
      this.stmt('UPDATE work_items SET requested_agents = ? WHERE id = ?')
        .run(JSON.stringify({ ...(item.requestedAgents ?? {}), develop: request.agentId }), item.id);
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      this.setWorkItemStatus(stage.workItemId, 'running', at);
      if (!request.fresh) this.insertIntervention({
        sourceKey: `switch:${request.requestId}`,
        projectId: item.projectId,
        workItemId: item.id,
        stageId: stage.id,
        attempt: stage.attempts,
        ...(request.fromAgentId ? { agentId: request.fromAgentId } : {}),
        category: 'handoff',
        subtype: 'inplace_handoff',
        ...(permissionMode ? { permissionMode } : {}),
        actor: request.actor,
        ...(request.note ? { reason: request.note } : {}),
        createdAt: at,
      });
      this.appendEvent('work_item.controlled', {
        workItemId: item.id,
        stageId: stage.id,
        attempt: stage.attempts,
        action: 'switch',
        actor: request.actor,
        ...(request.note ? { note: request.note } : {}),
        ...(request.fromAgentId ? { oldAgentId: request.fromAgentId } : {}),
        newAgentId: request.agentId,
      }, at);
    });
    return switched;
  }

  /** 已结束（completed / failed）的顶级工作项，最早结束的在前（协作子会话随父会话生命周期治理） */
  listEndedWorkItems(): WorkItem[] {
    const rows = this.stmt(`SELECT * FROM work_items WHERE status IN ('completed', 'failed') AND parent_work_item_id IS NULL AND deleted_at IS NULL ORDER BY ended_at, rowid`).all() as Row[];
    return rows.map(toWorkItem);
  }

  /** 登记一条清理操作；同一业务键已登记过时保持原样（重放安全） */
  scheduleCleanup(input: Pick<CleanupTask, 'workItemId' | 'kind' | 'dueAt'>): CleanupTask {
    const at = new Date(this.now()).toISOString();
    const key = `${input.kind}:${input.workItemId}`;
    this.stmt(`
      INSERT INTO cleanup_tasks (key, work_item_id, kind, due_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)
      ON CONFLICT (key) DO NOTHING
    `).run(key, input.workItemId, input.kind, input.dueAt, at, at);
    return this.getCleanup(key)!;
  }

  /** 提前执行一条尚未到期的清理（磁盘超限时） */
  advanceCleanup(key: string, dueAt: string): void {
    this.stmt(`UPDATE cleanup_tasks SET due_at = ?, updated_at = ? WHERE key = ? AND status = 'pending' AND due_at > ?`)
      .run(dueAt, new Date(this.now()).toISOString(), key, dueAt);
  }

  getCleanup(key: string): CleanupTask | undefined {
    const row = this.stmt('SELECT * FROM cleanup_tasks WHERE key = ?').get(key) as Row | undefined;
    return row ? toCleanup(row) : undefined;
  }

  /** 列出清理操作：传 workItemId 只列该工作项；传 dueBefore 只列到期未完成的 */
  listCleanups(filter: { workItemId?: string; dueBefore?: string } = {}): CleanupTask[] {
    const rows = this.stmt(`
      SELECT * FROM cleanup_tasks
      WHERE (:workItem IS NULL OR work_item_id = :workItem) AND (:due IS NULL OR (status = 'pending' AND due_at <= :due))
      ORDER BY due_at, rowid
    `).all({ workItem: filter.workItemId ?? null, due: filter.dueBefore ?? null }) as Row[];
    return rows.map(toCleanup);
  }

  /** 记录清理进度或结果；status 为 done 时标记完成 */
  updateCleanup(key: string, update: { status?: 'done'; result?: Record<string, unknown>; error?: string }): void {
    this.stmt(`
      UPDATE cleanup_tasks SET status = COALESCE(?, status), result = COALESCE(?, result), last_error = ?,
        attempts = attempts + CASE WHEN ? IS NULL THEN 0 ELSE 1 END, updated_at = ?
      WHERE key = ?
    `).run(update.status ?? null, update.result ? JSON.stringify(update.result) : null, update.error ?? null, update.error ?? null,
      new Date(this.now()).toISOString(), key);
  }

  /** 保存工作项的 diff 摘要；已有时保持原样（以第一次记录为准） */
  recordDiffSummary(summary: Omit<DiffSummary, 'recordedAt'>): void {
    this.stmt(`
      INSERT INTO work_item_diffs (work_item_id, branch, base, head, commits, files, stat, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (work_item_id) DO NOTHING
    `).run(summary.workItemId, summary.branch, summary.base, summary.head, JSON.stringify(summary.commits), JSON.stringify(summary.files),
      summary.stat, new Date(this.now()).toISOString());
  }

  getDiffSummary(workItemId: string): DiffSummary | undefined {
    const row = this.stmt('SELECT * FROM work_item_diffs WHERE work_item_id = ?').get(workItemId) as Row | undefined;
    if (!row) return undefined;
    return {
      workItemId: row.work_item_id as string,
      branch: row.branch as string,
      base: row.base as string,
      head: row.head as string,
      commits: JSON.parse(row.commits as string) as DiffSummary['commits'],
      files: JSON.parse(row.files as string) as DiffSummary['files'],
      stat: row.stat as string,
      recordedAt: row.recorded_at as string,
    };
  }

  /** 数据库完整快照（VACUUM INTO），不阻塞写入 */
  snapshotTo(path: string): void {
    this.stmt('VACUUM INTO ?').run(path);
  }

  /**
   * 接管一个仍在执行的认领（核心重启后接回运行中的容器）：只换持有者并续租，不计为新的尝试。
   * @param fromOwner 原持有者；必须仍持有该认领
   */
  transferClaim(stageId: string, fromOwner: string, toOwner: string, leaseMs: number): StageTask | undefined {
    const now = this.now();
    const at = new Date(now).toISOString();
    let transferred = false;
    this.transaction(() => {
      const stage=this.getStageTask(stageId);
      if(!stage)return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET owner = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed'
      `).run(toOwner, now + leaseMs, at, stageId, fromOwner);
      transferred = changes === 1;
      if (transferred) this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stageId)! }, at);
    });
    return transferred ? this.getStageTask(stageId) : undefined;
  }

  /** 续租；返回 false 表示已失去认领，调用方应立刻中止执行。续租不产生事件，避免刷屏 */
  renewLease(stageId: string, owner: string, leaseMs: number): boolean {
    const now = this.now();
    const { changes } = this.stmt(`
      UPDATE stage_tasks SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND owner = ? AND status = 'claimed'
    `).run(now + leaseMs, new Date(now).toISOString(), stageId, owner);
    return changes === 1;
  }

  /**
   * 提交阶段结果并解锁下一阶段；返回 false 表示调用方已不再持有认领，结果必须丢弃。
   */
  completeStage(ref: string | StageTask, owner: string, result: string): boolean {
    return this.finishStage(ref, owner, 'completed', { result });
  }

  /** 标记阶段失败，工作项随之失败；后续阶段保持 blocked */
  failStage(ref: string | StageTask, owner: string, error: string): boolean {
    return this.finishStage(ref, owner, 'failed', { error });
  }

  /**
   * 验收已休眠（needs_attention）的驾驶舱会话阶段，无需重新拉起 CLI 进程即可原子收敛到 completed。
   */
  acceptParkedSession(stageId: string, attempt: number, result: string, stewardActionKey?: string): boolean {
    const at = new Date(this.now()).toISOString();
    let accepted = false;
    this.transaction(() => {
      const stage = this.getStageTask(stageId);
      if (!stage || stage.status !== 'needs_attention' || stage.attempts !== attempt) return;
      const item = this.getWorkItem(stage.workItemId);
      if (!item || item.template !== 'session' || item.stoppedAt || item.archivedAt || item.pausedByInstruction) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks
        SET status = 'completed', result = ?, error = NULL, attention_reason = NULL, waiting_reason = NULL,
            owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'needs_attention' AND attempts = ?
      `).run(result, at, stageId, attempt);
      if (changes !== 1) return;
      accepted = true;
      const updated = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: updated }, at);
      // ST-08：休眠会话由管家代验时，必须在 stopTracking 触发器之前同事务把该 action_key 落定为 completed
      if (stewardActionKey) {
        this.stmt("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(stewardActionKey);
        const settled = this.stmt(`UPDATE steward_acceptances SET outcome = 'completed', completed_at = ?, updated_at = ?
          WHERE action_key = ? AND stage_id = ? AND attempt = ? AND actor = 'steward' AND outcome = 'pending'`)
          .run(at, at, stewardActionKey, stageId, attempt);
        if (settled.changes) this.appendEvent('steward.changed', { area: 'acceptance' }, at);
      }
      stopTracking(this, updated.workItemId, '会话已验收', true);
      this.unlockNext(updated, at);
    });
    return accepted;
  }

  /** completeStage / failStage 的公共实现：带持有者条件写入终态，并推进或结束工作项 */
  private finishStage(
    ref: string | StageTask,
    owner: string,
    status: 'completed' | 'failed',
    outcome: { result?: string; error?: string },
  ): boolean {
    const stageId = typeof ref === 'string' ? ref : ref.id;
    const at = new Date(this.now()).toISOString();
    let finished = false;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE stage_tasks
        SET status = ?, result = ?, error = ?, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(status, outcome.result ?? null, outcome.error ?? null, at, stageId, owner);
      finished = changes === 1;
      if (!finished) return;

      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      if (status === 'failed') {
        this.setWorkItemStatus(stage.workItemId, 'failed', at);
        const failedAcc = this.stmt(`UPDATE steward_acceptances SET outcome = 'failed', error = ?, updated_at = ?
          WHERE stage_id = ? AND attempt = ? AND outcome = 'accepted'`).run((outcome.error ?? '阶段执行失败').slice(0, 400), at, stage.id, stage.attempts);
        if (failedAcc.changes) this.appendEvent('steward.changed', { area: 'acceptance' }, at);
        return;
      }
      if (stage.status === 'completed') {
        // ST-08：活跃会话 0 退出完成时，同事务把管家已受理的 accepted 升级为真正的 completed
        const settledAcc = this.stmt(`UPDATE steward_acceptances SET outcome = 'completed', completed_at = ?, updated_at = ?
          WHERE stage_id = ? AND attempt = ? AND actor = 'steward' AND outcome = 'accepted'`).run(at, at, stage.id, stage.attempts);
        if (settledAcc.changes) this.appendEvent('steward.changed', { area: 'acceptance' }, at);
        stopTracking(this, stage.workItemId, '会话已验收', true);
      }
      this.unlockNext(stage, at);
    });
    return finished;
  }

  /** 阶段完成后解锁下一阶段；没有下一阶段时工作项完成。必须在事务内调用 */
  private unlockNext(stage: StageTask, at: string): void {
    const next = this.stmt(`
      SELECT id FROM stage_tasks WHERE work_item_id = ? AND seq = ? AND status = 'blocked'
    `).get(stage.workItemId, stage.seq + 1) as { id: string } | undefined;
    if (!next) {
      this.setWorkItemStatus(stage.workItemId, 'completed', at);
      return;
    }
    this.stmt(`UPDATE stage_tasks SET status = 'ready', updated_at = ? WHERE id = ?`).run(at, next.id);
    this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(next.id)! }, at);
  }

  /** 看板状态与其对应的事件序号；在同一读事务内读取，二者之间不会夹着别的事件 */
  snapshot(): Snapshot {
    this.db.exec('BEGIN');
    try {
      const seq = this.latestEventSeq();
      const rawItems = this.listWorkItems();
      const stageRows = this.stmt('SELECT * FROM stage_tasks ORDER BY work_item_id, seq').all() as Row[];
      const stagesByWorkItem = new Map<string, StageTask[]>();
      for (const row of stageRows) {
        const wid = row.work_item_id as string;
        let list = stagesByWorkItem.get(wid);
        if (!list) { list = []; stagesByWorkItem.set(wid, list); }
        list.push(toStageTask(row));
      }
      const workItems = rawItems.map(item => ({ ...item, stages: stagesByWorkItem.get(item.id) ?? [] }));
      return { seq, workItems };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  /** 已分配过的最大事件序号（取自 AUTOINCREMENT 计数，清理旧事件后也不回退） */
  latestEventSeq(): number {
    const row = this.stmt("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** 仍保留的最小事件序号；没有事件时返回 undefined */
  oldestEventSeq(): number | undefined {
    const row = this.stmt('SELECT MIN(seq) AS seq FROM events').get() as { seq: number | null };
    return row.seq ?? undefined;
  }

  /** 读取 seq 之后的事件（不含 seq），一次最多 limit 条，供 SSE 分批补发 */
  listEventsAfter(seq: number, limit = 500): TaskEvent[] {
    const rows = this.stmt('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit) as Row[];
    return rows.map(row => ({
      seq: row.seq as number,
      type: row.type as TaskEventType,
      createdAt: row.created_at as string,
      payload: JSON.parse(row.payload as string),
    }) as TaskEvent);
  }

  /**
   * 某个工作项的最近 limit 条事件，按序号升序返回：工作项本身、阶段、越界请求、门禁、产品产物，以及准入它的候选。
   * 事件内容里都带着所属工作项 id，按 JSON 字段筛选；事件表受保留数限制，最多上万行，整表扫描可以接受。
   */
  listWorkItemEvents(workItemId: string, limit = 2000): TaskEvent[] {
    const rows = this.stmt(`
      SELECT * FROM events
      WHERE COALESCE(
        json_extract(payload, '$.workItem.id'),
        json_extract(payload, '$.workItemId'),
        json_extract(payload, '$.stageTask.workItemId'),
        json_extract(payload, '$.escalation.workItemId'),
        json_extract(payload, '$.gate.workItemId'),
        json_extract(payload, '$.artifact.workItemId'),
        json_extract(payload, '$.candidate.workItemId'),
        json_extract(payload, '$.instruction.workItemId'),
        json_extract(payload, '$.action.workItemId'),
        json_extract(payload, '$.relation.targetWorkItemId')
      ) = ? OR json_extract(payload, '$.relation.sourceWorkItemId') = ?
      ORDER BY seq DESC LIMIT ?
    `).all(workItemId, workItemId, limit) as Row[];
    return rows.reverse().map(row => ({
      seq: row.seq as number,
      type: row.type as TaskEventType,
      createdAt: row.created_at as string,
      payload: JSON.parse(row.payload as string),
    }) as TaskEvent);
  }

  /** 只保留最新的 keep 条事件；返回删除条数 */
  pruneEvents(keep: number): number {
    const { changes } = this.stmt('DELETE FROM events WHERE seq <= ?').run(this.latestEventSeq() - keep);
    return Number(changes);
  }

  /**
   * 订阅「有新事件」通知：只在追加了事件的事务提交后调用，绝不在事务内调用。
   * @returns 取消订阅函数
   */
  onEvents(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 在当前事务内插入阶段：从 startSeq 起编号，第一个阶段仅当 startSeq 为 0 时就绪（其余由前序完成后解锁） */
  private insertStages(
    workItemId: string,
    startSeq: number,
    stages: StageDefinition[],
    at: string,
    firstStageStatus: 'ready' | 'blocked' = 'ready',
  ): void {
    const insert = this.stmt(`
      INSERT INTO stage_tasks (id, work_item_id, seq, stage_key, capability, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stages.forEach((stage, offset) => {
      const seq = startSeq + offset;
      insert.run(randomUUID(), workItemId, seq, stage.key, stage.capability, seq === 0 ? firstStageStatus : 'blocked', at, at);
    });
  }

  /** 在当前事务内追加一条事件 */
  private appendEvent<T extends TaskEventType>(type: T, payload: Extract<TaskEvent, { type: T }>['payload'], at: string): void {
    this.stmt('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)').run(type, JSON.stringify(payload), at);
    this.appendedInTransaction = true;
  }

  /**
   * 更新工作项状态并追加事件；进入终态时记下结束时间。必须在事务内调用。
   * 归档只适用于已结束的任务：重新进入执行（例如被重开）时同时取消归档，保证归档的任务一定已结束。
   */
  private setWorkItemStatus(id: string, status: WorkItemStatus, at: string): void {
    const ended = status === 'completed' || status === 'failed' ? at : null;
    this.stmt(`UPDATE work_items SET status = ?, ended_at = ?, updated_at = ?,
      archived_at = CASE WHEN ? IS NULL THEN NULL ELSE archived_at END WHERE id = ?`).run(status, ended, at, ended, id);
    this.appendEvent('work_item.updated', { workItem: this.getWorkItem(id)! }, at);
  }

  /** 管理员停止导致的失败：记下停止时间与原因。必须在事务内调用 */
  private stopWorkItem(id: string, reason: string, at: string): void {
    this.stmt('UPDATE work_items SET stopped_at = ?, stop_reason = ?, paused_by_instruction = NULL WHERE id = ?').run(at, reason, id);
    this.setWorkItemStatus(id, 'failed', at);
  }

  recordStewardSettingsUpdated(version: number): void {
    this.runInTransaction(() => this.appendEvent('steward.settings.updated', { version }, new Date(this.now()).toISOString()));
  }

  recordStewardChanged(area: 'messages' | 'mandates' | 'evidence' | 'dispatches' | 'decisions' | 'rework' | 'acceptance' | 'memory' | 'results' | 'attention' | 'learning' | 'directives' | 'capacity' | 'charters' | 'companion'): void {
    this.runInTransaction(() => this.appendEvent('steward.changed', { area }, new Date(this.now()).toISOString()));
  }

  /** ST-17：记录脱敏跨端成果变更事件（仅含对象标识与版本，不含正文/路径，经正向投影仅发往获准该项目的设备）。 */
  recordCompanionResultUpdated(payload: {
    hostId: string;
    resultId: string;
    projectId: string;
    workItemId: string;
    artifactVersion: string;
    resultSeq: number;
    action: 'published' | 'decided' | 'revoked';
    resolvedByScope?: 'local_admin' | 'remote_desktop' | 'mobile_cockpit';
  }): void {
    this.runInTransaction(() => this.appendEvent('companion.result.updated', payload, new Date(this.now()).toISOString()));
  }

  /** 记录驾驶舱本地项目变更事件，经 SSE 实时同步给所有已连接桌面窗口（LP-01） */
  recordCockpitProjectsUpdated(action: CockpitProjectsEventAction, projectIds: readonly string[]): void {
    const at = new Date(this.now()).toISOString();
    const uniqueIds = [...new Set(projectIds)];
    this.transaction(() => {
      this.appendEvent('cockpit.projects.updated', { action, projectIds: uniqueIds }, at);
    });
  }

  /** 记录驾驶舱本机引擎变更事件（AP-01）；若已在外部事务中则同事务写入并在最外层提交后广播 */
  recordCockpitEnginesUpdated(action: CockpitEnginesEventAction, engines: readonly string[]): void {
    const at = new Date(this.now()).toISOString();
    const uniqueEngines = [...new Set(engines)];
    this.runInTransaction(() => {
      this.appendEvent('cockpit.engines.updated', { action, engines: uniqueEngines }, at);
    });
  }

  /** 记录驾驶舱多账号池变更事件（AP-01）；若已在外部事务中则同事务写入并在最外层提交后广播 */
  recordCockpitAccountsUpdated(action: CockpitAccountsEventAction, engines: readonly string[], accountIds: readonly string[] = []): void {
    const at = new Date(this.now()).toISOString();
    const uniqueEngines = [...new Set(engines)];
    const uniqueAccounts = [...new Set(accountIds)];
    this.runInTransaction(() => {
      this.appendEvent('cockpit.accounts.updated', { action, engines: uniqueEngines, accountIds: uniqueAccounts }, at);
    });
  }

  /** 更新驾驶舱会话绑定的账号及锁定标记（AP-01 / AP-04） */
  updateWorkItemAccount(workItemId: string, accountId: string | null, pinned?: boolean, actor?: string): WorkItem | undefined {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const current = this.getWorkItem(workItemId);
      if (!current) return;
      const nextPinned = pinned !== undefined ? (pinned ? 1 : 0) : (current.accountPinned ? 1 : 0);
      this.stmt('UPDATE work_items SET account_id = ?, account_pinned = ?, updated_at = ? WHERE id = ?')
        .run(accountId, nextPinned, at, workItemId);
      const updated = this.getWorkItem(workItemId);
      if (updated) this.appendEvent('work_item.updated', { workItem: updated, ...(actor ? { actor } : {}) }, at);
    });
    return this.getWorkItem(workItemId);
  }

  /**
   * 归档或取消归档已结束的任务（可以一次多个）。归档只是从看板收起：不改变状态、不影响清理与保留。
   * 每个任务在同一事务内更新并追加 work_item.updated（看板据此收起）与 work_item.archived（时间线记下操作人）。
   * @returns changed 为本次实际变化的任务；skipped 为没有变化的任务及原因（不存在、未结束、已是目标状态）
   */
  archiveWorkItems(ids: string[], archived: boolean, actor: string): { changed: WorkItem[]; skipped: Array<{ id: string; reason: string }> } {
    const at = new Date(this.now()).toISOString();
    const changed: WorkItem[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    this.transaction(() => {
      for (const id of [...new Set(ids)]) {
        const item = this.getWorkItem(id);
        if (!item) { skipped.push({ id, reason: '任务不存在' }); continue; }
        if (item.status !== 'completed' && item.status !== 'failed') { skipped.push({ id, reason: '任务还没结束，不能归档' }); continue; }
        if (Boolean(item.archivedAt) === archived) { skipped.push({ id, reason: archived ? '已经归档' : '没有归档' }); continue; }
        const { changes } = this.stmt(`UPDATE work_items SET archived_at = ?, updated_at = ?
          WHERE id = ? AND status IN ('completed', 'failed') AND (archived_at IS NULL) = ?`).run(archived ? at : null, at, id, archived ? 1 : 0);
        if (changes !== 1) { skipped.push({ id, reason: '任务状态已变化，请刷新' }); continue; }
        const updated = this.getWorkItem(id)!;
        this.appendEvent('work_item.updated', { workItem: updated }, at);
        if (archived) stopTracking(this, id, '会话已归档', true);
        this.appendEvent('work_item.archived', { workItemId: id, archived, actor }, at);
        changed.push(updated);
      }
    });
    return { changed, skipped };
  }

  /** 统计仍存活的、以该会话为来源的转交子会话数（用于删除前提示） */
  countSessionChildHandoffs(workItemId: string): number {
    const row = this.stmt(`
      SELECT COUNT(*) AS n FROM work_items
      WHERE deleted_at IS NULL AND session_source IS NOT NULL
        AND json_extract(session_source, '$.workItemId') = ?
    `).get(workItemId) as { n: number };
    return row.n;
  }

  /**
   * 驾驶舱会话随时归档 / 取消归档：不要求先进入「待验收」；
   * 归档活跃会话时由调用方先停掉运行中进程，这里把阶段收敛到 needs_attention 并标记 archived_at，保留 worktree 与记录以便随时恢复续接。
   */
  archiveSessionWorkItem(workItemId: string, archived: boolean, actor: string): { workItem: WorkItem; changed: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { workItem: WorkItem; changed: boolean };
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item) throw new WorkItemControlError(404, '会话不存在');
      if (item.template !== 'session') throw new WorkItemControlError(409, '仅驾驶舱会话支持此归档操作');
      if (Boolean(item.archivedAt) === archived) {
        result = { workItem: item, changed: false };
        return;
      }
      const stages = this.listStageTasks(workItemId);
      if (archived) {
        for (const stage of stages) {
          if (stage.status === 'claimed' || stage.status === 'ready') {
            this.stmt(`UPDATE stage_tasks SET status = 'needs_attention', owner = NULL, lease_expires_at = NULL,
              waiting_reason = NULL, attention_reason = ?, updated_at = ? WHERE id = ?`)
              .run('会话已归档，可取消归档后继续', at, stage.id);
            this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
          }
          const failedAcc = this.stmt(`UPDATE steward_acceptances SET outcome = 'failed', error = '会话在验收落定前已归档', updated_at = ?
            WHERE stage_id = ? AND attempt = ? AND outcome = 'accepted'`).run(at, stage.id, stage.attempts);
          if (failedAcc.changes) this.appendEvent('steward.changed', { area: 'acceptance' }, at);
        }
        if (item.status === 'completed' || item.status === 'failed') {
          this.stmt('UPDATE work_items SET archived_at = ?, updated_at = ? WHERE id = ?').run(at, at, workItemId);
        } else {
          this.stmt(`UPDATE work_items SET status = 'needs_attention', ended_at = NULL, archived_at = ?, updated_at = ? WHERE id = ?`)
            .run(at, at, workItemId);
        }
      } else {
        let restoredToReady = false;
        for (const stage of stages) {
          if (stage.status === 'needs_attention' && stage.attempts === 0) {
            this.stmt(`UPDATE stage_tasks SET status = 'ready', attention_reason = NULL, waiting_reason = NULL, updated_at = ? WHERE id = ?`)
              .run(at, stage.id);
            this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
            restoredToReady = true;
          } else if (stage.status === 'needs_attention' && stage.attentionReason === '会话已归档，可取消归档后继续') {
            this.stmt(`UPDATE stage_tasks SET attention_reason = ?, updated_at = ? WHERE id = ?`)
              .run('已取消归档，可点击「接着这次会话」继续', at, stage.id);
            this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
          }
        }
        if (restoredToReady) {
          this.stmt(`UPDATE work_items SET status = 'pending', archived_at = NULL, updated_at = ? WHERE id = ?`).run(at, workItemId);
        } else {
          this.stmt('UPDATE work_items SET archived_at = NULL, updated_at = ? WHERE id = ?').run(at, workItemId);
        }
      }
      // 级联归档 / 取消归档协作子会话（Q16）
      const childRows = this.stmt('SELECT id FROM work_items WHERE parent_work_item_id = ? AND deleted_at IS NULL').all(workItemId) as Array<{ id: string }>;
      for (const child of childRows) {
        if (archived) {
          this.stmt('UPDATE work_items SET archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?').run(at, at, child.id);
        } else {
          this.stmt('UPDATE work_items SET archived_at = NULL, updated_at = ? WHERE id = ?').run(at, child.id);
        }
      }
      const updated = this.getWorkItem(workItemId)!;
      this.appendEvent('work_item.updated', { workItem: updated }, at);
      if (archived) stopTracking(this, workItemId, '会话已归档', true);
      this.appendEvent('work_item.archived', { workItemId, archived, actor }, at);
      result = { workItem: updated, changed: true };
    });
    return result;
  }

  /** 切换驾驶舱 Worktree 会话的锁定状态（豁免后台 LRU 自动卸载）；不改动 stage_tasks.updated_at */
  setWorktreePinned(workItemId: string, pinned: boolean, _actor: string): { workItem: WorkItem; changed: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { workItem: WorkItem; changed: boolean };
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item) throw new WorkItemControlError(404, '会话不存在');
      if (item.template !== 'session') throw new WorkItemControlError(409, '仅驾驶舱会话支持锁定工作区');
      if (item.workspaceMode === 'local') throw new WorkItemControlError(409, '本地模式会话不支持锁定 Worktree');
      if (Boolean(item.worktreePinned) === pinned) {
        result = { workItem: item, changed: false };
        return;
      }
      this.stmt('UPDATE work_items SET worktree_pinned = ?, updated_at = ? WHERE id = ?')
        .run(pinned ? 1 : 0, at, workItemId);
      const updated = this.getWorkItem(workItemId)!;
      this.appendEvent('work_item.updated', { workItem: updated }, at);
      result = { workItem: updated, changed: true };
    });
    return result;
  }

  /** 读取工作项生命周期元数据（含已软删除记录），供 Retention 分级清理 Git 内部引用使用 */
  getWorkItemLifecycle(id: string): {
    id: string;
    status: WorkItemStatus;
    archivedAt?: string;
    endedAt?: string;
    deletedAt?: string;
    updatedAt: string;
  } | undefined {
    const row = this.stmt('SELECT id, status, archived_at, ended_at, deleted_at, updated_at FROM work_items WHERE id = ?').get(id) as Row | undefined;
    if (!row) return undefined;
    return {
      id: row.id as string,
      status: row.status as WorkItemStatus,
      ...(row.archived_at != null ? { archivedAt: row.archived_at as string } : {}),
      ...(row.ended_at != null ? { endedAt: row.ended_at as string } : {}),
      ...(row.deleted_at != null ? { deletedAt: row.deleted_at as string } : {}),
      updatedAt: row.updated_at as string,
    };
  }

  /** 按转交 requestId 查询关联的下游工作项生命周期（含已软删除记录），供清理 refs/agent-os/handoffs/* 使用 */
  listHandoffTargetsByRequest(requestId: string): Array<{
    id: string;
    sourceWorkItemId?: string;
    sourceStageId?: string;
    status: WorkItemStatus;
    archivedAt?: string;
    endedAt?: string;
    deletedAt?: string;
    updatedAt: string;
  }> {
    const rows = this.stmt(`
      SELECT id, session_source, status, archived_at, ended_at, deleted_at, updated_at
      FROM work_items
      WHERE session_source IS NOT NULL
        AND json_extract(session_source, '$.requestId') = ?
    `).all(requestId) as Row[];
    return rows.map(row => {
      let source: SessionHandoffSource | undefined;
      try { source = JSON.parse(row.session_source as string) as SessionHandoffSource; } catch { /* ignore */ }
      return {
        id: row.id as string,
        ...(source?.workItemId ? { sourceWorkItemId: source.workItemId } : {}),
        ...(source?.stageId ? { sourceStageId: source.stageId } : {}),
        status: row.status as WorkItemStatus,
        ...(row.archived_at != null ? { archivedAt: row.archived_at as string } : {}),
        ...(row.ended_at != null ? { endedAt: row.ended_at as string } : {}),
        ...(row.deleted_at != null ? { deletedAt: row.deleted_at as string } : {}),
        updatedAt: row.updated_at as string,
      };
    });
  }

  /** 手动卸载活跃空闲会话的 Worktree 时，把已停机的 claimed 阶段收敛到 needs_attention（不归档工作项） */
  pauseSessionForWorktreeUnload(workItemId: string, reason = '工作区目录已释放，恢复工作区后可继续'): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item || item.template !== 'session') return;
      let changed = false;
      for (const stage of this.listStageTasks(workItemId)) {
        if (stage.status === 'claimed' || stage.status === 'ready') {
          this.stmt(`UPDATE stage_tasks SET status = 'needs_attention', owner = NULL, lease_expires_at = NULL,
            waiting_reason = NULL, attention_reason = ?, updated_at = ? WHERE id = ?`)
            .run(reason, at, stage.id);
          this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
          changed = true;
        }
      }
      if (changed && item.status !== 'completed' && item.status !== 'failed') {
        this.stmt(`UPDATE work_items SET status = 'needs_attention', ended_at = NULL, updated_at = ? WHERE id = ?`).run(at, workItemId);
        this.appendEvent('work_item.updated', { workItem: this.getWorkItem(workItemId)! }, at);
      }
    });
  }

  /**
   * 驾驶舱会话删除（软删除工作项，对外列表、看板、调度与介入统计完全排除；磁盘控制/日志/附件与可选 worktree 由调用方清理）。
   */
  deleteSessionWorkItem(workItemId: string, actor: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item) throw new WorkItemControlError(404, '会话不存在');
      if (item.template !== 'session') throw new WorkItemControlError(409, '仅驾驶舱会话支持删除');
      for (const stage of this.listStageTasks(workItemId)) {
        if (stage.status !== 'completed' && stage.status !== 'failed') {
          this.stmt(`UPDATE stage_tasks SET status = 'failed', owner = NULL, lease_expires_at = NULL,
            waiting_reason = NULL, attention_reason = NULL, error = '会话已删除', updated_at = ? WHERE id = ?`)
            .run(at, stage.id);
        }
      }
      this.stmt(`UPDATE work_items SET deleted_at = ?, updated_at = ?,
        status = CASE WHEN status IN ('completed', 'failed') THEN status ELSE 'failed' END,
        ended_at = COALESCE(ended_at, ?) WHERE id = ?`).run(at, at, at, workItemId);
      this.stmt(`DELETE FROM cleanup_tasks WHERE work_item_id = ? AND status = 'pending'`).run(workItemId);
      // 级联软删除所有协作子会话（Q16）
      const childIds = this.stmt('SELECT id FROM work_items WHERE parent_work_item_id = ? AND deleted_at IS NULL').all(workItemId) as Array<{ id: string }>;
      for (const child of childIds) {
        for (const cStage of this.listStageTasks(child.id)) {
          if (cStage.status !== 'completed' && cStage.status !== 'failed') {
            this.stmt(`UPDATE stage_tasks SET status = 'failed', owner = NULL, lease_expires_at = NULL,
              waiting_reason = NULL, attention_reason = NULL, error = '父会话已删除', updated_at = ? WHERE id = ?`)
              .run(at, cStage.id);
          }
        }
        this.stmt(`UPDATE work_items SET deleted_at = ?, updated_at = ?,
          status = CASE WHEN status IN ('completed', 'failed') THEN status ELSE 'failed' END,
          ended_at = COALESCE(ended_at, ?) WHERE id = ?`).run(at, at, at, child.id);
      }
      stopTracking(this, workItemId, '会话已删除', true);
      this.appendEvent('work_item.deleted', { workItemId, actor }, at);
    });
  }

  // ===== 驾驶舱三引擎自主协作与子会话委派存储（CD-01） =====

  /** 在 SQLite 事务内原子读取最新协作配置并应用增量 PATCH，避免多标签/并发请求互相覆盖无关字段 */
  patchWorkItemCollaboration(
    workItemId: string,
    patch: Omit<CollaborationSettings, 'allowedAgentIds'> & {
      enabled?: boolean;
      strategy?: CollaborationStrategy;
      strategyScope?: CollaborationStrategyScope;
      returnAfterTurn?: CollaborationReturnTarget | null;
      reviewers?: CollaborationReviewerSpec[] | null;
      allowedAgentIds?: string[] | null;
      maxDelegationsPerChain?: number;
      maxParallelReadonly?: number;
      longRunRemindMinutes?: number;
    },
    actor?: string,
  ): { previous: SessionCollaborationPolicy; policy: SessionCollaborationPolicy; updated: WorkItem } {
    const at = new Date(this.now()).toISOString();
    let previous!: SessionCollaborationPolicy;
    let normalized!: SessionCollaborationPolicy;
    let updated!: WorkItem;
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item) throw new WorkItemControlError(404, '会话不存在');
      if (item.template !== 'session' || item.parentWorkItemId) {
        throw new WorkItemControlError(409, '仅本机驾驶舱主会话支持配置协作策略');
      }
      previous = normalizeCollaborationPolicy(item.collaboration);
      const v3 = patch.version === 3;
      if (previous.version === 3 && !v3) throw new WorkItemControlError(409, '请升级客户端后再修改自主协作策略');
      if (v3 && (patch.revision ?? 0) !== (previous.revision ?? 0)) throw new WorkItemControlError(409, '协作策略已更新，请刷新后重试');
      const nextLifecycleMode = patch.lifecycleMode !== undefined ? patch.lifecycleMode : previous.lifecycleMode;
      const isFullCycle = nextLifecycleMode === 'full_cycle';
      const hadFullCycle = previous.lifecycleMode === 'full_cycle';
      const processEnabled = isFullCycle
        ? true
        : (patch.processEnabled ?? patch.enabled ?? previous.processEnabled ?? (previous.enabled && previous.strategy === 'auto'));
      const nextStrategy = patch.strategy ?? (previous.enabled ? previous.strategy : 'auto');
      const nextEnabled = isFullCycle ? true : (v3 ? processEnabled || nextStrategy !== 'auto' : patch.enabled ?? previous.enabled);
      const hasScopedStrategy = nextEnabled && nextStrategy !== 'auto';
      const hadScopedStrategy = previous.enabled && previous.strategy !== 'auto';
      const nextStrategyScope: CollaborationStrategyScope | undefined = !hasScopedStrategy
        ? undefined
        : patch.strategyScope !== undefined
          ? patch.strategyScope
          : hadScopedStrategy && previous.strategyScope
            ? previous.strategyScope
            : 'turn';
      const nextLifecycleScope: CollaborationStrategyScope | undefined = !isFullCycle
        ? undefined
        : patch.lifecycleScope !== undefined
          ? patch.lifecycleScope
          : hadFullCycle && previous.lifecycleScope
            ? previous.lifecycleScope
            : 'turn';
      const strategySwitchedOn = hasScopedStrategy
        && (!previous.enabled || previous.strategy !== nextStrategy || previous.strategyScope !== nextStrategyScope || !previous.strategyActivatedAt);
      const nextStrategyActivatedAt = !hasScopedStrategy
        ? undefined
        : strategySwitchedOn
          ? at
          : previous.strategyActivatedAt;
      const needsTurnReturn = (hasScopedStrategy && nextStrategyScope === 'turn') || (isFullCycle && nextLifecycleScope === 'turn');
      const hadTurnReturn = (hadScopedStrategy && previous.strategyScope === 'turn') || (hadFullCycle && previous.lifecycleScope === 'turn');
      const nextReturnAfterTurn: CollaborationReturnTarget | undefined = !needsTurnReturn
        ? undefined
        : patch.returnAfterTurn !== undefined
          ? (patch.returnAfterTurn ?? undefined)
          : hadTurnReturn && previous.returnAfterTurn
            ? previous.returnAfterTurn
            : {
                enabled: previous.enabled,
                strategy: previous.enabled ? previous.strategy : 'auto',
                strategyScope: previous.strategyScope,
                reviewers: previous.reviewers,
                ...(previous.lifecycleMode ? { lifecycleMode: previous.lifecycleMode, lifecycleScope: previous.lifecycleScope } : {}),
              };
      const rearmStrategyTurn = hasScopedStrategy && nextStrategyScope === 'turn'
        && (!hadScopedStrategy || previous.strategyScope !== 'turn' || previous.strategy !== nextStrategy || patch.strategyScope === 'turn' || (v3 && patch.reviewers !== undefined));
      const rearmLifecycleTurn = isFullCycle && nextLifecycleScope === 'turn'
        && (!hadFullCycle || previous.lifecycleScope !== 'turn' || patch.lifecycleScope === 'turn');
      const nextTurnBinding = needsTurnReturn && !rearmStrategyTurn && !rearmLifecycleTurn
        ? previous.turnBinding
        : undefined;
      normalized = normalizeCollaborationPolicy({
        ...previous,
        ...(v3 ? { version: 3 as const, processEnabled, revision: (previous.revision ?? 0) + 1,
          preferredRoutes: patch.preferredRoutes ?? previous.preferredRoutes, allowedRoutes: patch.allowedRoutes ?? previous.allowedRoutes,
          excludedAgentIds: patch.excludedAgentIds ?? previous.excludedAgentIds,
          confirmation: patch.confirmation ?? previous.confirmation, confirmModels: patch.confirmModels ?? previous.confirmModels,
          relayLimit: patch.relayLimit ?? previous.relayLimit, maxRecoveries: patch.maxRecoveries ?? previous.maxRecoveries,
        } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        strategy: nextStrategy,
        strategyScope: nextStrategyScope,
        lifecycleMode: nextLifecycleMode,
        lifecycleScope: nextLifecycleScope,
        ...(patch.planApprovalPolicy !== undefined ? { planApprovalPolicy: patch.planApprovalPolicy } : {}),
        ...(patch.planChallengeRequired !== undefined ? { planChallengeRequired: patch.planChallengeRequired } : {}),
        ...(patch.highRiskTriggers !== undefined ? { highRiskTriggers: patch.highRiskTriggers } : {}),
        ...(patch.deliveryAction !== undefined ? { deliveryAction: patch.deliveryAction } : {}),
        ...(patch.allowPlanWriteDelegation !== undefined ? { allowPlanWriteDelegation: patch.allowPlanWriteDelegation } : {}),
        returnAfterTurn: nextReturnAfterTurn,
        turnBinding: nextTurnBinding,
        ...(patch.reviewers !== undefined ? { reviewers: patch.reviewers ?? undefined } : {}),
        ...(patch.allowedAgentIds !== undefined ? { allowedAgentIds: patch.allowedAgentIds ?? undefined } : {}),
        ...(patch.maxDelegationsPerChain !== undefined ? { maxDelegationsPerChain: patch.maxDelegationsPerChain } : {}),
        ...(patch.maxParallelReadonly !== undefined ? { maxParallelReadonly: patch.maxParallelReadonly } : {}),
        ...(patch.longRunRemindMinutes !== undefined ? { longRunRemindMinutes: patch.longRunRemindMinutes } : {}),
        strategyActivatedAt: nextStrategyActivatedAt,
      }, { defaultStrategyScope: 'turn' });
      this.stmt('UPDATE work_items SET collaboration_json = ? WHERE id = ?')
        .run(JSON.stringify(normalized), workItemId);
      const latestChain = this.stmt('SELECT chain_id, used_count, max_limit FROM session_collaboration_chains WHERE parent_work_item_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(workItemId) as { chain_id: string; used_count: number; max_limit: number } | undefined;
      if (latestChain && latestChain.max_limit !== normalized.maxDelegationsPerChain) {
        this.stmt('UPDATE session_collaboration_chains SET max_limit = ?, updated_at = ? WHERE chain_id = ?')
          .run(Math.max(latestChain.used_count, normalized.maxDelegationsPerChain), at, latestChain.chain_id);
      }
      updated = this.getWorkItem(workItemId)!;
      this.appendEvent('work_item.updated', { workItem: updated, collaborationOnly: true, ...(actor ? { actor } : {}) }, at);
    });
    return { previous, policy: normalized, updated };
  }

  /** 将「仅本轮」协作策略绑定至已发送的父轮次，防止未发送前误回退并支持核心重启后幂等还原（CD2-01） */
  bindCollaborationTurn(
    workItemId: string,
    binding: { attempt: number; roundNumber: number },
  ): SessionCollaborationPolicy | undefined {
    let nextPolicy: SessionCollaborationPolicy | undefined;
    this.transaction(() => {
      nextPolicy = this.bindCollaborationTurnInTx(workItemId, binding);
    });
    return nextPolicy;
  }

  private bindCollaborationTurnInTx(workItemId: string, binding: { attempt: number; roundNumber: number }) {
    const item = this.getWorkItem(workItemId);
    if (!item || item.template !== 'session' || item.parentWorkItemId) return;
    const current = normalizeCollaborationPolicy(item.collaboration);
    const hasTurnStrategy = current.enabled && current.strategy !== 'auto' && current.strategyScope === 'turn';
    const hasTurnLifecycle = current.enabled && current.lifecycleMode === 'full_cycle' && current.lifecycleScope === 'turn';
    if (!hasTurnStrategy && !hasTurnLifecycle) return;
    const bound = current.turnBinding;
    if (bound && (current.version === 3 || (bound.attempt === binding.attempt && bound.roundNumber === binding.roundNumber))) return current;
    const normalized = normalizeCollaborationPolicy({
      ...current,
      turnBinding: {
        attempt: Math.max(1, Math.trunc(binding.attempt)),
        roundNumber: Math.max(1, Math.trunc(binding.roundNumber)),
        consumedAt: new Date(this.now()).toISOString(),
      },
    });
    this.stmt('UPDATE work_items SET collaboration_json = ? WHERE id = ?').run(JSON.stringify(normalized), workItemId);
    return normalized;
  }

  /** 单轮协作闭环结束后原子还原至 returnAfterTurn 底盘状态，并推送 collaborationOnly 事件（CD2-01） */
  revertCollaborationAfterTurn(
    workItemId: string,
    actor = 'core',
    opts: { onlyIfBound?: boolean } = {},
  ): { reverted: boolean; policy?: SessionCollaborationPolicy; updated?: WorkItem } {
    const at = new Date(this.now()).toISOString();
    let reverted = false;
    let nextPolicy: SessionCollaborationPolicy | undefined;
    let updated: WorkItem | undefined;
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item || item.template !== 'session' || item.parentWorkItemId) return;
      const current = normalizeCollaborationPolicy(item.collaboration);
      const hasTurnStrategy = current.enabled && current.strategy !== 'auto' && current.strategyScope === 'turn';
      const hasTurnLifecycle = current.enabled && current.lifecycleMode === 'full_cycle' && current.lifecycleScope === 'turn';
      if (!hasTurnStrategy && !hasTurnLifecycle) return;
      if (opts.onlyIfBound !== false && !current.turnBinding) return;
      const target = current.returnAfterTurn ?? { enabled: true, strategy: 'auto' as CollaborationStrategy };
      const nextStrategy = hasTurnStrategy ? (target.enabled ? target.strategy : 'auto') : current.strategy;
      const nextStrategyScope = hasTurnStrategy ? target.strategyScope : current.strategyScope;
      const nextLifecycleMode = hasTurnLifecycle ? (target.lifecycleMode ?? 'standard') : current.lifecycleMode;
      const nextLifecycleScope = hasTurnLifecycle ? target.lifecycleScope : current.lifecycleScope;
      const nextEnabled = nextLifecycleMode === 'full_cycle' ? true : (hasTurnStrategy ? target.enabled : current.enabled);
      const normalized = normalizeCollaborationPolicy({
        ...current,
        enabled: nextEnabled,
        processEnabled: nextLifecycleMode === 'full_cycle' ? true : (hasTurnLifecycle && !hasTurnStrategy ? (target.enabled || current.processEnabled) : current.processEnabled),
        strategy: nextStrategy,
        strategyScope: nextStrategyScope,
        lifecycleMode: nextLifecycleMode,
        lifecycleScope: nextLifecycleScope,
        // 旧版自动模式同时用 reviewers 保存手动补派偏好；单轮结束不能清掉它。
        reviewers: hasTurnStrategy
          ? (target.reviewers ?? (current.version !== 3 && target.strategy === 'auto' ? current.reviewers : undefined))
          : current.reviewers,
        ...(current.version === 3 ? { revision: current.revision! + 1 } : {}),
        returnAfterTurn: undefined,
        turnBinding: undefined,
        strategyActivatedAt: hasTurnStrategy ? undefined : current.strategyActivatedAt,
      });
      this.stmt('UPDATE work_items SET collaboration_json = ? WHERE id = ?')
        .run(JSON.stringify(normalized), workItemId);
      updated = this.getWorkItem(workItemId)!;
      this.appendEvent('work_item.updated', { workItem: updated, collaborationOnly: true, actor }, at);
      nextPolicy = normalized;
      reverted = true;
    });
    return { reverted, ...(nextPolicy ? { policy: nextPolicy } : {}), ...(updated ? { updated } : {}) };
  }

  /** 列出所有存在已绑定单轮协作策略（turnBinding）的主会话，供核心重启幂等还原 */
  listWorkItemsWithBoundCollaborationTurn(): WorkItem[] {
    const rows = this.stmt(
      `SELECT * FROM work_items
       WHERE deleted_at IS NULL
         AND archived_at IS NULL
         AND parent_work_item_id IS NULL
         AND template = 'session'
         AND collaboration_json LIKE '%"turnBinding"%'`,
    ).all() as Row[];
    return rows.map(toWorkItem).filter(wi => Boolean(
      wi.collaboration?.turnBinding && (
        wi.collaboration.strategyScope === 'turn'
        || wi.collaboration.lifecycleScope === 'turn'
      ),
    ));
  }

  updateWorkItemCollaboration(workItemId: string, policy: SessionCollaborationPolicy, actor?: string): WorkItem {
    const at = new Date(this.now()).toISOString();
    const normalized = normalizeCollaborationPolicy(policy);
    let updated!: WorkItem;
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item) throw new WorkItemControlError(404, '会话不存在');
      if (item.template !== 'session' || item.parentWorkItemId) {
        throw new WorkItemControlError(409, '仅本机驾驶舱主会话支持配置协作策略');
      }
      // 仅更新协作策略 JSON，不扰动 work_items.updated_at，避免会话列表跳序与 SSE 退化为全量快照
      this.stmt('UPDATE work_items SET collaboration_json = ? WHERE id = ?')
        .run(JSON.stringify(normalized), workItemId);
      // 同步调整活跃链上限（允许调高或调低，但不低于当前已用次数）
      const latestChain = this.stmt('SELECT chain_id, used_count, max_limit FROM session_collaboration_chains WHERE parent_work_item_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(workItemId) as { chain_id: string; used_count: number; max_limit: number } | undefined;
      if (latestChain && latestChain.max_limit !== normalized.maxDelegationsPerChain) {
        this.stmt('UPDATE session_collaboration_chains SET max_limit = ?, updated_at = ? WHERE chain_id = ?')
          .run(Math.max(latestChain.used_count, normalized.maxDelegationsPerChain), at, latestChain.chain_id);
      }
      updated = this.getWorkItem(workItemId)!;
      this.appendEvent('work_item.updated', { workItem: updated, collaborationOnly: true, ...(actor ? { actor } : {}) }, at);
    });
    return updated;
  }

  setChainDirective(id: string, directive: DelegationChainState['directive']): void {
    this.stmt('UPDATE session_collaboration_chains SET directive_json=? WHERE chain_id=?').run(JSON.stringify(directive ?? {}), id);
  }

  /** 在创建或改派事务内占用「下一次」。并发的后续任务读到的是已占用后的新策略。 */
  private claimPreconfirmation(parent: WorkItem, task: CollaborationTask): boolean {
    const p = normalizeCollaborationPolicy(parent.collaboration);
    if (p.version !== 3 || p.revision !== task.policyRevision) throw new WorkItemControlError(409, '策略已变更，请重新选择组合');
    if (p.confirmation === 'next') {
      task.policyRevision++;
      this.stmt('UPDATE work_items SET collaboration_json=? WHERE id=?')
        .run(JSON.stringify({ ...p, confirmation: 'never', revision: task.policyRevision }), parent.id);
    }
    return confirmRoute(p, task.route);
  }

  private gateDelegationStart(parent: WorkItem, start: DelegationStart) {
    const policy = normalizeCollaborationPolicy(parent.collaboration);
    const gate = start.task && this.claimPreconfirmation(parent, start.task);
    const chain = start.mode === 'write' && policy.lifecycleMode === 'full_cycle'
      ? this.getLatestDelegationChain(parent.id) : undefined;
    const { pending, ...state } = decideDelegationStart({ ...start, explicit: gate || start.explicit }, policy,
      chain && this.getCollaborationLifecycle(chain.chainId));
    if (start.task) Object.assign(start.task, state);
    return { pending, state };
  }

  /** 无版本号的旧客户端仍使用原审批接口，不把授权元数据当做 v3 任务单。 */
  private writeLegacyStart(id: string, state: NonNullable<DelegationRecord['legacyStart']>): void {
    const value = state.writePlan || state.waitingForWritePermission ? JSON.stringify({ legacyStart: state }) : null;
    this.stmt('UPDATE session_delegations SET task_json=? WHERE id=?').run(value, id);
  }

  private writeTask(id: string, task: CollaborationTask): void {
    this.stmt('UPDATE session_delegations SET task_json=? WHERE id=?').run(JSON.stringify(task), id);
  }

  private archiveAttempt(d: DelegationRecord): void {
    const t = d.task!;
    this.stmt('INSERT INTO collaboration_attempts VALUES(?, ?, ?, ?, ?)')
      .run(d.id, t.runNo, t.attemptNo, d.chainId, JSON.stringify(d));
  }

  delegationHistory(id: string): AttemptRecord[] {
    const rows = this.stmt('SELECT record_json FROM collaboration_attempts WHERE delegation_id=? ORDER BY run_no,attempt_no').all(id);
    const current = this.getDelegation(id);
    return [...rows.map(row => JSON.parse(String(row.record_json)) as AttemptRecord), ...(current?.task ? [current as AttemptRecord] : [])];
  }

  chainAttempts(id: string): AttemptRecord[] {
    return this.stmt('SELECT record_json FROM collaboration_attempts WHERE chain_id=?').all(id)
      .map(row => JSON.parse(String(row.record_json)) as AttemptRecord);
  }

  controlLog(id: string) {
    return this.stmt('SELECT actor,created_at,command_json FROM collaboration_controls WHERE delegation_id=? ORDER BY rowid').all(id)
      .map(r => ({ actor: String(r.actor), at: String(r.created_at), command: JSON.parse(String(r.command_json)) as TaskCommand }));
  }

  /** 读取自主协作全局/项目默认策略（按 project:<id> → global 级联回退） */
  getCollaborationDefault(projectId?: string): StoredCollaborationDefault | undefined {
    return readCollaborationDefaultFromDb(this.db, projectId);
  }

  /** 读取一组驾驶舱项目的项目级默认策略覆盖 */
  listProjectCollaborationDefaults(projectIds: readonly string[]): Record<string, SessionCollaborationPolicy> {
    return listProjectCollaborationDefaultsFromDb(this.db, projectIds);
  }

  /** 持久化自主协作全局或项目默认策略（清洗单轮复核与运行时字段，同事务落审计事件） */
  saveCollaborationDefault(
    policy: Partial<SessionCollaborationPolicy>,
    options: { scope?: CollaborationDefaultScope; projectId?: string; actor?: string } = {},
  ): SessionCollaborationPolicy {
    let saved!: SessionCollaborationPolicy;
    this.transaction(() => {
      const at = new Date(this.now()).toISOString();
      const scope = options.scope ?? 'global';
      saved = writeCollaborationDefaultToDb(this.db, policy, {
        scope,
        projectId: options.projectId,
        updatedAt: at,
      });
      this.appendEvent('collaboration_defaults.updated', {
        scope,
        ...(scope === 'project' && options.projectId ? { projectId: options.projectId } : {}),
        ...(options.actor ? { actor: options.actor } : {}),
      }, at);
    });
    return saved;
  }

  controlResult(id: string, cmd: TaskCommand): DelegationRecord | undefined {
    const row = this.stmt('SELECT result_json, command_json FROM collaboration_controls WHERE delegation_id=? AND request_id=?').get(id, cmd.requestId);
    if (row && row.command_json !== JSON.stringify(cmd)) throw new WorkItemControlError(409, '操作标识已用于其他请求');
    // 控制操作可能在首次响应前继续完成 launch/settle。重放同一 requestId 时返回当前投影，
    // 保留幂等性，也避免把过期的 queued 状态误报成仍在排队。
    return row ? this.getDelegation(id) ?? JSON.parse(String(row.result_json)) : undefined;
  }

  /** 让控制权、尝试指针、预算和幂等操作日志在同一个 SQLite 提交中可见。 */
  commitControl(id: string, cmd: TaskCommand, actor: string, next: CollaborationTask,
    replacement?: { prompt: string; beforeTree?: string; permission: UnifiedCockpitPermissionMode; automatic: boolean },
  ): DelegationRecord {
    const at = new Date(this.now()).toISOString();
    let result!: DelegationRecord;
    this.transaction(() => {
      const prior = this.controlResult(id, cmd);
      if (prior) { result = prior; return; }
      const d = this.getDelegation(id);
      const t = d?.task;
      if (!d || !t || t.revision !== cmd.revision || t.runNo !== cmd.runNo || t.attemptNo !== cmd.attemptNo)
        throw new WorkItemControlError(409, '任务已变化，请刷新后操作');
      const parent = this.getWorkItem(d.parentWorkItemId)!;
      next.revision = t.revision + 1;
      if (replacement) {
        const others = this.listActiveDelegations(parent.id).filter(other => other.id !== id);
        if (others.some(other => other.mode === 'write' || d.mode === 'write') || others.length >= parent.collaboration!.maxParallelReadonly)
          throw new WorkItemControlError(409, '工作区有其他任务，请等待空闲后再试');
        if (!t.stopped && d.startApprovalStatus !== 'pending') throw new WorkItemControlError(409, '未确认原执行已停止');
        if (replacement.automatic && (t.owner === 'user' || t.relayStopped || !t.safeToRepeat || t.recoveries >= parent.collaboration!.maxRecoveries!))
          throw new WorkItemControlError(409, '自动接力条件已变化');
        const { pending } = this.gateDelegationStart(parent, {
          task: next, mode: d.mode, permission: replacement.permission, previous: d, chainId: d.chainId,
        });
        // 委派在接力期间仍持有运行锁，但归档的是刚结束的单次执行。
        this.archiveAttempt({ ...d, status: d.faultKind ? 'failed' : 'cancelled', finishedAt: d.finishedAt ?? at,
          task: { ...t, stopping: false, hold: undefined, stopped: true } });
        this.stopChildDelegationWorkItemInTx(d.childWorkItemId, '本次执行已结束', at);
        const route = next.route;
        const child = this.insertWorkItem({ projectId: parent.projectId, parentWorkItemId: parent.id, template: 'session',
          title: d.title, goal: replacement.prompt, requestedAgents: { develop: route.agentId },
          accountId: route.accountId, accountPinned: !!route.accountId, model: route.model, effort: route.effort,
          workspaceMode: parent.workspaceMode ?? 'local', permissionMode: replacement.permission,
        }, at, undefined, { initialStageStatus: pending ? 'blocked' : 'ready' });
        next.attemptNo = t.attemptNo + 1;
        next.recoveries = t.recoveries + Number(replacement.automatic);
        next.recoveryReserved = replacement.automatic && pending ? true : undefined;
        // target_effort 是查询时从新子会话 work_items.effort 取得的别名。
        this.stmt(`UPDATE session_delegations SET child_work_item_id=?,child_stage_id=?,target_agent_id=?,target_engine=?,target_model=?,
          effective_permission_mode=?,status=?,start_approval_status=?,start_approval_reason=NULL,started_at=NULL,finished_at=NULL,
          before_tree=?,after_tree=NULL,changed_files_count=0,readonly_breach_json=NULL,readonly_verification=NULL,
          error=NULL,conclusion=NULL,fault_kind=NULL,execution_json=NULL,long_run_reminded_at=NULL,consecutive_failures=0 WHERE id=?`)
          .run(child, this.listStageTasks(child)[0].id, route.agentId, route.engine, route.model, replacement.permission,
            pending ? 'waiting_approval' : 'queued', pending ? 'pending' : null, replacement.beforeTree ?? null, id);
      }
      this.writeTask(id, next);
      // 审批、版本号、启动状态与控制日志共用事务；任何一步拒绝都不留下可重放的成功记录。
      if (cmd.action === 'approve' || cmd.action === 'deny')
        this.resolveDelegationStartApproval(id, { allow: cmd.action === 'approve', reason: cmd.reason, actor });
      // 显式撤销已终态任务时同步结案未送达标记，避免继续阻塞唤醒或滞留停靠条（不伪装通过，审计日志与 waived 完整留痕）。
      if (cmd.action === 'waive' && !d.deliveredToParent) {
        this.stmt('UPDATE session_delegations SET delivered_to_parent = 1, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?').run(at, id);
      }
      result = this.getDelegation(id)!;
      this.stmt('INSERT INTO collaboration_controls VALUES(?, ?, ?, ?, ?, ?)').run(id, cmd.requestId, actor, at, JSON.stringify(cmd), JSON.stringify(result));
      this.appendEvent('work_item.updated', { workItem: this.getWorkItem(parent.id)!, collaborationOnly: true, actor }, at);
    });
    return result;
  }

  private toDelegationRecord(row: Row): DelegationRecord {
    const state: CollaborationTask | Pick<DelegationRecord, 'legacyStart'> | undefined =
      row.task_json ? JSON.parse(String(row.task_json)) : undefined;
    return {
      ...(state && 'route' in state ? { task: state } : state),
      id: row.id as string,
      parentWorkItemId: row.parent_work_item_id as string,
      parentStageId: row.parent_stage_id as string,
      parentAttempt: Number(row.parent_attempt),
      parentRoundNumber: Number(row.parent_round_number),
      chainId: row.chain_id as string,
      chainSeq: Number(row.chain_seq),
      depth: 1,
      childWorkItemId: row.child_work_item_id as string,
      childStageId: row.child_stage_id as string,
      targetAgentId: row.target_agent_id as string,
      targetEngine: row.target_engine as string,
      ...(row.target_model != null ? { targetModel: row.target_model as string } : {}),
      ...(row.target_effort != null ? { targetEffort: row.target_effort as string } : {}),
      ...(row.execution_json != null ? { execution: JSON.parse(row.execution_json as string) as DelegationRecord['execution'] } : {}),
      ...(row.fault_kind != null ? { faultKind: row.fault_kind as DelegationRecord['faultKind'] } : {}),
      effectivePermissionMode: row.effective_permission_mode as UnifiedCockpitPermissionMode,
      mode: row.mode as DelegationMode,
      title: row.title as string,
      instruction: row.instruction as string,
      ...(row.trigger_reason != null ? { triggerReason: row.trigger_reason as string } : {}),
      ...(row.start_approval_status != null ? { startApprovalStatus: row.start_approval_status as DelegationRecord['startApprovalStatus'] } : {}),
      ...(row.start_approval_reason != null ? { startApprovalReason: row.start_approval_reason as string } : {}),
      ...(row.focus_files_json != null ? { focusFiles: JSON.parse(row.focus_files_json as string) as string[] } : {}),
      ...(row.include_parent_context ? { includeParentContext: true } : {}),
      continuedFromRun: Number(row.continued_from_run ?? 0),
      status: row.status as DelegationStatus,
      deliveredToParent: Boolean(row.delivered_to_parent),
      ...(row.delivered_at != null ? { deliveredAt: row.delivered_at as string } : {}),
      ...(row.before_tree != null ? { beforeTree: row.before_tree as string } : {}),
      ...(row.after_tree != null ? { afterTree: row.after_tree as string } : {}),
      changedFilesCount: Number(row.changed_files_count ?? 0),
      ...(row.readonly_breach_json != null ? { readonlyBreachFiles: JSON.parse(row.readonly_breach_json as string) as string[] } : {}),
      ...(row.readonly_verification != null ? { readonlyVerification: row.readonly_verification as DelegationRecord['readonlyVerification'] } : {}),
      ...(row.conclusion != null ? { conclusion: row.conclusion as string } : {}),
      ...(row.error != null ? { error: row.error as string } : {}),
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      clientRequestId: row.client_request_id as string,
      createdAt: row.created_at as string,
      ...(row.started_at != null ? { startedAt: row.started_at as string } : {}),
      ...(row.finished_at != null ? { finishedAt: row.finished_at as string } : {}),
      ...(row.long_run_reminded_at != null ? { longRunRemindedAt: row.long_run_reminded_at as string } : {}),
    };
  }

  private toDelegationChain(row: Row): DelegationChainState {
    return {
      ...(row.directive_json ? { directive: JSON.parse(String(row.directive_json)) as DelegationChainState['directive'] } : {}),
      chainId: row.chain_id as string,
      parentWorkItemId: row.parent_work_item_id as string,
      usedCount: Number(row.used_count ?? 0),
      maxLimit: Number(row.max_limit ?? 6),
      autoResumePaused: Boolean(row.auto_resume_paused),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  getDelegation(id: string): DelegationRecord | undefined {
    const row = this.stmt('SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.id = ?').get(id) as Row | undefined;
    return row ? this.toDelegationRecord(row) : undefined;
  }

  getDelegationByChildStage(childStageId: string): DelegationRecord | undefined {
    const row = this.stmt('SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.child_stage_id = ?').get(childStageId) as Row | undefined;
    return row ? this.toDelegationRecord(row) : undefined;
  }

  getDelegationByClientRequest(parentStageId: string, clientRequestId: string): DelegationRecord | undefined {
    const row = this.stmt('SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.parent_stage_id = ? AND d.client_request_id = ?')
      .get(parentStageId, clientRequestId) as Row | undefined;
    return row ? this.toDelegationRecord(row) : undefined;
  }

  listDelegationsForParent(parentWorkItemId: string): DelegationRecord[] {
    const rows = this.stmt('SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.parent_work_item_id = ? ORDER BY d.parent_round_number ASC, COALESCE(d.started_at, d.finished_at, d.created_at) ASC, d.chain_seq ASC, d.id ASC')
      .all(parentWorkItemId) as Row[];
    return rows.map(row => this.toDelegationRecord(row));
  }

  /** 批量获取多个父会话的全部协作子任务，消除首页 N+1 查询 */
  listDelegationsByParentIds(parentWorkItemIds: readonly string[]): Map<string, DelegationRecord[]> {
    const result = new Map<string, DelegationRecord[]>();
    if (!parentWorkItemIds.length) return result;
    const CHUNK = 400;
    for (let i = 0; i < parentWorkItemIds.length; i += CHUNK) {
      const slice = parentWorkItemIds.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      const rows = this.stmt(`SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.parent_work_item_id IN (${placeholders}) ORDER BY d.parent_work_item_id ASC, d.parent_round_number ASC, COALESCE(d.started_at, d.finished_at, d.created_at) ASC, d.chain_seq ASC, d.id ASC`)
        .all(...slice) as Row[];
      for (const row of rows) {
        const pid = row.parent_work_item_id as string;
        let list = result.get(pid);
        if (!list) { list = []; result.set(pid, list); }
        list.push(this.toDelegationRecord(row));
      }
    }
    return result;
  }

  /** 批量获取多个父会话最新的协作链 */
  listLatestDelegationChainsByParentIds(parentWorkItemIds: readonly string[]): Map<string, DelegationChainState> {
    const result = new Map<string, DelegationChainState>();
    if (!parentWorkItemIds.length) return result;
    const CHUNK = 400;
    for (let i = 0; i < parentWorkItemIds.length; i += CHUNK) {
      const slice = parentWorkItemIds.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      const rows = this.stmt(`SELECT * FROM session_collaboration_chains WHERE parent_work_item_id IN (${placeholders}) ORDER BY parent_work_item_id ASC, created_at DESC, rowid DESC`)
        .all(...slice) as Row[];
      for (const row of rows) {
        const pid = row.parent_work_item_id as string;
        if (!result.has(pid)) result.set(pid, this.toDelegationChain(row));
      }
    }
    return result;
  }

  /** 批量按 chainId 获取协作链状态 */
  listDelegationChainsByIds(chainIds: readonly string[]): Map<string, DelegationChainState> {
    const result = new Map<string, DelegationChainState>();
    if (!chainIds.length) return result;
    const unique = [...new Set(chainIds)];
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      const rows = this.stmt(`SELECT * FROM session_collaboration_chains WHERE chain_id IN (${placeholders})`)
        .all(...slice) as Row[];
      for (const row of rows) {
        result.set(row.chain_id as string, this.toDelegationChain(row));
      }
    }
    return result;
  }

  listActiveDelegations(parentWorkItemId?: string): DelegationRecord[] {
    const rows = parentWorkItemId
      ? this.stmt(`SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.parent_work_item_id = ? AND d.status IN ('queued', 'running', 'waiting_approval', 'rate_limited', 'stop_unconfirmed') ORDER BY d.parent_round_number ASC, COALESCE(d.started_at, d.created_at) ASC, d.chain_seq ASC, d.id ASC`).all(parentWorkItemId) as Row[]
      : this.stmt(`SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.status IN ('queued', 'running', 'waiting_approval', 'rate_limited', 'stop_unconfirmed') ORDER BY d.parent_round_number ASC, COALESCE(d.started_at, d.created_at) ASC, d.chain_seq ASC, d.id ASC`).all() as Row[];
    return rows.map(row => this.toDelegationRecord(row));
  }

  listUndeliveredDelegations(parentWorkItemId?: string): DelegationRecord[] {
    const rows = parentWorkItemId
      ? this.stmt('SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.parent_work_item_id = ? AND d.delivered_to_parent = 0 ORDER BY d.parent_round_number ASC, COALESCE(d.started_at, d.finished_at, d.created_at) ASC, d.chain_seq ASC, d.id ASC').all(parentWorkItemId) as Row[]
      : this.stmt('SELECT d.*, cw.effort AS target_effort FROM session_delegations d LEFT JOIN work_items cw ON cw.id = d.child_work_item_id WHERE d.delivered_to_parent = 0 ORDER BY d.parent_round_number ASC, COALESCE(d.started_at, d.finished_at, d.created_at) ASC, d.chain_seq ASC, d.id ASC').all() as Row[];
    return rows.map(row => this.toDelegationRecord(row));
  }

  getDelegationChain(chainId: string): DelegationChainState | undefined {
    const row = this.stmt('SELECT * FROM session_collaboration_chains WHERE chain_id = ?').get(chainId) as Row | undefined;
    return row ? this.toDelegationChain(row) : undefined;
  }

  getLatestDelegationChain(parentWorkItemId: string): DelegationChainState | undefined {
    const row = this.stmt('SELECT * FROM session_collaboration_chains WHERE parent_work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(parentWorkItemId) as Row | undefined;
    return row ? this.toDelegationChain(row) : undefined;
  }

  private toCollaborationLifecycle(row: Row): CollaborationLifecycleState {
    return {
      chainId: row.chain_id as string,
      phase: row.phase as CollaborationLifecyclePhase,
      ...(row.plan_json ? { plan: JSON.parse(String(row.plan_json)) as CollaborationPlan } : {}),
      ...(row.delivery_json ? { deliveryReport: JSON.parse(String(row.delivery_json)) as CollaborationDeliveryReport } : {}),
      updatedAt: row.updated_at as string,
    };
  }

  getCollaborationLifecycle(chainId: string): CollaborationLifecycleState | undefined {
    const row = this.stmt('SELECT * FROM session_collaboration_lifecycles WHERE chain_id = ?')
      .get(chainId) as Row | undefined;
    return row ? this.toCollaborationLifecycle(row) : undefined;
  }

  getLatestCollaborationLifecycle(parentWorkItemId: string): CollaborationLifecycleState | undefined {
    const row = this.stmt('SELECT * FROM session_collaboration_lifecycles WHERE parent_work_item_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get(parentWorkItemId) as Row | undefined;
    return row ? this.toCollaborationLifecycle(row) : undefined;
  }

  /** 批量按 chainId 读取全流程闭环状态，消除首页侧栏 N+1 查询 */
  listCollaborationLifecyclesByChainIds(chainIds: readonly string[]): Map<string, CollaborationLifecycleState> {
    const result = new Map<string, CollaborationLifecycleState>();
    if (!chainIds.length) return result;
    const unique = [...new Set(chainIds)];
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      const rows = this.stmt(`SELECT * FROM session_collaboration_lifecycles WHERE chain_id IN (${placeholders})`)
        .all(...slice) as Row[];
      for (const row of rows) {
        result.set(row.chain_id as string, this.toCollaborationLifecycle(row));
      }
    }
    return result;
  }

  /** 事务内原子写入全流程闭环状态并同事务落盘 work_item.updated(collaborationOnly) 事件 */
  upsertCollaborationLifecycle(
    parentWorkItemId: string,
    state: CollaborationLifecycleState,
    actor?: string,
  ): CollaborationLifecycleState {
    const at = state.updatedAt || new Date(this.now()).toISOString();
    let saved!: CollaborationLifecycleState;
    this.transaction(() => {
      const parent = this.getWorkItem(parentWorkItemId);
      if (!parent) throw new WorkItemControlError(404, '父会话不存在');
      this.stmt(`
        INSERT INTO session_collaboration_lifecycles (chain_id, parent_work_item_id, phase, plan_json, delivery_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(chain_id) DO UPDATE SET
          phase = excluded.phase,
          plan_json = excluded.plan_json,
          delivery_json = excluded.delivery_json,
          updated_at = excluded.updated_at
      `).run(
        state.chainId,
        parentWorkItemId,
        state.phase,
        state.plan ? JSON.stringify(state.plan) : null,
        state.deliveryReport ? JSON.stringify(state.deliveryReport) : null,
        at,
      );
      saved = this.getCollaborationLifecycle(state.chainId)!;
      this.appendEvent('work_item.updated', { workItem: parent, collaborationOnly: true, ...(actor ? { actor } : {}) }, at);
    });
    return saved;
  }

  private toCollaborationDecision(row: Row): CollaborationDecisionNode {
    const parseJson = <T>(raw: unknown): T | undefined => {
      if (typeof raw !== 'string' || !raw) return undefined;
      try { return JSON.parse(raw) as T; } catch { return undefined; }
    };
    const agentChoices = parseJson<CollaborationAgentChoice[]>(row.agent_choices_json);
    const evidence = parseJson<string[]>(row.evidence_json);
    return {
      id: row.id as string,
      chainId: row.chain_id as string,
      parentWorkItemId: row.parent_work_item_id as string,
      roundNumber: Number(row.round_number) || 1,
      seq: Number(row.seq) || 1,
      stage: row.stage as CollaborationDecisionStage,
      decision: row.decision as string,
      ...(row.complexity ? { complexity: row.complexity as CollaborationComplexity } : {}),
      rationale: row.rationale as string,
      ...(agentChoices?.length ? { agentChoices } : {}),
      ...(evidence?.length ? { evidence } : {}),
      ...(row.delegation_id ? { delegationId: row.delegation_id as string } : {}),
      source: row.source === 'auto' ? 'auto' : 'model',
      createdAt: row.created_at as string,
    };
  }

  /** 事务内追加主 Agent 自主决策链路节点，并同事务落盘 work_item.updated(collaborationOnly) 事件 */
  appendCollaborationDecision(input: {
    id?: string;
    chainId: string;
    parentWorkItemId: string;
    roundNumber: number;
    stage: CollaborationDecisionStage;
    decision: string;
    complexity?: CollaborationComplexity;
    rationale: string;
    agentChoices?: CollaborationAgentChoice[];
    evidence?: string[];
    delegationId?: string;
    source?: 'model' | 'auto';
    createdAt?: string;
  }): CollaborationDecisionNode {
    const id = input.id || `dec_${randomUUID().slice(0, 12)}`;
    const at = input.createdAt || new Date(this.now()).toISOString();
    let saved!: CollaborationDecisionNode;
    this.transaction(() => {
      const parent = this.getWorkItem(input.parentWorkItemId);
      if (!parent) throw new WorkItemControlError(404, '父会话不存在');
      const maxRow = this.stmt(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_collaboration_decisions WHERE parent_work_item_id = ? AND chain_id = ?',
      ).get(input.parentWorkItemId, input.chainId) as { max_seq: number } | undefined;
      const seq = Number(maxRow?.max_seq ?? 0) + 1;
      const source = input.source === 'auto' ? 'auto' : 'model';
      const roundNumber = Math.max(1, Math.round(input.roundNumber || 1));
      this.stmt(`
        INSERT INTO session_collaboration_decisions (
          id, chain_id, parent_work_item_id, round_number, seq, stage, decision,
          complexity, rationale, agent_choices_json, evidence_json, delegation_id, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.chainId,
        input.parentWorkItemId,
        roundNumber,
        seq,
        input.stage,
        input.decision,
        input.complexity ?? null,
        input.rationale,
        input.agentChoices?.length ? JSON.stringify(input.agentChoices) : null,
        input.evidence?.length ? JSON.stringify(input.evidence) : null,
        input.delegationId ?? null,
        source,
        at,
      );
      const row = this.stmt('SELECT * FROM session_collaboration_decisions WHERE id = ?').get(id) as Row;
      saved = this.toCollaborationDecision(row);
      this.appendEvent('work_item.updated', { workItem: parent, collaborationOnly: true }, at);
    });
    return saved;
  }

  /** 读取父会话（或指定协作链）的自主决策链路节点（按时间与序号正序，默认上限 120 条） */
  listCollaborationDecisions(
    parentWorkItemId: string,
    opts?: { chainId?: string; limit?: number },
  ): CollaborationDecisionNode[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 120));
    const rows = opts?.chainId
      ? this.stmt(`
          SELECT * FROM (
            SELECT * FROM session_collaboration_decisions
            WHERE parent_work_item_id = ? AND chain_id = ?
            ORDER BY created_at DESC, seq DESC
            LIMIT ?
          ) ORDER BY created_at ASC, seq ASC
        `).all(parentWorkItemId, opts.chainId, limit) as Row[]
      : this.stmt(`
          SELECT * FROM (
            SELECT * FROM session_collaboration_decisions
            WHERE parent_work_item_id = ?
            ORDER BY created_at DESC, seq DESC
            LIMIT ?
          ) ORDER BY created_at ASC, seq ASC
        `).all(parentWorkItemId, limit) as Row[];
    return rows.map(r => this.toCollaborationDecision(r));
  }

  ensureDelegationChain(chainId: string, parentWorkItemId: string, maxLimit: number,
    directive?: DelegationChainState['directive'], binding?: { attempt: number; roundNumber: number },
  ): DelegationChainState {
    const at = new Date(this.now()).toISOString();
    let chain!: DelegationChainState;
    this.transaction(() => {
      const existing = this.getDelegationChain(chainId);
      if (!existing) {
        this.stmt(`
          INSERT INTO session_collaboration_chains (chain_id, parent_work_item_id, used_count, max_limit, auto_resume_paused, created_at, updated_at, directive_json)
          VALUES (?, ?, 0, ?, 0, ?, ?, ?)
        `).run(chainId, parentWorkItemId, maxLimit, at, at, directive ? JSON.stringify(directive) : null);
      }
      if (binding) this.bindCollaborationTurnInTx(parentWorkItemId, binding);
      chain = existing ?? this.getDelegationChain(chainId)!;
    });
    return chain;
  }

  extendDelegationChainLimit(chainId: string, delta: number): DelegationChainState {
    const at = new Date(this.now()).toISOString();
    let updated!: DelegationChainState;
    this.transaction(() => {
      const existing = this.getDelegationChain(chainId);
      if (!existing) throw new WorkItemControlError(404, '协作链不存在');
      const nextLimit = existing.maxLimit + Math.max(1, Math.min(50, Math.round(delta)));
      this.stmt('UPDATE session_collaboration_chains SET max_limit = ?, updated_at = ? WHERE chain_id = ?')
        .run(nextLimit, at, chainId);
      updated = this.getDelegationChain(chainId)!;
    });
    return updated;
  }

  /** 记录用户确认本链不再追加额度（仅当 chain.maxLimit <= acknowledgedLimit 时压制 limit_reached 阻塞） */
  acknowledgeDelegationChainLimit(chainId: string, limit?: number, actor = 'admin'): DelegationChainState {
    const at = new Date(this.now()).toISOString();
    let updated!: DelegationChainState;
    this.transaction(() => {
      const existing = this.getDelegationChain(chainId);
      if (!existing) throw new WorkItemControlError(404, '协作链不存在');
      const ackLimit = Math.max(existing.maxLimit, existing.directive?.acknowledgedLimit ?? 0, limit ?? 0);
      const nextDirective = { ...(existing.directive ?? {}), acknowledgedLimit: ackLimit };
      this.stmt('UPDATE session_collaboration_chains SET directive_json = ?, updated_at = ? WHERE chain_id = ?')
        .run(JSON.stringify(nextDirective), at, chainId);
      updated = this.getDelegationChain(chainId)!;
      const parent = this.getWorkItem(existing.parentWorkItemId);
      if (parent) this.appendEvent('work_item.updated', { workItem: parent, collaborationOnly: true, actor }, at);
    });
    return updated;
  }

  /**
   * 开启新协作链时，归档结案旧链中已终态失败且未送达的非强制/自主子任务，避免历史失败跨链长期悬停在新链上方。
   * 仅更新 delivered_to_parent，不删除历史记录或审计日志；强制复核/点名或仍待人工审批的任务不受影响。
   */
  archiveStaleFailedDelegationsForNewChain(parentWorkItemId: string, newChainId: string): number {
    const at = new Date(this.now()).toISOString();
    let count = 0;
    this.transaction(() => {
      const rows = this.stmt(`
        SELECT d.*, cw.effort AS target_effort
        FROM session_delegations d
        LEFT JOIN work_items cw ON cw.id = d.child_work_item_id
        WHERE d.parent_work_item_id = ?
          AND d.chain_id != ?
          AND d.delivered_to_parent = 0
          AND d.status = 'failed'
      `).all(parentWorkItemId, newChainId) as Row[];
      for (const row of rows) {
        const d = this.toDelegationRecord(row);
        if (d.task) {
          // 仅自动归档已撤销或无副作用疑点的自主辅助失败；强制复核/用户点名/人工接管/有副作用风险保留显式记录
          const canAutoArchive = Boolean(d.task.waived)
            || (d.task.origin === 'auto' && d.task.owner === 'agent' && d.mode === 'readonly' && Boolean(d.task.safeToRepeat) && !(d.readonlyBreachFiles?.length));
          if (!canAutoArchive) continue;
          const nextTask: CollaborationTask = { ...d.task, hold: undefined, stopping: false };
          this.writeTask(d.id, nextTask);
        }
        this.stmt('UPDATE session_delegations SET delivered_to_parent = 1, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?').run(at, d.id);
        count += 1;
      }
      if (count > 0) {
        const parent = this.getWorkItem(parentWorkItemId);
        if (parent) this.appendEvent('work_item.updated', { workItem: parent, collaborationOnly: true, actor: 'core' }, at);
      }
    });
    return count;
  }

  setDelegationChainPaused(chainId: string, paused: boolean): DelegationChainState {
    const at = new Date(this.now()).toISOString();
    let updated!: DelegationChainState;
    this.transaction(() => {
      const existing = this.getDelegationChain(chainId);
      if (!existing) throw new WorkItemControlError(404, '协作链不存在');
      this.stmt(`
        UPDATE session_collaboration_chains
        SET auto_resume_paused = ?, updated_at = ?
        WHERE chain_id = ?
           OR (
             parent_work_item_id = ?
             AND chain_id IN (
               SELECT DISTINCT chain_id FROM session_delegations
               WHERE parent_work_item_id = ? AND delivered_to_parent = 0
             )
           )
      `).run(paused ? 1 : 0, at, chainId, existing.parentWorkItemId, existing.parentWorkItemId);
      updated = this.getDelegationChain(chainId)!;
    });
    return updated;
  }

  /**
   * 原子创建新协作子任务：校验幂等键、链上限、并发/互斥锁，同事务创建子工作项、委派记录、链计数与 auto_delegation 记账。
   */
  createDelegationAtomic(input: {
    task?: CollaborationTask;
    id: string;
    parentWorkItemId: string;
    parentStageId: string;
    parentAttempt: number;
    parentRoundNumber: number;
    chainId: string;
    maxLimit: number;
    maxParallelReadonly: number;
    targetAgentId: string;
    targetEngine: string;
    targetModel?: string;
    targetEffort?: string;
    effectivePermissionMode: UnifiedCockpitPermissionMode;
    mode: DelegationMode;
    title: string;
    instruction: string;
    triggerReason?: string;
    subtaskId?: string;
    /** 额外的显式确认要求，不因主会话全量放开而跳过。 */
    requireStartApproval?: boolean;
    focusFiles?: string[];
    includeParentContext?: boolean;
    clientRequestId: string;
    actor: string;
    beforeTree?: string;
    childGoalPrompt: string;
  }): { delegation: DelegationRecord; chain: DelegationChainState; created: boolean; code?: string; error?: string } {
    const at = new Date(this.now()).toISOString();
    let result!: { delegation: DelegationRecord; chain: DelegationChainState; created: boolean; code?: string; error?: string };
    this.transaction(() => {
      const existing = this.getDelegationByClientRequest(input.parentStageId, input.clientRequestId);
      if (existing) {
        const chain = this.getDelegationChain(existing.chainId) ?? this.ensureDelegationChain(existing.chainId, input.parentWorkItemId, input.maxLimit);
        result = { delegation: existing, chain, created: false };
        return;
      }
      const parent = this.getWorkItem(input.parentWorkItemId);
      if (!parent || parent.template !== 'session' || parent.parentWorkItemId) {
        throw new WorkItemControlError(409, '父会话不存在或不允许嵌套委派');
      }
      let chain = this.getDelegationChain(input.chainId);
      if (!chain) {
        this.stmt(`
          INSERT INTO session_collaboration_chains (chain_id, parent_work_item_id, used_count, max_limit, auto_resume_paused, created_at, updated_at)
          VALUES (?, ?, 0, ?, 0, ?, ?)
        `).run(input.chainId, input.parentWorkItemId, input.maxLimit, at, at);
        chain = this.getDelegationChain(input.chainId)!;
      }
      if (chain.usedCount >= chain.maxLimit) {
        throw new WorkItemControlError(409, `LIMIT_REACHED:已达到本次协作上限（${chain.usedCount}/${chain.maxLimit}）`);
      }
      const active = this.listActiveDelegations(input.parentWorkItemId);
      const hasActiveWrite = active.some(d => d.mode === 'write');
      if (input.mode === 'write') {
        if (active.length > 0) {
          throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有活跃子任务，同一工作区一次只允许执行一个可写子任务');
        }
      } else {
        if (hasActiveWrite) {
          throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有可写子任务运行中，请等其结束后再派发只读校验');
        }
        if (active.length >= input.maxParallelReadonly) {
          throw new WorkItemControlError(409, `CONCURRENCY_LIMIT:同轮只读子任务并发已达上限（${input.maxParallelReadonly}）`);
        }
      }

      const { pending: requireStartApproval, state } = this.gateDelegationStart(parent, {
        task: input.task, mode: input.mode, permission: input.effectivePermissionMode, chainId: input.chainId,
        subtaskId: input.subtaskId, files: input.focusFiles, explicit: input.requireStartApproval,
        manual: !input.task && input.actor === 'admin',
      });
      const childWorkItemId = this.insertWorkItem({
        projectId: parent.projectId,
        template: 'session',
        title: input.title,
        goal: input.childGoalPrompt,
        requestedAgents: { develop: input.targetAgentId },
        permissionMode: input.effectivePermissionMode,
        ...(input.task?.route.accountId ? { accountId: input.task.route.accountId, accountPinned: true } : {}),
        ...(input.targetModel ? { model: input.targetModel } : {}),
        ...(input.targetEffort ? { effort: input.targetEffort } : {}),
        workspaceMode: parent.workspaceMode ?? 'local',
        parentWorkItemId: parent.id,
      }, at, undefined, { initialStageStatus: requireStartApproval ? 'blocked' : 'ready' });
      const childStage = this.listStageTasks(childWorkItemId)[0];
      if (!childStage) throw new WorkItemControlError(500, '未能创建协作子会话阶段');

      const nextUsed = chain.usedCount + 1;
      this.stmt('UPDATE session_collaboration_chains SET used_count = ?, updated_at = ? WHERE chain_id = ?')
        .run(nextUsed, at, chain.chainId);

      const initialStatus: DelegationStatus = requireStartApproval ? 'waiting_approval' : 'queued';
      this.stmt(`
        INSERT INTO session_delegations (
          id, parent_work_item_id, parent_stage_id, parent_attempt, parent_round_number,
          chain_id, chain_seq, depth, child_work_item_id, child_stage_id,
          target_agent_id, target_engine, target_model, effective_permission_mode,
          mode, title, instruction, trigger_reason, start_approval_status, focus_files_json, include_parent_context,
          continued_from_run, status, delivered_to_parent, before_tree,
          changed_files_count, consecutive_failures, client_request_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, 0, 0, ?, ?)
      `).run(
        input.id, input.parentWorkItemId, input.parentStageId, input.parentAttempt, input.parentRoundNumber,
        chain.chainId, nextUsed, childWorkItemId, childStage.id,
        input.targetAgentId, input.targetEngine, input.targetModel ?? null, input.effectivePermissionMode,
        input.mode, input.title, input.instruction, input.triggerReason ?? null,
        requireStartApproval ? 'pending' : null,
        input.focusFiles?.length ? JSON.stringify(input.focusFiles) : null,
        input.includeParentContext ? 1 : 0,
        initialStatus,
        input.beforeTree ?? null, input.clientRequestId, at,
      );

      if (input.task) this.writeTask(input.id, input.task);
      else if (input.mode === 'write') this.writeLegacyStart(input.id, state);
      this.insertIntervention({
        sourceKey: `auto_delegation:${input.id}:run0`,
        projectId: parent.projectId,
        workItemId: parent.id,
        stageId: input.parentStageId,
        attempt: input.parentAttempt,
        agentId: input.targetAgentId,
        category: 'auto_delegation',
        subtype: input.mode === 'write' ? 'delegate_write' : 'delegate_readonly',
        permissionMode: input.effectivePermissionMode,
        actor: input.actor,
        reason: input.title,
        createdAt: at,
      });

      const delegation = this.getDelegation(input.id)!;
      const updatedChain = this.getDelegationChain(chain.chainId)!;
      this.appendEvent('work_item.updated', { workItem: this.getWorkItem(parent.id)! }, at);
      result = { delegation, chain: updatedChain, created: true };
    });
    return result;
  }

  /**
   * 原子续接既有子会话做复检（--continue <delegationId>）。
   */
  continueDelegationAtomic(input: {
    evidence?: string;
    delegationId: string;
    parentWorkItemId: string;
    parentStageId: string;
    parentAttempt: number;
    parentRoundNumber: number;
    chainId: string;
    maxLimit: number;
    maxParallelReadonly: number;
    instruction: string;
    requestedMode?: DelegationMode;
    subtaskId?: string;
    effectivePermissionMode?: UnifiedCockpitPermissionMode;
    focusFiles?: string[];
    clientRequestId: string;
    actor: string;
    beforeTree?: string;
  }): { delegation: DelegationRecord; chain: DelegationChainState; continued: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { delegation: DelegationRecord; chain: DelegationChainState; continued: boolean };
    this.transaction(() => {
      const existing = this.getDelegation(input.delegationId);
      if (!existing || existing.parentWorkItemId !== input.parentWorkItemId) {
        throw new WorkItemControlError(404, `未找到归属本会话的协作子任务：${input.delegationId}`);
      }
      if (existing.clientRequestId === input.clientRequestId) {
        const chain = this.getDelegationChain(existing.chainId) ?? this.ensureDelegationChain(existing.chainId, input.parentWorkItemId, input.maxLimit);
        result = { delegation: existing, chain, continued: false };
        return;
      }
      if (existing.status === 'cancelled' || existing.startApprovalStatus === 'denied') {
        throw new WorkItemControlError(409, `子任务 ${existing.id} 已取消，无法续接；请重新发起新的委派`);
      }
      if (existing.status === 'queued' || existing.status === 'running' || existing.status === 'waiting_approval' || existing.status === 'rate_limited' || existing.status === 'stop_unconfirmed') {
        throw new WorkItemControlError(409, `子任务 ${existing.id} 仍在运行中，无法续接`);
      }
      if (input.requestedMode && input.requestedMode !== existing.mode) {
        throw new WorkItemControlError(409, `续接子任务不能更改读写模式（原为 ${existing.mode}，请求为 ${input.requestedMode}）`);
      }
      let chain = this.getDelegationChain(input.chainId);
      if (!chain) {
        this.stmt(`
          INSERT INTO session_collaboration_chains (chain_id, parent_work_item_id, used_count, max_limit, auto_resume_paused, created_at, updated_at)
          VALUES (?, ?, 0, ?, 0, ?, ?)
        `).run(input.chainId, input.parentWorkItemId, input.maxLimit, at, at);
        chain = this.getDelegationChain(input.chainId)!;
      }
      if (chain.usedCount >= chain.maxLimit) {
        throw new WorkItemControlError(409, `LIMIT_REACHED:已达到本次协作上限（${chain.usedCount}/${chain.maxLimit}）`);
      }
      const active = this.listActiveDelegations(input.parentWorkItemId);
      if (existing.mode === 'write') {
        if (active.length > 0) throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有活跃子任务，同一工作区一次只允许执行一个可写子任务');
      } else {
        if (active.some(d => d.mode === 'write')) throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有可写子任务运行中');
        if (active.length >= input.maxParallelReadonly) throw new WorkItemControlError(409, `CONCURRENCY_LIMIT:同轮只读子任务并发已达上限（${input.maxParallelReadonly}）`);
      }

      const nextEffectivePerm = input.effectivePermissionMode ?? existing.effectivePermissionMode;
      if (nextEffectivePerm !== existing.effectivePermissionMode) {
        this.stmt('UPDATE work_items SET permission_mode = ?, updated_at = ? WHERE id = ?')
          .run(nextEffectivePerm, at, existing.childWorkItemId);
      }

      const nextUsed = chain.usedCount + 1;
      const parent = this.getWorkItem(input.parentWorkItemId)!;
      let pending = false;
      if (existing.task) {
        this.archiveAttempt(existing);
        const task: CollaborationTask = { ...existing.task, revision: existing.task.revision + 1,
          runNo: existing.task.runNo + 1, attemptNo: 1, recoveries: 0, lastAction: '增量复检',
          findings: undefined, supplements: undefined, stopped: false, safeToRepeat: undefined, hold: undefined, lastFault: undefined,
          previousInput: existing.execution && { stageAttempt: existing.execution.stageAttempt, inputSeq: existing.execution.inputSeq },
          policyRevision: parent.collaboration!.revision!,
          evidence: input.evidence, approvedRevision: undefined };
        ({ pending } = this.gateDelegationStart(parent, {
          task, mode: existing.mode, permission: nextEffectivePerm, previous: existing,
          chainId: input.chainId, subtaskId: input.subtaskId, files: input.focusFiles,
        }));
        this.writeTask(existing.id, task);
      } else if (existing.mode === 'write') {
        const gate = this.gateDelegationStart(parent, {
          mode: existing.mode, permission: nextEffectivePerm, previous: existing, chainId: input.chainId,
          subtaskId: input.subtaskId, files: input.focusFiles,
        });
        pending = gate.pending;
        this.writeLegacyStart(existing.id, gate.state);
      }
      const nextRun = existing.continuedFromRun + 1;
      const resetFailures = chain.chainId !== existing.chainId ? 0 : existing.consecutiveFailures;
      this.stmt('UPDATE session_collaboration_chains SET used_count = ?, updated_at = ? WHERE chain_id = ?')
        .run(nextUsed, at, chain.chainId);
      this.stmt(`
        UPDATE session_delegations
        SET parent_attempt = ?, parent_round_number = ?, chain_id = ?, chain_seq = ?,
            effective_permission_mode = ?, instruction = ?, focus_files_json = ?, continued_from_run = ?,
            status = ?, start_approval_status = ?, start_approval_reason = NULL, delivered_to_parent = 0, delivered_at = NULL,
            before_tree = ?, after_tree = NULL, changed_files_count = 0, readonly_breach_json = NULL, readonly_verification = NULL,
            conclusion = NULL, error = NULL, execution_json = NULL, fault_kind = NULL,
            consecutive_failures = ?, started_at = NULL, finished_at = NULL, long_run_reminded_at = NULL,
            client_request_id = ?
        WHERE id = ?
      `).run(
        input.parentAttempt, input.parentRoundNumber, chain.chainId, nextUsed,
        nextEffectivePerm, input.instruction, input.focusFiles?.length ? JSON.stringify(input.focusFiles) : existing.focusFiles ? JSON.stringify(existing.focusFiles) : null,
        nextRun, pending ? 'waiting_approval' : 'queued', pending ? 'pending' : null,
        input.beforeTree ?? null, resetFailures, input.clientRequestId, existing.id,
      );

      this.insertIntervention({
        sourceKey: `auto_delegation:${existing.id}:run${nextRun}`,
        projectId: parent.projectId,
        workItemId: parent.id,
        stageId: input.parentStageId,
        attempt: input.parentAttempt,
        agentId: existing.targetAgentId,
        category: 'auto_delegation',
        subtype: 'delegate_continue',
        permissionMode: nextEffectivePerm,
        actor: input.actor,
        reason: `复检 #${nextRun}：${existing.title}`,
        createdAt: at,
      });

      const updated = this.getDelegation(existing.id)!;
      const updatedChain = this.getDelegationChain(chain.chainId)!;
      this.appendEvent('work_item.updated', { workItem: parent }, at);
      result = { delegation: updated, chain: updatedChain, continued: true };
    });
    return result;
  }

  /**
   * 原子改派限流/失败/已取消子任务至新 Agent：同事务校验互斥锁、作废旧记录并创建替代子任务，不额外扣减单链额度。
   */
  reassignDelegationAtomic(input: {
    previousDelegationId: string;
    newDelegationId: string;
    parentWorkItemId: string;
    parentStageId: string;
    parentAttempt: number;
    parentRoundNumber?: number;
    maxLimit: number;
    maxParallelReadonly: number;
    targetAgentId: string;
    targetEngine: string;
    targetModel?: string;
    targetEffort?: string;
    effectivePermissionMode: UnifiedCockpitPermissionMode;
    cancelReason: string;
    clientRequestId: string;
    actor: string;
    beforeTree?: string;
    childGoalPrompt: string;
  }): { previous: DelegationRecord; delegation: DelegationRecord; chain: DelegationChainState } {
    const at = new Date(this.now()).toISOString();
    let result!: { previous: DelegationRecord; delegation: DelegationRecord; chain: DelegationChainState };
    this.transaction(() => {
      const prev = this.getDelegation(input.previousDelegationId);
      if (!prev || prev.parentWorkItemId !== input.parentWorkItemId) {
        throw new WorkItemControlError(404, '协作子任务不存在');
      }
      if (prev.status !== 'rate_limited' && prev.status !== 'failed' && prev.status !== 'cancelled') {
        throw new WorkItemControlError(409, '仅限流暂停、失败或已取消的子任务支持一键改派');
      }
      const parent = this.getWorkItem(input.parentWorkItemId);
      if (!parent || parent.template !== 'session' || parent.parentWorkItemId) {
        throw new WorkItemControlError(409, '父会话不存在或不允许嵌套委派');
      }
      const otherActive = this.listActiveDelegations(input.parentWorkItemId).filter(d => d.id !== prev.id);
      if (prev.mode === 'write') {
        if (otherActive.length > 0) {
          throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有活跃子任务，同一工作区一次只允许执行一个可写子任务');
        }
      } else {
        if (otherActive.some(d => d.mode === 'write')) {
          throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有可写子任务运行中，请等其结束后再派发只读校验');
        }
        if (otherActive.length >= input.maxParallelReadonly) {
          throw new WorkItemControlError(409, `CONCURRENCY_LIMIT:同轮只读子任务并发已达上限（${input.maxParallelReadonly}）`);
        }
      }

      let chain = this.getDelegationChain(prev.chainId);
      if (!chain) {
        this.stmt(`
          INSERT INTO session_collaboration_chains (chain_id, parent_work_item_id, used_count, max_limit, auto_resume_paused, created_at, updated_at)
          VALUES (?, ?, 1, ?, 0, ?, ?)
        `).run(prev.chainId, input.parentWorkItemId, input.maxLimit, at, at);
        chain = this.getDelegationChain(prev.chainId)!;
      }

      const { pending, state } = this.gateDelegationStart(parent, {
        mode: prev.mode, permission: input.effectivePermissionMode, previous: prev, chainId: prev.chainId, manual: true,
      });
      this.stmt(`
        UPDATE session_delegations
        SET status = 'cancelled', error = ?, finished_at = ?, delivered_to_parent = 1, delivered_at = ?
        WHERE id = ?
      `).run(input.cancelReason, at, at, prev.id);

      const childWorkItemId = this.insertWorkItem({
        projectId: parent.projectId,
        template: 'session',
        title: prev.title,
        goal: input.childGoalPrompt,
        requestedAgents: { develop: input.targetAgentId },
        permissionMode: input.effectivePermissionMode,
        ...(input.targetModel ? { model: input.targetModel } : {}),
        ...(input.targetEffort ? { effort: input.targetEffort } : {}),
        workspaceMode: parent.workspaceMode ?? 'local',
        parentWorkItemId: parent.id,
      }, at, undefined, { initialStageStatus: pending ? 'blocked' : 'ready' });
      const childStage = this.listStageTasks(childWorkItemId)[0];
      if (!childStage) throw new WorkItemControlError(500, '未能创建协作子会话阶段');

      this.stmt(`
        INSERT INTO session_delegations (
          id, parent_work_item_id, parent_stage_id, parent_attempt, parent_round_number,
          chain_id, chain_seq, depth, child_work_item_id, child_stage_id,
          target_agent_id, target_engine, target_model, effective_permission_mode,
          mode, title, instruction, trigger_reason, focus_files_json, include_parent_context, start_approval_status,
          continued_from_run, status, delivered_to_parent, before_tree,
          changed_files_count, consecutive_failures, client_request_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, 0, 0, ?, ?)
      `).run(
        input.newDelegationId, input.parentWorkItemId, input.parentStageId, input.parentAttempt, input.parentRoundNumber ?? prev.parentRoundNumber,
        chain.chainId, prev.chainSeq, childWorkItemId, childStage.id,
        input.targetAgentId, input.targetEngine, input.targetModel ?? null, input.effectivePermissionMode,
        prev.mode, prev.title, prev.instruction, prev.triggerReason ?? null,
        prev.focusFiles?.length ? JSON.stringify(prev.focusFiles) : null,
        prev.includeParentContext ? 1 : 0,
        pending ? 'pending' : null, pending ? 'waiting_approval' : 'queued',
        input.beforeTree ?? null, input.clientRequestId, at,
      );

      if (prev.mode === 'write') this.writeLegacyStart(input.newDelegationId, state);
      this.insertIntervention({
        sourceKey: `auto_delegation:${input.newDelegationId}:reassign`,
        projectId: parent.projectId,
        workItemId: parent.id,
        stageId: input.parentStageId,
        attempt: input.parentAttempt,
        agentId: input.targetAgentId,
        category: 'auto_delegation',
        subtype: 'delegate_reassign',
        permissionMode: input.effectivePermissionMode,
        actor: input.actor,
        reason: `改派：${prev.title}`,
        createdAt: at,
      });

      const updatedPrev = this.getDelegation(prev.id)!;
      const delegation = this.getDelegation(input.newDelegationId)!;
      const updatedChain = this.getDelegationChain(chain.chainId)!;
      this.appendEvent('work_item.updated', { workItem: this.getWorkItem(parent.id)! }, at);
      result = { previous: updatedPrev, delegation, chain: updatedChain };
    });
    return result;
  }

  /**
   * 原子停止排队中（ready）、运行中（claimed）或受阻（blocked）的协作子会话，确保不会在取消后被调度器重新认领执行。
   */
  /** 红线 6：审批或拒绝处于启动前确认状态的自主 write 委派（CD2-05） */
  resolveDelegationStartApproval(
    delegationId: string,
    input: { allow: boolean; reason?: string; actor: string },
  ): { delegation: DelegationRecord; approved: boolean } {
    const at = new Date(this.now()).toISOString();
    let out!: { delegation: DelegationRecord; approved: boolean };
    this.transaction(() => {
      const existing = this.getDelegation(delegationId);
      if (!existing) throw new WorkItemControlError(404, '协作子任务不存在');
      if (existing.status !== 'waiting_approval' || existing.startApprovalStatus !== 'pending') {
        throw new WorkItemControlError(409, '该协作子任务当前不处于可写委派启动前确认状态');
      }
      const note = input.reason?.trim() ? input.reason.trim().slice(0, 500) : undefined;
      if (input.allow) {
        if (existing.mode === 'write') {
          const parent = this.getWorkItem(existing.parentWorkItemId)!;
          const policy = normalizeCollaborationPolicy(parent.collaboration);
          const chain = this.getLatestDelegationChain(parent.id);
          const lifecycle = chain && this.getCollaborationLifecycle(chain.chainId);
          if (policy.lifecycleMode === 'full_cycle' && lifecycle?.phase === 'awaiting_plan_approval')
            throw new WorkItemControlError(409, 'PLAN_NOT_APPROVED:请先审批当前执行方案');
          if (writePlanOf(existing) && !validWritePlan(existing, policy, lifecycle))
            throw new WorkItemControlError(409, 'PLAN_CHANGED:方案版本或写入范围已变化，请重新委派');
          if (input.actor === 'core' && (chain?.chainId !== existing.chainId || !canInheritPendingStart(existing, policy, lifecycle)))
            throw new WorkItemControlError(409, '当前写任务仍需确认');
        }
        const otherActive = this.listActiveDelegations(existing.parentWorkItemId).filter(d => d.id !== existing.id);
        if (otherActive.some(d => d.mode === 'write' || existing.mode === 'write')) {
          throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有其他活跃子任务，同一工作区一次只允许执行一个可写子任务');
        }
        this.stmt(`
          UPDATE session_delegations
          SET status = 'queued', start_approval_status = ?, start_approval_reason = ?
          WHERE id = ?
        `).run(input.actor === 'core' ? null : 'approved', note ?? null, existing.id);
        this.stmt(`
          UPDATE stage_tasks
          SET status = 'ready', updated_at = ?
          WHERE id = ? AND status = 'blocked'
        `).run(at, existing.childStageId);
        const childStage = this.getStageTask(existing.childStageId);
        if (childStage) {
          this.appendEvent('stage_task.updated', { stageTask: childStage }, at);
        }
        if (existing.task?.recoveryReserved || existing.task?.waitingForWritePermission) {
          this.writeTask(existing.id, { ...existing.task, recoveryReserved: undefined, waitingForWritePermission: undefined });
        }
        if (existing.legacyStart?.waitingForWritePermission) this.writeLegacyStart(existing.id, { writePlan: existing.legacyStart.writePlan });
        out = { delegation: this.getDelegation(existing.id)!, approved: true };
        return;
      }
      // 拒绝可写委派：标记 failed 以便温和回传父 Agent，但严格不递增 consecutive_failures（避免人工拒绝误触熔断）
      const denyError = existing.mode === 'readonly' ? `用户拒绝了本次委派${note ? `：${note}` : ''}` : note
        ? `用户拒绝了可写委派请求（${note}），请你自行修改或改用只读模式协作`
        : '用户拒绝了可写委派请求，请你自行修改或改用只读模式协作';
      this.stmt(`
        UPDATE session_delegations
        SET status = 'failed', start_approval_status = 'denied', start_approval_reason = ?, error = ?, finished_at = ?
        WHERE id = ?
      `).run(note ?? null, denyError, at, existing.id);
      if (existing.task) {
        this.writeTask(existing.id, {
          ...existing.task,
          ...(existing.task.recoveryReserved ? { recoveries: Math.max(0, existing.task.recoveries - 1) } : {}),
          recoveryReserved: undefined,
        });
      }
      this.stopChildDelegationWorkItemInTx(existing.childWorkItemId, denyError, at);
      out = { delegation: this.getDelegation(existing.id)!, approved: false };
    });
    return out;
  }

  private stopChildDelegationWorkItemInTx(childWorkItemId: string, reason: string, at: string): WorkItem | undefined {
    const item = this.getWorkItem(childWorkItemId);
    if (!item || !item.parentWorkItemId) return undefined;
    if (item.stoppedAt) return item;
    for (const pending of this.listStageTasks(childWorkItemId).filter(s => s.status !== 'completed')) {
      this.stmt(`UPDATE stage_tasks SET status = 'failed', owner = NULL, lease_expires_at = NULL,
        attention_reason = NULL, waiting_reason = NULL, error = ?, updated_at = ? WHERE id = ?`).run(reason, at, pending.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(pending.id)! }, at);
    }
    this.stopWorkItem(childWorkItemId, reason, at);
    return this.getWorkItem(childWorkItemId);
  }

  stopChildDelegationWorkItem(childWorkItemId: string, reason: string): WorkItem | undefined {
    const at = new Date(this.now()).toISOString();
    let stopped: WorkItem | undefined;
    this.transaction(() => {
      stopped = this.stopChildDelegationWorkItemInTx(childWorkItemId, reason, at);
    });
    return stopped;
  }

  /**
   * 当唤醒父会话投递失败时，原子回退 delivered_to_parent = 0，确保后续轮次或重启对账可安全重投，绝不丢回调。
   */
  unclaimDelegationsWakeup(parentWorkItemId: string, delegationIds: readonly string[]): void {
    if (delegationIds.length === 0) return;
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const placeholders = delegationIds.map(() => '?').join(', ');
      this.stmt(`
        UPDATE session_delegations
        SET delivered_to_parent = 0, delivered_at = NULL
        WHERE parent_work_item_id = ? AND id IN (${placeholders})
      `).run(parentWorkItemId, ...delegationIds);
      const parent = this.getWorkItem(parentWorkItemId);
      if (parent) this.appendEvent('work_item.updated', { workItem: parent }, at);
    });
  }

  updateDelegation(
    id: string,
    patch: Partial<{
      task: CollaborationTask;
      status: DelegationStatus;
      beforeTree: string | null;
      afterTree: string | null;
      changedFilesCount: number;
      readonlyBreachFiles: string[] | null;
      readonlyVerification: DelegationRecord['readonlyVerification'] | null;
      execution: DelegationRecord['execution'] | null;
      faultKind: DelegationRecord['faultKind'] | null;
      conclusion: string | null;
      error: string | null;
      consecutiveFailures: number;
      startedAt: string | null;
      finishedAt: string | null;
      longRunRemindedAt: string | null;
      deliveredToParent: boolean;
      deliveredAt: string | null;
    }>,
    options?: { emitWorkItemEvent?: boolean },
  ): DelegationRecord | undefined {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.task) { sets.push('task_json = ?'); values.push(JSON.stringify(patch.task)); }
    if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
    if (patch.beforeTree !== undefined) { sets.push('before_tree = ?'); values.push(patch.beforeTree); }
    if (patch.afterTree !== undefined) { sets.push('after_tree = ?'); values.push(patch.afterTree); }
    if (patch.changedFilesCount !== undefined) { sets.push('changed_files_count = ?'); values.push(patch.changedFilesCount); }
    if (patch.readonlyBreachFiles !== undefined) { sets.push('readonly_breach_json = ?'); values.push(patch.readonlyBreachFiles?.length ? JSON.stringify(patch.readonlyBreachFiles) : null); }
    if (patch.readonlyVerification !== undefined) { sets.push('readonly_verification = ?'); values.push(patch.readonlyVerification); }
    if (patch.execution !== undefined) { sets.push('execution_json = ?'); values.push(patch.execution ? JSON.stringify(patch.execution) : null); }
    if (patch.faultKind !== undefined) { sets.push('fault_kind = ?'); values.push(patch.faultKind); }
    if (patch.conclusion !== undefined) { sets.push('conclusion = ?'); values.push(patch.conclusion); }
    if (patch.error !== undefined) { sets.push('error = ?'); values.push(patch.error); }
    if (patch.consecutiveFailures !== undefined) { sets.push('consecutive_failures = ?'); values.push(patch.consecutiveFailures); }
    if (patch.startedAt !== undefined) { sets.push('started_at = ?'); values.push(patch.startedAt); }
    if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); values.push(patch.finishedAt); }
    if (patch.longRunRemindedAt !== undefined) { sets.push('long_run_reminded_at = ?'); values.push(patch.longRunRemindedAt); }
    if (patch.deliveredToParent !== undefined) { sets.push('delivered_to_parent = ?'); values.push(patch.deliveredToParent ? 1 : 0); }
    if (patch.deliveredAt !== undefined) { sets.push('delivered_at = ?'); values.push(patch.deliveredAt); }
    if (sets.length === 0) return this.getDelegation(id);

    const at = new Date(this.now()).toISOString();
    let updated: DelegationRecord | undefined;
    this.transaction(() => {
      this.stmt(`UPDATE session_delegations SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      updated = this.getDelegation(id);
      if (updated && options?.emitWorkItemEvent !== false) {
        const parent = this.getWorkItem(updated.parentWorkItemId);
        if (parent) this.appendEvent('work_item.updated', { workItem: parent }, at);
      }
    });
    return updated;
  }

  /**
   * 当主会话切换权限模式时，同步更新该主会话下所有未取消协作子任务的生效权限档位与子工作项权限。
   * 返回所有需要做运行时同步的未取消子任务列表。
   */
  syncChildDelegationsPermissionMode(
    parentWorkItemId: string,
    permissionMode: UnifiedCockpitPermissionMode,
  ): DelegationRecord[] {
    const at = new Date(this.now()).toISOString();
    let targets: DelegationRecord[] = [];
    this.transaction(() => {
      const rows = this.stmt(`
        SELECT * FROM session_delegations
        WHERE parent_work_item_id = ? AND status != 'cancelled'
        ORDER BY created_at ASC, chain_seq ASC
      `).all(parentWorkItemId) as Row[];
      if (rows.length === 0) return;
      const changedDelegationIds: string[] = [];
      const childWorkItemIds: string[] = [];
      for (const row of rows) {
        childWorkItemIds.push(row.child_work_item_id as string);
        if (row.effective_permission_mode !== permissionMode) {
          changedDelegationIds.push(row.id as string);
        }
      }
      if (changedDelegationIds.length > 0) {
        const dPlaceholders = changedDelegationIds.map(() => '?').join(', ');
        this.stmt(`UPDATE session_delegations SET effective_permission_mode = ? WHERE id IN (${dPlaceholders})`)
          .run(permissionMode, ...changedDelegationIds);
      }
      const uniqueChildIds = [...new Set(childWorkItemIds)];
      if (uniqueChildIds.length > 0) {
        const wPlaceholders = uniqueChildIds.map(() => '?').join(', ');
        this.stmt(`UPDATE work_items SET permission_mode = ?, updated_at = ? WHERE id IN (${wPlaceholders}) AND (permission_mode IS NULL OR permission_mode != ?)`)
          .run(permissionMode, at, ...uniqueChildIds, permissionMode);
      }
      targets = rows.map(row => this.getDelegation(row.id as string)!);
      if (changedDelegationIds.length > 0) {
        const parent = this.getWorkItem(parentWorkItemId);
        if (parent) this.appendEvent('work_item.updated', { workItem: parent }, at);
      }
    });
    return targets;
  }

  /**
   * 原子标记一批已终态的委派记录为「已回传父会话」（严格幂等：仅返回本次实际从未交付变为已交付的记录，防重复唤醒）。
   */
  claimUndeliveredDelegationsForWakeup(parentWorkItemId: string, delegationIds: readonly string[]): DelegationRecord[] {
    if (delegationIds.length === 0) return [];
    const at = new Date(this.now()).toISOString();
    let claimed: DelegationRecord[] = [];
    this.transaction(() => {
      const placeholders = delegationIds.map(() => '?').join(', ');
      const rows = this.stmt(`
        SELECT * FROM session_delegations
        WHERE parent_work_item_id = ? AND id IN (${placeholders})
          AND delivered_to_parent = 0
          AND status IN ('completed', 'needs_clarification', 'failed', 'cancelled')
        ORDER BY parent_round_number ASC, COALESCE(started_at, finished_at, created_at) ASC, chain_seq ASC, id ASC
      `).all(parentWorkItemId, ...delegationIds) as Row[];
      if (rows.length === 0) return;
      const ids = rows.map(r => r.id as string);
      const updPlaceholders = ids.map(() => '?').join(', ');
      this.stmt(`UPDATE session_delegations SET delivered_to_parent = 1, delivered_at = ? WHERE id IN (${updPlaceholders})`)
        .run(at, ...ids);
      claimed = ids.map(id => this.getDelegation(id)!);
      const parent = this.getWorkItem(parentWorkItemId);
      if (parent) this.appendEvent('work_item.updated', { workItem: parent }, at);
    });
    return claimed;
  }

  /**
   * 持久化一条待投递的协作回传批次（此时不置 delivered_to_parent=1，等待拿到父会话可恢复接收回执后再确认）。
   * 若同一父会话已存在覆盖这批委派的 pending 批次，则复用原批次键与正文以保证幂等。
   */
  prepareDelegationDeliveryBatch(input: {
    parentWorkItemId: string;
    parentStageId: string;
    delegationIds: readonly string[];
    callbackMessage: string;
  }): {
    batchKey: string;
    parentWorkItemId: string;
    parentStageId: string;
    delegationIds: string[];
    callbackMessage: string;
    status: 'pending' | 'delivered';
    createdAt: string;
    deliveredAt?: string;
  } | undefined {
    if (input.delegationIds.length === 0) return undefined;
    const at = new Date(this.now()).toISOString();
    let out: {
      batchKey: string;
      parentWorkItemId: string;
      parentStageId: string;
      delegationIds: string[];
      callbackMessage: string;
      status: 'pending' | 'delivered';
      createdAt: string;
      deliveredAt?: string;
    } | undefined;
    this.transaction(() => {
      const existingPending = this.listPendingDelegationDeliveries(input.parentWorkItemId);
      const requested = new Set(input.delegationIds);
      const overlapping = existingPending.find(batch => batch.delegationIds.some(id => requested.has(id)));
      if (overlapping) {
        out = overlapping;
        return;
      }
      const placeholders = input.delegationIds.map(() => '?').join(', ');
      const rows = this.stmt(`
        SELECT id, continued_from_run, finished_at FROM session_delegations
        WHERE parent_work_item_id = ? AND id IN (${placeholders})
          AND delivered_to_parent = 0
          AND status IN ('completed', 'needs_clarification', 'failed', 'cancelled')
        ORDER BY created_at ASC, chain_seq ASC, id ASC
      `).all(input.parentWorkItemId, ...input.delegationIds) as Row[];
      if (rows.length === 0) return;
      const ids = rows.map(r => r.id as string);
      const fingerprint = rows
        .map(r => `${r.id as string}@${Number(r.continued_from_run ?? 0)}:${String(r.finished_at ?? '')}`)
        .join(',');
      const digest = createHash('sha256')
        .update(`${input.parentWorkItemId}:${fingerprint}`)
        .digest('hex')
        .slice(0, 20);
      const batchKey = `dlg_batch_${digest}`;
      this.stmt(`
        INSERT OR IGNORE INTO session_delegation_deliveries (
          batch_key, parent_work_item_id, parent_stage_id, delegation_ids_json, callback_message, status, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
      `).run(batchKey, input.parentWorkItemId, input.parentStageId, JSON.stringify(ids), input.callbackMessage, at);
      const row = this.stmt('SELECT * FROM session_delegation_deliveries WHERE batch_key = ?').get(batchKey) as Row | undefined;
      if (row) {
        out = {
          batchKey: row.batch_key as string,
          parentWorkItemId: row.parent_work_item_id as string,
          parentStageId: row.parent_stage_id as string,
          delegationIds: JSON.parse(row.delegation_ids_json as string) as string[],
          callbackMessage: row.callback_message as string,
          status: row.status as 'pending' | 'delivered',
          createdAt: row.created_at as string,
          ...(row.delivered_at ? { deliveredAt: row.delivered_at as string } : {}),
        };
      }
    });
    return out;
  }

  /**
   * 持久化一条不绑定具体子任务 ID 的父会话待投递唤醒消息（如全流程方案审批/修改决定），
   * 保证父会话正在跑轮或核心重启时不丢失唤醒，以稳定 batchKey 做幂等去重。
   */
  enqueuePendingParentWakeup(input: {
    batchKey: string;
    parentWorkItemId: string;
    parentStageId: string;
    callbackMessage: string;
  }): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      this.stmt(`
        INSERT OR IGNORE INTO session_delegation_deliveries (
          batch_key, parent_work_item_id, parent_stage_id, delegation_ids_json, callback_message, status, created_at
        ) VALUES (?, ?, ?, '[]', ?, 'pending', ?)
      `).run(
        input.batchKey,
        input.parentWorkItemId,
        input.parentStageId,
        input.callbackMessage,
        at,
      );
    });
  }

  /** 列出尚未确认送达父会话的待投递回传批次（按创建时间升序） */
  listPendingDelegationDeliveries(parentWorkItemId?: string): Array<{
    batchKey: string;
    parentWorkItemId: string;
    parentStageId: string;
    delegationIds: string[];
    callbackMessage: string;
    status: 'pending' | 'delivered';
    createdAt: string;
    deliveredAt?: string;
  }> {
    const rows = parentWorkItemId
      ? this.stmt(`
          SELECT * FROM session_delegation_deliveries
          WHERE parent_work_item_id = ? AND status = 'pending'
          ORDER BY created_at ASC, batch_key ASC
        `).all(parentWorkItemId) as Row[]
      : this.stmt(`
          SELECT * FROM session_delegation_deliveries
          WHERE status = 'pending'
          ORDER BY created_at ASC, batch_key ASC
        `).all() as Row[];
    return rows.map(row => ({
      batchKey: row.batch_key as string,
      parentWorkItemId: row.parent_work_item_id as string,
      parentStageId: row.parent_stage_id as string,
      delegationIds: JSON.parse(row.delegation_ids_json as string) as string[],
      callbackMessage: row.callback_message as string,
      status: row.status as 'pending' | 'delivered',
      createdAt: row.created_at as string,
      ...(row.delivered_at ? { deliveredAt: row.delivered_at as string } : {}),
    }));
  }

  /**
   * 收到父会话可恢复接收回执后，原子提交批次「已送达」并将对应委派置 delivered_to_parent=1。
   */
  confirmDelegationDeliveryBatch(batchKey: string): DelegationRecord[] {
    const at = new Date(this.now()).toISOString();
    let confirmed: DelegationRecord[] = [];
    this.transaction(() => {
      const row = this.stmt('SELECT * FROM session_delegation_deliveries WHERE batch_key = ?').get(batchKey) as Row | undefined;
      if (!row) return;
      const parentWorkItemId = row.parent_work_item_id as string;
      const ids = JSON.parse(row.delegation_ids_json as string) as string[];
      if (row.status !== 'delivered') {
        this.stmt(`UPDATE session_delegation_deliveries SET status = 'delivered', delivered_at = ? WHERE batch_key = ?`)
          .run(at, batchKey);
      }
      if (ids.length > 0) {
        const placeholders = ids.map(() => '?').join(', ');
        this.stmt(`
          UPDATE session_delegations
          SET delivered_to_parent = 1, delivered_at = COALESCE(delivered_at, ?)
          WHERE parent_work_item_id = ? AND id IN (${placeholders}) AND delivered_to_parent = 0
        `).run(at, parentWorkItemId, ...ids);
        confirmed = ids.map(id => this.getDelegation(id)).filter((d): d is DelegationRecord => Boolean(d));
      }
      const parent = this.getWorkItem(parentWorkItemId);
      if (parent) this.appendEvent('work_item.updated', { workItem: parent }, at);
    });
    return confirmed;
  }

  /** 可重入事务包装：允许外部域存储与事件追加严格同事务提交；嵌套调用使用 SQLite SAVEPOINT 保证局部回滚原子性，最外层 COMMIT 成功后统一触发 SSE 监听 */
  runInTransaction<T>(fn: () => T): T {
    let result!: T;
    this.transaction(() => {
      result = fn();
    });
    return result;
  }

  private transaction(fn: () => void): void {
    if (this.transactionDepth > 0) {
      const sp = `armil_sp_${++this.savepointCounter}`;
      const prevAppended = this.appendedInTransaction;
      this.transactionDepth++;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch (error) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        this.appendedInTransaction = prevAppended;
        throw error;
      } finally {
        this.transactionDepth--;
      }
      return;
    }
    this.transactionDepth = 1;
    this.appendedInTransaction = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.appendedInTransaction = false;
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
    if (this.appendedInTransaction) {
      this.appendedInTransaction = false;
      for (const listener of this.listeners) listener();
    }
  }
}
