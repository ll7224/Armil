import type { CollaborationSettings } from '../../src/task-center/collaboration-v3.js';
/**
 * 桌面端用到的核心接口数据类型（与 src/task-center/api-contract.ts 中的定义对应，只保留界面需要的字段）。
 */

export type WorkItemStatus = 'pending' | 'running' | 'needs_attention' | 'completed' | 'failed';
export type StageStatus = 'blocked' | 'ready' | 'claimed' | 'needs_attention' | 'completed' | 'failed';
export type WorkspaceMode = 'local' | 'worktree';

export interface StageTask {
  id: string;
  workItemId: string;
  seq: number;
  stageKey: string;
  capability: string;
  status: StageStatus;
  agentId?: string;
  retryAgentId?: string;
  attempts: number;
  result?: string;
  error?: string;
  attentionReason?: string;
  waitingReason?: string;
  /** 人正在直接接管这次执行（PC-07）：只在接管的那次尝试仍在执行时出现 */
  takeover?: { by: string; at: string };
  /** 这次尝试接着第几次尝试的会话（PC-07 第五片） */
  resumedFrom?: number;
  /** 等待认领的续接请求 */
  resumeRequest?: { attempt: number; by: string };
  updatedAt: string;
}

export interface WorkItemGoalMode {
  enabled: boolean;
  objective?: string;
  tokenBudget?: number | null;
}

export type CollaborationStrategy = 'auto' | 'verify' | 'dual_review';
export type CollaborationStrategyScope = 'turn' | 'session';

export interface CollaborationReturnTarget {
  reviewers?: CollaborationReviewerSpec[];
  strategyScope?: CollaborationStrategyScope;
  lifecycleMode?: 'standard' | 'full_cycle';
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
  model?: string;
  effort?: string;
  focus?: string;
}

export interface SessionCollaborationPolicyInput extends CollaborationSettings {
  enabled: boolean;
  strategy?: CollaborationStrategy;
  strategyScope?: CollaborationStrategyScope;
  returnAfterTurn?: CollaborationReturnTarget;
  reviewers?: CollaborationReviewerSpec[];
  allowedAgentIds?: string[];
  maxDelegationsPerChain?: number;
  maxParallelReadonly?: number;
  longRunRemindMinutes?: number;
}

export interface SessionCollaborationPolicy extends CollaborationSettings {
  enabled: boolean;
  strategy?: CollaborationStrategy;
  strategyScope?: CollaborationStrategyScope;
  returnAfterTurn?: CollaborationReturnTarget;
  turnBinding?: CollaborationTurnBinding;
  reviewers?: CollaborationReviewerSpec[];
  strategyActivatedAt?: string;
  allowedAgentIds?: string[];
  maxDelegationsPerChain: number;
  maxParallelReadonly: number;
  maxDepth: 1;
  longRunRemindMinutes: number;
}

export interface WorkItem {
  accountId?: string;
  accountPinned?: boolean;
  id: string;
  projectId: string;
  template: string;
  title: string;
  goal: string;
  background?: string;
  projectPlanId?: string;
  dependencies?: string[];
  status: WorkItemStatus;
  repairRounds?: number;
  stoppedAt?: string;
  stopReason?: string;
  /** 归档时间：已结束的任务从看板收起；没有表示未归档 */
  archivedAt?: string;
  pullRequest?: { number: number; url: string; headSha: string; mergedSha?: string; previewUrl?: string };
  /** 管理员批准的方案（产品产物 id） */
  approvedPlanId?: string;
  /** 来源 Issue（手动发布的没有） */
  source?: { kind: 'issue'; repo: string; number: number; url: string };
  /** 发布时按阶段能力指定的执行 Agent */
  requestedAgents?: Record<string, string>;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: string;
  serviceTier?: string;
  workspaceMode?: WorkspaceMode;
  workspaceBaseRef?: string;
  worktreePinned?: boolean;
  goalMode?: WorkItemGoalMode;
  collaboration?: SessionCollaborationPolicy;
  parentWorkItemId?: string;
  sessionSource?: { requestId: string; workItemId: string; stageId: string; attempt: number; round: number; controlVersion: number; agentId?: string; tree: string; commit: string; instruction: string };
  /** 「来源已更新」：开工后来源 Issue 有变化的时间 */
  sourceUpdatedAt?: string;
  /** 发布人：在飞书发布的为 feishu:<显示名> */
  publishedBy?: string;
  /** 控制版本：追加要求时原样带回，与核心不符说明刚被他人修改（PC-02） */
  controlVersion?: number;
  /** 当前输入版本：每载入一条追加要求加 1 */
  inputRevision?: number;
  /** 正在应用的追加要求（指令 id）：有值时任务暂停，不会开始新的尝试 */
  pausedByInstruction?: string;
  /** 已应用的纠正次数，与故障重试分开统计 */
  correctionCount?: number;
  /** 修正任务的来源：已合并或已完成后才收到要求的原任务 */
  correctsWorkItemId?: string;
  /** 绑定的远端机器：研发等 CLI 阶段只在它上面执行，离线时等待 */
  machineId?: string;
  createdAt: string;
  updatedAt: string;
}

/** 任务之间的关系（PC-03）：context 交来源结论的固定版本，depends_on 等来源完整完成；可跨项目 */
export interface WorkItemRelation {
  id: string;
  kind: 'context' | 'depends_on';
  sourceWorkItemId: string;
  targetWorkItemId: string;
  reason: string;
  origin: 'admin' | 'coordination';
  evidence?: string;
  actor: string;
  status: 'awaiting_decision' | 'active' | 'rejected' | 'removed';
  decidedBy?: string;
  decisionNote?: string;
  pinned?: { stageId: string; attempt: number; digest: string; summary: string; at: string };
  sourceChangedAt?: string;
  delivered?: { stageId: string; attempt: number; inputRevision: number; digest: string; at: string };
  adopted?: { stageId: string; attempt: number; evidence: string; at: string };
  removedReason?: string;
  createdAt: string;
  updatedAt: string;
}

/** 运行中追加的一条要求（PC-02）；状态含义见 instructions.ts */
export interface WorkItemInstruction {
  id: string;
  workItemId: string;
  clientKey: string;
  body: string;
  mode: 'constraint' | 'replan';
  actor: string;
  controlVersion: number;
  inputRevision?: number;
  status: 'pausing' | 'awaiting_approval' | 'applied' | 'loaded' | 'verified' | 'rejected' | 'superseded';
  stoppedStageId?: string;
  stoppedAttempt?: number;
  exitError?: string;
  exitConfirmedAt?: string;
  /** 旧执行实际停在哪里：远端尝试的未提交文件保留在那台机器上（不是核心副本） */
  exitLocation?: string;
  targetWorkItemId: string;
  loadedStageId?: string;
  loadedAttempt?: number;
  verifiedNote?: string;
  decidedBy?: string;
  decisionNote?: string;
  createdAt: string;
  updatedAt: string;
}

export type BoardItem = WorkItem & { stages: StageTask[] };

/** 工作项详情：看板字段之外，还有门禁、越界请求、产品产物与改动摘要 */
export interface WorkItemDetail extends BoardItem {
  /** 被管理员停止或拒绝时的原因 */
  stopReason?: string;
  controls?: { stageId: string; attempt: number; retry: boolean; stop: boolean; reason?: string; exitUnconfirmed?: string;
    agents?: Array<{ id: string; role: string; engine: string; provider: string; model: string; connectionId?: string; reason?: string }> };
  missingReleaseReceipt?: { stageId: string; attempt: number; operationKey: string; repo: string; workflow: string;
    environment: string; sha: string; ref: string; dispatchedAt: string };
  gates: GateApproval[];
  escalations: Escalation[];
  artifacts: ProductArtifact[];
  diffSummary?: { commits: Array<{ sha: string; subject: string }>; files: Array<{ status: string; path: string }>; stat: string };
  /** 运行中追加的要求，按收到的顺序；旧核心没有 */
  instructions?: WorkItemInstruction[];
  /** 本任务是来源或目标的关系；旧核心没有 */
  relations?: WorkItemRelation[];
}

export interface ProjectUsage extends UsageTotals {
  projectId: string;
  global: UsageTotals;
  /** costUsd 为 null 表示模型不在官方价格表中，费用未知 */
  recent: Array<{ projectId: string; workItemId?: string; stageId?: string; connectionId?: string; attempt?: number; provider: string; model: string; costUsd: number | null; metering: string; createdAt: string }>;
}

/** 用量合计（D21 只统计、不限额）：costUsd 只含能按官方价折算的调用 */
export interface UsageTotals {
  calls: number; costUsd: number; unmeterableCalls: number;
  /** 全部调用的 token 合计；inputTokens 只含未命中缓存的部分 */
  tokens: TokenTotals;
  unpriced: TokenTotals & { calls: number };
}

export interface TokenTotals { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

/** 用量总览：所有项目合计 + 各项目合计（没有调用记录的项目不出现） */
export interface UsageOverview {
  coordination?: UsageTotals;
  global: UsageTotals;
  projects: Array<UsageTotals & { projectId: string }>;
}

/** 执行中的 Agent 在做什么（大厅 L6 的第一步：旁观）；接管随 PC-07 */
/** 接管期间交来的一次工具审批（PC-07 第三片） */
export type SafetyRedlineCode =
  | 'destructive_fs'
  | 'privilege_or_scope_breach'
  | 'sensitive_credentials'
  | 'write_delegation';

export interface SafetyRedlineHit {
  code: SafetyRedlineCode;
  label: string;
  reason: string;
  matchedTarget?: string;
}

export interface StageApproval {
  scope?: 'turn';
  id: string;
  tool: string;
  /** 命令、地址或文件 */
  detail: string;
  at: string;
  /** cancelled：Agent 那边已不再等这个请求（这一轮已结束或请求被撤回），不能再回答 */
  status: 'pending' | 'allowed' | 'denied' | 'cancelled';
  by?: string;
  decidedAt?: string;
  /** 结构化提问（Codex requestUserInput）；有它时卡片按表单作答 */
  questions?: StageApprovalQuestion[];
  /** 已提交的回答；isSecret 的题已打码 */
  answers?: Record<string, string[]>;
  /** CD2-04：命中的协作子任务绝对安全红线列表 */
  safetyHits?: SafetyRedlineHit[];
}

/** Agent 向人提出的一道结构化问题：有选项时单选，isOther 允许自己填写，isSecret 按密码输入 */
export interface StageApprovalQuestion {
  id: string;
  header: string;
  question: string;
  options?: Array<{ label: string; description: string }>;
  isOther?: boolean;
  isSecret?: boolean;
}

export type UnifiedPermissionMode = 'default' | 'auto' | 'bypassPermissions';
export type ClaudePermissionMode = UnifiedPermissionMode;
export type AgyPermissionMode = UnifiedPermissionMode;
export type CodexPermissionMode = UnifiedPermissionMode;
export type LegacyPermissionMode = 'dontAsk' | 'accept-edits' | 'plan' | 'on-request' | 'never' | 'untrusted';
export type PermissionMode = UnifiedPermissionMode | LegacyPermissionMode;

export interface StageActivity {
  stageId: string; stageKey: string; attempt: number; agentId?: string; engine: string;
  /** 这次尝试是否还在执行 */
  running: boolean;
  steps: Array<{ kind: 'text'; text: string } | { kind: 'tool'; id: string; label: string; detail?: string; status: 'running' | 'ok' | 'failed' } | { kind: 'result'; text: string } | { kind: 'error'; text: string } | { kind: 'interrupted' }>;
  /** 运行中输入（PC-07 第一片）：能否补充、不能时的原因、已补充的消息与是否已送达；旧核心没有这一项 */
  input?: { available: boolean; reason?: string; sent: Array<{ seq: number; text: string; at: string; actor?: string; delivered: boolean }> };
  /** 直接接管（PC-07）：能否接管、不能时的原因；by / at 表示正在被谁接管 */
  takeover: { available: boolean; reason?: string; by?: string; at?: string };
  /** 接管期间交来的工具审批（PC-07 第三片）：pending 的等你允许这一次或拒绝；by 为 core 表示按白名单拒绝的 */
  approvals?: StageApproval[];
  /** 这次尝试接着第几次尝试的会话（PC-07 第五片） */
  resumedFrom?: number;
  /** 能否接着这次执行的会话重新执行：只在阶段受阻、看的是最近一次尝试时给出 */
  resume?: { available: boolean; reason?: string };
}

/** 审批规则的一条代办（大厅 L7）：scheduled 到 executeAt 再核对一次才执行，期间可撤销 */
export interface PolicyAction {
  id: string; projectId: string; workItemId: string;
  rule: 'clarification' | 'merge-low-risk' | 'escalation-known-host' | 'blocked-retry';
  objectKey: string; action: 'approve-gate' | 'approve-escalation' | 'retry' | 'answer'; targetId: string;
  input?: Record<string, unknown>; conditions: string[]; evidence: Record<string, unknown>;
  status: 'scheduled' | 'done' | 'revoked' | 'skipped'; executeAt: string; reason?: string;
  createdAt: string; decidedAt?: string; decidedBy?: string;
}

/** 审批规则：规则表（含只能你决定与锁定的类别）、各项目开关、最近的代办 */
export interface Policies {
  catalog: Array<{ category: string; rule?: PolicyAction['rule']; locked?: boolean; condition: string }>;
  policies: Array<{ projectId: string; rule: PolicyAction['rule']; enabled: boolean; updatedAt?: string; updatedBy?: string }>;
  actions: PolicyAction[];
}

/** 进度图的一个任务：按阶段的时间段，由核心从事件历史重放（GET /api/v1/progress） */
export interface ProgressItem {
  id: string; projectId: string; title: string; status: WorkItemStatus;
  stoppedAt?: string; archivedAt?: string; createdAt: string; updatedAt: string;
  /** 较早的事件已清理，起点之前的时刻不完整 */
  incomplete: boolean;
  /** 当前等待或待人处理的原因 */
  reason?: string;
  segments: Array<{
    /** 核心的阶段标识；任务完成后为 done */
    stageKey: string;
    state: 'queued' | 'running' | 'waiting' | 'failed' | 'done';
    attempt: number; agentId?: string; startedAt: string;
    /** 还在这一段时为 null */
    endedAt: string | null;
    /** 这一段之后退回了更早的阶段（返工）的原因 */
    returned?: string;
  }>;
}

export interface ProgressSnapshot {
  since: string;
  now: string;
  items: ProgressItem[];
  relations: Array<Pick<WorkItemRelation, 'id' | 'kind' | 'sourceWorkItemId' | 'targetWorkItemId' | 'status'>>;
}

export interface Snapshot {
  seq: number;
  workItems: BoardItem[];
}

/** SSE 推送的看板事件；越界请求、门禁审批与产品产物事件不改变看板，但会推进序号并触发刷新「需要我决定」 */
export type TaskEvent =
  | { seq: number; type: 'steward.settings.updated'; createdAt: string; payload: { version: number } }
  | { seq: number; type: 'steward.changed'; createdAt: string; payload: { area: 'messages' | 'mandates' | 'evidence' | 'dispatches' | 'decisions' | 'rework' | 'acceptance' | 'memory' | 'results' | 'attention' | 'learning' | 'directives' | 'capacity' | 'charters' | 'companion' } }
  | { seq: number; type: 'companion.result.updated'; createdAt: string; payload: { hostId: string; resultId: string; projectId: string; workItemId: string; artifactVersion: string; resultSeq: number; action: 'published' | 'decided' | 'revoked'; resolvedByScope?: 'local_admin' | 'remote_desktop' | 'mobile_cockpit' } }
  | { seq:number;type:'coordination.updated';createdAt:string;payload:{conversationId:string} }
  | { seq: number; type: 'work_item.created'; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; type: 'work_item.updated'; payload: { workItem: WorkItem; collaborationOnly?: boolean; actor?: string } }
  | { seq: number; type: 'stage_task.updated'; payload: { stageTask: StageTask } }
  | { seq: number; type: 'discussion.updated'; payload: { message: DiscussionMessage } }
  | { seq: number; type: 'project_discussion.updated'; payload: { message: ProjectDiscussionMessage } }
  | { seq:number; type:'project_plan.updated';payload:{plan:ProjectPlan} }
  | {seq:number;type:'project_suggestion.updated';payload:{suggestion:ProjectSuggestion}}
  | { seq: number; type: 'escalation.updated' | 'gate.updated' | 'artifact.updated' | 'candidate.updated' | 'intake.updated' | 'work_item.controlled' | 'work_item.archived' | 'stage_task.stale_result' | 'attempt.usage_alert' | 'setup.billing_changed'; payload: unknown }
  | { seq: number; type: 'work_item.deleted'; payload: { workItemId: string; actor: string } }
  | { seq: number; type: 'work_item.instruction'; payload: { instruction: WorkItemInstruction } }
  | { seq: number; type: 'work_item.relation'; payload: { relation: WorkItemRelation } }
  | { seq: number; type: 'policy_action.updated'; payload: { action: PolicyAction } }
  | { seq: number; type: 'stage_task.input'; payload: { workItemId: string; stageId: string; attempt: number; inputSeq: number; body: string; actor: string } }
  | { seq: number; type: 'stage_task.approval'; payload: { workItemId: string; stageId: string; attempt: number; requestId: string; allowed: boolean; actor: string } }
  | { seq: number; type: 'intervention.recorded'; payload: { intervention: { id: number; workItemId: string; category: string; subtype: string } } }
  | { seq: number; type: 'cockpit.projects.updated'; createdAt?: string; payload: { action: 'added' | 'restored' | 'updated' | 'reordered' | 'removed'; projectIds: string[] } }
  | { seq: number; type: 'cockpit.engines.updated'; createdAt?: string; payload: { action: string; engines: string[] } }
  | { seq: number; type: 'cockpit.accounts.updated'; createdAt?: string; payload: { action: string; engines: string[]; accountIds: string[] } };

/** 工作项讨论区的一条消息 */
export interface DiscussionMessage {
  id: string;
  projectId: string;
  workItemId: string;
  seq: number;
  role: 'admin' | 'agent';
  agentId?: string;
  body: string;
  /** 回复时调用的只读工具：只有工具名与参数 */
  toolCalls?: Array<{ name: string; input: Record<string, unknown> }>;
  /** 这条回复提交的方案 */
  artifactId?: string;
  replyStatus?: 'pending' | 'replied' | 'failed';
  replyError?: string;
  createdAt: string;
  updatedAt: string;
}

/** 工作项讨论区 */
export interface Discussion {
  messages: DiscussionMessage[];
  /** 产品阶段正在等待讨论：产品经理可以在讨论中直接给出方案 */
  canSubmitPlan: boolean;
}

export type ProjectDiscussionMessage = Omit<DiscussionMessage, 'workItemId' | 'artifactId'> & {inspection?:boolean;inspectionCommit?:string};
export interface ProjectPlan {id:string;projectId:string;messageId:string;version:number;content:string;status:'pending'|'approved'|'rejected'|'changes_requested'|'superseded';tasks:Array<{key:string;title:string;goal:string;acceptance:string;template:'development'|'product-analysis'|'standalone-test';dependsOn:string[]}>;workItems:Record<string,string>;createdAt:string;decidedAt?:string;decidedBy?:string;decisionNote?:string;}
export interface ProjectSuggestion {id:string;projectId:string;messageId:string;commit:string;title:string;goal:string;reason:string;acceptance:string;status:'proposed'|'accepted'|'rejected';workItemId?:string;createdAt:string;decidedAt?:string;}
export interface ProjectDiscussion { messages: ProjectDiscussionMessage[]; plans:ProjectPlan[]; suggestions:ProjectSuggestion[]; }
export interface Conversation { messages: Array<DiscussionMessage | ProjectDiscussionMessage>; canSubmitPlan?: boolean; plans?:ProjectPlan[]; suggestions?:ProjectSuggestion[]; }

/** Issue 候选（建议区只用到这些字段） */
export interface IssueCandidate {
  id: string;
  projectId: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  sourceAuthorized: boolean;
  authorizationReason: string;
  status: 'pending' | 'suggested' | 'admitted' | 'rejected' | 'closed';
  /** 进入建议区的原因 */
  reason?: string;
  latestScore?: { score: number; verdict: { summary: string; reasoning: string; clarity: 'clear' | 'ambiguous'; risk: string } };
  createdAt: string;
}

/** 门禁审批：方案审核 / 合并 / 发布 */
export interface GateApproval {
  id: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  gate: 'plan' | 'merge' | 'release';
  /** 方案审核为 { artifactId, version, content }；合并门禁为 { prNumber, prUrl, headSha }；发布门禁为合并提交、环境等 */
  subject: Record<string, unknown>;
  objectVersion: string;
  evidence: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested' | 'stopped' | 'superseded';
  createdAt: string;
}

/** 产品阶段产物：方案或一轮澄清 */
export interface ProductArtifact {
  id: string;
  workItemId: string;
  stageId: string;
  kind: 'plan' | 'clarification';
  version: number;
  content: string;
  questions?: string[];
  /** 各问题的单选选项，与 questions 一一对应；没有选项的问题为 null（#120） */
  questionOptions?: Array<QuestionOptions | null>;
  answers?: string[];
  /** 各回答的来源：采纳推荐、选了其他选项、自己填写 */
  answerKinds?: Array<'recommended' | 'option' | 'custom'>;
  status: 'submitted' | 'pending' | 'answered' | 'superseded';
  createdAt: string;
  /** 作答人：桌面端为 admin，飞书为 feishu:<显示名> */
  answeredBy?: string;
}

/** 澄清问题的单选选项：推荐项为 choices[recommended] */
export interface QuestionOptions {
  choices: string[];
  recommended: number;
  reason?: string;
}

/** 越界请求 */
export interface Escalation {
  id: string;
  workItemId: string;
  stageId: string;
  kind: 'network' | 'agent' | 'delivery' | 'repair';
  subject: string;
  detail?: string;
  status: 'pending' | 'approved' | 'rejected' | 'dismissed';
  /** 决定人：桌面端为 admin，飞书为 feishu:<显示名>（连带拒绝与旧记录为空） */
  decidedBy?: string;
  createdAt: string;
}

/** 门禁审批的决定（与核心接口路径一致） */
export type GateAction = 'approve' | 'reject' | 'request-changes' | 'stop';

export interface ProjectSummary {
  id: string;
  name: string;
  /** 是否配置了 Issue 收录 */
  issues: boolean;
}

export type ModelProvider = 'anthropic' | 'openai' | 'google';
export interface SetupPrice { model: string; inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number; cacheWrite1hPerMTok?: number; }
export interface SetupConnection { id: string; name?: string; provider: ModelProvider; baseUrl?: string; apiKeyEnv: string; auth?: 'bearer' | 'x-api-key' | 'x-goog-api-key'; headers: Record<string, string>; models?: string[]; enabled?: boolean; enabledModels?: string[]; keyConfigured: boolean; keySource: 'managed' | 'environment'; }
export interface SetupAgent { id: string; role: string; capabilities: string[]; engine: 'direct' | 'claude-code' | 'codex' | 'gemini-cli' | 'agy'; provider: ModelProvider; model: string; smallModel?: string; connectionId?: string; permissionMode?: PermissionMode; projects?: string[]; maxConcurrency: number; }
/** workspaceDir 为空字符串表示项目由核心自动克隆仓库 */
export interface SetupProject {
  id: string; name: string; workspaceDir: string; issuesEnabled: boolean;
  origin?: 'cockpit' | 'config';
  detectedRemote?: string;
  /** 仓库；GitLab 项目带实例与令牌配置（D23），令牌本身不回显 */
  repository: { owner: string; repo: string; baseBranch: string; platform?: 'github' | 'gitlab'; host?: string; tokenEnv?: string; apiBaseUrl?: string; caFile?: string; tokenExpiresAt?: string } | null;
  worktree?: { setupCommand?: string; cleanupCommand?: string };
  gitlabTokenConfigured?: boolean;
  gitlabTokenSource?: 'managed' | 'environment';
}
export interface SetupSnapshot { revision: string; restartRequired: boolean; activeProjectIds?: string[]; createdConnectionId?: string; connections: SetupConnection[]; agents: SetupAgent[]; projects: SetupProject[]; pricing: Array<SetupPrice & { provider: ModelProvider }>; }
/** 桌面外壳 detect_local_cli 的结果：程序路径与配置文件中的非机密项（不含任何凭证的值） */
export interface LocalCliConfig {
  baseUrl: string | null;
  /** 凭证种类：auth-token / api-key / key-helper / env-key / inline-token / login */
  credential: 'auth-token' | 'api-key' | 'key-helper' | 'env-key' | 'inline-token' | 'login' | null;
  apiKeyEnv: string | null;
  model: string | null;
  smallModel: string | null;
  wireApi: 'responses' | 'chat' | 'unsupported' | null;
  /** 出于安全没有导入的项 */
  skipped: Array<'base-url-unsafe' | 'query-params' | 'extra-headers'>;
}
export interface LocalCli { engine: 'claude-code' | 'codex' | 'gemini-cli'; path: string | null; config: LocalCliConfig | null; configError: string | null; }
export type SetupChange =
  | { kind: 'connection'; mode: 'create' | 'edit'; expectedId?: string; revision: string; idempotencyKey?: string; confirmImpact?: boolean; connection: Omit<Partial<SetupConnection>, 'baseUrl' | 'auth'> & Pick<SetupConnection, 'provider'> & { baseUrl?: string | null; auth?: 'bearer' | 'x-api-key' | 'x-goog-api-key' | null }; apiKey?: string }
  | { kind: 'agent'; mode: 'create' | 'edit'; expectedId?: string; revision: string; catalogSelection?: boolean; agent: Omit<SetupAgent, 'connectionId' | 'smallModel' | 'projects'> & { connectionId?: string | null; smallModel?: string | null; projects?: string[] | null } }
  | { kind: 'project'; mode: 'create' | 'edit'; expectedId?: string; revision: string; project: { id: string; name: string; workspaceDir: string; repositoryUrl: string; baseBranch: string; issuesEnabled: boolean;
    gitlabToken?: string; gitlabTokenEnv?: string; gitlabApiBaseUrl?: string | null; gitlabCaFile?: string | null; gitlabTokenExpiresAt?: string | null;
    worktreeSetupCommand?: string | null; worktreeCleanupCommand?: string | null } };

/** 项目的收录概况（影子模式进度与校准统计） */
export interface IntakeReport {
  projectId: string;
  mode: 'not_started' | 'shadow' | 'active';
  threshold?: number;
  configThreshold: number;
  state?: { startedAt: string };
  shadow?: { endsAt: string; scoredCandidates: number; targetCandidates: number; complete: boolean };
  calibration: {
    approved: number;
    rejected: number;
    approvedUnauthorized: number;
    rows: Array<{ threshold: number; wouldAdmit: number; falseAdmits: number; misses: number }>;
    recommended?: number;
  };
}

export interface NewWorkItem {
  projectId: string;
  title: string;
  goal: string;
  background?: string;
  /** 不填则由分类 Agent 判断 */
  template?: 'development' | 'product-analysis' | 'standalone-test' | 'session';
  /** 按阶段能力指定执行 Agent（能力 → Agent id），只对各阶段第一次认领有效 */
  agents?: Record<string, string>;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: string;
  serviceTier?: string;
  /** 绑定一台远端机器（必须未吊销且允许该项目） */
  machineId?: string;
  /** 驾驶舱会话开始时带的附件 id（先经 uploadAttachment 上传） */
  attachments?: string[];
  /** 驾驶舱会话显式引用的 Skill（仅本机执行器有效） */
  skills?: Array<{ name: string; path?: string }>;
  /** 驾驶舱会话工作区模式：local（默认）或 worktree */
  workspaceMode?: WorkspaceMode;
  /** 新建 Worktree 会话时可选指定的起始基准分支或提交 */
  workspaceBaseRef?: string;
  /** 新建本机驾驶舱会话时是否直接以引擎原生目标模式启动 */
  goalMode?: WorkItemGoalMode;
  /** 新建本机驾驶舱会话时的自主协作配置 */
  collaboration?: SessionCollaborationPolicyInput;
}

/** 发布任务时按阶段能力可选的执行 Agent；reason 为当前不可用原因 */
export interface PublishAgentOptions {
  options: Array<{ capability: string; agents: Array<{ id: string; role: string; engine: string; provider: string; model: string; connectionId?: string; reason?: string }> }>;
}


export type ConnectionDiagnosticRequest = Omit<Extract<SetupChange, {kind: 'connection'}>, 'kind'> & { action: 'check' | 'models' | 'probe'; projectId?: string; models?: string[] };
export interface ConnectionDiagnosticResult { ok: boolean; kind: string; message: string; latencyMs: number; status?: number; models?: string[]; truncated?: boolean; projectId?: string;
  results?: Array<{ model: string; ok: boolean; kind: string; message: string; latencyMs: number; status?: number; costUsd?: number; metering?: string; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } }>; }

/** 远端机器（D24）：不含凭证 */
export interface Machine {
  id: string;
  name: string;
  maxConcurrency: number;
  /** 可执行的项目；未设置表示全部项目 */
  projects?: string[];
  createdAt: string;
  revokedAt?: string;
  lastSeenAt?: string;
  /** 守护进程最近一次自检 */
  status?: { ready: boolean; reason?: string; version?: string; platform?: string };
  online: boolean;
  running: Array<{ stageId: string; workItemId: string; attempt: number }>;
}

export interface Machines {
  /** 核心是否配置了 Worker 入口并使用 Docker 执行器 */
  enabled: boolean;
  entryUrl?: string;
  machines: Machine[];
}

export interface MachineSettings {
  name: string;
  maxConcurrency: number;
  /** null 表示全部项目 */
  projects: string[] | null;
}

/** 一次性加入码：只返回这一次 */
export interface JoinCode {
  code: string;
  expiresAt: string;
  command: string;
}

/** 核心运行时托管模式与版本自省元数据（CR-01 / CR-02） */
export type CoreManagedBy = 'launchd' | 'systemd' | 'sidecar' | 'docker' | 'manual';

export interface CoreRuntimeMeta {
  coreVersion: string;
  schemaVersion: number;
  buildCommit?: string;
  startedAt: string;
  pid: number;
  managedBy: CoreManagedBy;
  canSelfRestart: boolean;
  configRestartRequired: boolean;
  codeUpdatePending: boolean;
  diskCommit?: string;
}

export interface CoreRestartRunningSession {
  workItemId: string;
  title: string;
  agentId: string;
  activeDelegations?: number;
}

export interface CoreRestartResponse {
  restarting: boolean;
  previousPid: number;
  previousStartedAt: string;
  managedBy: CoreManagedBy;
}
