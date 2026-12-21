/**
 * 任务中心存储 (Task Store)
 *
 * 职责：
 * 1. 持久化工作项（work_items）与其阶段任务（stage_tasks），所有状态转移都在 SQLite 事务内完成；
 * 2. 认领 / 续租 / 完成都带「持有者」条件，失去认领的一方无法再写入结果；
 * 3. 每次状态变更在同一事务内追加一条事件（events），提交后通知订阅者，供 SSE 推送与断线补发。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isBlockedStage, isBlockedStatus, WorkItemControlError, type WorkItemControlAction, type WorkItemControlInput } from './work-item-control.js';
import { isOpenInstruction, type InstructionMode, type InstructionStatus, type NewInstruction, type WorkItemInstruction } from './work-item-instruction.js';
import type { PolicyAction } from './policies.js';
import type { SessionSwitch } from './executor.js';
import { adoptedRelations, conclusionStage, sourceConclusion, type NewRelation, type RelationKind, type RelationOrigin, type RelationStatus, type WorkItemRelation } from './work-item-relations.js';
import { confirmRoute, type CollaborationTask, type CollaborationSettings, type TaskCommand, type AttemptRecord } from './collaboration-v3.js';
import {
  listProjectCollaborationDefaultsFromDb,
  readCollaborationDefaultFromDb,
  sanitizeCollaborationDefaultPolicy,
  toCollaborationDefaultInput,
  writeCollaborationDefaultToDb,
  type CollaborationDefaultScope,
  type StoredCollaborationDefault,
} from './collaboration-defaults.js';
import type { Classification } from './classifier.js';
import type { AgentEngine, ModelRoute } from './config.js';
import type { CockpitPermissionMode, UnifiedCockpitPermissionMode } from './permission.js';
import {
  normalizeCollaborationPolicy,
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
import type { IssueScore } from './intake.js';
import { usdToMicros } from './model-usage.js';
import { publicAttachment, type AttachmentMeta } from './attachments.js';
import { ProjectPlanInputSchema, type ProjectPlan, type ProjectPlanInput } from './project-plans.js';
import {InspectionSuggestionsSchema,type InspectionSuggestionInput,type ProjectSuggestion} from './project-inspection.js';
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
  /** 分类 Agent 的结论；手动指定模板的工作项没有 */
  classification?: Classification;
  /** 交付阶段创建或更新的草稿 PR */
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
  /** 已有的分类结论（例如来自 Issue 评分），随工作项一起保存 */
  classification?: Classification;
  source?: WorkItemSource;
  /** 按阶段能力指定执行 Agent；只对各阶段的第一次认领有效，之后恢复自动选择 */
  requestedAgents?: Record<string, string>;
  /** 发布人：在飞书发布的为 feishu:<显示名>；桌面端发布不填 */
  publishedBy?: string;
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

/**
 * 阶段完成时附带的后续安排：分类阶段完成后，核心确定模板并追加后续阶段。
 * 与「完成阶段」在同一事务内写入，不会出现分类完成但没有后续阶段的中间状态。
 */
export interface StageFollowUp {
  template: StageTemplateId;
  classification: Classification;
  /** 追加在当前阶段之后的阶段 */
  stages: StageDefinition[];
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

/** 门禁审批的决定 */
export type GateDecision = 'approved' | 'rejected' | 'changes_requested' | 'stopped';

/** 门禁种类 */
export type GateKind = 'plan' | 'merge' | 'release';

/** 门禁的中文名，用于失败原因等展示 */
export const GATE_NAMES: Record<GateKind, string> = { plan: '方案审核', merge: '合并审批', release: '发布审批' };

/** 门禁审批对象的一句话说明（通知与总协调回流共用）；subject 是结构化对象，不能直接拼进文字 */
export function gateSubjectText(gate: Pick<GateApproval, 'gate' | 'subject'>): string {
  if (gate.gate === 'plan') return `第 ${gate.subject.version} 版方案`;
  if (gate.gate === 'merge') return `PR #${gate.subject.prNumber}（提交 ${String(gate.subject.headSha).slice(0, 8)}）`;
  return `环境 ${gate.subject.environment}，合并提交 ${String(gate.subject.mergedSha).slice(0, 8)}`;
}

/** 门禁审批：方案 / 合并 / 发布三道门 */
export interface GateApproval {
  id: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  gate: GateKind;
  /**
   * 审批对象：方案审核为 { artifactId, version, content }；合并门禁为 { prNumber, prUrl, headSha }；
   * 发布门禁为 { mergedSha, environment, workflow, workflowSha, inputs, prNumber? }
   */
  subject: Record<string, unknown>;
  /** 对象版本（方案审核为方案版本 + 内容摘要；合并门禁为头提交；发布门禁为合并提交 + 环境 + 流水线配置）；对象变化后旧审批作废 */
  objectVersion: string;
  /** 给管理员看的证据：CI 结论、测试结果、修复轮次等 */
  evidence: Record<string, unknown>;
  /** pending 等待决定；superseded 表示对象已变化、旧审批作废 */
  status: 'pending' | GateDecision | 'superseded';
  /** 作出决定的人（首版只有一名管理员，记为 admin） */
  decidedBy?: string;
  decisionNote?: string;
  createdAt: string;
  decidedAt?: string;
}

/** 一条 CI 检查项 */
export interface CiCheck {
  id?: string;
  completedAt?: string;
  name: string;
  /** success / failure / neutral / skipped / cancelled / timed_out 等；未完成时为 pending */
  conclusion: string;
  url?: string;
}

/** 某提交的 CI 最终结论 */
export interface CiResult {
  workItemId: string;
  sha: string;
  /** success：全部通过；failure：有检查失败；none：仓库没有任何 CI 检查 */
  state: 'success' | 'failure' | 'none';
  checks: CiCheck[];
  previewUrl?: string;
  recordedAt: string;
}

/** 测试 / CI 失败后的处理结果 */
export type ReworkOutcome =
  /** 已退回研发，开始第 round 轮修复 */
  | { kind: 'reworked'; round: number }
  /** 已达自动修复上限，开了 repair 越界请求等人决定 */
  | { kind: 'escalated' }
  /** 工作项没有研发阶段（例如独立测试），无处可退 */
  | { kind: 'no-develop' }
  /** 调用方已不再持有该阶段 */
  | { kind: 'not-owner' };

/** 对代码平台的一次写操作记录 */
export interface ExternalOperation {
  /** 业务键：工作项:阶段:尝试:操作 */
  key: string;
  workItemId: string;
  kind: 'push' | 'pull_request' | 'merge' | 'release';
  /** pending：已决定要做、结果未确认；done：已确认完成 */
  status: 'pending' | 'done';
  result?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** 越界请求 */
export interface Escalation {
  id: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  /** 产生请求时阶段的尝试次数；批准或拒绝只影响这次尝试暂停后的去向 */
  attempt: number;
  /** network：依赖代理拒绝的域名；agent：Agent 主动申请；delivery：交付检查未通过；repair：自动修复达到上限 */
  kind: 'network' | 'agent' | 'delivery' | 'repair';
  /** network 为主机名；agent 为申请事项摘要；delivery 为检查发现（如「改动 CI 配置：路径」） */
  subject: string;
  detail?: string;
  status: 'pending' | 'approved' | 'rejected' | 'dismissed';
  /** 管理员批准或拒绝时的说明，会带进下一次尝试的提示词 */
  decisionNote?: string;
  /** 决定人：桌面端为 admin，飞书为 feishu:<显示名>；连带拒绝与旧记录为空 */
  decidedBy?: string;
  createdAt: string;
  decidedAt?: string;
}

/**
 * 产品阶段产物：带版本的 Markdown 方案，或一轮澄清问题。
 * 方案的去向由方案审核决定；澄清由管理员在桌面端作答后，产品阶段带着回答重新执行。
 */
export interface ProductArtifact {
  id: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  /** 产生它的尝试次数；只有阶段当前尝试的产物能决定阶段去向 */
  attempt: number;
  kind: 'plan' | 'clarification';
  /** 同一工作项内按种类递增：方案第 N 版、第 N 轮澄清 */
  version: number;
  /** Markdown 正文：方案全文，或澄清问题列表 */
  content: string;
  /** 澄清问题（仅 clarification） */
  questions?: string[];
  /** 各问题的单选选项，与 questions 一一对应；没有选项的问题为 null（自己填写）；旧数据没有该字段 */
  questionOptions?: Array<QuestionOptions | null>;
  /** 管理员的回答，与 questions 一一对应 */
  answers?: string[];
  /** 各回答的来源，与 answers 一一对应；旧数据没有该字段 */
  answerKinds?: AnswerKind[];
  /** 方案恒为 submitted；澄清为 pending / answered，被同阶段更新的产物取代时为 superseded */
  status: 'submitted' | 'pending' | 'answered' | 'superseded';
  createdAt: string;
  answeredAt?: string;
  /** 作答人：桌面端为 admin，飞书为 feishu:<显示名> */
  answeredBy?: string;
}

/** 澄清问题的单选选项：产品经理给出 2～4 个选项并标出推荐项（#120） */
export interface QuestionOptions {
  choices: string[];
  /** 推荐项在 choices 中的下标 */
  recommended: number;
  /** 推荐理由 */
  reason?: string;
}

/** 一个回答的来源：采纳推荐、选了其他选项、自己填写 */
export type AnswerKind = 'recommended' | 'option' | 'custom';

/** 按回答内容判断来源：与推荐项相同为采纳推荐，与其他选项相同为选项，否则为自己填写 */
export function answerKind(options: QuestionOptions | null | undefined, answer: string): AnswerKind {
  const index = options ? options.choices.indexOf(answer) : -1;
  return index < 0 ? 'custom' : index === options!.recommended ? 'recommended' : 'option';
}

/** 澄清问题列表的 Markdown：带选项的问题附上选项与推荐 */
export function clarificationMarkdown(questions: string[], options?: Array<QuestionOptions | null>): string {
  return questions.map((question, index) => {
    const choice = options?.[index];
    if (!choice) return `${index + 1}. ${question}`;
    const recommended = choice.choices[choice.recommended];
    return `${index + 1}. ${question}\n   选项：${choice.choices.join(' / ')}\n   推荐：${recommended}${choice.reason ? `（${choice.reason}）` : ''}`;
  }).join('\n');
}

/** 讨论区里一次只读工具调用的摘要：只记工具名与参数，不记读到的内容 */
export interface DiscussionToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** 工作项讨论区的一条消息：管理员发言，或产品经理 Agent 的回复 */
export interface DiscussionMessage {
  id: string;
  projectId: string;
  workItemId: string;
  /** 工作项内从 1 递增 */
  seq: number;
  role: 'admin' | 'agent';
  agentId?: string;
  body: string;
  toolCalls?: DiscussionToolCall[];
  /** 这条回复提交的方案 */
  artifactId?: string;
  /** 管理员消息的回复状态：回复中 / 已回复 / 失败（可重试） */
  replyStatus?: 'pending' | 'replied' | 'failed';
  replyError?: string;
  createdAt: string;
  updatedAt: string;
}

/** 项目总对话不借用工作项身份；用量和历史均属于项目。 */
export type ProjectDiscussionMessage = Omit<DiscussionMessage, 'workItemId' | 'artifactId'> & {inspection?:boolean; inspectionCommit?:string};

/** 讨论区的业务错误（不存在、正在回复、阶段不在等待讨论等），带 HTTP 状态码 */
export class DiscussionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** 新产物的公共入参 */
export type NewProductArtifact = Pick<ProductArtifact, 'projectId' | 'workItemId' | 'stageId' | 'attempt'>;

/** 方案审核的对象版本：版本号 + 内容摘要，内容变化即为新对象 */
export function planObjectVersion(plan: Pick<ProductArtifact, 'version' | 'content'>): string {
  return `v${plan.version}:${createHash('sha256').update(plan.content).digest('hex').slice(0, 12)}`;
}

/**
 * Issue 候选的状态：
 * - pending：待评估（新收录、来源有变化、重新打开或管理员要求重评）
 * - suggested：在建议区等管理员批准、拒绝或要求重评
 * - admitted：已生成工作项（自动准入或管理员批准）
 * - rejected：管理员拒绝
 * - closed：准入前 Issue 已关闭；重新打开后回到 pending
 */
export type CandidateStatus = 'pending' | 'suggested' | 'admitted' | 'rejected' | 'closed';

/** 从代码平台读到的 Issue 快照（加上核心算出的来源授权与源版本） */
export interface CandidateSnapshot {
  projectId: string;
  platform: string;
  /** 仓库稳定 id */
  repoId: string;
  /** owner/repo */
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  author: string;
  authorRole: string;
  /** 来源授权：维护者创建，或带可信标签 */
  sourceAuthorized: boolean;
  authorizationReason: string;
  issueState: 'open' | 'closed';
  sourceVersion: string;
  sourceUpdatedAt: string;
}

/** 一次评分；同一候选同一源版本同一轮只有一条 */
export interface CandidateScore {
  id: string;
  candidateId: string;
  sourceVersion: string;
  round: number;
  score: number;
  verdict: IssueScore;
  provider: string;
  model: string;
  promptVersion: string;
  createdAt: string;
}

/** Issue 候选 */
export interface IssueCandidate extends CandidateSnapshot {
  id: string;
  status: CandidateStatus;
  /** 进入建议区的原因，或待评估卡住的原因（例如没有评分 Agent、评分失败） */
  reason?: string;
  /** 管理员每要求重评一次 +1 */
  scoreRound: number;
  /** 最近一次评分（可能针对较早的源版本，见 scoreCurrent） */
  latestScore?: CandidateScore;
  /** latestScore 是否针对当前源版本与当前轮次 */
  scoreCurrent: boolean;
  workItemId?: string;
  /** auto 表示自动准入；admin 表示管理员决定 */
  decidedBy?: string;
  decisionNote?: string;
  decidedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** 项目的 Issue 准入状态 */
export interface IntakeState {
  projectId: string;
  /** shadow：影子模式，只评分、不自动准入；active：按 threshold 自动准入 */
  mode: 'shadow' | 'active';
  /** 生效的自动准入阈值；影子模式下没有 */
  threshold?: number;
  /** 进入影子模式（首次收录）的时间 */
  startedAt: string;
  activatedAt?: string;
  /** admin：管理员确认；config：配置关闭了影子模式 */
  activatedBy?: string;
  /** 是否跳过影子模式直接使用配置阈值 */
  skipped: boolean;
  updatedAt: string;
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

/** 出站通知的种类：进入「需要我决定」、执行失败、执行用量异常（budget，沿用原名）、发布完成 */
export type NotificationKind = 'decision' | 'failed' | 'budget' | 'released';

/** 一条出站通知；业务键唯一，同一件事只通知一次 */
export interface Notification {
  key: string;
  kind: NotificationKind;
  projectId: string;
  workItemId?: string;
  title: string;
  /** 正文（Markdown） */
  body: string;
  /** 桌面深链接 agent-os://task/<id> */
  link?: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  lastError?: string;
  nextAttemptAt: string;
  createdAt: string;
  sentAt?: string;
  /** 通道返回的消息 id（飞书卡片），入站操作完成后据此更新卡片 */
  channelMessageId?: string;
}

/** 依赖代理拒绝的一个目标（按尝试汇总） */
export interface NetworkDenial {
  stageId: string;
  attempt: number;
  host: string;
  port: number;
  /** 本次尝试中被拒绝的次数 */
  count: number;
  firstAt: string;
  lastAt: string;
}

/** 因同一次尝试的其他请求被拒绝而一并关闭时写入的说明；用于区分「管理员亲自拒绝」与「连带关闭」 */
const CASCADE_REJECT_NOTE = '同一次执行的其他越界请求已被拒绝，任务已停止';

/** 开门禁审批的入参 */
export type NewGate = Pick<GateApproval, 'projectId' | 'workItemId' | 'stageId' | 'gate' | 'subject' | 'objectVersion' | 'evidence'>;

/** 新建越界请求的入参 */
export type NewEscalation = Pick<Escalation, 'projectId' | 'workItemId' | 'stageId' | 'attempt' | 'kind' | 'subject' | 'detail'>;

/** 看板事件：每条带单调递增的 seq，payload 为变更后的完整实体，客户端直接覆盖即可 */
export type TaskEvent =
  | { seq: number; type: 'coordination.updated'; createdAt: string; payload: { conversationId: string } }
  | { seq: number; type: 'work_item.created'; createdAt: string; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; type: 'work_item.updated'; createdAt: string; payload: { workItem: WorkItem; collaborationOnly?: boolean; actor?: string } }
  | { seq: number; type: 'stage_task.updated'; createdAt: string; payload: { stageTask: StageTask; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; type: 'escalation.updated'; createdAt: string; payload: { escalation: Escalation } }
  | { seq: number; type: 'gate.updated'; createdAt: string; payload: { gate: GateApproval } }
  | { seq: number; type: 'artifact.updated'; createdAt: string; payload: { artifact: ProductArtifact } }
  | { seq: number; type: 'discussion.updated'; createdAt: string; payload: { message: DiscussionMessage } }
  | { seq: number; type: 'project_discussion.updated'; createdAt: string; payload: { message: ProjectDiscussionMessage } }
  | { seq: number; type: 'project_plan.updated'; createdAt: string; payload: { plan: ProjectPlan } }
  | {seq:number;type:'project_suggestion.updated';createdAt:string;payload:{suggestion:ProjectSuggestion}}
  | { seq: number; type: 'candidate.updated'; createdAt: string; payload: { candidate: IssueCandidate } }
  | { seq: number; type: 'work_item.controlled'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; action: WorkItemControlAction | 'switch'; actor: string; note?: string; oldAgentId?: string; newAgentId?: string; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; type: 'intake.updated'; createdAt: string; payload: { intake: IntakeState } }
  /** D20 时期的计费变更审计；D21 起不再产生，保留类型以读取历史事件 */
  | { seq: number; type: 'setup.billing_changed'; createdAt: string; payload: BillingChange }
  | { seq: number; type: 'attempt.usage_alert'; createdAt: string; payload: UsageAlert }
  | { seq: number; type: 'attempt.machine'; createdAt: string; payload: AttemptMachineEvent }
  | { seq: number; type: 'work_item.archived'; createdAt: string; payload: { workItemId: string; archived: boolean; actor: string } }
  | { seq: number; type: 'work_item.deleted'; createdAt: string; payload: { workItemId: string; actor: string } }
  /** 运行中纠正的指令有了进展（PC-02） */
  | { seq: number; type: 'work_item.instruction'; createdAt: string; payload: { instruction: WorkItemInstruction } }
  /** 任务关系有了变化（PC-03）：登记、批准 / 拒绝、结论固定、送达、采用、来源更新、移除 */
  | { seq: number; type: 'work_item.relation'; createdAt: string; payload: { relation: WorkItemRelation } }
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
  /** 审批规则的代办（大厅 L7）：登记待执行、执行、撤销或跳过 */
  | { seq: number; type: 'policy_action.updated'; createdAt: string; payload: { action: PolicyAction } }
  /** 被纠正取代的旧尝试迟到的结果：只留作历史证据，不推进工作项 */
  | { seq: number; type: 'stage_task.stale_result'; createdAt: string; payload: { workItemId: string; stageId: string; attempt: number; outcome: 'completed' | 'failed' | 'needs_attention' | 'rework' | 'released'; detail?: string } }
  /** 驾驶舱本地项目列表变更（LP-01）：添加、恢复、更新、重排或软移除，经 SSE 同步各桌面窗口 */
  | { seq: number; type: 'cockpit.projects.updated'; createdAt: string; payload: { action: CockpitProjectsEventAction; projectIds: string[] } }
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

/**
 * 执行尝试在远端机器上的经过（D24）：派给机器、核心收下结果、或因失联 / 吊销 / 中止而作废。
 * 审计脚本据此核对：每次尝试最多派给一台机器，结果只从被指派的机器收下，作废后不再收结果。
 */
export interface AttemptMachineEvent {
  workItemId: string;
  stageId: string;
  attempt: number;
  machineId: string;
  machineName: string;
  action: 'assigned' | 'result' | 'voided';
  /** 作废的原因 */
  reason?: string;
}

/** 执行异常提醒（D21）：单次尝试的用量超过阈值；只提醒，不中止执行 */
export interface UsageAlert {
  projectId: string;
  workItemId?: string;
  stageId: string;
  attempt: number;
  /** 按官方价折算的费用合计（不含费用未知的调用） */
  costUsd: number;
  tokens: number;
  /** 本次尝试中模型不在官方价格表、费用未知的调用数 */
  unpricedCalls: number;
  /** 触发原因，例如「按官方价折算费用 $5.12，超过提醒阈值 $5」 */
  reason: string;
}

/** 计费方式或项目订阅计量开关的变更审计（D20 历史事件） */
export interface BillingChange {
  actor: string;
  scope: 'connection' | 'project';
  id: string;
  /** 供应商为计费方式（新建时 from 为 null）；项目为是否允许订阅计量 */
  from: 'metered' | 'subscription' | boolean | null;
  to: 'metered' | 'subscription' | boolean;
  affectedAgents: string[];
  affectedProjects: string[];
}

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
  if (row.classification != null) item.classification = JSON.parse(row.classification as string) as Classification;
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

/** 远端尝试的停止命令（PC-04） */
export interface RemoteStopRequest {
  attemptKey: string;
  machineId: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  controlVersion: number;
  reason: string;
  requestedAt: string;
  confirmedAt?: string;
  receipt?: RemoteStopReceipt;
}

/** 守护进程的停止回执：确认容器已停止后才发 */
export interface RemoteStopReceipt {
  controlVersion: number;
  /** 停止时工作区是否有未提交（含未跟踪、忽略）的文件 */
  dirty: boolean;
  /** 有未提交文件时，保留在远端机器上的位置 */
  recoveryPath?: string;
  /** 停止时远端工作区的分支头 */
  head?: string;
}

function toRemoteStop(row: Row): RemoteStopRequest {
  return {
    attemptKey: row.attempt_key as string, machineId: row.machine_id as string, projectId: row.project_id as string,
    workItemId: row.work_item_id as string, stageId: row.stage_id as string, attempt: row.attempt as number,
    controlVersion: row.control_version as number, reason: row.reason as string, requestedAt: row.requested_at as string,
    ...(row.confirmed_at != null ? { confirmedAt: row.confirmed_at as string } : {}),
    ...(row.receipt != null ? { receipt: JSON.parse(row.receipt as string) as RemoteStopReceipt } : {}),
  };
}

function toRelation(row: Row): WorkItemRelation {
  return {
    id: row.id as string, kind: row.kind as RelationKind,
    sourceWorkItemId: row.source_work_item_id as string, targetWorkItemId: row.target_work_item_id as string,
    reason: row.reason as string, origin: row.origin as RelationOrigin, actor: row.actor as string, status: row.status as RelationStatus,
    ...(row.evidence != null ? { evidence: row.evidence as string } : {}),
    ...(row.client_key != null ? { clientKey: row.client_key as string } : {}),
    ...(row.decided_by != null ? { decidedBy: row.decided_by as string } : {}),
    ...(row.decision_note != null ? { decisionNote: row.decision_note as string } : {}),
    ...(row.pinned_digest != null ? { pinned: { stageId: row.pinned_stage_id as string, attempt: row.pinned_attempt as number, digest: row.pinned_digest as string, summary: row.pinned_summary as string, at: row.pinned_at as string } } : {}),
    ...(row.source_changed_at != null ? { sourceChangedAt: row.source_changed_at as string } : {}),
    ...(row.delivered_digest != null ? { delivered: { stageId: row.delivered_stage_id as string, attempt: row.delivered_attempt as number, inputRevision: row.delivered_input_revision as number, digest: row.delivered_digest as string, at: row.delivered_at as string } } : {}),
    ...(row.adopted_at != null ? { adopted: { stageId: row.adopted_stage_id as string, attempt: row.adopted_attempt as number, evidence: row.adopted_evidence as string, at: row.adopted_at as string } } : {}),
    ...(row.removed_reason != null ? { removedReason: row.removed_reason as string } : {}),
    createdAt: row.created_at as string, updatedAt: row.updated_at as string,
  };
}

function toInstruction(row: Row): WorkItemInstruction {
  return {
    id: row.id as string,
    workItemId: row.work_item_id as string,
    clientKey: row.client_key as string,
    body: row.body as string,
    mode: row.mode as InstructionMode,
    actor: row.actor as string,
    controlVersion: row.control_version as number,
    ...(row.input_revision != null ? { inputRevision: row.input_revision as number } : {}),
    status: row.status as InstructionStatus,
    ...(row.stopped_stage_id != null ? { stoppedStageId: row.stopped_stage_id as string, stoppedAttempt: row.stopped_attempt as number } : {}),
    ...(row.exit_error != null ? { exitError: row.exit_error as string } : {}),
    ...(row.exit_confirmed_at != null ? { exitConfirmedAt: row.exit_confirmed_at as string } : {}),
    ...(row.exit_location != null ? { exitLocation: row.exit_location as string } : {}),
    targetWorkItemId: row.target_work_item_id as string,
    ...(row.loaded_stage_id != null ? { loadedStageId: row.loaded_stage_id as string, loadedAttempt: row.loaded_attempt as number } : {}),
    ...(row.verified_note != null ? { verifiedNote: row.verified_note as string } : {}),
    ...(row.decided_by != null ? { decidedBy: row.decided_by as string } : {}),
    ...(row.decision_note != null ? { decisionNote: row.decision_note as string } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

/** 数据库行 → Escalation */
function toEscalation(row: Row): Escalation {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    workItemId: row.work_item_id as string,
    stageId: row.stage_id as string,
    attempt: row.attempt as number,
    kind: row.kind as Escalation['kind'],
    subject: row.subject as string,
    ...(row.detail != null ? { detail: row.detail as string } : {}),
    status: row.status as Escalation['status'],
    ...(row.decision_note != null ? { decisionNote: row.decision_note as string } : {}),
    ...(row.decided_by != null ? { decidedBy: row.decided_by as string } : {}),
    createdAt: row.created_at as string,
    ...(row.decided_at != null ? { decidedAt: row.decided_at as string } : {}),
  };
}

/** 数据库行 → GateApproval */
function toGate(row: Row): GateApproval {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    workItemId: row.work_item_id as string,
    stageId: row.stage_id as string,
    gate: row.gate as GateApproval['gate'],
    subject: JSON.parse(row.subject as string) as GateApproval['subject'],
    objectVersion: row.object_version as string,
    evidence: JSON.parse(row.evidence as string) as Record<string, unknown>,
    status: row.status as GateApproval['status'],
    ...(row.decided_by != null ? { decidedBy: row.decided_by as string } : {}),
    ...(row.decision_note != null ? { decisionNote: row.decision_note as string } : {}),
    createdAt: row.created_at as string,
    ...(row.decided_at != null ? { decidedAt: row.decided_at as string } : {}),
  };
}

/** 数据库行 → ProductArtifact */
function toArtifact(row: Row): ProductArtifact {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    workItemId: row.work_item_id as string,
    stageId: row.stage_id as string,
    attempt: row.attempt as number,
    kind: row.kind as ProductArtifact['kind'],
    version: row.version as number,
    content: row.content as string,
    ...(row.questions != null ? { questions: JSON.parse(row.questions as string) as string[] } : {}),
    ...(row.question_options != null ? { questionOptions: JSON.parse(row.question_options as string) as Array<QuestionOptions | null> } : {}),
    ...(row.answers != null ? { answers: JSON.parse(row.answers as string) as string[] } : {}),
    ...(row.answer_kinds != null ? { answerKinds: JSON.parse(row.answer_kinds as string) as AnswerKind[] } : {}),
    status: row.status as ProductArtifact['status'],
    createdAt: row.created_at as string,
    ...(row.answered_at != null ? { answeredAt: row.answered_at as string } : {}),
    ...(row.answered_by != null ? { answeredBy: row.answered_by as string } : {}),
  };
}

/** 数据库行 → DiscussionMessage */
function toDiscussionMessage(row: Row): DiscussionMessage {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    workItemId: row.work_item_id as string,
    seq: row.seq as number,
    role: row.role as DiscussionMessage['role'],
    ...(row.agent_id != null ? { agentId: row.agent_id as string } : {}),
    body: row.body as string,
    ...(row.tool_calls != null ? { toolCalls: JSON.parse(row.tool_calls as string) as DiscussionToolCall[] } : {}),
    ...(row.artifact_id != null ? { artifactId: row.artifact_id as string } : {}),
    ...(row.reply_status != null ? { replyStatus: row.reply_status as DiscussionMessage['replyStatus'] } : {}),
    ...(row.reply_error != null ? { replyError: row.reply_error as string } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

/** 数据库行 → 项目对话消息 */
function toProjectDiscussionMessage(row: Row): ProjectDiscussionMessage {
  const { workItemId: _workItemId, artifactId: _artifactId, ...message } = toDiscussionMessage(row);
  return { ...message, ...(row.inspection ? {inspection:true} : {}), ...(row.inspection_commit ? {inspectionCommit:row.inspection_commit as string} : {}) };
}

/** 数据库行 → CandidateScore */
function toScore(row: Row): CandidateScore {
  return {
    id: row.id as string,
    candidateId: row.candidate_id as string,
    sourceVersion: row.source_version as string,
    round: row.round as number,
    score: row.score as number,
    verdict: JSON.parse(row.verdict as string) as IssueScore,
    provider: row.provider as string,
    model: row.model as string,
    promptVersion: row.prompt_version as string,
    createdAt: row.created_at as string,
  };
}

/** 数据库行 → Notification */
function toNotification(row: Row): Notification {
  return {
    key: row.key as string,
    kind: row.kind as NotificationKind,
    projectId: row.project_id as string,
    ...(row.work_item_id != null ? { workItemId: row.work_item_id as string } : {}),
    title: row.title as string,
    body: row.body as string,
    ...(row.link != null ? { link: row.link as string } : {}),
    status: row.status as Notification['status'],
    attempts: row.attempts as number,
    ...(row.last_error != null ? { lastError: row.last_error as string } : {}),
    nextAttemptAt: row.next_attempt_at as string,
    createdAt: row.created_at as string,
    ...(row.sent_at != null ? { sentAt: row.sent_at as string } : {}),
    ...(row.channel_message_id != null ? { channelMessageId: row.channel_message_id as string } : {}),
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

  /**
   * 从入站消息发布工作项（#105）：「创建工作项」与「登记这条消息」在同一事务内，
   * 同一条消息重复投递或核心在两步之间崩溃都不会重复创建。
   * @param eventKey 消息的去重键（message:<message_id>）
   * @returns 新建的工作项；这条消息处理过时返回 undefined
   */
  publishFromInbound(eventKey: string, openId: string, input: NewWorkItem, response: (workItem: WorkItem) => string): WorkItem | undefined {
    const at = new Date(this.now()).toISOString();
    let created: WorkItem | undefined;
    this.transaction(() => {
      if (this.inboundEventResponse(eventKey)) return;
      created = this.getWorkItem(this.insertWorkItem(input, at))!;
      this.recordInboundEvent({ eventId: eventKey, kind: 'message', openId, response: response(created) });
    });
    return created;
  }

  /** 记下人在执行中补充的消息（PC-07）：只是记录，送达由转发进程的回执说明 */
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

  /**
   * 审批规则代办的变化（大厅 L7）：在一个事务里写 policy_actions 并追加 policy_action.updated 事件。
   * @param change 写入并返回变化后的代办；返回 undefined 时不追加事件
   */
  policyChange(change: () => PolicyAction | undefined): PolicyAction | undefined {
    let action: PolicyAction | undefined;
    this.transaction(() => {
      action = change();
      if (action) this.appendEvent('policy_action.updated', { action }, new Date(this.now()).toISOString());
    });
    return action;
  }

  /** 协调数据与其 SSE 通知同事务提交；调用方只操作协调表。 */
  coordinationChange(conversationId: string, change: () => void): void {
    this.transaction(() => {
      change();
      this.appendEvent('coordination.updated', { conversationId }, new Date(this.now()).toISOString());
    });
  }

  /**
   * 登记（可选）并执行协调动作，登记、业务结果与创建同事务：执行失败整体回滚，不留下带着错误输入的待执行记录，
   * 模型改正后可以重新调用，管理员重试也不会重放失败的输入。已完成的动作只取原结果，重启不重复。
   * @param register 新动作的种类与输入；省略时执行已登记的动作（重启后恢复）
   */
  executeCoordinationAction(messageId: string, actor: string, register?: { kind: string; input: string }): string {
    let result = '';
    this.transaction(() => { result = this.coordinationActionIn(messageId, actor, register, false); });
    return result;
  }

  /**
   * 协调动作的事务内实现：登记（可选）并执行。
   * @param confirmed 管理员已确认总管的提议：确认本身就是授权，不再看消息的 discuss / delegate
   */
  private coordinationActionIn(messageId: string, actor: string, register: { kind: string; input: string } | undefined, confirmed: boolean): string {
    let result = '';
    if (register) {
      const old = this.stmt('SELECT status, input FROM coordination_actions WHERE message_id = ?').get(messageId) as Row | undefined;
      if (old?.status === 'done' && old.input !== register.input) throw new DiscussionError(409, '本条消息已有不同动作，请发送新消息');
      // 未完成的旧记录从未生效（升级前遗留或执行中断），以本次输入为准
      if (old && old.status !== 'done') this.stmt('UPDATE coordination_actions SET kind = ?, input = ? WHERE message_id = ?').run(register.kind, register.input, messageId);
      if (!old) this.stmt('INSERT INTO coordination_actions(message_id, kind, input, created_at) VALUES(?, ?, ?, ?)')
        .run(messageId, register.kind, register.input, new Date(this.now()).toISOString());
    }
    const row = this.stmt('SELECT * FROM coordination_actions WHERE message_id = ?').get(messageId) as Row | undefined;
    if (!row) throw new DiscussionError(404, '协调动作不存在');
    if (row.status === 'done') return row.result as string;
    const message = this.stmt('SELECT * FROM coordination_messages WHERE id = ?').get(messageId) as Row;
    if (message.actor !== actor || actor !== 'admin') throw new DiscussionError(403, '此动作缺少管理员授权');
    const input = JSON.parse(row.input as string);
    const at = new Date(this.now()).toISOString();
    if (row.kind === 'publish') {
      if (!confirmed && message.intent !== 'delegate') throw new DiscussionError(403, '本条消息只允许讨论');
      const id = this.insertWorkItem({ projectId: input.projectId, title: input.title, goal: input.goal,
        background: `总协调消息 ${messageId}\n原始要求：${message.body}`, publishedBy: actor }, at);
      result = JSON.stringify({ workItemId: id });
    } else if (row.kind === 'plan') {
      const latest = this.listProjectPlans(input.projectId).at(-1)?.version ?? 0;
      if (latest !== input.expectedVersion) throw new DiscussionError(409, '项目方案已变化，请重新讨论');
      const reference = this.insertProjectDiscussion({ projectId: input.projectId, role: 'agent', body: `来自总协调消息 ${messageId} 的待审方案` }, at);
      result = JSON.stringify({ planId: this.insertProjectPlan(input.projectId, reference.id, input.plan, at).id });
    } else if (row.kind === 'instruct') {
      if (!confirmed && message.intent !== 'delegate') throw new DiscussionError(403, '本条消息只允许讨论');
      // 幂等键绑定来源消息：重放与重试复用同一条要求；控制版本冲突照常返回 409
      const { instruction } = this.receiveInstructionIn(input.workItemId, {
        clientKey: `coordination:${messageId}`, expectedControlVersion: input.expectedControlVersion, body: input.body, mode: input.mode,
      }, actor, at);
      result = JSON.stringify({ workItemId: input.workItemId, instructionId: instruction.id });
    } else if (row.kind === 'relate') {
      if (!confirmed && message.intent !== 'delegate') throw new DiscussionError(403, '本条消息只允许讨论');
      // 两端都必须在对话授权的项目内（与协调服务的核对相同，这里在存储层再核对一次）
      const conversation = this.stmt('SELECT project_ids FROM coordination_conversations WHERE id = ?').get(message.conversation_id as string) as Row;
      const { relation } = this.createRelationIn({ kind: input.relationKind, sourceWorkItemId: input.sourceWorkItemId, targetWorkItemId: input.targetWorkItemId,
        reason: input.reason, evidence: input.evidence, affectsCommitments: input.affectsCommitments, clientKey: `coordination:${messageId}` },
        'coordination', actor, new Set(JSON.parse(conversation.project_ids as string) as string[]), at);
      result = JSON.stringify({ workItemId: input.targetWorkItemId, relationId: relation.id });
    } else throw new DiscussionError(400, '不支持的协调动作');
    this.stmt("UPDATE coordination_actions SET status='done',result=? WHERE message_id=?").run(result, messageId);
    // 介入标签（PC-05）：追加要求是故障介入、登记关系是背景转述；管理员已标注的不覆盖
    const label = row.kind === 'instruct' ? 'intervention' : row.kind === 'relate' ? 'context' : undefined;
    if (label) this.stmt("UPDATE coordination_messages SET label = ?, label_source = 'auto' WHERE id = ? AND label IS NULL").run(label, messageId);
    this.appendEvent('coordination.updated', { conversationId: message.conversation_id as string }, at);
    return result;
  }

  /**
   * 确认总管的提议（大厅 L3）：提议状态、动作登记与执行在同一事务里，重复确认返回同一结果。
   * 业务校验不通过（版本已变、目标已完成等）时事务回滚，提议记为 failed 并写明原因，再抛出。
   * @param projectIds 提议所在对话授权的项目：确认时再核对一次
   */
  confirmCoordinationProposal(id: string, actor: string, projectIds: Set<string>): Row {
    try {
      this.transaction(() => {
        const proposal = this.stmt('SELECT * FROM coordination_proposals WHERE id = ?').get(id) as Row | undefined;
        if (!proposal) throw new DiscussionError(404, '提议不存在');
        if (proposal.status === 'confirmed') return;
        if (proposal.status !== 'proposed') throw new DiscussionError(409, proposal.status === 'declined' ? '这张提议已作废' : '这张提议执行失败，请让总管重新提议');
        const input = JSON.parse(proposal.input as string);
        const targets = proposal.kind === 'publish' ? [input.projectId]
          : (proposal.kind === 'instruct' ? [input.workItemId] : [input.sourceWorkItemId, input.targetWorkItemId]).map((w: string) => this.getWorkItem(w)?.projectId);
        if (targets.some((p: string | undefined) => !p || !projectIds.has(p))) throw new DiscussionError(403, '提议的目标不在授权项目中');
        const at = new Date(this.now()).toISOString();
        const result = this.coordinationActionIn(proposal.message_id as string, actor, { kind: proposal.kind as string, input: proposal.input as string }, true);
        this.stmt("UPDATE coordination_proposals SET status = 'confirmed', result = ?, error = NULL, decided_at = ?, decided_by = ? WHERE id = ?").run(result, at, actor, id);
        this.appendEvent('coordination.updated', { conversationId: proposal.conversation_id as string }, at);
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      // 业务上不能执行（4xx，除了「不存在」「已作废」这类提议本身的状态）：记下原因，卡片显示失败
      if (status && status >= 400 && status < 500 && status !== 404) {
        this.transaction(() => {
          const changed = this.stmt("UPDATE coordination_proposals SET status = 'failed', error = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'proposed'")
            .run((error as Error).message.slice(0, 500), new Date(this.now()).toISOString(), actor, id);
          const row = this.stmt('SELECT conversation_id FROM coordination_proposals WHERE id = ?').get(id) as Row | undefined;
          if (changed.changes && row) this.appendEvent('coordination.updated', { conversationId: row.conversation_id as string }, new Date(this.now()).toISOString());
        });
      }
      throw error;
    }
    return this.stmt('SELECT * FROM coordination_proposals WHERE id = ?').get(id) as Row;
  }

  /** 作废总管的提议（「先不」）；已执行的不能作废 */
  declineCoordinationProposal(id: string, actor: string): Row {
    this.transaction(() => {
      const proposal = this.stmt('SELECT * FROM coordination_proposals WHERE id = ?').get(id) as Row | undefined;
      if (!proposal) throw new DiscussionError(404, '提议不存在');
      if (proposal.status === 'declined') return;
      if (proposal.status !== 'proposed') throw new DiscussionError(409, proposal.status === 'confirmed' ? '这张提议已经执行，不能作废' : '这张提议已失败');
      const at = new Date(this.now()).toISOString();
      this.stmt("UPDATE coordination_proposals SET status = 'declined', decided_at = ?, decided_by = ? WHERE id = ?").run(at, actor, id);
      this.appendEvent('coordination.updated', { conversationId: proposal.conversation_id as string }, at);
    });
    return this.stmt('SELECT * FROM coordination_proposals WHERE id = ?').get(id) as Row;
  }

  /** 放弃从未生效的待执行动作（重放时业务校验不通过），重试改由模型重新判断；已完成的动作不受影响。 */
  discardPendingCoordinationAction(messageId: string): void {
    this.stmt("DELETE FROM coordination_actions WHERE message_id = ? AND status <> 'done'").run(messageId);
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
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.projectId, input.template ?? TRIAGE_TEMPLATE, input.title, input.goal, input.background ?? null,
      input.classification ? JSON.stringify(input.classification) : null, input.source ? JSON.stringify(input.source) : null,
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
    if (this.dependencyReason(id)) return this.dependencyReason(id);
    if (this.listGates({ workItemId: id, status: 'pending' }).length) return '请先处理待定门禁审批';
    if (this.listEscalations({ workItemId: id, status: 'pending' }).length) return '请先处理越界请求';
    if (this.listArtifacts({ workItemId: id }).some(a => a.kind === 'clarification' && a.status === 'pending')) return '请先回答澄清问题';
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
        for (const gate of this.listGates({ workItemId }).filter(g => g.status === 'pending' || g.status === 'approved')) {
          this.stmt(`UPDATE gate_approvals SET status = 'superseded', decision_note = ?, decided_at = ? WHERE id = ?`)
            .run(reason, at, gate.id);
          this.appendEvent('gate.updated', { gate: this.getGate(gate.id)! }, at);
        }
        for (const escalation of this.listEscalations({ workItemId, status: 'pending' })) {
          this.stmt(`UPDATE escalations SET status = 'rejected', decision_note = ?, decided_at = ? WHERE id = ?`)
            .run(reason, at, escalation.id);
          this.appendEvent('escalation.updated', { escalation: this.getEscalation(escalation.id)! }, at);
        }
        for (const artifact of this.listArtifacts({ workItemId }).filter(a => a.status === 'pending')) {
          this.stmt(`UPDATE product_artifacts SET status = 'superseded' WHERE id = ?`).run(artifact.id);
          this.appendEvent('artifact.updated', { artifact: this.getArtifact(artifact.id)! }, at);
        }
        this.stopWorkItem(workItemId, reason, at);
      }
      this.appendEvent('work_item.controlled', { workItemId, stageId: stage.id, attempt: stage.attempts, action, actor, ...(input.note ? { note: input.note } : {}),
        ...(action === 'retry' && input.agentId ? { ...(stage.agentId ? { oldAgentId: stage.agentId } : {}), newAgentId: input.agentId, ...(route ? { route } : {}) } : {}),
        ...(action === 'resume' && stage.agentId ? { newAgentId: stage.agentId } : {}) }, at);
    });
    return this.getWorkItem(workItemId)!;
  }

  // —— 运行中纠正（PC-02）：先阻挡旧方向，确认旧执行退出后再载入新要求 ——

  /**
   * 收下一条追加要求并建立阻挡：核对期望的控制版本，控制版本 +1 并暂停任务，与登记指令同事务。
   * 已合并或已完成的任务不倒退（之后的发布照常），改为新建修正任务。
   * @returns 指令，以及是否为本次新建；同键同内容的重复请求返回原指令
   */
  receiveInstruction(workItemId: string, input: NewInstruction, actor: string): { instruction: WorkItemInstruction; created: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { instruction: WorkItemInstruction; created: boolean };
    this.transaction(() => { result = this.receiveInstructionIn(workItemId, input, actor, at); });
    return result;
  }

  /** receiveInstruction 的事务内实现；总协调的「补充执行要求」与登记动作同事务调用 */
  private receiveInstructionIn(workItemId: string, input: NewInstruction, actor: string, at: string): { instruction: WorkItemInstruction; created: boolean } {
    let result!: { instruction: WorkItemInstruction; created: boolean };
    (() => {
      const item = this.getWorkItem(workItemId);
      if (!item) throw new WorkItemControlError(404, '工作项不存在');
      const existing = this.stmt('SELECT * FROM work_item_instructions WHERE work_item_id = ? AND client_key = ?').get(workItemId, input.clientKey) as Row | undefined;
      if (existing) {
        if (existing.body !== input.body || existing.mode !== input.mode) throw new WorkItemControlError(409, '相同发送键对应了不同的要求');
        result = { instruction: toInstruction(existing), created: false };
        return;
      }
      if (item.pausedByInstruction && this.getInstruction(item.pausedByInstruction)?.workItemId !== workItemId)
        throw new WorkItemControlError(409, '修正任务正在等待来源要求的审批，请先处理该决定');
      if (item.stoppedAt) throw new WorkItemControlError(409, '任务已停止，不能再追加要求；请发布新任务');
      // 有人直接接管时（PC-07）只有接管的人能改变方向：总管、关系安排与追加要求都不中止这次执行
      const held = this.listStageTasks(workItemId).find(stage => stage.takeover);
      if (held) throw new WorkItemControlError(409, `任务正由 ${held.takeover!.by} 直接接管，总管只旁观；交还后再追加执行要求`);
      // 两个入口同时修改同一任务：后到的看到的是旧版本，返回冲突而不是覆盖
      if (item.controlVersion !== input.expectedControlVersion)
        throw new WorkItemControlError(409, `任务已被其他操作更新（当前控制版本 ${item.controlVersion}），请查看最新状态后重新发送`);
      const stages = this.listStageTasks(workItemId);
      const id = randomUUID();
      if (item.status === 'completed' || stages.some(s => s.stageKey === 'merge' && s.status === 'completed')) {
        // 原任务继续走完（含发布），不改变它的控制版本，修正要求由新任务另行交付
        this.createCorrection(item, id, input, actor, at);
        this.stmt('UPDATE work_items SET correction_count = correction_count + 1, updated_at = ? WHERE id = ?').run(at, workItemId);
      } else {
        if (item.status === 'failed' && this.listCleanups({ workItemId }).some(c => !isRevocableCleanup(c, at)))
          throw new WorkItemControlError(409, '任务已进入清理流程，无法安全重新开始；请发布新任务');
        const claimed = stages.find(s => s.status === 'claimed');
        this.insertInstruction({ id, workItemId, input, actor, controlVersion: item.controlVersion + 1, status: 'pausing', target: workItemId, stopped: claimed }, at);
        this.stmt('UPDATE work_items SET control_version = ?, paused_by_instruction = ?, updated_at = ? WHERE id = ?')
          .run(item.controlVersion + 1, id, at, workItemId);
      }
      this.appendEvent('work_item.updated', { workItem: this.getWorkItem(workItemId)! }, at);
      const instruction = this.getInstruction(id)!;
      this.appendEvent('work_item.instruction', { instruction }, at);
      result = { instruction, created: true };
    })();
    return result;
  }

  private createCorrection(item: WorkItem, id: string, input: NewInstruction, actor: string, at: string): void {
    const target = this.insertWorkItem({
      projectId: item.projectId,
      // 修正任务沿用原任务绑定的机器（设备约束不因纠正放宽）
      ...(item.machineId ? { machineId: item.machineId } : {}),
      ...(item.template !== TRIAGE_TEMPLATE ? { template: item.template as StageTemplateId } : {}),
      title: `修正：${item.title}`.slice(0, 200),
      goal: `${item.goal}\n\n修正要求：${input.body}`,
      background: `修正${item.status === 'completed' ? '已完成' : '已合并'}的任务 ${item.id}（${item.title}）。原任务不回退，本任务另行交付。${item.background ? `\n原背景：${item.background}` : ''}`,
    }, at);
    this.stmt('UPDATE work_items SET corrects_work_item_id = ? WHERE id = ?').run(item.id, target);
    const status = input.mode === 'replan' ? 'awaiting_approval' : 'applied';
    const inputRevision = input.mode === 'replan' ? undefined : 1;
    if (this.getInstruction(id)) {
      this.updateInstruction(id, { target_work_item_id: target, status, input_revision: inputRevision ?? null, exit_error: null, exit_confirmed_at: at }, at);
    } else {
      this.insertInstruction({ id, workItemId: item.id, input, actor, controlVersion: item.controlVersion, status, inputRevision, target }, at);
    }
    if (input.mode === 'replan') this.stmt('UPDATE work_items SET paused_by_instruction = ? WHERE id = ?').run(id, target);
    this.appendEvent('work_item.updated', { workItem: this.getWorkItem(target)! }, at);
  }

  getInstruction(id: string): WorkItemInstruction | undefined {
    const row = this.stmt('SELECT * FROM work_item_instructions WHERE id = ?').get(id) as Row | undefined;
    return row ? toInstruction(row) : undefined;
  }

  /** 工作项收到的追加要求，按收到的顺序 */
  listInstructions(workItemId: string): WorkItemInstruction[] {
    return (this.stmt('SELECT * FROM work_item_instructions WHERE work_item_id = ? ORDER BY created_at, rowid').all(workItemId) as Row[]).map(toInstruction);
  }

  /** 某状态的全部要求（例如「待我决定」读取待批准的改变方案），按收到的顺序 */
  listInstructionsByStatus(status: InstructionStatus): WorkItemInstruction[] {
    return (this.stmt('SELECT * FROM work_item_instructions WHERE status = ? ORDER BY created_at, rowid').all(status) as Row[]).map(toInstruction);
  }

  // —— 任务关系（PC-03）——

  /**
   * 登记任务关系：核对两端存在、在授权的项目内、不是同一个任务；depends_on 不能成环（连同旧 dependencies 一起算），
   * 目标不能已完成或已停止。会改变目标、优先级或交付承诺的先等批准；其余直接生效。
   * @param projects 允许的项目（总协调为对话授权的项目，管理员为核心配置的项目）
   * @returns 关系，以及是否为本次新建（同幂等键返回原关系）
   */
  createRelation(input: NewRelation, origin: RelationOrigin, actor: string, projects: Iterable<string>): { relation: WorkItemRelation; created: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { relation: WorkItemRelation; created: boolean };
    this.transaction(() => { result = this.createRelationIn(input, origin, actor, new Set(projects), at); });
    return result;
  }

  getRelation(id: string): WorkItemRelation | undefined {
    const row = this.stmt('SELECT * FROM work_item_relations WHERE id = ?').get(id) as Row | undefined;
    return row ? toRelation(row) : undefined;
  }

  /** 与某任务相关的全部关系（它是来源或目标），按登记顺序 */
  listRelations(workItemId: string): WorkItemRelation[] {
    return (this.stmt('SELECT * FROM work_item_relations WHERE source_work_item_id = ? OR target_work_item_id = ? ORDER BY created_at, rowid')
      .all(workItemId, workItemId) as Row[]).map(toRelation);
  }

  /** 某状态的全部关系（「待我决定」读取等批准的关系） */
  listRelationsByStatus(status: RelationStatus): WorkItemRelation[] {
    return (this.stmt('SELECT * FROM work_item_relations WHERE status = ? ORDER BY created_at, rowid').all(status) as Row[]).map(toRelation);
  }

  /** 管理员批准或拒绝等决定的关系；批准后按生效时的状态处理（固定结论、已开始的目标走运行中纠正） */
  decideRelation(id: string, decision: 'approved' | 'rejected', note: string | undefined, actor: string): WorkItemRelation {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const relation = this.getRelation(id);
      if (!relation) throw new WorkItemControlError(404, '关系不存在');
      if (relation.status !== 'awaiting_decision') throw new WorkItemControlError(409, '这条关系当前不需要决定，请刷新后查看');
      this.updateRelation(id, { status: decision === 'approved' ? 'active' : 'rejected', decided_by: actor, decision_note: note ?? null }, at);
      if (decision === 'approved') this.activateRelation(this.getRelation(id)!, actor, at);
    });
    return this.getRelation(id)!;
  }

  /**
   * 移除关系：前置依赖不再阻止目标；已送达的资料不会从已执行的尝试里撤回（需要时给目标追加要求）。
   */
  removeRelation(id: string, reason: string, actor: string): WorkItemRelation {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const relation = this.getRelation(id);
      if (!relation) throw new WorkItemControlError(404, '关系不存在');
      if (relation.status === 'removed' || relation.status === 'rejected') throw new WorkItemControlError(409, '这条关系已不再生效');
      this.updateRelation(id, { status: 'removed', removed_reason: `${reason}（${actor}）` }, at);
    });
    return this.getRelation(id)!;
  }

  private createRelationIn(input: NewRelation, origin: RelationOrigin, actor: string, projects: Set<string>, at: string): { relation: WorkItemRelation; created: boolean } {
    if (input.clientKey) {
      const existing = this.stmt('SELECT * FROM work_item_relations WHERE client_key = ?').get(input.clientKey) as Row | undefined;
      if (existing) {
        const relation = toRelation(existing);
        if (relation.kind !== input.kind || relation.sourceWorkItemId !== input.sourceWorkItemId || relation.targetWorkItemId !== input.targetWorkItemId)
          throw new WorkItemControlError(409, '相同发送键对应了不同的关系');
        return { relation, created: false };
      }
    }
    const source = this.getWorkItem(input.sourceWorkItemId);
    const target = this.getWorkItem(input.targetWorkItemId);
    if (!source || !target) throw new WorkItemControlError(404, '关系的来源或目标任务不存在');
    // 引用不能突破项目边界：两端都必须在授权的项目内
    if (!projects.has(source.projectId) || !projects.has(target.projectId)) throw new WorkItemControlError(403, '关系的来源或目标不在授权的项目内');
    if (source.id === target.id) throw new WorkItemControlError(400, '任务不能与自己建立关系');
    if (origin === 'coordination' && !input.evidence?.trim()) throw new WorkItemControlError(400, '总协调识别的关系必须附依据');
    if (target.stoppedAt) throw new WorkItemControlError(409, '目标任务已停止，不能再建立关系');
    if (target.status === 'completed') throw new WorkItemControlError(409, '目标任务已完成，不能再建立关系；需要时给它追加要求或另建任务');
    if (this.stmt(`SELECT 1 FROM work_item_relations WHERE kind = ? AND source_work_item_id = ? AND target_work_item_id = ? AND status IN ('awaiting_decision', 'active')`)
      .get(input.kind, source.id, target.id)) throw new WorkItemControlError(409, '已有相同的关系');
    if (input.kind === 'depends_on' && this.waitsFor(source.id, target.id))
      throw new WorkItemControlError(409, `会形成循环依赖：「${source.title}」已经（直接或间接）依赖「${target.title}」`);
    const id = randomUUID();
    this.stmt(`INSERT INTO work_item_relations (id, kind, source_work_item_id, target_work_item_id, reason, origin, evidence, actor, client_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, input.kind, source.id, target.id, input.reason, origin, input.evidence ?? null, actor,
      input.clientKey ?? null, input.affectsCommitments ? 'awaiting_decision' : 'active', at, at);
    const relation = this.getRelation(id)!;
    this.appendEvent('work_item.relation', { relation }, at);
    if (relation.status === 'active') this.activateRelation(relation, actor, at);
    return { relation: this.getRelation(id)!, created: true };
  }

  /**
   * 关系生效：资料关联在来源已完成时立即固定结论；前置依赖加给已经开始执行的目标时，经运行中纠正（PC-02）暂停、
   * 确认旧执行退出后再按依赖等待——不能在后台改一条关系却让旧执行继续。必须在事务内调用
   */
  private activateRelation(relation: WorkItemRelation, actor: string, at: string): void {
    if (relation.kind === 'context') return this.pinContextsFrom(relation.sourceWorkItemId, at);
    const target = this.getWorkItem(relation.targetWorkItemId)!;
    const source = this.getWorkItem(relation.sourceWorkItemId)!;
    const started = this.listStageTasks(target.id).some(s => s.attempts > 0);
    if (!started || target.pausedByInstruction || source.status === 'completed') return;
    this.receiveInstructionIn(target.id, {
      clientKey: `relation:${relation.id}`, expectedControlVersion: target.controlVersion, mode: 'constraint',
      body: `新增前置任务「${source.title}」（项目 ${source.projectId}）：在它完成前暂停，完成后再按原要求继续。原因：${relation.reason}`,
    }, actor, at);
  }

  /** from 是否（直接或经旧 dependencies / 前置关系间接）等待 to */
  private waitsFor(from: string, to: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(this.getWorkItem(id)?.dependencies ?? []));
      for (const relation of this.activeRelations(id, 'depends_on', true)) stack.push(relation.sourceWorkItemId);
    }
    return false;
  }

  /** 以该任务为目标、仍生效的关系；includePending 时连等批准的也算（成环检查用） */
  private activeRelations(targetId: string, kind: RelationKind, includePending = false): WorkItemRelation[] {
    return (this.stmt(`SELECT * FROM work_item_relations WHERE target_work_item_id = ? AND kind = ? AND status IN (${includePending ? "'active', 'awaiting_decision'" : "'active'"}) ORDER BY created_at, rowid`)
      .all(targetId, kind) as Row[]).map(toRelation);
  }

  /**
   * 来源任务完成（或资料关联生效时来源已完成）：固定它的结论。目标还没载入时替换为新版本；
   * 已载入时不替换，只标「来源已更新」，由管理员决定是否给目标追加要求。必须在事务内调用
   */
  private pinContextsFrom(sourceId: string, at: string): void {
    const source = this.getWorkItem(sourceId)!;
    if (source.status !== 'completed') return;
    const final = conclusionStage(this.listStageTasks(sourceId));
    if (!final) return;
    const conclusion = sourceConclusion({ projectId: source.projectId, title: source.title, stage: { id: final.id, stageKey: final.stageKey, attempts: final.attempts, result: final.result! },
      ...(source.pullRequest ? { pullRequest: source.pullRequest } : {}) });
    for (const row of this.stmt(`SELECT * FROM work_item_relations WHERE source_work_item_id = ? AND kind = 'context' AND status = 'active'`).all(sourceId) as Row[]) {
      const relation = toRelation(row);
      if (relation.pinned?.digest === conclusion.digest) continue;
      if (relation.delivered) {
        if (!relation.sourceChangedAt) this.updateRelation(relation.id, { source_changed_at: at }, at);
        continue;
      }
      this.updateRelation(relation.id, { pinned_stage_id: final.id, pinned_attempt: final.attempts, pinned_digest: conclusion.digest, pinned_summary: conclusion.summary, pinned_at: at }, at);
    }
  }

  /** 认领时送达已固定的资料，并在阶段上记下这次尝试的输入清单（输入版本 + 资料版本）。必须在事务内调用 */
  private deliverContexts(stage: StageTask, inputRevision: number, at: string): void {
    const contexts = this.activeRelations(stage.workItemId, 'context').filter(relation => relation.pinned);
    for (const relation of contexts.filter(relation => !relation.delivered))
      this.updateRelation(relation.id, { delivered_stage_id: stage.id, delivered_attempt: stage.attempts, delivered_input_revision: inputRevision, delivered_digest: relation.pinned!.digest, delivered_at: at }, at);
    const manifest = { inputRevision, contexts: contexts.map(relation => ({ relationId: relation.id, sourceWorkItemId: relation.sourceWorkItemId,
      sourceStageId: relation.pinned!.stageId, sourceAttempt: relation.pinned!.attempt, digest: relation.pinned!.digest })) };
    this.stmt('UPDATE stage_tasks SET input_manifest = ? WHERE id = ?').run(JSON.stringify(manifest), stage.id);
  }

  /** 阶段完成时：结果里声明 CONTEXT_USED 的、确实送达给这次尝试的资料记为已采用。必须在事务内调用 */
  private adoptContexts(stage: StageTask, result: string, at: string): void {
    const declared = adoptedRelations(result);
    if (!declared.size) return;
    const manifest = this.inputManifest(stage.id);
    for (const entry of manifest?.contexts ?? []) {
      const line = declared.get(entry.relationId.toLowerCase());
      const relation = line ? this.getRelation(entry.relationId) : undefined;
      if (!relation || relation.adopted || relation.status !== 'active') continue;
      this.updateRelation(relation.id, { adopted_stage_id: stage.id, adopted_attempt: stage.attempts, adopted_evidence: line!, adopted_at: at }, at);
    }
  }

  /** 某阶段最近一次尝试的输入清单 */
  inputManifest(stageId: string): { inputRevision: number; contexts: Array<{ relationId: string; sourceWorkItemId: string; sourceStageId: string; sourceAttempt: number; digest: string }> } | undefined {
    const row = this.stmt('SELECT input_manifest FROM stage_tasks WHERE id = ?').get(stageId) as Row | undefined;
    return row?.input_manifest ? JSON.parse(row.input_manifest as string) : undefined;
  }

  /** 更新关系的若干列并追加事件。必须在事务内调用 */
  private updateRelation(id: string, fields: Record<string, string | number | null>, at: string): void {
    const columns = Object.keys(fields);
    this.stmt(`UPDATE work_item_relations SET ${columns.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...columns.map(c => fields[c]), at, id);
    this.appendEvent('work_item.relation', { relation: this.getRelation(id)! }, at);
  }

  // —— 远端尝试的停止命令（PC-04）——

  /**
   * 登记远端尝试的停止命令；同一尝试只登记一次（之后的调用返回原记录，控制版本不变）。
   * 守护进程在领取指派与心跳时收到它，确认容器停止后回执。
   */
  requestRemoteStop(input: Omit<RemoteStopRequest, 'requestedAt' | 'confirmedAt' | 'receipt'>): RemoteStopRequest {
    this.stmt(`INSERT OR IGNORE INTO remote_stop_requests (attempt_key, machine_id, project_id, work_item_id, stage_id, attempt, control_version, reason, requested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.attemptKey, input.machineId, input.projectId, input.workItemId, input.stageId, input.attempt,
      input.controlVersion, input.reason, new Date(this.now()).toISOString());
    return this.getRemoteStop(input.attemptKey)!;
  }

  getRemoteStop(attemptKey: string): RemoteStopRequest | undefined {
    const row = this.stmt('SELECT * FROM remote_stop_requests WHERE attempt_key = ?').get(attemptKey) as Row | undefined;
    return row ? toRemoteStop(row) : undefined;
  }

  /** 某台机器还没回执的停止命令 */
  pendingRemoteStops(machineId: string): RemoteStopRequest[] {
    return (this.stmt('SELECT * FROM remote_stop_requests WHERE machine_id = ? AND confirmed_at IS NULL ORDER BY requested_at, rowid').all(machineId) as Row[]).map(toRemoteStop);
  }

  /**
   * 收下守护进程的停止回执：只接受原机器、原尝试、原控制版本；重复回执不再改动。
   * 确认后在对应的指令上记下旧执行停在哪里（远端未提交文件的实际位置）。
   * @returns accepted：本次确认；duplicate：已确认过；其余为拒收原因
   */
  confirmRemoteStop(machine: { id: string; name: string }, attemptKey: string, receipt: RemoteStopReceipt): 'accepted' | 'duplicate' | 'unknown' | 'mismatch' {
    const at = new Date(this.now()).toISOString();
    let outcome: 'accepted' | 'duplicate' | 'unknown' | 'mismatch' = 'unknown';
    this.transaction(() => {
      const request = this.getRemoteStop(attemptKey);
      if (!request || request.machineId !== machine.id) { outcome = 'unknown'; return; }
      if (request.controlVersion !== receipt.controlVersion) { outcome = 'mismatch'; return; }
      if (request.confirmedAt) { outcome = 'duplicate'; return; }
      this.stmt('UPDATE remote_stop_requests SET confirmed_at = ?, receipt = ? WHERE attempt_key = ?').run(at, JSON.stringify(receipt), attemptKey);
      const location = receipt.recoveryPath
        ? `远端机器「${machine.name}」已停止旧执行；未提交的文件保留在那台机器的 ${receipt.recoveryPath}（不是核心副本，不会带入新尝试）`
        : `远端机器「${machine.name}」已停止旧执行；没有未提交的文件`;
      for (const instruction of this.listInstructions(request.workItemId)
        .filter(i => i.stoppedStageId === request.stageId && i.stoppedAttempt === request.attempt && i.exitLocation !== location))
        this.updateInstruction(instruction.id, { exit_location: location }, at);
      outcome = 'accepted';
    });
    return outcome;
  }

  /** 正在应用运行中纠正的工作项 */
  pausedWorkItemIds(): string[] {
    return (this.stmt('SELECT id FROM work_items WHERE paused_by_instruction IS NOT NULL AND deleted_at IS NULL ORDER BY created_at, id').all() as Row[]).map(r => r.id as string);
  }

  /** 没能确认旧执行已退出（查询失败不等于已退出）：记下原因，任务保持暂停，调度器之后再试 */
  noteInstructionExit(workItemId: string, error: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      for (const instruction of this.listInstructions(workItemId).filter(i => i.status === 'pausing' && i.exitError !== error))
        this.updateInstruction(instruction.id, { exit_error: error }, at);
    });
  }

  /**
   * 调度器确认旧执行已退出后调用：被中止的尝试放回就绪（不计入故障重试），
   * 补充约束分配新的输入版本，改变方案转待审批；没有待审批时从合适的阶段重新开始。
   */
  settleInstructions(workItemId: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const item = this.getWorkItem(workItemId);
      if (!item?.pausedByInstruction) return;
      const pausing = this.listInstructions(workItemId).filter(i => i.status === 'pausing');
      if (!pausing.length) return;
      if (item.pullRequest?.mergedSha) {
        for (const instruction of pausing) {
          this.createCorrection(item, instruction.id, { clientKey: instruction.clientKey, body: instruction.body, mode: instruction.mode, expectedControlVersion: item.controlVersion }, instruction.actor, at);
        }
        const merge = this.listStageTasks(workItemId).find(s => s.stageKey === 'merge')!;
        this.stmt("UPDATE stage_tasks SET status = 'completed', result = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ?").run(`已核对合并提交 ${item.pullRequest.mergedSha}`, at, merge.id);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(merge.id)! }, at);
        this.stmt('UPDATE work_items SET paused_by_instruction = NULL, correction_count = correction_count + 1 WHERE id = ?').run(workItemId);
        this.unlockNext(merge, at);
        this.setWorkItemStatus(workItemId, this.listStageTasks(workItemId).every(s => s.status === 'completed') ? 'completed' : 'running', at);
        return;
      }
      const claimed = this.listStageTasks(workItemId).find(s => s.status === 'claimed');
      if (claimed) {
        // 这次尝试是被纠正中止的，不算故障中断：自动重试上限照常只统计故障
        this.stmt(`UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, retry_base = retry_base + 1, updated_at = ? WHERE id = ?`)
          .run(at, claimed.id);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(claimed.id)! }, at);
      }
      let revision = item.inputRevision;
      for (const instruction of pausing) {
        if (instruction.mode === 'constraint') this.updateInstruction(instruction.id, { status: 'applied', input_revision: ++revision, exit_error: null, exit_confirmed_at: at }, at);
        else this.updateInstruction(instruction.id, { status: 'awaiting_approval', exit_error: null, exit_confirmed_at: at }, at);
      }
      if (revision !== item.inputRevision) this.stmt('UPDATE work_items SET input_revision = ?, updated_at = ? WHERE id = ?').run(revision, at, workItemId);
      this.restartIfSettled(workItemId, at);
    });
  }

  /** 管理员对「改变方案」的要求作决定：批准后载入，拒绝后按原要求继续；都在旧执行确认退出之后 */
  decideInstruction(workItemId: string, instructionId: string, decision: 'approved' | 'rejected', note: string | undefined, actor: string): WorkItemInstruction {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const instruction = this.getInstruction(instructionId);
      if (!instruction || instruction.workItemId !== workItemId) throw new WorkItemControlError(404, '要求不存在');
      if (instruction.status !== 'awaiting_approval') throw new WorkItemControlError(409, '这条要求当前不需要审批，请刷新后查看');
      if (instruction.targetWorkItemId !== workItemId) {
        const target = instruction.targetWorkItemId;
        this.updateInstruction(instructionId, { decided_by: actor, decision_note: note ?? null, input_revision: decision === 'approved' ? 1 : null, status: decision === 'approved' ? 'applied' : 'rejected' }, at);
        this.stmt('UPDATE work_items SET paused_by_instruction = NULL WHERE id = ?').run(target);
        if (decision === 'rejected') {
          for (const stage of this.listStageTasks(target)) {
            this.stmt("UPDATE stage_tasks SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(note ?? '修正方案被拒绝', at, stage.id);
            this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
          }
          this.stopWorkItem(target, note ?? '修正方案被拒绝', at);
        }
        this.appendEvent('work_item.updated', { workItem: this.getWorkItem(target)! }, at);
        return;
      }
      const decided = { decided_by: actor, decision_note: note ?? null };
      if (decision === 'approved') {
        const revision = this.getWorkItem(workItemId)!.inputRevision + 1;
        this.updateInstruction(instructionId, { ...decided, status: 'applied', input_revision: revision }, at);
        this.stmt('UPDATE work_items SET input_revision = ?, updated_at = ? WHERE id = ?').run(revision, at, workItemId);
      } else this.updateInstruction(instructionId, { ...decided, status: 'rejected' }, at);
      this.restartIfSettled(workItemId, at);
    });
    return this.getInstruction(instructionId)!;
  }

  /**
   * 交付、合并、发布等外部操作前调用：该尝试已被运行中纠正取代（或任务正暂停）时返回原因，调用方不得再执行外部操作。
   * 已经发出的外部操作不能撤回，之后的尝试仍按外部操作记录核对真实结果。
   */
  controlStaleReason(stage: Pick<StageTask, 'id' | 'attempts' | 'controlVersion'>): string | undefined {
    const current = this.getStageTask(stage.id);
    if (!current) return '阶段不存在';
    if (current.attempts !== stage.attempts || (current.controlVersion ?? 1) !== (stage.controlVersion ?? 1) || this.getWorkItem(current.workItemId)!.pausedByInstruction || this.isStaleClaim(current))
      return '管理员追加了执行要求，这次尝试已被取代，不再执行外部操作';
    return undefined;
  }

  /** 新纠正路径必须携带认领快照；从未发生运行中纠正的旧调用仍可传阶段 ID。事务内检查，避免同 owner 的新认领接收旧结果。 */
  private acceptAttempt(ref: string | StageTask, owner: string, outcome: Extract<TaskEvent, { type: 'stage_task.stale_result' }>['payload']['outcome']): boolean {
    const current = this.getStageTask(typeof ref === 'string' ? ref : ref.id);
    if (!current) return false;
    const item = this.getWorkItem(current.workItemId)!;
    const valid = typeof ref === 'string'
      ? !this.stmt('SELECT 1 FROM work_item_instructions WHERE work_item_id = ? AND control_version > 1 LIMIT 1').get(item.id)
      : !this.controlStaleReason(ref);
    if (!valid) this.appendEvent('stage_task.stale_result', {
      workItemId: current.workItemId, stageId: current.id,
      attempt: typeof ref === 'string' ? current.attempts : ref.attempts, outcome,
    }, new Date(this.now()).toISOString());
    return valid && current.owner === owner;
  }

  /** 认领时的控制版本已不是工作项当前的控制版本 */
  private isStaleClaim(stage: StageTask): boolean {
    return (stage.controlVersion ?? 1) !== this.getWorkItem(stage.workItemId)!.controlVersion;
  }

  /** 旧尝试的写回因控制版本过期没有生效：留一条历史事件作证据。必须在事务内调用 */
  private noteStaleResult(stageId: string, owner: string, outcome: Extract<TaskEvent, { type: 'stage_task.stale_result' }>['payload']['outcome'], detail: string | undefined, at: string): void {
    const stage = this.getStageTask(stageId);
    if (!stage || stage.status !== 'claimed' || stage.owner !== owner || !this.isStaleClaim(stage)) return;
    this.appendEvent('stage_task.stale_result', { workItemId: stage.workItemId, stageId, attempt: stage.attempts, outcome,
      ...(detail ? { detail: detail.slice(0, 2000) } : {}) }, at);
  }

  /**
   * 没有仍在阻挡的指令时解除暂停，从合适的阶段重新开始。必须在事务内调用。
   * - 研发阶段之后（交付、CI、测试、合并门禁）才纠正：退回研发，后续阶段等研发完成，旧审批与待决定事项作废；
   * - 其他情况：当前阶段重新就绪。
   * 纠正不计入修复轮次，也不清零故障计数。
   */
  private restartIfSettled(workItemId: string, at: string): void {
    const instructions = this.listInstructions(workItemId);
    if (instructions.some(i => isOpenInstruction(i.status))) return;
    const item = this.getWorkItem(workItemId)!;
    const stages = this.listStageTasks(workItemId);
    const current = stages.find(s => s.status !== 'completed');
    const note = '管理员追加了执行要求，按新要求重新执行';
    if (current) {
      const develop = item.template === 'development' ? this.findDevelopStage(current) : undefined;
      const reset = develop ? stages.filter(s => s.seq >= develop.seq) : [current];
      for (const stage of reset) {
        this.stmt(`UPDATE stage_tasks SET status = ?, owner = NULL, lease_expires_at = NULL, attention_reason = NULL,
          waiting_reason = NULL, error = NULL, result = NULL, updated_at = ? WHERE id = ?`)
          .run(stage.id === (develop ?? current).id ? 'ready' : 'blocked', at, stage.id);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      }
      for (const gate of this.listGates({ workItemId }).filter(g => g.status === 'pending' || g.status === 'approved')) {
        this.stmt(`UPDATE gate_approvals SET status = 'superseded', decision_note = ?, decided_at = ? WHERE id = ?`).run(note, at, gate.id);
        this.appendEvent('gate.updated', { gate: this.getGate(gate.id)! }, at);
      }
      for (const escalation of this.listEscalations({ workItemId, status: 'pending' })) {
        this.stmt(`UPDATE escalations SET status = 'dismissed', decision_note = ?, decided_at = ? WHERE id = ?`).run(note, at, escalation.id);
        this.appendEvent('escalation.updated', { escalation: this.getEscalation(escalation.id)! }, at);
      }
      for (const artifact of this.listArtifacts({ workItemId }).filter(a => a.status === 'pending')) {
        this.stmt(`UPDATE product_artifacts SET status = 'superseded' WHERE id = ?`).run(artifact.id);
        this.appendEvent('artifact.updated', { artifact: this.getArtifact(artifact.id)! }, at);
      }
      // 与手动重试相同：撤销未到期的 worktree 删除，丢弃旧 diff 摘要
      this.stmt(`DELETE FROM cleanup_tasks WHERE work_item_id = ? AND kind = 'remove_worktrees' AND status = 'pending' AND due_at > ?`).run(workItemId, at);
      this.stmt('DELETE FROM work_item_diffs WHERE work_item_id = ?').run(workItemId);
    }
    const corrected = instructions.some(i => i.status === 'applied' && i.targetWorkItemId === workItemId);
    this.stmt(`UPDATE work_items SET paused_by_instruction = NULL, correction_count = correction_count + ?, updated_at = ? WHERE id = ?`)
      .run(corrected ? 1 : 0, at, workItemId);
    const status = !current ? item.status : stages.some(s => s.attempts > 0) ? 'running' : 'pending';
    this.setWorkItemStatus(workItemId, status, at);
  }

  /** 新尝试认领时：输入版本已覆盖的指令记为已载入。必须在事务内调用 */
  private markInstructionsLoaded(stage: StageTask, revision: number, at: string): void {
    const rows = this.stmt(`SELECT id FROM work_item_instructions WHERE target_work_item_id = ? AND status = 'applied' AND input_revision <= ?`)
      .all(stage.workItemId, revision) as Row[];
    for (const { id } of rows) this.updateInstruction(id as string, { status: 'loaded', loaded_stage_id: stage.id, loaded_attempt: stage.attempts }, at);
  }

  /**
   * 阶段完成后核验已载入的指令：开发任务的测试阶段通过（失败会退回研发，不走到这里），或任务完成。
   * 这只说明按新要求执行后通过了原有的测试与门禁；要求本身是否被遵守，以测试与交付结果为准。必须在事务内调用
   */
  private verifyInstructions(stage: StageTask, at: string): void {
    const item = this.getWorkItem(stage.workItemId)!;
    const passedTest = item.template === 'development' && stage.capability === 'test';
    if (!passedTest && item.status !== 'completed') return;
    const revision = stage.inputRevision ?? 1;
    const rows = this.stmt(`SELECT id FROM work_item_instructions WHERE target_work_item_id = ? AND status = 'loaded' AND input_revision <= ?`)
      .all(stage.workItemId, revision) as Row[];
    const note = passedTest ? `测试阶段第 ${stage.attempts} 次尝试通过（输入第 ${revision} 版）` : `任务完成（${stage.stageKey} 阶段第 ${stage.attempts} 次尝试，输入第 ${revision} 版）`;
    for (const { id } of rows) this.updateInstruction(id as string, { status: 'verified', verified_note: note }, at);
  }

  private insertInstruction(input: { id: string; workItemId: string; input: NewInstruction; actor: string; controlVersion: number; status: InstructionStatus;
    inputRevision?: number; target: string; stopped?: StageTask }, at: string): void {
    this.stmt(`INSERT INTO work_item_instructions (id, work_item_id, client_key, body, mode, actor, control_version, input_revision, status,
      stopped_stage_id, stopped_attempt, target_work_item_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.id, input.workItemId, input.input.clientKey, input.input.body, input.input.mode, input.actor, input.controlVersion,
        input.inputRevision ?? null, input.status, input.stopped?.id ?? null, input.stopped?.attempts ?? null, input.target, at, at);
  }

  /** 更新指令的若干列并追加事件。必须在事务内调用 */
  private updateInstruction(id: string, fields: Record<string, string | number | null>, at: string): void {
    const columns = Object.keys(fields);
    this.stmt(`UPDATE work_item_instructions SET ${columns.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...columns.map(c => fields[c]), at, id);
    this.appendEvent('work_item.instruction', { instruction: this.getInstruction(id)! }, at);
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
      if (!target || this.dependencyReason(target.workItemId)) return;
      const item = this.getWorkItem(target.workItemId)!;
      // 正在应用运行中纠正：确认旧执行退出、载入新要求之前不开始新尝试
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
      this.markInstructionsLoaded(stage, item.inputRevision, at);
      this.deliverContexts(stage, item.inputRevision, at);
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
      if (!this.acceptAttempt(ref, expectedOwner, 'released')) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(at, stageId, expectedOwner);
      released = changes === 1;
      if (released) this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stageId)! }, at);
      else this.noteStaleResult(stageId, expectedOwner, 'released', undefined, at);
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
      if (!this.acceptAttempt(ref, expectedOwner, 'needs_attention')) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'needs_attention', attention_reason = ?, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(reason, at, stageId, expectedOwner);
      marked = changes === 1;
      if (!marked) { this.noteStaleResult(stageId, expectedOwner, 'needs_attention', reason, at); return; }
      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      this.setWorkItemStatus(stage.workItemId, 'needs_attention', at);
      // 管理员可能在暂停完成前就已作出决定：这里补上「决定后的去向」
      this.settleEscalatedStage(stage, at);
      this.settleGatedStage(stage, at);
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
      if (!this.acceptAttempt(ref, expectedOwner, 'needs_attention')) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, retry_base = attempts,
          attention_reason = NULL, waiting_reason = NULL, error = NULL, result = NULL, retry_agent_id = ?,
          resume_request_attempt = attempts, resume_request_by = ?, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(request.agentId, request.actor, at, ref.id, expectedOwner);
      switched = changes === 1;
      if (!switched) { this.noteStaleResult(ref.id, expectedOwner, 'needs_attention', '本会话交接', at); return; }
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

  /**
   * 新建越界请求；同一阶段同一次尝试已有相同事项的待处理请求时不重复创建。
   * @returns 请求，以及是否为本次新建（新建时调用方应暂停阶段）
   */
  openEscalation(input: NewEscalation): { escalation: Escalation; created: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { escalation: Escalation; created: boolean };
    this.transaction(() => {
      const existing = this.stmt(`
        SELECT * FROM escalations WHERE stage_id = ? AND attempt = ? AND kind = ? AND subject = ? AND status = 'pending'
      `).get(input.stageId, input.attempt, input.kind, input.subject) as Row | undefined;
      if (existing) {
        result = { escalation: toEscalation(existing), created: false };
        return;
      }
      const id = randomUUID();
      this.stmt(`
        INSERT INTO escalations (id, project_id, work_item_id, stage_id, attempt, kind, subject, detail, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(id, input.projectId, input.workItemId, input.stageId, input.attempt, input.kind, input.subject, input.detail ?? null, at);
      const escalation = this.getEscalation(id)!;
      this.appendEvent('escalation.updated', { escalation }, at);
      result = { escalation, created: true };
    });
    return result;
  }

  getEscalation(id: string): Escalation | undefined {
    const row = this.stmt('SELECT * FROM escalations WHERE id = ?').get(id) as Row | undefined;
    return row ? toEscalation(row) : undefined;
  }

  /** 按条件列出越界请求，先创建的在前 */
  listEscalations(filter: { status?: Escalation['status']; workItemId?: string; stageId?: string } = {}): Escalation[] {
    const rows = this.stmt(`
      SELECT * FROM escalations
      WHERE (:status IS NULL OR status = :status) AND (:workItem IS NULL OR work_item_id = :workItem) AND (:stage IS NULL OR stage_id = :stage)
      ORDER BY created_at, rowid
    `).all({ status: filter.status ?? null, workItem: filter.workItemId ?? null, stage: filter.stageId ?? null }) as Row[];
    return rows.map(toEscalation);
  }

  /**
   * 管理员批准或拒绝越界请求。
   * - 批准网络请求：对该工作项开放该主机；
   * - 拒绝：同一次尝试的其他待处理请求一并拒绝（任务已停止，不再需要决定）；
   * 若阶段已暂停，立即按决定处理阶段去向（见 settleEscalatedStage）。
   * @param decidedBy 决定人：桌面端为 admin，飞书为 feishu:<显示名>
   * @returns 决定后的请求；请求不存在或已决定过时返回 undefined
   */
  decideEscalation(id: string, decision: 'approved' | 'rejected', note?: string, decidedBy = 'admin'): Escalation | undefined {
    const at = new Date(this.now()).toISOString();
    let decided: Escalation | undefined;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE escalations SET status = ?, decision_note = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'
      `).run(decision, note ?? null, at, decidedBy, id);
      if (changes !== 1) return;
      const current = this.getEscalation(id)!;
      decided = current;
      this.appendEvent('escalation.updated', { escalation: current }, at);

      if (decision === 'approved' && current.kind === 'network') {
        this.stmt(`
          INSERT INTO network_grants (work_item_id, host, escalation_id, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (work_item_id, host) DO NOTHING
        `).run(current.workItemId, current.subject, id, at);
      }
      if (decision === 'rejected') {
        for (const other of this.listEscalations({ stageId: current.stageId, status: 'pending' }).filter(e => e.attempt === current.attempt)) {
          this.stmt(`UPDATE escalations SET status = 'rejected', decision_note = ?, decided_at = ? WHERE id = ?`)
            .run(CASCADE_REJECT_NOTE, at, other.id);
          this.appendEvent('escalation.updated', { escalation: this.getEscalation(other.id)! }, at);
        }
      }
      const stage = this.getStageTask(current.stageId);
      if (stage?.status === 'needs_attention') this.settleEscalatedStage(stage, at);
    });
    return decided;
  }

  /** 将回环代理误报作废并重试，不授予任何网络权限。必须记录原因。 */
  dismissLoopbackEscalation(id: string, note: string): Escalation | undefined {
    const reason = note.trim();
    if (!reason) return undefined;
    const at = new Date(this.now()).toISOString();
    let dismissed: Escalation | undefined;
    this.transaction(() => {
      const current = this.getEscalation(id);
      if (!current || current.status !== 'pending' || current.kind !== 'network'
        || !['localhost', '127.0.0.1', '::1'].includes(current.subject.toLowerCase())) return;
      const stage = this.getStageTask(current.stageId);
      if (!stage || stage.status !== 'needs_attention' || stage.attempts !== current.attempt) return;
      this.stmt("UPDATE escalations SET status = 'dismissed', decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
        .run(reason, at, id);
      dismissed = this.getEscalation(id)!;
      this.appendEvent('escalation.updated', { escalation: dismissed }, at);
      this.settleEscalatedStage(stage, at);
    });
    return dismissed;
  }

  /**
   * 处理因越界请求而暂停的阶段：本次尝试的请求全部有了决定后，
   * 有任何拒绝 → 阶段与工作项失败；其余均批准或作废 → 阶段回到就绪、重新执行。还有待处理的请求时不动。
   * 必须在事务内、阶段处于 needs_attention 时调用。
   */
  private settleEscalatedStage(stage: StageTask, at: string): void {
    const escalations = this.listEscalations({ stageId: stage.id }).filter(e => e.attempt === stage.attempts);
    if (escalations.length === 0 || escalations.some(e => e.status === 'pending')) return;
    // 失败原因取管理员亲自拒绝的那条，而不是被连带关闭的
    const rejected = escalations.find(e => e.status === 'rejected' && e.decisionNote !== CASCADE_REJECT_NOTE)
      ?? escalations.find(e => e.status === 'rejected');
    if (rejected) {
      const reason = `越界请求被拒绝：${rejected.subject}${rejected.decisionNote ? `（${rejected.decisionNote}）` : ''}`;
      this.stmt(`
        UPDATE stage_tasks SET status = 'failed', error = ?, attention_reason = NULL, updated_at = ? WHERE id = ?
      `).run(reason, at, stage.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      this.stopWorkItem(stage.workItemId, reason, at);
      return;
    }
    // 自动修复达上限后管理员批准继续：计数清零，退回研发再来一轮
    const repair = escalations.find(e => e.kind === 'repair' && e.status === 'approved');
    if (repair) {
      this.stmt('UPDATE work_items SET repair_rounds = 0, updated_at = ? WHERE id = ?').run(at, stage.workItemId);
      const feedback = this.getWorkItem(stage.workItemId)!.reworkFeedback ?? repair.detail ?? repair.subject;
      this.resetToDevelop(stage, `${feedback}${repair.decisionNote ? `\n管理员说明：${repair.decisionNote}` : ''}`, at, false);
      return;
    }
    this.stmt(`
      UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, attention_reason = NULL, updated_at = ?
      WHERE id = ?
    `).run(at, stage.id);
    this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
    // 同一工作项没有其他待人处理的阶段时，工作项回到执行中
    const stillWaiting = this.listStageTasks(stage.workItemId).some(s => s.status === 'needs_attention');
    if (!stillWaiting) this.setWorkItemStatus(stage.workItemId, 'running', at);
  }

  /**
   * 测试或 CI 失败时调用：退回研发阶段重新修复。
   * - 修复轮次未达上限：计数 +1，研发阶段回到就绪，其后的阶段全部回到 blocked；
   * - 已达上限：该阶段待人处理并开 repair 越界请求，批准则计数清零再修一轮，拒绝则任务失败；
   * 修复轮次按工作项累计，只计这一条回边。
   * @param maxRounds 自动修复上限（默认配置为 2）
   */
  reworkFromStage(ref: string | StageTask, owner: string, reason: string, maxRounds: number): ReworkOutcome {
    const stageId = typeof ref === 'string' ? ref : ref.id;
    const at = new Date(this.now()).toISOString();
    let outcome: ReworkOutcome = { kind: 'not-owner' };
    this.transaction(() => {
      if (!this.acceptAttempt(ref, owner, 'rework')) return;
      const stage = this.getStageTask(stageId);
      if (!stage || stage.status !== 'claimed' || stage.owner !== owner) return;
      if (this.isStaleClaim(stage)) { this.noteStaleResult(stageId, owner, 'rework', reason, at); return; }
      if (!this.findDevelopStage(stage)) {
        outcome = { kind: 'no-develop' };
        return;
      }
      const workItem = this.getWorkItem(stage.workItemId)!;
      this.stmt('UPDATE work_items SET rework_feedback = ?, updated_at = ? WHERE id = ?').run(reason, at, workItem.id);
      if (workItem.repairRounds >= maxRounds) {
        this.stmt(`
          UPDATE stage_tasks SET status = 'needs_attention', error = ?, attention_reason = ?, lease_expires_at = NULL, updated_at = ?
          WHERE id = ?
        `).run(reason, `已自动修复 ${workItem.repairRounds} 轮仍未通过，需要人工决定是否继续`, at, stageId);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stageId)! }, at);
        this.setWorkItemStatus(workItem.id, 'needs_attention', at);
        const id = randomUUID();
        this.stmt(`
          INSERT INTO escalations (id, project_id, work_item_id, stage_id, attempt, kind, subject, detail, status, created_at)
          VALUES (?, ?, ?, ?, ?, 'repair', ?, ?, 'pending', ?)
        `).run(id, workItem.projectId, workItem.id, stageId, stage.attempts,
          `自动修复已达上限（${maxRounds} 轮），${stage.stageKey} 阶段仍失败`, reason, at);
        this.appendEvent('escalation.updated', { escalation: this.getEscalation(id)! }, at);
        outcome = { kind: 'escalated' };
        return;
      }
      this.stmt('UPDATE work_items SET repair_rounds = repair_rounds + 1, updated_at = ? WHERE id = ?').run(at, workItem.id);
      this.resetToDevelop(stage, reason, at, true);
      outcome = { kind: 'reworked', round: workItem.repairRounds + 1 };
    });
    return outcome;
  }

  /** 工作项中位于 stage 之前、最近的研发阶段 */
  private findDevelopStage(stage: StageTask): StageTask | undefined {
    return this.listStageTasks(stage.workItemId).filter(s => s.stageKey === 'develop' && s.seq < stage.seq).at(-1);
  }

  /**
   * 研发阶段回到就绪，其后（含失败阶段）的全部阶段回到 blocked 并清空认领；失败阶段记下原因供查看。
   * 必须在事务内调用。
   * @param failedFrom 失败的阶段
   * @param markFailedStage 是否把失败原因写在失败阶段的 error 上
   */
  private resetToDevelop(failedFrom: StageTask, reason: string, at: string, markFailedStage: boolean): void {
    const develop = this.findDevelopStage(failedFrom)!;
    this.stmt(`
      UPDATE stage_tasks SET status = 'blocked', owner = NULL, lease_expires_at = NULL, attention_reason = NULL,
        waiting_reason = NULL, updated_at = ?
      WHERE work_item_id = ? AND seq > ?
    `).run(at, develop.workItemId, develop.seq);
    if (markFailedStage) this.stmt('UPDATE stage_tasks SET error = ? WHERE id = ?').run(reason, failedFrom.id);
    this.stmt(`
      UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, waiting_reason = NULL, updated_at = ?
      WHERE id = ?
    `).run(at, develop.id);
    this.stmt('UPDATE work_items SET rework_feedback = ?, updated_at = ? WHERE id = ?').run(reason, at, develop.workItemId);
    for (const changed of this.listStageTasks(develop.workItemId).filter(s => s.seq >= develop.seq)) {
      this.appendEvent('stage_task.updated', { stageTask: changed }, at);
    }
    this.setWorkItemStatus(develop.workItemId, 'running', at);
  }

  /**
   * 记录某提交的 CI 最终结论；同一（工作项, 提交）已有结论时保持原样不改写。
   * @returns 实际保存的结论（可能是先前已记录的那条）
   */
  recordCiResult(result: Omit<CiResult, 'recordedAt'>): CiResult {
    const at = new Date(this.now()).toISOString();
    this.stmt(`
      INSERT INTO ci_results (work_item_id, sha, state, checks, preview_url, recorded_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (work_item_id, sha) DO NOTHING
    `).run(result.workItemId, result.sha, result.state, JSON.stringify(result.checks), result.previewUrl ?? null, at);
    return this.getCiResult(result.workItemId, result.sha)!;
  }

  /** 平台重新查询得到的权威快照。推送的重复通知仍通过 recordCiResult 去重。 */
  refreshCiResult(result: Omit<CiResult, 'recordedAt'>): CiResult {
    this.stmt(`INSERT INTO ci_results (work_item_id, sha, state, checks, preview_url, recorded_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (work_item_id, sha) DO UPDATE SET state=excluded.state, checks=excluded.checks,
        preview_url=excluded.preview_url, recorded_at=excluded.recorded_at`).run(result.workItemId, result.sha, result.state,
          JSON.stringify(result.checks), result.previewUrl ?? null, new Date(this.now()).toISOString());
    return this.getCiResult(result.workItemId, result.sha)!;
  }

  getCiResult(workItemId: string, sha: string): CiResult | undefined {
    const row = this.stmt('SELECT * FROM ci_results WHERE work_item_id = ? AND sha = ?').get(workItemId, sha) as Row | undefined;
    if (!row) return undefined;
    return {
      workItemId: row.work_item_id as string,
      sha: row.sha as string,
      state: row.state as CiResult['state'],
      checks: JSON.parse(row.checks as string) as CiCheck[],
      ...(row.preview_url != null ? { previewUrl: row.preview_url as string } : {}),
      recordedAt: row.recorded_at as string,
    };
  }

  /**
   * 为某阶段开门禁审批。同一阶段同一对象版本已有待定或已批准的审批时直接返回它；
   * 该阶段其他版本的待定 / 已批准审批一并作废（对象已变化，旧批准不能再用）。
   * @returns 审批，以及是否为本次新建
   */
  openGate(input: NewGate): { gate: GateApproval; created: boolean } {
    const at = new Date(this.now()).toISOString();
    let result!: { gate: GateApproval; created: boolean };
    this.transaction(() => {
      result = this.openGateIn(input, at);
    });
    return result;
  }

  /** openGate 的事务内实现 */
  private openGateIn(input: NewGate, at: string): { gate: GateApproval; created: boolean } {
    this.supersedeGates(input.stageId, input.objectVersion, at);
    const existing = this.stmt(`
      SELECT * FROM gate_approvals WHERE stage_id = ? AND object_version = ? AND status IN ('pending', 'approved')
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(input.stageId, input.objectVersion) as Row | undefined;
    if (existing) return { gate: toGate(existing), created: false };
    const id = randomUUID();
    this.stmt(`
      INSERT INTO gate_approvals (id, project_id, work_item_id, stage_id, gate, subject, object_version, evidence, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, input.projectId, input.workItemId, input.stageId, input.gate, JSON.stringify(input.subject), input.objectVersion, JSON.stringify(input.evidence), at);
    const gate = this.getGate(id)!;
    this.appendEvent('gate.updated', { gate }, at);
    return { gate, created: true };
  }

  /** 作废某阶段中对象版本不是 currentVersion 的待定 / 已批准审批；必须在事务内调用 */
  private supersedeGates(stageId: string, currentVersion: string, at: string): void {
    const stale = this.stmt(`
      SELECT * FROM gate_approvals WHERE stage_id = ? AND object_version != ? AND status IN ('pending', 'approved')
    `).all(stageId, currentVersion) as Row[];
    for (const row of stale) {
      const old = toGate(row);
      this.stmt(`UPDATE gate_approvals SET status = 'superseded', decision_note = ?, decided_at = ? WHERE id = ?`)
        .run(`审批对象已变化（${old.objectVersion.slice(0, 8)} → ${currentVersion.slice(0, 8)}），旧${old.status === 'approved' ? '批准' : '审批'}作废`, at, old.id);
      this.appendEvent('gate.updated', { gate: this.getGate(old.id)! }, at);
    }
  }

  /**
   * 作废一条已批准的审批（例如平台拒绝了合并），避免同一个批准反复触发失败的合并。
   * @param reason 作废原因，写入审批说明
   */
  voidGate(id: string, reason: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE gate_approvals SET status = 'superseded', decision_note = ?, decided_at = ? WHERE id = ? AND status IN ('approved','pending')
      `).run(reason, at, id);
      if (changes === 1) this.appendEvent('gate.updated', { gate: this.getGate(id)! }, at);
    });
  }

  /** 作废某阶段全部已批准的审批（阶段遇到需要人处理的情况时调用，避免旧批准把阶段反复放回就绪） */
  voidApprovedGates(stageId: string, reason: string): void {
    for (const gate of this.listGates({ stageId, status: 'approved' })) this.voidGate(gate.id, reason);
  }

  getGate(id: string): GateApproval | undefined {
    const row = this.stmt('SELECT * FROM gate_approvals WHERE id = ?').get(id) as Row | undefined;
    return row ? toGate(row) : undefined;
  }

  /** 按条件列出门禁审批，按创建顺序 */
  listGates(filter: { status?: GateApproval['status']; workItemId?: string; stageId?: string } = {}): GateApproval[] {
    const rows = this.stmt(`
      SELECT * FROM gate_approvals
      WHERE (:status IS NULL OR status = :status) AND (:workItem IS NULL OR work_item_id = :workItem) AND (:stage IS NULL OR stage_id = :stage)
      ORDER BY created_at, rowid
    `).all({ status: filter.status ?? null, workItem: filter.workItemId ?? null, stage: filter.stageId ?? null }) as Row[];
    return rows.map(toGate);
  }

  /**
   * 管理员对门禁审批作出决定，记录操作者、时间与说明；只能决定待定的审批。
   * 阶段已在等待时立即按决定处理去向（见 settleGatedStage）。
   */
  decideGate(id: string, decision: GateDecision, decidedBy: string, note?: string): GateApproval | undefined {
    const at = new Date(this.now()).toISOString();
    let decided: GateApproval | undefined;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE gate_approvals SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'
      `).run(decision, decidedBy, note ?? null, at, id);
      if (changes !== 1) return;
      decided = this.getGate(id)!;
      this.appendEvent('gate.updated', { gate: decided }, at);
      const stage = this.getStageTask(decided.stageId);
      if (stage?.status === 'needs_attention') this.settleGatedStage(stage, at);
    });
    return decided;
  }

  /**
   * 处理等待门禁的阶段：按该阶段最近一条未作废的审批决定去向。
   * - approved → 阶段回到就绪，由执行器完成合并；
   * - changes_requested → 退回研发（人工要求，不计修复轮次）；
   * - rejected / stopped → 阶段与工作项失败；
   * - pending 或没有审批 → 不动。必须在事务内、阶段处于 needs_attention 时调用。
   */
  private settleGatedStage(stage: StageTask, at: string): void {
    // 产品阶段的去向看它当前尝试的产物（方案或澄清），见 settleProductStage
    if (stage.stageKey === 'product') return this.settleProductStage(stage, at);
    const latest = this.stmt(`
      SELECT * FROM gate_approvals WHERE stage_id = ? AND status != 'superseded' ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(stage.id) as Row | undefined;
    if (!latest) return;
    const gate = toGate(latest);
    const note = gate.decisionNote ? `：${gate.decisionNote}` : '';
    if (gate.status === 'approved') {
      this.stmt(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, attention_reason = NULL, updated_at = ? WHERE id = ?
      `).run(at, stage.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      this.setWorkItemStatus(stage.workItemId, 'running', at);
    } else if (gate.status === 'changes_requested') {
      this.resetToDevelop(stage, `管理员要求修改${note}`, at, false);
    } else if (gate.status === 'rejected' || gate.status === 'stopped') {
      const reason = `${gate.status === 'rejected' ? `${GATE_NAMES[gate.gate]}被拒绝` : '管理员停止了任务'}${note}`;
      this.stmt(`UPDATE stage_tasks SET status = 'failed', error = ?, attention_reason = NULL, updated_at = ? WHERE id = ?`).run(reason, at, stage.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      this.stopWorkItem(stage.workItemId, reason, at);
    }
  }

  /**
   * 产品阶段提交一版方案：同一事务内写入方案（版本号递增）并开方案审核。
   * 新方案的对象版本不同，该阶段旧版本的待定 / 已批准审核随之作废；同阶段未作答的澄清也一并作废。
   */
  submitPlan(input: NewProductArtifact & { content: string }): { artifact: ProductArtifact; gate: GateApproval } {
    const at = new Date(this.now()).toISOString();
    let result!: { artifact: ProductArtifact; gate: GateApproval };
    this.transaction(() => { result = this.submitPlanIn(input, at); });
    return result;
  }

  /** submitPlan 的事务内部分 */
  private submitPlanIn(input: NewProductArtifact & { content: string }, at: string): { artifact: ProductArtifact; gate: GateApproval } {
    const artifact = this.insertArtifact({ ...input, kind: 'plan', status: 'submitted' }, at);
    const previous = this.listArtifacts({ workItemId: input.workItemId, kind: 'plan' }).filter(plan => plan.id !== artifact.id).at(-1);
    const { gate } = this.openGateIn({
      projectId: input.projectId, workItemId: input.workItemId, stageId: input.stageId, gate: 'plan',
      subject: { artifactId: artifact.id, version: artifact.version, content: artifact.content },
      objectVersion: planObjectVersion(artifact),
      evidence: previous ? { previousVersion: previous.version } : {},
    }, at);
    return { artifact, gate };
  }

  /**
   * 产品阶段提出一轮澄清问题，等管理员作答；同阶段更早的未作答澄清作废。
   * 同一事务内把问题作为产品经理的开场消息发进讨论区，管理员可以在讨论区里继续对话。
   * @param agentId 提出问题的 Agent；缺省时不写讨论区（旧调用方）
   */
  submitClarification(input: NewProductArtifact & { questions: string[]; questionOptions?: Array<QuestionOptions | null>; agentId?: string }): ProductArtifact {
    const at = new Date(this.now()).toISOString();
    let artifact!: ProductArtifact;
    this.transaction(() => {
      const { agentId, ...rest } = input;
      const content = clarificationMarkdown(input.questions, input.questionOptions);
      artifact = this.insertArtifact({ ...rest, kind: 'clarification', content, status: 'pending' }, at);
      if (agentId) {
        this.insertDiscussion({ projectId: input.projectId, workItemId: input.workItemId, role: 'agent', agentId,
          body: `开始写方案前，有几个问题需要你确认：\n\n${content}\n\n可以直接在这里回答，也可以继续追问。` }, at);
      }
    });
    return artifact;
  }

  /** 在事务内写入一条产物（版本号取同工作项同种类的最大值 + 1），并作废同阶段未作答的澄清 */
  private insertArtifact(
    input: NewProductArtifact & Pick<ProductArtifact, 'kind' | 'content' | 'status'> & { questions?: string[]; questionOptions?: Array<QuestionOptions | null> },
    at: string,
  ): ProductArtifact {
    for (const stale of this.listArtifacts({ stageId: input.stageId, kind: 'clarification', status: 'pending' })) {
      this.stmt(`UPDATE product_artifacts SET status = 'superseded' WHERE id = ?`).run(stale.id);
      this.appendEvent('artifact.updated', { artifact: this.getArtifact(stale.id)! }, at);
    }
    const { version } = this.stmt(`
      SELECT COALESCE(MAX(version), 0) + 1 AS version FROM product_artifacts WHERE work_item_id = ? AND kind = ?
    `).get(input.workItemId, input.kind) as { version: number };
    const id = randomUUID();
    this.stmt(`
      INSERT INTO product_artifacts (id, project_id, work_item_id, stage_id, attempt, kind, version, content, questions, question_options, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.projectId, input.workItemId, input.stageId, input.attempt, input.kind, version, input.content,
      input.questions ? JSON.stringify(input.questions) : null,
      input.questionOptions?.some(Boolean) ? JSON.stringify(input.questionOptions) : null, input.status, at);
    const artifact = this.getArtifact(id)!;
    this.appendEvent('artifact.updated', { artifact }, at);
    return artifact;
  }

  getArtifact(id: string): ProductArtifact | undefined {
    const row = this.stmt('SELECT * FROM product_artifacts WHERE id = ?').get(id) as Row | undefined;
    return row ? toArtifact(row) : undefined;
  }

  /** 按条件列出产品产物，按创建顺序 */
  listArtifacts(filter: { workItemId?: string; stageId?: string; kind?: ProductArtifact['kind']; status?: ProductArtifact['status'] } = {}): ProductArtifact[] {
    const rows = this.stmt(`
      SELECT * FROM product_artifacts
      WHERE (:workItem IS NULL OR work_item_id = :workItem) AND (:stage IS NULL OR stage_id = :stage)
        AND (:kind IS NULL OR kind = :kind) AND (:status IS NULL OR status = :status)
      ORDER BY created_at, rowid
    `).all({ workItem: filter.workItemId ?? null, stage: filter.stageId ?? null, kind: filter.kind ?? null, status: filter.status ?? null }) as Row[];
    return rows.map(toArtifact);
  }

  /**
   * 管理员回答一轮澄清；阶段已在等待时立即回到就绪，产品阶段带着回答重新执行。
   * @param answers 与问题一一对应
   * @param answeredBy 作答人：桌面端为 admin，飞书为 feishu:<显示名>
   * @param expectedVersion 飞书卡片上的澄清版本；与当前版本不一致时不作答
   * @returns 作答后的澄清；不存在、不是待作答的澄清、版本不符或回答数量不符时返回 undefined
   */
  answerClarification(id: string, answers: string[], answeredBy?: string, expectedVersion?: number): ProductArtifact | undefined {
    const at = new Date(this.now()).toISOString();
    let answered: ProductArtifact | undefined;
    this.transaction(() => {
      const current = this.getArtifact(id);
      if (current?.kind !== 'clarification' || current.questions?.length !== answers.length) return;
      if (expectedVersion !== undefined && current.version !== expectedVersion) return;
      // 回答来源按内容判断：与推荐项相同为采纳推荐，与其他选项相同为选项，否则为自己填写
      const kinds = answers.map((answer, index) => answerKind(current.questionOptions?.[index], answer));
      const { changes } = this.stmt(`
        UPDATE product_artifacts SET status = 'answered', answers = ?, answer_kinds = ?, answered_at = ?, answered_by = ? WHERE id = ? AND status = 'pending'
      `).run(JSON.stringify(answers), JSON.stringify(kinds), at, answeredBy ?? null, id);
      if (changes !== 1) return;
      answered = this.getArtifact(id)!;
      this.appendEvent('artifact.updated', { artifact: answered }, at);
      const stage = this.getStageTask(answered.stageId);
      if (stage?.status === 'needs_attention') this.settleProductStage(stage, at);
    });
    return answered;
  }

  /** 工作项的讨论记录，按序号升序 */
  listDiscussion(workItemId: string): DiscussionMessage[] {
    const rows = this.stmt('SELECT * FROM discussion_messages WHERE work_item_id = ? ORDER BY seq').all(workItemId) as Row[];
    return rows.map(toDiscussionMessage);
  }

  listProjectDiscussion(projectId: string): ProjectDiscussionMessage[] {
    return (this.stmt('SELECT * FROM project_discussion_messages WHERE project_id = ? ORDER BY seq').all(projectId) as Row[]).map(toProjectDiscussionMessage);
  }

  getProjectDiscussionMessage(id: string): ProjectDiscussionMessage | undefined {
    const row = this.stmt('SELECT * FROM project_discussion_messages WHERE id = ?').get(id) as Row | undefined;
    return row ? toProjectDiscussionMessage(row) : undefined;
  }

  private insertProjectDiscussion(input: Pick<ProjectDiscussionMessage, 'projectId' | 'role' | 'body'> & Partial<Pick<ProjectDiscussionMessage, 'agentId' | 'toolCalls' | 'replyStatus' | 'inspection'>>, at: string): ProjectDiscussionMessage {
    const { seq } = this.stmt('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM project_discussion_messages WHERE project_id = ?').get(input.projectId) as { seq: number };
    const id = randomUUID();
    this.stmt(`INSERT INTO project_discussion_messages (id, project_id, seq, role, agent_id, body, tool_calls, reply_status, inspection, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, input.projectId, seq, input.role, input.agentId ?? null, input.body,
      input.toolCalls?.length ? JSON.stringify(input.toolCalls) : null, input.replyStatus ?? null, input.inspection?1:0,at, at);
    const message = this.getProjectDiscussionMessage(id)!;
    this.appendEvent('project_discussion.updated', { message }, at); return message;
  }

  private setProjectReplyStatus(id: string, status: NonNullable<ProjectDiscussionMessage['replyStatus']>, error: string | null, at: string): ProjectDiscussionMessage {
    const previous = this.getProjectDiscussionMessage(id)!;
    const updatedAt = new Date(Math.max(Date.parse(at), Date.parse(previous.updatedAt) + 1)).toISOString();
    this.stmt('UPDATE project_discussion_messages SET reply_status = ?, reply_error = ?, updated_at = ? WHERE id = ?').run(status, error, updatedAt, id);
    const message = this.getProjectDiscussionMessage(id)!;
    this.appendEvent('project_discussion.updated', { message }, at); return message;
  }

  postProjectDiscussion(projectId: string, body: string, inspection=false): ProjectDiscussionMessage {
    let message!: ProjectDiscussionMessage; const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      if (this.listProjectDiscussion(projectId).some(message => message.replyStatus === 'pending')) throw new DiscussionError(409, '产品经理还在回复上一条消息，请稍候');
      message = this.insertProjectDiscussion({ projectId, role: 'admin', body, replyStatus: 'pending', ...(inspection?{inspection:true}:{}) }, at);
    });
    return message;
  }

  pinInspectionCommit(id: string, commit: string): void {
    this.transaction(() => {
      const message = this.getProjectDiscussionMessage(id);
      if (!message?.inspection || message.replyStatus !== 'pending') throw new DiscussionError(409, '巡检不在回复中');
      if (message.inspectionCommit && message.inspectionCommit !== commit) throw new DiscussionError(409, '巡检提交已变化');
      this.stmt('UPDATE project_discussion_messages SET inspection_commit = ? WHERE id = ?').run(commit, id);
      this.appendEvent('project_discussion.updated', {message:this.getProjectDiscussionMessage(id)!}, new Date(this.now()).toISOString());
    });
  }

  retryProjectDiscussion(projectId: string): ProjectDiscussionMessage {
    let message!: ProjectDiscussionMessage; const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const messages = this.listProjectDiscussion(projectId);
      if (messages.some(message => message.replyStatus === 'pending')) throw new DiscussionError(409, '产品经理正在回复，请稍候');
      const last = messages.filter(message => message.role === 'admin').at(-1);
      if (last?.replyStatus !== 'failed') throw new DiscussionError(409, '没有需要重试的消息');
      message = this.setProjectReplyStatus(last.id, 'pending', null, at);
    });
    return message;
  }

  recordProjectDiscussionReply(adminMessageId: string, reply: Pick<ProjectDiscussionMessage, 'agentId' | 'body' | 'toolCalls'> & { plan?: ProjectPlanInput;inspection?:{commit:string;suggestions:InspectionSuggestionInput[]} }): ProjectDiscussionMessage | undefined {
    let message: ProjectDiscussionMessage | undefined; const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const admin = this.getProjectDiscussionMessage(adminMessageId); if (admin?.replyStatus !== 'pending') return;
      message = this.insertProjectDiscussion({ agentId:reply.agentId, body:reply.body, toolCalls:reply.toolCalls, projectId: admin.projectId, role: 'agent' }, at);
      if (reply.plan) this.insertProjectPlan(admin.projectId, message.id, reply.plan, at);
      if(reply.inspection) {
        if(!admin.inspection)throw new DiscussionError(409,'本条消息没有授权巡检');
        const parsed=InspectionSuggestionsSchema.safeParse({suggestions:reply.inspection.suggestions});
        if(!parsed.success||!reply.inspection.commit||reply.inspection.commit!==admin.inspectionCommit)throw new DiscussionError(400,'巡检建议或提交引用无效');
        for(const suggestion of parsed.data.suggestions) {
          const id=randomUUID();this.stmt("INSERT INTO project_suggestions(id,project_id,message_id,commit_ref,title,goal,reason,acceptance,status,created_at) VALUES(?,?,?,?,?,?,?,?,'proposed',?)").run(id,admin.projectId,message.id,reply.inspection.commit,suggestion.title,suggestion.goal,suggestion.reason,suggestion.acceptance,at);
          this.appendEvent('project_suggestion.updated',{suggestion:this.getProjectSuggestion(id)!},at);
        }
      }
      this.setProjectReplyStatus(admin.id, 'replied', null, at);
    });
    return message;
  }

  listProjectPlans(projectId: string): ProjectPlan[] {
    return (this.stmt('SELECT id FROM project_plans WHERE project_id = ? ORDER BY version').all(projectId) as Array<{id:string}>).map(row=>this.getProjectPlan(row.id)!);
  }

  getProjectPlan(id: string): ProjectPlan | undefined {
    const row = this.stmt('SELECT * FROM project_plans WHERE id = ?').get(id) as Row | undefined;
    return row ? { id:row.id as string, projectId:row.project_id as string, messageId:row.message_id as string, version:row.version as number,
      content:row.content as string,tasks:JSON.parse(row.tasks as string),status:row.status as ProjectPlan['status'],workItems:JSON.parse(row.work_items as string),createdAt:row.created_at as string,
      ...(row.decided_at ? {decidedAt:row.decided_at as string,decidedBy:row.decided_by as string,decisionNote:row.decision_note as string} : {}) } : undefined;
  }

  private insertProjectPlan(projectId: string, messageId: string, input: ProjectPlanInput, at: string): ProjectPlan {
    const parsed=ProjectPlanInputSchema.safeParse(input); if(!parsed.success) throw new DiscussionError(400,parsed.error.issues.map(issue=>issue.message).join('；'));
    for(const old of this.listProjectPlans(projectId).filter(plan=>plan.status==='pending')) {
      this.stmt("UPDATE project_plans SET status='superseded' WHERE id=?").run(old.id);
      this.appendEvent('project_plan.updated',{plan:this.getProjectPlan(old.id)!},at);
    }
    const version=(this.listProjectPlans(projectId).at(-1)?.version??0)+1,id=randomUUID();
    this.stmt("INSERT INTO project_plans(id,project_id,message_id,version,content,tasks,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)").run(id,projectId,messageId,version,parsed.data.content,JSON.stringify(parsed.data.tasks),at);
    const plan=this.getProjectPlan(id)!;this.appendEvent('project_plan.updated',{plan},at);return plan;
  }

  /** @param decidedBy 决定人：桌面端为 admin，飞书为 feishu:<显示名> */
  decideProjectPlan(projectId: string, id: string, version: number, decision: 'approved'|'rejected'|'changes_requested', note?: string, decidedBy = 'admin'): ProjectPlan {
    const at=new Date(this.now()).toISOString();
    this.transaction(()=>{
      const plan=this.getProjectPlan(id);if(!plan||plan.projectId!==projectId)throw new DiscussionError(404,'项目方案不存在');
      if(plan.version!==version)throw new DiscussionError(409,'方案版本已变化，请刷新后审核');
      if(plan.status==='approved'&&decision==='approved')return;
      if(plan.status!=='pending')throw new DiscussionError(409,'此方案已处理或被新版本取代');
      const workItems:Record<string,string>={};
      if(decision==='approved') {
        for(const task of plan.tasks) workItems[task.key]=this.insertWorkItem({projectId,title:task.title,goal:task.goal,template:task.template,
          background:`项目方案第 ${version} 版，任务 ${task.key}\n\n验收条件：\n${task.acceptance}`},at);
        for(const task of plan.tasks) {
          this.stmt('UPDATE work_items SET project_plan_id=?, dependencies=? WHERE id=?').run(id,JSON.stringify([...new Set(task.dependsOn)].map(key=>workItems[key])),workItems[task.key]);
          this.appendEvent('work_item.updated',{workItem:this.getWorkItem(workItems[task.key])!},at);
        }
      }
      this.stmt('UPDATE project_plans SET status=?, work_items=?, decided_at=?, decided_by=?, decision_note=? WHERE id=?').run(decision,JSON.stringify(workItems),at,decidedBy,note??'',id);
      this.appendEvent('project_plan.updated',{plan:this.getProjectPlan(id)!},at);
    });
    return this.getProjectPlan(id)!;
  }

  dependencyReason(workItemId: string): string | undefined {
    const item=this.getWorkItem(workItemId);
    for(const id of item?.dependencies??[]) {
      const dependency=this.getWorkItem(id);
      if(!dependency||dependency.projectId!==item!.projectId)return '前置任务不存在或不属于此项目，请检查方案';
      if(dependency.status!=='completed')return `等待前置任务「${dependency.title}」${dependency.stoppedAt?'（已停止）':dependency.status==='failed'?'（失败，需先处理）':'完成'}`;
    }
    // 任务关系的前置依赖（PC-03，可跨项目）：只认前置工作项完整完成，不认中间产物或「自称完成」
    for (const relation of this.activeRelations(workItemId, 'depends_on')) {
      const source = this.getWorkItem(relation.sourceWorkItemId)!;
      if (source.status !== 'completed') return `等待前置任务「${source.title}」（项目 ${source.projectId}）${source.stoppedAt ? '：已停止，后置工作不会启动' : source.status === 'failed' ? '：已失败，后置工作不会启动' : '完成'}`;
    }
    return undefined;
  }

  /** 等待中的依赖始终可见；前置失败/停止后转为可由管理员停止或重试的受阻状态。 */
  refreshDependencyWaits(projectId: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      for (const stage of this.listReadyStages(projectId)) {
        const item = this.getWorkItem(stage.workItemId)!;
        const relations = this.activeRelations(item.id, 'depends_on');
        if (!item.dependencies?.length && !relations.length) continue;
        const reason = this.dependencyReason(item.id);
        // 前置失败或停止：后置转待人处理并写明原因，不启动错误的后置工作
        const terminal = (item.dependencies ?? []).some(id => {
          const dependency = this.getWorkItem(id);
          return !dependency || dependency.projectId !== item.projectId || dependency.status === 'failed' || Boolean(dependency.stoppedAt);
        }) || relations.some(relation => {
          const source = this.getWorkItem(relation.sourceWorkItemId)!;
          return source.status === 'failed' || Boolean(source.stoppedAt);
        });
        if (terminal) {
          this.stmt("UPDATE stage_tasks SET status='needs_attention', attention_reason=?, waiting_reason=NULL, updated_at=? WHERE id=? AND status='ready'").run(reason!, at, stage.id);
          this.appendEvent('stage_task.updated', {stageTask:this.getStageTask(stage.id)!}, at);
          this.setWorkItemStatus(item.id, 'needs_attention', at);
        } else {
          const {changes} = this.stmt("UPDATE stage_tasks SET waiting_reason=?, updated_at=? WHERE id=? AND status='ready' AND waiting_reason IS NOT ?").run(reason??null,at,stage.id,reason??null);
          if (changes) this.appendEvent('stage_task.updated', {stageTask:this.getStageTask(stage.id)!}, at);
        }
      }
    });
  }

  getProjectSuggestion(id:string):ProjectSuggestion|undefined {
    const row=this.stmt('SELECT * FROM project_suggestions WHERE id=?').get(id) as Row|undefined;
    return row?{id:row.id as string,projectId:row.project_id as string,messageId:row.message_id as string,commit:row.commit_ref as string,title:row.title as string,goal:row.goal as string,reason:row.reason as string,acceptance:row.acceptance as string,status:row.status as ProjectSuggestion['status'],createdAt:row.created_at as string,...(row.work_item_id?{workItemId:row.work_item_id as string}:{}),...(row.decided_at?{decidedAt:row.decided_at as string}:{})}:undefined;
  }

  listProjectSuggestions(projectId:string):ProjectSuggestion[] {
    return (this.stmt('SELECT id FROM project_suggestions WHERE project_id=? ORDER BY created_at,rowid').all(projectId) as Array<{id:string}>).map(row=>this.getProjectSuggestion(row.id)!);
  }

  decideProjectSuggestions(projectId:string,ids:string[],decision:'accepted'|'rejected'):ProjectSuggestion[] {
    const at=new Date(this.now()).toISOString();const unique=[...new Set(ids)];
    if(!unique.length||unique.length>20)throw new DiscussionError(400,'请选择1～20条建议');
    this.transaction(()=>{
      for(const id of unique) {
        const suggestion=this.getProjectSuggestion(id);if(!suggestion||suggestion.projectId!==projectId)throw new DiscussionError(404,'巡检建议不存在于此项目');
        if(suggestion.status===decision)continue;
        if(suggestion.status!=='proposed')throw new DiscussionError(409,'建议已经处理，请刷新');
        const workItemId=decision==='accepted'?this.insertWorkItem({projectId,title:suggestion.title,goal:suggestion.goal,
          background:`巡检建议 ${id}\n查看的提交：${suggestion.commit}\n依据：${suggestion.reason}\n验收条件：${suggestion.acceptance}`},at):undefined;
        this.stmt('UPDATE project_suggestions SET status=?,work_item_id=?,decided_at=? WHERE id=?').run(decision,workItemId??null,at,id);
        this.appendEvent('project_suggestion.updated',{suggestion:this.getProjectSuggestion(id)!},at);
      }
    });
    return unique.map(id=>this.getProjectSuggestion(id)!);
  }

  failProjectDiscussionReply(id: string, reason: string): void {
    this.transaction(() => {
      if (this.getProjectDiscussionMessage(id)?.replyStatus === 'pending') this.setProjectReplyStatus(id, 'failed', reason, new Date(this.now()).toISOString());
    });
  }

  getDiscussionMessage(id: string): DiscussionMessage | undefined {
    const row = this.stmt('SELECT * FROM discussion_messages WHERE id = ?').get(id) as Row | undefined;
    return row ? toDiscussionMessage(row) : undefined;
  }

  /** 在事务内追加一条讨论消息（序号取工作项内最大值 + 1）并发事件 */
  private insertDiscussion(
    input: Pick<DiscussionMessage, 'projectId' | 'workItemId' | 'role' | 'body'> & Partial<Pick<DiscussionMessage, 'agentId' | 'toolCalls' | 'artifactId' | 'replyStatus'>>,
    at: string,
  ): DiscussionMessage {
    const { seq } = this.stmt('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM discussion_messages WHERE work_item_id = ?').get(input.workItemId) as { seq: number };
    const id = randomUUID();
    this.stmt(`
      INSERT INTO discussion_messages (id, project_id, work_item_id, seq, role, agent_id, body, tool_calls, artifact_id, reply_status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.projectId, input.workItemId, seq, input.role, input.agentId ?? null, input.body,
      input.toolCalls?.length ? JSON.stringify(input.toolCalls) : null, input.artifactId ?? null, input.replyStatus ?? null, at, at);
    const message = this.getDiscussionMessage(id)!;
    this.appendEvent('discussion.updated', { message }, at);
    return message;
  }

  /** 在事务内更新管理员消息的回复状态并发事件 */
  private setReplyStatus(id: string, status: NonNullable<DiscussionMessage['replyStatus']>, error: string | null, at: string): DiscussionMessage {
    // 即使多次状态变化发生在同一毫秒，客户端仍可按时间排序去重。
    const previous = this.getDiscussionMessage(id)!;
    const updatedAt = new Date(Math.max(Date.parse(at), Date.parse(previous.updatedAt) + 1)).toISOString();
    this.stmt('UPDATE discussion_messages SET reply_status = ?, reply_error = ?, updated_at = ? WHERE id = ?').run(status, error, updatedAt, id);
    const message = this.getDiscussionMessage(id)!;
    this.appendEvent('discussion.updated', { message }, at);
    return message;
  }

  /**
   * 管理员在讨论区发言，消息进入「回复中」。同一工作项一次只回复一条：已有回复中的消息时拒绝。
   * @throws DiscussionError 工作项不存在（404）或正在回复（409）
   */
  postDiscussion(workItemId: string, body: string): DiscussionMessage {
    const at = new Date(this.now()).toISOString();
    let message!: DiscussionMessage;
    this.transaction(() => {
      const workItem = this.getWorkItem(workItemId);
      if (!workItem) throw new DiscussionError(404, `工作项不存在: ${workItemId}`);
      if (this.listDiscussion(workItemId).some(m => m.replyStatus === 'pending')) throw new DiscussionError(409, '产品经理还在回复上一条消息，请稍候');
      message = this.insertDiscussion({ projectId: workItem.projectId, workItemId, role: 'admin', body, replyStatus: 'pending' }, at);
    });
    return message;
  }

  /**
   * 重新回复最近一条回复失败的管理员消息。
   * @throws DiscussionError 没有可重试的消息或已有回复中的消息（409）
   */
  retryDiscussion(workItemId: string): DiscussionMessage {
    const at = new Date(this.now()).toISOString();
    let message!: DiscussionMessage;
    this.transaction(() => {
      const messages = this.listDiscussion(workItemId);
      if (messages.some(m => m.replyStatus === 'pending')) throw new DiscussionError(409, '产品经理正在回复，请稍候');
      const last = messages.filter(m => m.role === 'admin').at(-1);
      if (last?.replyStatus !== 'failed') throw new DiscussionError(409, '没有需要重试的消息');
      message = this.setReplyStatus(last.id, 'pending', null, at);
    });
    return message;
  }

  /**
   * 记下产品经理对某条管理员消息的回复；该消息已不在回复中（例如核心重启后被标为失败）时丢弃，返回 undefined。
   * @param plan 回复中提交的方案：与回复同一事务写入方案、开方案审核，并把等待讨论的产品阶段转为待方案审核
   * @throws DiscussionError 要提交方案但产品阶段不在等待讨论（409）；此时整条回复不写入
   */
  recordDiscussionReply(adminMessageId: string, reply: { agentId: string; body: string; toolCalls: DiscussionToolCall[]; plan?: string }): DiscussionMessage | undefined {
    const at = new Date(this.now()).toISOString();
    let message: DiscussionMessage | undefined;
    this.transaction(() => {
      const admin = this.getDiscussionMessage(adminMessageId);
      if (admin?.replyStatus !== 'pending') return;
      let artifactId: string | undefined;
      if (reply.plan !== undefined) {
        const stage = this.discussionStage(admin.workItemId);
        if (!stage) throw new DiscussionError(409, '产品阶段当前不在等待讨论，不能提交方案');
        const { artifact, gate } = this.submitPlanIn({ projectId: admin.projectId, workItemId: admin.workItemId, stageId: stage.id, attempt: stage.attempts, content: reply.plan }, at);
        artifactId = artifact.id;
        this.stmt('UPDATE stage_tasks SET attention_reason = ?, updated_at = ? WHERE id = ?')
          .run(`待方案审核：第 ${artifact.version} 版方案（审批 ${gate.id}）`, at, stage.id);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      }
      message = this.insertDiscussion({ projectId: admin.projectId, workItemId: admin.workItemId, role: 'agent', agentId: reply.agentId,
        body: reply.body, toolCalls: reply.toolCalls, ...(artifactId ? { artifactId } : {}) }, at);
      this.setReplyStatus(admin.id, 'replied', null, at);
    });
    return message;
  }

  /** 回复失败：管理员消息转为失败，可重试；已不在回复中时不动 */
  failDiscussionReply(adminMessageId: string, reason: string): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      if (this.getDiscussionMessage(adminMessageId)?.replyStatus === 'pending') this.setReplyStatus(adminMessageId, 'failed', reason, at);
    });
  }

  /** 核心启动时调用：上次停机时还在回复中的消息都转为失败（回复已随进程中断），由管理员重试 */
  failPendingDiscussionReplies(reason: string): number {
    const at = new Date(this.now()).toISOString();
    let count = 0;
    this.transaction(() => {
      const rows = this.stmt(`SELECT id FROM discussion_messages WHERE reply_status = 'pending'`).all() as Array<{ id: string }>;
      for (const { id } of rows) this.setReplyStatus(id, 'failed', reason, at);
      const projectRows = this.stmt(`SELECT id FROM project_discussion_messages WHERE reply_status = 'pending'`).all() as Array<{ id: string }>;
      for (const { id } of projectRows) this.setProjectReplyStatus(id, 'failed', reason, at);
      count = rows.length + projectRows.length;
    });
    return count;
  }

  /**
   * 正在等待讨论的产品阶段：待人处理，且当前尝试最新的产物是待作答的澄清。
   * 只有这时讨论里才能提交方案；方案提交后阶段转为待方案审核，审核照旧决定去向。
   */
  discussionStage(workItemId: string): StageTask | undefined {
    return this.listStageTasks(workItemId).find(stage => {
      if (stage.stageKey !== 'product' || stage.status !== 'needs_attention') return false;
      const latest = this.listArtifacts({ stageId: stage.id }).filter(artifact => artifact.status !== 'superseded').at(-1);
      return latest?.kind === 'clarification' && latest.status === 'pending' && latest.attempt === stage.attempts;
    });
  }

  /**
   * 处理等待中的产品阶段：只看当前尝试产生的最新产物（更早尝试的产物与决定已被用过，不能再推动阶段）。
   * - 澄清已作答 → 阶段回到就绪，带着回答重新执行；
   * - 方案审核批准 → 阶段完成，结果即该版方案，记为工作项的已批准方案，解锁下一阶段；
   * - 要求修改 → 阶段回到就绪，按意见出新一版；拒绝 / 停止 → 阶段与工作项失败；
   * - 仍在等待 → 不动。必须在事务内、阶段处于 needs_attention 时调用。
   */
  private settleProductStage(stage: StageTask, at: string): void {
    const latest = this.listArtifacts({ stageId: stage.id }).filter(artifact => artifact.status !== 'superseded').at(-1);
    if (!latest || latest.attempt !== stage.attempts) return;
    if (latest.kind === 'clarification') {
      if (latest.status === 'answered') this.reopenStage(stage, at);
      return;
    }
    const gate = this.listGates({ stageId: stage.id })
      .filter(candidate => candidate.objectVersion === planObjectVersion(latest) && candidate.status !== 'superseded').at(-1);
    if (!gate || gate.status === 'pending') return;
    if (gate.status === 'approved') {
      this.stmt(`
        UPDATE stage_tasks SET status = 'completed', result = ?, attention_reason = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?
      `).run(latest.content, at, stage.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      this.stmt('UPDATE work_items SET approved_plan_id = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(latest.id, 'running', at, stage.workItemId);
      this.appendEvent('work_item.updated', { workItem: this.getWorkItem(stage.workItemId)! }, at);
      this.unlockNext(stage, at);
    } else if (gate.status === 'changes_requested') {
      this.reopenStage(stage, at);
    } else {
      const note = gate.decisionNote ? `：${gate.decisionNote}` : '';
      const reason = `${gate.status === 'rejected' ? '方案审核被拒绝' : '管理员停止了任务'}${note}`;
      this.stmt(`UPDATE stage_tasks SET status = 'failed', error = ?, attention_reason = NULL, updated_at = ? WHERE id = ?`).run(reason, at, stage.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
      this.stopWorkItem(stage.workItemId, reason, at);
    }
  }

  /** 等待中的阶段回到就绪；同一工作项没有其他待人处理的阶段时，工作项回到执行中。必须在事务内调用 */
  private reopenStage(stage: StageTask, at: string): void {
    this.stmt(`
      UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, attention_reason = NULL, updated_at = ? WHERE id = ?
    `).run(at, stage.id);
    this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
    if (!this.listStageTasks(stage.workItemId).some(s => s.status === 'needs_attention')) this.setWorkItemStatus(stage.workItemId, 'running', at);
  }

  /**
   * 写入同步到的 Issue：以「平台 + 仓库 id + 编号」唯一，重复同步不会产生第二个候选。
   * - 新 Issue → 待评估（已关闭的直接记为 closed）；
   * - 源版本变化：尚未准入的候选回到待评估（之后重新评分），已拒绝的保持拒绝；
   *   已生成工作项的只给工作项打「来源已更新」标记，工作项的标题与目标保持开工时的快照；
   * - Issue 关闭 / 重新打开：未准入的候选随之 closed / 待评估；
   * - 都没变 → 不写库也不产生事件。
   */
  upsertCandidate(input: CandidateSnapshot): { candidate: IssueCandidate; change: 'created' | 'changed' | 'unchanged' } {
    const at = new Date(this.now()).toISOString();
    let result!: { candidate: IssueCandidate; change: 'created' | 'changed' | 'unchanged' };
    this.transaction(() => {
      this.assertIntakeOwner(input.platform, input.repoId, input.projectId);
      const row = this.stmt('SELECT id, project_id FROM issue_candidates WHERE platform = ? AND repo_id = ? AND issue_number = ?')
        .get(input.platform, input.repoId, input.number) as { id: string; project_id: string } | undefined;
      if (row && row.project_id !== input.projectId) throw new Error('该仓库已有其他项目收录，不能更改候选的来源授权');
      const fields = [input.repo, input.url, input.title, input.body, JSON.stringify(input.labels), input.author, input.authorRole,
        input.sourceAuthorized ? 1 : 0, input.authorizationReason, input.issueState, input.sourceVersion, input.sourceUpdatedAt];
      if (!row) {
        const id = randomUUID();
        this.stmt(`
          INSERT INTO issue_candidates (id, project_id, platform, repo_id, issue_number, repo, url, title, body, labels, author, author_role,
            source_authorized, authorization_reason, issue_state, source_version, source_updated_at, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.projectId, input.platform, input.repoId, input.number, ...fields, input.issueState === 'open' ? 'pending' : 'closed', at, at);
        const candidate = this.getCandidate(id)!;
        this.appendEvent('candidate.updated', { candidate }, at);
        result = { candidate, change: 'created' };
        return;
      }
      const existing = this.getCandidate(row.id)!;
      const versionChanged = existing.sourceVersion !== input.sourceVersion;
      if (!versionChanged && existing.issueState === input.issueState) {
        result = { candidate: existing, change: 'unchanged' };
        return;
      }
      let status = existing.status;
      if (status === 'pending' || status === 'suggested' || status === 'closed') {
        status = input.issueState === 'closed' ? 'closed' : versionChanged || status === 'closed' ? 'pending' : status;
      }
      this.stmt(`
        UPDATE issue_candidates SET repo = ?, url = ?, title = ?, body = ?, labels = ?, author = ?, author_role = ?, source_authorized = ?,
          authorization_reason = ?, issue_state = ?, source_version = ?, source_updated_at = ?, status = ?,
          reason = CASE WHEN ? = status THEN reason ELSE NULL END, updated_at = ?
        WHERE id = ?
      `).run(...fields, status, status, at, existing.id);
      if (versionChanged && existing.workItemId) {
        this.stmt('UPDATE work_items SET source_updated_at = ?, updated_at = ? WHERE id = ?').run(at, at, existing.workItemId);
        this.appendEvent('work_item.updated', { workItem: this.getWorkItem(existing.workItemId)! }, at);
      }
      const candidate = this.getCandidate(existing.id)!;
      this.appendEvent('candidate.updated', { candidate }, at);
      result = { candidate, change: 'changed' };
    });
    return result;
  }

  assertIntakeOwner(platform: string, repoId: string, projectId: string): void {
    const other = this.stmt('SELECT project_id FROM issue_candidates WHERE platform = ? AND repo_id = ? AND project_id <> ? LIMIT 1')
      .get(platform, repoId, projectId);
    if (other) throw new Error(`该仓库已有项目 ${String(other.project_id)} 收录，不能更改其候选归属或来源授权`);
  }

  getCandidate(id: string): IssueCandidate | undefined {
    const row = this.stmt('SELECT * FROM issue_candidates WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toCandidate(row) : undefined;
  }

  /** 按条件列出候选，先收录的在前 */
  listCandidates(filter: { projectId?: string; status?: CandidateStatus } = {}): IssueCandidate[] {
    const rows = this.stmt(`
      SELECT * FROM issue_candidates WHERE (:project IS NULL OR project_id = :project) AND (:status IS NULL OR status = :status)
      ORDER BY created_at, rowid
    `).all({ project: filter.projectId ?? null, status: filter.status ?? null }) as Row[];
    return rows.map(row => this.toCandidate(row));
  }

  /** 数据库行 → IssueCandidate，附上最近一次评分 */
  private toCandidate(row: Row): IssueCandidate {
    const scoreRow = this.stmt('SELECT * FROM candidate_scores WHERE candidate_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(row.id as string) as Row | undefined;
    const latestScore = scoreRow ? toScore(scoreRow) : undefined;
    return {
      id: row.id as string,
      projectId: row.project_id as string,
      platform: row.platform as string,
      repoId: row.repo_id as string,
      repo: row.repo as string,
      number: row.issue_number as number,
      url: row.url as string,
      title: row.title as string,
      body: row.body as string,
      labels: JSON.parse(row.labels as string) as string[],
      author: row.author as string,
      authorRole: row.author_role as string,
      sourceAuthorized: row.source_authorized === 1,
      authorizationReason: row.authorization_reason as string,
      issueState: row.issue_state as IssueCandidate['issueState'],
      sourceVersion: row.source_version as string,
      sourceUpdatedAt: row.source_updated_at as string,
      status: row.status as CandidateStatus,
      ...(row.reason != null ? { reason: row.reason as string } : {}),
      scoreRound: row.score_round as number,
      ...(latestScore ? { latestScore } : {}),
      scoreCurrent: Boolean(latestScore && latestScore.sourceVersion === row.source_version && latestScore.round === row.score_round),
      ...(row.work_item_id != null ? { workItemId: row.work_item_id as string } : {}),
      ...(row.decided_by != null ? { decidedBy: row.decided_by as string } : {}),
      ...(row.decision_note != null ? { decisionNote: row.decision_note as string } : {}),
      ...(row.decided_at != null ? { decidedAt: row.decided_at as string } : {}),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  /** 某候选某源版本某轮的评分 */
  getScore(candidateId: string, sourceVersion: string, round: number): CandidateScore | undefined {
    const row = this.stmt('SELECT * FROM candidate_scores WHERE candidate_id = ? AND source_version = ? AND round = ?')
      .get(candidateId, sourceVersion, round) as Row | undefined;
    return row ? toScore(row) : undefined;
  }

  /**
   * 记录一次评分；同一候选同一源版本同一轮已有评分时保持原样（同一源版本只评一次）。
   * @returns 实际保存的评分
   */
  recordScore(input: Omit<CandidateScore, 'id' | 'createdAt' | 'score'>): CandidateScore {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const { changes } = this.stmt(`
        INSERT INTO candidate_scores (id, candidate_id, source_version, round, score, verdict, provider, model, prompt_version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (candidate_id, source_version, round) DO NOTHING
      `).run(randomUUID(), input.candidateId, input.sourceVersion, input.round, input.verdict.score, JSON.stringify(input.verdict),
        input.provider, input.model, input.promptVersion, at);
      if (changes === 1) this.appendEvent('candidate.updated', { candidate: this.getCandidate(input.candidateId)! }, at);
    });
    return this.getScore(input.candidateId, input.sourceVersion, input.round)!;
  }

  /** 记下待评估候选卡住的原因（没有评分 Agent、评分失败等）；与现值相同时不产生事件 */
  setCandidateReason(id: string, reason: string | undefined): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const { changes } = this.stmt(`UPDATE issue_candidates SET reason = ?, updated_at = ? WHERE id = ? AND reason IS NOT ?`)
        .run(reason ?? null, at, id, reason ?? null);
      if (changes === 1) this.appendEvent('candidate.updated', { candidate: this.getCandidate(id)! }, at);
    });
  }

  /**
   * 评估完成后放入建议区。
   * @param expectedVersion 评估所依据的源版本；期间来源又变了则不动，等下一轮按新版本评估
   */
  suggestCandidate(id: string, expectedVersion: string, reason: string): boolean {
    const at = new Date(this.now()).toISOString();
    let moved = false;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE issue_candidates SET status = 'suggested', reason = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND source_version = ?
      `).run(reason, at, id, expectedVersion);
      moved = changes === 1;
      if (moved) this.appendEvent('candidate.updated', { candidate: this.getCandidate(id)! }, at);
    });
    return moved;
  }

  /**
   * 准入候选：同一事务内生成工作项并把候选记为 admitted，因此一个候选最多生成一个工作项。
   * @param from 允许的当前状态：自动准入只接受 pending，管理员批准接受 suggested / pending
   * @param expectedVersion 依据的源版本；不一致（来源又变了）时不准入
   * @returns 新工作项；条件不满足时返回 undefined
   */
  admitCandidate(id: string, input: {
    from: CandidateStatus[]; expectedVersion?: string; workItem: NewWorkItem; decidedBy: string; note?: string;
  }): WorkItem | undefined {
    const at = new Date(this.now()).toISOString();
    let workItemId: string | undefined;
    this.transaction(() => {
      const candidate = this.getCandidate(id);
      if (!candidate || candidate.workItemId || !input.from.includes(candidate.status)) return;
      if (input.expectedVersion && candidate.sourceVersion !== input.expectedVersion) return;
      workItemId = this.insertWorkItem(input.workItem, at);
      this.stmt(`
        UPDATE issue_candidates SET status = 'admitted', work_item_id = ?, reason = NULL, decided_by = ?, decision_note = ?, decided_at = ?, updated_at = ?
        WHERE id = ?
      `).run(workItemId, input.decidedBy, input.note ?? null, at, at, id);
      this.appendEvent('candidate.updated', { candidate: this.getCandidate(id)! }, at);
    });
    return workItemId ? this.getWorkItem(workItemId) : undefined;
  }

  /**
   * 管理员拒绝或要求重评。拒绝只针对待评估 / 建议区的候选；
   * 要求重评把轮次 +1 并回到待评估，下一轮同步时重新评分（原评分保留，不被改写）。
   */
  decideCandidate(id: string, decision: 'rejected' | 'rescore', decidedBy: string, note?: string): IssueCandidate | undefined {
    const at = new Date(this.now()).toISOString();
    let decided: IssueCandidate | undefined;
    this.transaction(() => {
      const { changes } = decision === 'rejected'
        ? this.stmt(`
            UPDATE issue_candidates SET status = 'rejected', reason = NULL, decided_by = ?, decision_note = ?, decided_at = ?, updated_at = ?
            WHERE id = ? AND status IN ('pending', 'suggested')
          `).run(decidedBy, note ?? null, at, at, id)
        : this.stmt(`
            UPDATE issue_candidates SET status = 'pending', reason = NULL, score_round = score_round + 1, decided_by = ?, decision_note = ?,
              decided_at = ?, updated_at = ?
            WHERE id = ? AND status IN ('suggested', 'rejected') AND issue_state = 'open'
          `).run(decidedBy, note ?? null, at, at, id);
      if (changes !== 1) return;
      decided = this.getCandidate(id)!;
      this.appendEvent('candidate.updated', { candidate: decided }, at);
    });
    return decided;
  }

  getIntakeState(projectId: string): IntakeState | undefined {
    const row = this.stmt('SELECT * FROM intake_states WHERE project_id = ?').get(projectId) as Row | undefined;
    if (!row) return undefined;
    return {
      projectId: row.project_id as string,
      mode: row.mode as IntakeState['mode'],
      ...(row.threshold != null ? { threshold: row.threshold as number } : {}),
      startedAt: row.started_at as string,
      ...(row.activated_at != null ? { activatedAt: row.activated_at as string } : {}),
      ...(row.activated_by != null ? { activatedBy: row.activated_by as string } : {}),
      skipped: row.skipped === 1,
      updatedAt: row.updated_at as string,
    };
  }

  /**
   * 取项目的准入状态；首次收录时按 initial 创建（默认影子模式），之后不再受配置影响，
   * 只能由管理员确认阈值或跳过影子模式（activateIntake）改变。
   */
  ensureIntakeState(projectId: string, initial: { mode: 'shadow' } | { mode: 'active'; threshold: number }): IntakeState {
    const existing = this.getIntakeState(projectId);
    if (existing) return existing;
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      const { changes } = this.stmt(`
        INSERT INTO intake_states (project_id, mode, threshold, started_at, activated_at, activated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (project_id) DO NOTHING
      `).run(projectId, initial.mode, initial.mode === 'active' ? initial.threshold : null, at,
        initial.mode === 'active' ? at : null, initial.mode === 'active' ? 'config' : null, at);
      if (changes === 1) this.appendEvent('intake.updated', { intake: this.getIntakeState(projectId)! }, at);
    });
    return this.getIntakeState(projectId)!;
  }

  /**
   * 开启自动准入（或调整阈值）：管理员按校准结果确认阈值，或跳过影子模式直接使用配置阈值。
   * @returns 更新后的状态；项目还没有开始收录时返回 undefined
   */
  activateIntake(projectId: string, threshold: number, activatedBy: string, skipped: boolean): IntakeState | undefined {
    const at = new Date(this.now()).toISOString();
    let updated: IntakeState | undefined;
    this.transaction(() => {
      const { changes } = this.stmt(`
        UPDATE intake_states SET mode = 'active', threshold = ?, activated_at = ?, activated_by = ?, skipped = ?, updated_at = ? WHERE project_id = ?
      `).run(threshold, at, activatedBy, skipped ? 1 : 0, at, projectId);
      if (changes !== 1) return;
      updated = this.getIntakeState(projectId)!;
      this.appendEvent('intake.updated', { intake: updated }, at);
    });
    return updated;
  }

  /** since 之后评过分的不同候选数（影子模式的进度） */
  countScoredCandidatesSince(projectId: string, since: string): number {
    const row = this.stmt(`
      SELECT COUNT(DISTINCT s.candidate_id) AS n FROM candidate_scores s JOIN issue_candidates c ON c.id = s.candidate_id
      WHERE c.project_id = ? AND s.created_at >= ?
    `).get(projectId, since) as { n: number };
    return row.n;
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
   * 登记一条待发送的通知；同一业务键已登记过时保持原样。
   * @returns 是否为本次新登记
   */
  enqueueNotification(input: Pick<Notification, 'key' | 'kind' | 'projectId' | 'workItemId' | 'title' | 'body' | 'link'>): boolean {
    const at = new Date(this.now()).toISOString();
    const { changes } = this.stmt(`
      INSERT INTO notifications (key, kind, project_id, work_item_id, title, body, link, status, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT (key) DO NOTHING
    `).run(input.key, input.kind, input.projectId, input.workItemId ?? null, input.title, input.body, input.link ?? null, at, at);
    return changes === 1;
  }

  getNotification(key: string): Notification | undefined {
    const row = this.stmt('SELECT * FROM notifications WHERE key = ?').get(key) as Row | undefined;
    return row ? toNotification(row) : undefined;
  }

  /** 列出通知；dueOnly 时只列到了重试时间的待发送通知 */
  listNotifications(filter: { dueOnly?: boolean } = {}): Notification[] {
    const rows = filter.dueOnly
      ? this.stmt(`SELECT * FROM notifications WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at, rowid`).all(new Date(this.now()).toISOString())
      : this.stmt('SELECT * FROM notifications ORDER BY created_at, rowid').all();
    return (rows as Row[]).map(toNotification);
  }

  /**
   * 记录一次发送结果：成功记 sent；失败累计次数，未达上限则按 retryAt 重试，达到上限记 failed。
   * 成功时可带通道返回的消息 id（飞书卡片），入站操作完成后据此更新卡片。
   */
  recordNotificationAttempt(key: string, outcome: { ok: true; messageId?: string } | { ok: false; error: string; retryAt?: string }): void {
    const at = new Date(this.now()).toISOString();
    if (outcome.ok) {
      this.stmt(`UPDATE notifications SET status = 'sent', attempts = attempts + 1, last_error = NULL, sent_at = ?, channel_message_id = ? WHERE key = ?`)
        .run(at, outcome.messageId ?? null, key);
      return;
    }
    this.stmt(`
      UPDATE notifications SET status = ?, attempts = attempts + 1, last_error = ?, next_attempt_at = COALESCE(?, next_attempt_at) WHERE key = ?
    `).run(outcome.retryAt ? 'pending' : 'failed', outcome.error, outcome.retryAt ?? null, key);
  }

  /**
   * 已处理过的入站事件（飞书按 event_id 去重）：重复投递时返回上次的回应，不重复执行。
   * @returns 上次回应（JSON 文本）；没处理过返回 undefined
   */
  inboundEventResponse(eventId: string): string | undefined {
    const row = this.stmt('SELECT response FROM inbound_events WHERE event_id = ?').get(eventId) as { response: string } | undefined;
    return row?.response;
  }

  /** 登记一个入站事件及其回应；同一 event_id 已登记时保持原样 */
  recordInboundEvent(input: { eventId: string; kind: string; openId: string; response: string }): void {
    this.stmt(`
      INSERT INTO inbound_events (event_id, kind, open_id, response, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING
    `).run(input.eventId, input.kind, input.openId, input.response, new Date(this.now()).toISOString());
  }

  /** 通知器已处理到的事件序号；从未处理过时返回 undefined */
  notifierCursor(): number | undefined {
    const row = this.stmt('SELECT seq FROM notifier_cursor WHERE id = 1').get() as { seq: number } | undefined;
    return row?.seq;
  }

  setNotifierCursor(seq: number): void {
    this.stmt(`
      INSERT INTO notifier_cursor (id, seq, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, updated_at = excluded.updated_at
    `).run(seq, new Date(this.now()).toISOString());
  }

  /** 某项目的增量同步游标 */
  intakeCursor(projectId: string): string | undefined {
    const row = this.stmt('SELECT since FROM intake_cursors WHERE project_id = ?').get(projectId) as { since: string } | undefined;
    return row?.since;
  }

  setIntakeCursor(projectId: string, since: string): void {
    this.stmt(`
      INSERT INTO intake_cursors (project_id, since, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (project_id) DO UPDATE SET since = excluded.since, updated_at = excluded.updated_at
    `).run(projectId, since, new Date(this.now()).toISOString());
  }

  /** 记录工作项的草稿 PR（交付成功后调用） */
  setPullRequest(workItemId: string, pullRequest: PullRequestRef): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      this.stmt('UPDATE work_items SET pull_request = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(pullRequest), at, workItemId);
      this.appendEvent('work_item.updated', { workItem: this.getWorkItem(workItemId)! }, at);
    });
  }

  getOperation(key: string): ExternalOperation | undefined {
    const row = this.stmt('SELECT * FROM external_operations WHERE key = ?').get(key) as Row | undefined;
    if (!row) return undefined;
    return {
      key: row.key as string,
      workItemId: row.work_item_id as string,
      kind: row.kind as ExternalOperation['kind'],
      status: row.status as ExternalOperation['status'],
      ...(row.result != null ? { result: JSON.parse(row.result as string) as Record<string, unknown> } : {}),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  /** 某工作项某类外部操作的全部记录，按创建顺序 */
  listOperations(workItemId: string, kind: ExternalOperation['kind']): ExternalOperation[] {
    const rows = this.stmt('SELECT key FROM external_operations WHERE work_item_id = ? AND kind = ? ORDER BY created_at, rowid')
      .all(workItemId, kind) as Array<{ key: string }>;
    return rows.map(row => this.getOperation(row.key)!);
  }

  /** 单条 SQL 抢占一次派发。跨尝试、跨审批版本和旧记录都只能有一个实际派发者。 */
  beginRelease(key: string, workItemId: string, intent: Record<string, unknown>): boolean {
    const at = new Date(this.now()).toISOString();
    return this.stmt(`
      INSERT INTO external_operations (key, work_item_id, kind, status, result, created_at, updated_at)
      SELECT ?, ?, 'release', 'pending', ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM external_operations WHERE work_item_id = ? AND kind = 'release' AND json_extract(result, '$.dispatchRejected') IS NULL)
      ON CONFLICT (key) DO NOTHING
    `).run(key, workItemId, JSON.stringify(intent), at, at, workItemId).changes === 1;
  }

  /**
   * 对已经核验的缺失回执做比较后写入。平台查询期间换了尝试、停止或轮换令牌时，不再写入。
   * runId 为 null：管理员确认这条意图没有对应的运行。按平台拒绝派发记下（status done + dispatchRejected），
   * 同时作废原批准，重试后要重新批准才会派发，绝不沿用旧批准自动再派发。
   */
  attachReleaseReceipt(expected: ExternalOperation, input: { stageId: string; attempt: number; runId: number | null; note: string }, actor: string, authorized: () => boolean): void {
    this.transaction(() => {
      if (!authorized()) throw new WorkItemControlError(401, '管理员令牌已失效');
      const stage = this.blockedStage(expected.workItemId, input);
      const current = this.getOperation(expected.key);
      if (input.runId === null && current?.kind === 'release' && current.workItemId === expected.workItemId
        && current.result?.dispatchAbsentConfirmed) return;
      if (stage.stageKey !== 'release' || stage.status !== 'needs_attention' || !current || current.kind !== 'release'
        || current.workItemId !== expected.workItemId || current.status !== 'pending' || current.result?.protocol !== 'github-dispatch-v2') {
        throw new WorkItemControlError(409, '此发布意图不再等待人工关联，请刷新');
      }
      if (current.result.runId === input.runId && current.result.receiptAttached) return;
      if (current.result.runId !== undefined || JSON.stringify(current.result) !== JSON.stringify(expected.result)) {
        throw new WorkItemControlError(409, '发布意图或回执已变化，请刷新');
      }
      const at = new Date(this.now()).toISOString();
      if (input.runId === null) {
        const dispatchAbsentConfirmed = { actor, at, note: input.note, stageId: stage.id, attempt: input.attempt };
        this.recordOperation({ ...current, status: 'done', result: { ...current.result, dispatchRejected: 'confirmed_not_dispatched', dispatchAbsentConfirmed } });
        const reason = `管理员确认原派发没有发生：${input.note}`;
        const gateId = current.result.gateId;
        if (typeof gateId === 'string' && this.stmt(`UPDATE gate_approvals SET status = 'superseded', decision_note = ?, decided_at = ?
          WHERE id = ? AND status IN ('approved','pending')`).run(reason, at, gateId).changes === 1) {
          this.appendEvent('gate.updated', { gate: this.getGate(gateId)! }, at);
        }
        this.stmt('UPDATE stage_tasks SET attention_reason = ?, updated_at = ? WHERE id = ?')
          .run('已确认原发布意图没有对应的 Actions 运行。重试当前阶段会重新开出发布审批，批准后才会再次派发。', at, stage.id);
        this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, at);
        return;
      }
      if (this.stmt(`SELECT 1 FROM external_operations WHERE kind = 'release' AND key <> ?
        AND json_extract(result, '$.protocol') = 'github-dispatch-v2' AND json_extract(result, '$.runId') = ?`).get(current.key, input.runId)) {
        throw new WorkItemControlError(409, '该 Actions 运行已关联到另一条发布意图');
      }
      const receiptAttached = { actor, at, note: input.note, stageId: stage.id, attempt: input.attempt };
      this.recordOperation({ ...current, result: { ...current.result, runId: input.runId, receiptAttached } });
      this.stmt('UPDATE stage_tasks SET attention_reason = ?, updated_at = ? WHERE id = ?')
        .run(`已关联发布运行 #${input.runId}。重试当前阶段以核验部署。`, receiptAttached.at, stage.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stage.id)! }, receiptAttached.at);
    });
  }

  /** 写入或更新外部操作记录：开始时记 pending，确认完成后记 done 并附结果 */
  recordOperation(op: Pick<ExternalOperation, 'key' | 'workItemId' | 'kind' | 'status' | 'result'>): void {
    const at = new Date(this.now()).toISOString();
    this.stmt(`
      INSERT INTO external_operations (key, work_item_id, kind, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET status = excluded.status, result = excluded.result, updated_at = excluded.updated_at
    `).run(op.key, op.workItemId, op.kind, op.status, op.result ? JSON.stringify(op.result) : null, at, at);
  }

  /**
   * 把同一工作项同一阶段先前尝试遗留的「待确认」外部操作记为已被取代：中断后的新尝试已核对远端现状并完成了同一操作，
   * 旧记录不会再有人确认（#43）。只改仍是 pending 的记录，原结果保留，补上 supersededBy。
   * @param keyPrefix 同一工作项同一阶段的业务键前缀（工作项:阶段:）
   * @param by 完成该操作的新记录的业务键
   * @returns 被取代的记录数
   */
  supersedeOperations(input: { workItemId: string; kind: ExternalOperation['kind']; keyPrefix: string; by: string }): number {
    const { changes } = this.stmt(`
      UPDATE external_operations
      SET status = 'done', result = json_set(COALESCE(result, '{}'), '$.supersededBy', ?), updated_at = ?
      WHERE work_item_id = ? AND kind = ? AND status = 'pending' AND key <> ? AND substr(key, 1, length(?)) = ?
    `).run(input.by, new Date(this.now()).toISOString(), input.workItemId, input.kind, input.by, input.keyPrefix, input.keyPrefix);
    return Number(changes);
  }

  /** 记录依赖代理的一次拒绝（同一尝试同一目标累加次数） */
  recordNetworkDenial(stageId: string, attempt: number, host: string, port: number): void {
    const at = new Date(this.now()).toISOString();
    this.stmt(`
      INSERT INTO network_denials (stage_id, attempt, host, port, count, first_at, last_at) VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT (stage_id, attempt, host, port) DO UPDATE SET count = count + 1, last_at = excluded.last_at
    `).run(stageId, attempt, host, port, at, at);
  }

  /** 某工作项全部阶段的网络拒绝记录 */
  listNetworkDenials(workItemId: string): NetworkDenial[] {
    const rows = this.stmt(`
      SELECT d.* FROM network_denials d JOIN stage_tasks s ON s.id = d.stage_id
      WHERE s.work_item_id = ? ORDER BY d.first_at, d.host
    `).all(workItemId) as Row[];
    return rows.map(row => ({
      stageId: row.stage_id as string,
      attempt: row.attempt as number,
      host: row.host as string,
      port: row.port as number,
      count: row.count as number,
      firstAt: row.first_at as string,
      lastAt: row.last_at as string,
    }));
  }

  /** 该工作项是否已获准访问某主机（批准过的网络越界请求） */
  hasNetworkGrant(workItemId: string, host: string): boolean {
    return this.stmt('SELECT 1 FROM network_grants WHERE work_item_id = ? AND host = ?').get(workItemId, host) !== undefined;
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
   * @param followUp 分类阶段的后续安排：同一事务内写入模板、分类结论并追加阶段
   */
  completeStage(ref: string | StageTask, owner: string, result: string, followUp?: StageFollowUp): boolean {
    return this.finishStage(ref, owner, 'completed', { result, followUp });
  }

  /** 标记阶段失败，工作项随之失败；后续阶段保持 blocked */
  failStage(ref: string | StageTask, owner: string, error: string): boolean {
    return this.finishStage(ref, owner, 'failed', { error });
  }

  /**
   * 验收已休眠（needs_attention）的驾驶舱会话阶段，无需重新拉起 CLI 进程即可原子收敛到 completed。
   */
  acceptParkedSession(stageId: string, attempt: number, result: string): boolean {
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
      this.unlockNext(updated, at);
    });
    return accepted;
  }

  /** completeStage / failStage 的公共实现：带持有者条件写入终态，并推进或结束工作项 */
  private finishStage(
    ref: string | StageTask,
    owner: string,
    status: 'completed' | 'failed',
    outcome: { result?: string; error?: string; followUp?: StageFollowUp },
  ): boolean {
    const stageId = typeof ref === 'string' ? ref : ref.id;
    const at = new Date(this.now()).toISOString();
    let finished = false;
    this.transaction(() => {
      if (!this.acceptAttempt(ref, owner, status)) return;
      const { changes } = this.stmt(`
        UPDATE stage_tasks
        SET status = ?, result = ?, error = ?, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed' AND ${CURRENT_CONTROL}
      `).run(status, outcome.result ?? null, outcome.error ?? null, at, stageId, owner);
      finished = changes === 1;
      if (!finished) { this.noteStaleResult(stageId, owner, status, outcome.result ?? outcome.error, at); return; }

      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      if (status === 'failed') {
        this.setWorkItemStatus(stage.workItemId, 'failed', at);
        return;
      }
      if (outcome.followUp) this.applyFollowUp(stage, outcome.followUp, at);
      if (outcome.result) this.adoptContexts(stage, outcome.result, at);
      this.unlockNext(stage, at);
      this.verifyInstructions(stage, at);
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

  /**
   * 进度图要重放的事件：工作项创建 / 更新与阶段更新，按工作项分组、序号升序。
   * @param workItemId 只要某一个工作项时传入
   */
  listProgressEvents(workItemId?: string): Map<string, TaskEvent[]> {
    const owner = `COALESCE(json_extract(payload, '$.workItem.id'), json_extract(payload, '$.stageTask.workItemId'))`;
    const rows = this.stmt(`
      SELECT *, ${owner} AS owner FROM events
      WHERE type IN ('work_item.created', 'work_item.updated', 'stage_task.updated')${workItemId ? ` AND ${owner} = ?` : ''}
      ORDER BY seq
    `).all(...(workItemId ? [workItemId] : [])) as Row[];
    const byItem = new Map<string, TaskEvent[]>();
    for (const row of rows) {
      const list = byItem.get(row.owner as string) ?? [];
      list.push({ seq: row.seq as number, type: row.type as TaskEventType, createdAt: row.created_at as string, payload: JSON.parse(row.payload as string) } as TaskEvent);
      byItem.set(row.owner as string, list);
    }
    return byItem;
  }

  /** 若干工作项之间仍有效或等批准的关系 */
  listRelationsAmong(workItemIds: string[]): WorkItemRelation[] {
    const ids = new Set(workItemIds);
    return (this.stmt(`SELECT * FROM work_item_relations WHERE status IN ('active', 'awaiting_decision') ORDER BY created_at, rowid`).all() as Row[])
      .map(toRelation).filter(relation => ids.has(relation.sourceWorkItemId) && ids.has(relation.targetWorkItemId));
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

  /** 写入分类结论与模板，并把后续阶段追加在刚完成的阶段之后；必须在事务内调用 */
  private applyFollowUp(stage: StageTask, followUp: StageFollowUp, at: string): void {
    const later = this.stmt('SELECT COUNT(*) AS n FROM stage_tasks WHERE work_item_id = ? AND seq > ?')
      .get(stage.workItemId, stage.seq) as { n: number };
    if (later.n > 0) throw new Error(`工作项 ${stage.workItemId} 在阶段 ${stage.stageKey} 之后已有阶段，不能再追加`);
    this.stmt('UPDATE work_items SET template = ?, classification = ?, updated_at = ? WHERE id = ?')
      .run(followUp.template, JSON.stringify(followUp.classification), at, stage.workItemId);
    this.insertStages(stage.workItemId, stage.seq + 1, followUp.stages, at);
    this.appendEvent('work_item.updated', { workItem: this.getWorkItem(stage.workItemId)! }, at);
    // 新阶段也逐个发事件：客户端对 stage_task.updated 按「有则更新、无则插入」处理
    for (const added of this.listStageTasks(stage.workItemId).filter(candidate => candidate.seq > stage.seq)) {
      this.appendEvent('stage_task.updated', { stageTask: added }, at);
    }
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
    // 任务完成即有了可交给其他任务的结论（PC-03）
    if (status === 'completed') this.pinContextsFrom(id, at);
  }

  /** 管理员停止或拒绝导致的失败：记下停止时间与原因（清理据此关闭 PR、删除分支）。必须在事务内调用 */
  private stopWorkItem(id: string, reason: string, at: string): void {
    this.stmt('UPDATE work_items SET stopped_at = ?, stop_reason = ?, paused_by_instruction = NULL WHERE id = ?').run(at, reason, id);
    for (const instruction of this.listInstructions(id).filter(i => isOpenInstruction(i.status) || i.status === 'applied'))
      this.updateInstruction(instruction.id, { status: 'superseded', decision_note: reason }, at);
    this.setWorkItemStatus(id, 'failed', at);
  }

  /**
   * 写事务包装：BEGIN IMMEDIATE 立即拿写锁，避免多连接并发时的升级死锁；
   * 提交成功且追加过事件时通知订阅者，回滚则不通知。
   */
  /**
   * 记录一次执行异常提醒；同一阶段的同一次尝试只记一次。
   * @returns 本次是否新记录（已提醒过时为 false）
   */
  recordUsageAlert(alert: UsageAlert): boolean {
    const at = new Date(this.now()).toISOString();
    let recorded = false;
    this.transaction(() => {
      const { changes } = this.stmt(`INSERT OR IGNORE INTO usage_alerts (stage_id, attempt, project_id, work_item_id, cost_micros, tokens, unpriced_calls, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(alert.stageId, alert.attempt, alert.projectId, alert.workItemId ?? null, usdToMicros(alert.costUsd), alert.tokens, alert.unpricedCalls, at);
      recorded = changes === 1;
      if (recorded) this.appendEvent('attempt.usage_alert', alert, at);
    });
    return recorded;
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
      const processEnabled = patch.processEnabled ?? patch.enabled ?? previous.processEnabled ?? (previous.enabled && previous.strategy === 'auto');
      const nextStrategy = patch.strategy ?? (previous.enabled ? previous.strategy : 'auto');
      const nextEnabled = v3 ? processEnabled || nextStrategy !== 'auto' : patch.enabled ?? previous.enabled;
      const hasScopedStrategy = nextEnabled && nextStrategy !== 'auto';
      const hadScopedStrategy = previous.enabled && previous.strategy !== 'auto';
      const nextStrategyScope: CollaborationStrategyScope | undefined = !hasScopedStrategy
        ? undefined
        : patch.strategyScope !== undefined
          ? patch.strategyScope
          : hadScopedStrategy && previous.strategyScope
            ? previous.strategyScope
            : 'turn';
      const strategySwitchedOn = hasScopedStrategy
        && (!previous.enabled || previous.strategy !== nextStrategy || previous.strategyScope !== nextStrategyScope || !previous.strategyActivatedAt);
      const nextStrategyActivatedAt = !hasScopedStrategy
        ? undefined
        : strategySwitchedOn
          ? at
          : previous.strategyActivatedAt;
      const nextReturnAfterTurn: CollaborationReturnTarget | undefined = !hasScopedStrategy || nextStrategyScope !== 'turn'
        ? undefined
        : patch.returnAfterTurn !== undefined
          ? (patch.returnAfterTurn ?? undefined)
          : previous.strategyScope === 'turn' && previous.returnAfterTurn
            ? previous.returnAfterTurn
            : { enabled: previous.enabled, strategy: previous.enabled ? previous.strategy : 'auto',
              strategyScope: previous.strategyScope, reviewers: previous.reviewers };
      const rearmTurn = nextStrategyScope === 'turn'
        && (!hadScopedStrategy || previous.strategyScope !== 'turn' || previous.strategy !== nextStrategy || patch.strategyScope === 'turn' || (v3 && patch.reviewers !== undefined));
      const nextTurnBinding = nextStrategyScope === 'turn' && !rearmTurn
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
    if (!current.enabled || current.strategy === 'auto' || current.strategyScope !== 'turn') return;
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
      if (!current.enabled || current.strategy === 'auto' || current.strategyScope !== 'turn') return;
      if (opts.onlyIfBound !== false && !current.turnBinding) return;
      const target = current.returnAfterTurn ?? { enabled: true, strategy: 'auto' as CollaborationStrategy };
      const normalized = normalizeCollaborationPolicy({
        ...current,
        enabled: target.enabled,
        strategy: target.enabled ? target.strategy : 'auto',
        strategyScope: target.strategyScope,
        // 旧版自动模式同时用 reviewers 保存手动补派偏好；单轮结束不能清掉它。
        reviewers: target.reviewers ?? (current.version !== 3 && target.strategy === 'auto' ? current.reviewers : undefined),
        ...(current.version === 3 ? { revision: current.revision! + 1 } : {}),
        returnAfterTurn: undefined,
        turnBinding: undefined,
        strategyActivatedAt: undefined,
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
    return rows.map(toWorkItem).filter(wi => Boolean(wi.collaboration?.strategyScope === 'turn' && wi.collaboration?.turnBinding));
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
        const gate = this.claimPreconfirmation(parent, next);
        const pending = gate || d.mode === 'write';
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
    return {
      ...(row.task_json ? { task: JSON.parse(String(row.task_json)) as CollaborationTask } : {}),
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
    /** 红线 6：自主 write 委派需先经用户确认后才启动子会话 */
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

      const gate = input.task && this.claimPreconfirmation(parent, input.task);
      const requireStartApproval = Boolean(input.requireStartApproval || gate);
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
      if (existing.status === 'cancelled') {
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
      if (existing.task) {
        this.archiveAttempt(existing);
        const task: CollaborationTask = { ...existing.task, revision: existing.task.revision + 1,
          runNo: existing.task.runNo + 1, attemptNo: 1, recoveries: 0, lastAction: '增量复检',
          findings: undefined, supplements: undefined, stopped: false, safeToRepeat: undefined, hold: undefined, lastFault: undefined,
          previousInput: existing.execution && { stageAttempt: existing.execution.stageAttempt, inputSeq: existing.execution.inputSeq },
          policyRevision: this.getWorkItem(input.parentWorkItemId)!.collaboration!.revision!,
          evidence: input.evidence, approvedRevision: undefined };
        const ask = this.claimPreconfirmation(this.getWorkItem(input.parentWorkItemId)!, task);
        if (ask || existing.mode === 'write') task.hold = '复检前确认';
        this.writeTask(existing.id, task);
      }
      const nextRun = existing.continuedFromRun + 1;
      const resetFailures = chain.chainId !== existing.chainId ? 0 : existing.consecutiveFailures;
      this.stmt('UPDATE session_collaboration_chains SET used_count = ?, updated_at = ? WHERE chain_id = ?')
        .run(nextUsed, at, chain.chainId);
      this.stmt(`
        UPDATE session_delegations
        SET parent_attempt = ?, parent_round_number = ?, chain_id = ?, chain_seq = ?,
            effective_permission_mode = ?, instruction = ?, focus_files_json = ?, continued_from_run = ?,
            status = 'queued', delivered_to_parent = 0, delivered_at = NULL,
            before_tree = ?, after_tree = NULL, changed_files_count = 0, readonly_breach_json = NULL, readonly_verification = NULL,
            conclusion = NULL, error = NULL, execution_json = NULL, fault_kind = NULL,
            consecutive_failures = ?, started_at = NULL, finished_at = NULL, long_run_reminded_at = NULL,
            client_request_id = ?
        WHERE id = ?
      `).run(
        input.parentAttempt, input.parentRoundNumber, chain.chainId, nextUsed,
        nextEffectivePerm, input.instruction, input.focusFiles?.length ? JSON.stringify(input.focusFiles) : existing.focusFiles ? JSON.stringify(existing.focusFiles) : null,
        nextRun, input.beforeTree ?? null, resetFailures, input.clientRequestId, existing.id,
      );

      if (existing.task && this.getDelegation(existing.id)?.task?.hold) {
        this.stmt("UPDATE session_delegations SET status='waiting_approval',start_approval_status='pending' WHERE id=?").run(existing.id);
      }
      const parent = this.getWorkItem(input.parentWorkItemId)!;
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
      }, at);
      const childStage = this.listStageTasks(childWorkItemId)[0];
      if (!childStage) throw new WorkItemControlError(500, '未能创建协作子会话阶段');

      this.stmt(`
        INSERT INTO session_delegations (
          id, parent_work_item_id, parent_stage_id, parent_attempt, parent_round_number,
          chain_id, chain_seq, depth, child_work_item_id, child_stage_id,
          target_agent_id, target_engine, target_model, effective_permission_mode,
          mode, title, instruction, trigger_reason, focus_files_json, include_parent_context,
          continued_from_run, status, delivered_to_parent, before_tree,
          changed_files_count, consecutive_failures, client_request_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued', 0, ?, 0, 0, ?, ?)
      `).run(
        input.newDelegationId, input.parentWorkItemId, input.parentStageId, input.parentAttempt, input.parentRoundNumber ?? prev.parentRoundNumber,
        chain.chainId, prev.chainSeq, childWorkItemId, childStage.id,
        input.targetAgentId, input.targetEngine, input.targetModel ?? null, input.effectivePermissionMode,
        prev.mode, prev.title, prev.instruction, prev.triggerReason ?? null,
        prev.focusFiles?.length ? JSON.stringify(prev.focusFiles) : null,
        prev.includeParentContext ? 1 : 0,
        input.beforeTree ?? null, input.clientRequestId, at,
      );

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
        const otherActive = this.listActiveDelegations(existing.parentWorkItemId).filter(d => d.id !== existing.id);
        if (otherActive.some(d => d.mode === 'write' || existing.mode === 'write')) {
          throw new WorkItemControlError(409, 'WRITE_LOCKED:当前已有其他活跃子任务，同一工作区一次只允许执行一个可写子任务');
        }
        this.stmt(`
          UPDATE session_delegations
          SET status = 'queued', start_approval_status = 'approved', start_approval_reason = ?
          WHERE id = ?
        `).run(note ?? null, existing.id);
        this.stmt(`
          UPDATE stage_tasks
          SET status = 'ready', updated_at = ?
          WHERE id = ? AND status = 'blocked'
        `).run(at, existing.childStageId);
        const childStage = this.getStageTask(existing.childStageId);
        if (childStage) {
          this.appendEvent('stage_task.updated', { stageTask: childStage }, at);
        }
        if (existing.task?.recoveryReserved) {
          this.writeTask(existing.id, { ...existing.task, recoveryReserved: undefined });
        }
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
    for (const gate of this.listGates({ workItemId: childWorkItemId }).filter(g => g.status === 'pending' || g.status === 'approved')) {
      this.stmt(`UPDATE gate_approvals SET status = 'superseded', decision_note = ?, decided_at = ? WHERE id = ?`)
        .run(reason, at, gate.id);
      this.appendEvent('gate.updated', { gate: this.getGate(gate.id)! }, at);
    }
    for (const escalation of this.listEscalations({ workItemId: childWorkItemId, status: 'pending' })) {
      this.stmt(`UPDATE escalations SET status = 'rejected', decision_note = ?, decided_at = ? WHERE id = ?`)
        .run(reason, at, escalation.id);
      this.appendEvent('escalation.updated', { escalation: this.getEscalation(escalation.id)! }, at);
    }
    for (const artifact of this.listArtifacts({ workItemId: childWorkItemId }).filter(a => a.status === 'pending')) {
      this.stmt(`UPDATE product_artifacts SET status = 'superseded' WHERE id = ?`).run(artifact.id);
      this.appendEvent('artifact.updated', { artifact: this.getArtifact(artifact.id)! }, at);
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
      if (updated) {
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

  /** 记录执行尝试在远端机器上的经过（只追加事件，不改阶段状态） */
  recordAttemptMachine(event: AttemptMachineEvent): void {
    const at = new Date(this.now()).toISOString();
    this.transaction(() => this.appendEvent('attempt.machine', event, at));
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
