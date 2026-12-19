import { accountApiPaths, accountPreview, engineCapabilities, engineModelPrefs, poolSummary, rotationNotice, sessionAccount, usageSummary } from './cockpit-account-contract.js';
import { FindingSchema } from './delegation-ipc.js';
import { ENGINE_ID_PATTERN } from './engines/index.js';
import { CoordinationActionInput, CoordinationConversationInput, CoordinationMessageInput } from './coordination-contract.js';
/**
 * 管理 API 契约 (API Contract)
 *
 * 请求、响应与事件的唯一结构定义：服务端用它校验请求，测试用它校验响应，
 * 并由 buildOpenApiDocument 生成 OpenAPI 3.1 文档供桌面端生成类型。
 * 使用 zod 3.25 自带的 zod/v4，因为它内置 JSON Schema 导出。
 */
import { z } from 'zod/v4';
import { ClassificationSchema } from './classifier.js';
import { IssueScoreSchema } from './intake.js';
import { STAGE_TEMPLATE_IDS, WORK_ITEM_TEMPLATES } from './templates.js';
import { ConnectionDiagnosticsSchema } from './connection-diagnostics.js';
import { ProjectPlanInputSchema } from './project-plans.js';
import { InspectionSuggestionsSchema } from './project-inspection.js';
import { SetupChangeSchema } from './setup.js';
import { MODEL_PROVIDERS, UPSTREAM_AUTH_MODES } from './config.js';
import { COCKPIT_PERMISSION_MODES, COCKPIT_SELECTABLE_PERMISSION_MODES } from './permission.js';
import { SESSION_EFFORT_PATTERN, SESSION_MODEL_PATTERN, SESSION_SERVICE_TIER_PATTERN } from './session-model.js';

/** 所有错误响应的统一结构 */
export const ErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  managedBy: z.enum(['launchd', 'systemd', 'sidecar', 'docker', 'manual']).optional(),
  runningSessions: z.array(z.object({
    workItemId: z.string(),
    title: z.string(),
    agentId: z.string(),
    activeDelegations: z.number().int().nonnegative().optional(),
  })).optional(),
  activeDelegations: z.array(z.object({
    id: z.string(),
    title: z.string(),
    targetAgentId: z.string(),
    status: z.string(),
  })).optional(),
}).meta({ id: 'Error' });
export const SetupSnapshotSchema = z.object({
  revision: z.string(), restartRequired: z.boolean(), activeProjectIds: z.array(z.string()).optional(),
  createdConnectionId: z.string().optional(),
  connections: z.array(z.object({ id: z.string(), name: z.string().optional(), provider: z.enum(MODEL_PROVIDERS), baseUrl: z.string().optional(),
    apiKeyEnv: z.string(), auth: z.enum(UPSTREAM_AUTH_MODES).optional(), headers: z.record(z.string(), z.string()),
    models: z.array(z.string()).optional(), enabled: z.boolean(), enabledModels: z.array(z.string()).optional(), keyConfigured: z.boolean(), keySource: z.enum(['managed', 'environment']) })),
  agents: z.array(z.object({ id: z.string(), role: z.string(), capabilities: z.array(z.string()), engine: z.string(), provider: z.string(),
    model: z.string(), connectionId: z.string().optional(), permissionMode: z.enum(COCKPIT_PERMISSION_MODES).optional(), projects: z.array(z.string()).optional(), maxConcurrency: z.number() }).passthrough()),
  projects: z.array(z.object({ id: z.string(), name: z.string(), workspaceDir: z.string(),
    repository: z.object({ owner: z.string(), repo: z.string(), baseBranch: z.string(), platform: z.enum(['github', 'gitlab']).optional(), host: z.string().optional() }).passthrough().nullable(),
    issuesEnabled: z.boolean(),
    origin: z.enum(['cockpit', 'config']).optional().describe('项目来源：cockpit（驾驶舱热添加）或 config（静态配置）'),
    detectedRemote: z.string().optional().describe('从本机 .git 自动只读探测的脱敏远端展示标识'),
    worktree: z.object({ setupCommand: z.string().optional(), cleanupCommand: z.string().optional() }).optional(),
    gitlabTokenConfigured: z.boolean().optional().describe('GitLab 项目令牌是否已配置（不回显值）'),
    gitlabTokenSource: z.enum(['managed', 'environment']).optional() })),
  pricing: z.array(z.object({ provider: z.string(), model: z.string(), inputPerMTok: z.number(), outputPerMTok: z.number() }).passthrough()),
}).meta({ id: 'SetupSnapshot' });
export const RepositoryCheckSchema = z.object({
  url: z.string(),
  /** GitLab（D23）：表单里的令牌或环境变量名；都不填时用该项目已配置的令牌 */
  token: z.string().min(1).max(8192).optional(), tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
  apiBaseUrl: z.string().url().nullish(), caFile: z.string().min(1).max(1024).nullish(), baseBranch: z.string().min(1).max(200).optional(), projectId: z.string().optional(),
}).meta({ id: 'RepositoryCheck' });
export const RepositoryCheckResultSchema = z.object({ ok: z.boolean(), message: z.string(), expiresAt: z.string().optional().describe('GitLab 令牌到期日（YYYY-MM-DD）') }).meta({ id: 'RepositoryCheckResult' });

const DiagnosticUsageSchema = z.object({ inputTokens: z.number(), outputTokens: z.number(), cacheReadTokens: z.number(), cacheWriteTokens: z.number() });
export const ConnectionDiagnosticsResultSchema = z.object({ ok: z.boolean(), kind: z.string(), message: z.string(), latencyMs: z.number(), status: z.number().optional(),
  models: z.array(z.string()).optional(), truncated: z.boolean().optional(), projectId: z.string().optional(),
  results: z.array(z.object({ model: z.string(), ok: z.boolean(), kind: z.string(), message: z.string(), latencyMs: z.number(), status: z.number().optional(),
    costUsd: z.number().optional().describe('按官方价折算；模型不在官方价格表中时省略'), metering: z.enum(['metered', 'estimated', 'unmeterable']).optional(), usage: DiagnosticUsageSchema.optional() })).optional(),
}).meta({ id: 'ConnectionDiagnosticsResult' });

/** 附件 id：内容的 SHA-256（十六进制），由 POST /api/v1/attachments 返回 */
const AttachmentIdSchema = z.string().regex(/^[a-f0-9]{64}$/, '附件 id 无效');
/** 附件的公开信息（不含本机路径与内容） */
export const AttachmentSchema = z.object({
  id: z.string(), name: z.string(), mediaType: z.string(), size: z.number().int(),
  kind: z.enum(['image', 'file']).describe('image：随消息以原生图片交给 CLI；file：只交本机路径，由 Agent 读取'),
}).meta({ id: 'Attachment' });

/** 请求中附带的显式调用 Skill 引用（后端按当前引擎与工作区再次核验合法路径） */
export const RequestedSkillSchema = z.object({
  name: z.string().trim().min(1).max(160),
  path: z.string().max(1024).optional(),
}).strict();

export const SessionInputSkillSchema = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  scope: z.string().optional(),
});

export const SessionSystemEventSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  at: z.string(),
  afterRound: z.number().int(),
  command: z.string(),
  status: z.enum(['running', 'ok', 'failed']),
  summary: z.string(),
  detail: z.string().optional(),
}).meta({ id: 'SessionSystemEvent' });

export const SessionWorkspaceModeSchema = z.enum(['local', 'worktree']);
export const WorktreeChangeStatusSchema = z.object({
  kind: z.enum(['clean', 'merged', 'dirty', 'unmerged']),
  dirtyFiles: z.number().int().nonnegative(),
  unmergedCommits: z.number().int().nonnegative(),
  applied: z.boolean().optional(),
}).meta({ id: 'WorktreeChangeStatus' });
export const SessionWorkspaceSchema = z.object({
  mode: SessionWorkspaceModeSchema,
  isGitRepo: z.boolean().default(true),
  state: z.enum(['mounted', 'unloaded']).optional(),
  branch: z.string().optional(),
  userBranch: z.string().optional(),
  baseRef: z.string().optional(),
  pinned: z.boolean().optional(),
  unloadedAt: z.string().optional(),
  unloadReason: z.enum(['archive', 'accept', 'lru', 'manual']).optional(),
  hasArchivedSnapshot: z.boolean().optional(),
  archiveDirty: z.boolean().optional(),
  archiveUnmergedCommits: z.number().int().nonnegative().optional(),
  appliedAt: z.string().optional(),
  appliedToHead: z.string().optional(),
  changeStatus: WorktreeChangeStatusSchema.optional(),
  hookError: z.string().optional(),
}).meta({ id: 'SessionWorkspace' });

export const WorkItemGoalModeSchema = z.object({
  enabled: z.boolean(),
  objective: z.string().trim().min(1, '目标描述不能为空').max(4000).optional(),
  tokenBudget: z.number().int().positive().max(100_000_000).nullable().optional(),
}).strict().meta({ id: 'WorkItemGoalMode' });

export const CollaborationStrategySchema = z.enum(['auto', 'verify', 'dual_review']).meta({ id: 'CollaborationStrategy' });

export const CollaborationStrategyScopeSchema = z.enum(['turn', 'session']).meta({ id: 'CollaborationStrategyScope' });

export const CollaborationReviewerSpecSchema = z.object({
  accountId: z.string().trim().min(1).max(160).optional(),
  routeLabel: z.string().trim().min(1).max(80).optional(),
  agentId: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(160).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  focus: z.string().trim().min(1).max(120).optional(),
}).strict().meta({ id: 'CollaborationReviewerSpec' });

export const CollaborationReturnTargetSchema = z.object({
  strategyScope: CollaborationStrategyScopeSchema.optional(),
  reviewers: z.array(CollaborationReviewerSpecSchema).max(4).optional(),
  enabled: z.boolean(),
  strategy: CollaborationStrategySchema,
}).strict().meta({ id: 'CollaborationReturnTarget' });

export const CollaborationTurnBindingSchema = z.object({
  attempt: z.number().int().min(1),
  roundNumber: z.number().int().min(1),
  consumedAt: z.string(),
}).strict().meta({ id: 'CollaborationTurnBinding' });

const routeToken = z.string().min(1).max(1600);
const collaborationSettings = {
  version: z.literal(3).optional(), revision: z.number().int().nonnegative().optional(), processEnabled: z.boolean().optional(),
  excludedAgentIds: z.array(z.string().max(64)).max(100).optional(),
  preferredRoutes: z.record(z.string(), routeToken).optional(),
  allowedRoutes: z.record(z.string(), z.array(routeToken).max(2000)).optional(),
  confirmation: z.enum(['never', 'next', 'model', 'always']).optional(),
  confirmModels: z.array(z.string().max(160)).max(100).optional(),
  relayLimit: z.number().int().min(-1).max(4).optional(), maxRecoveries: z.number().int().min(0).max(6).optional(),
};
export const TaskCommandSchema = z.object({
  requestId: z.string().trim().min(1).max(160), revision: z.number().int().positive(), runNo: z.number().int().positive(), attemptNo: z.number().int().positive(),
  action: z.enum(['takeover', 'handback', 'return', 'stop-relay', 'cancel', 'approve', 'deny', 'reassign', 'process', 'waive']),
  reason: z.string().trim().max(500).optional(), routeId: routeToken.optional(), findings: z.array(FindingSchema).min(1).max(100).optional(),
}).strict().meta({ id: 'TaskCommand' });

export const SessionCollaborationPolicyInputSchema = z.object({
  ...collaborationSettings,
  enabled: z.boolean(),
  strategy: CollaborationStrategySchema.optional(),
  strategyScope: CollaborationStrategyScopeSchema.optional(),
  returnAfterTurn: CollaborationReturnTargetSchema.optional(),
  reviewers: z.array(CollaborationReviewerSpecSchema).max(4).optional(),
  allowedAgentIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  maxDelegationsPerChain: z.number().int().min(1).max(50).optional(),
  maxParallelReadonly: z.number().int().min(1).max(6).optional(),
  longRunRemindMinutes: z.number().int().min(0).max(1440).optional(),
}).strict().meta({ id: 'SessionCollaborationPolicyInput' });

export const SessionCollaborationPolicySchema = z.object({
  ...collaborationSettings,
  enabled: z.boolean(),
  strategy: CollaborationStrategySchema.default('auto'),
  strategyScope: CollaborationStrategyScopeSchema.optional(),
  returnAfterTurn: CollaborationReturnTargetSchema.optional(),
  turnBinding: CollaborationTurnBindingSchema.optional(),
  reviewers: z.array(CollaborationReviewerSpecSchema).optional(),
  strategyActivatedAt: z.string().optional(),
  allowedAgentIds: z.array(z.string()).optional(),
  maxDelegationsPerChain: z.number().int().min(1).max(50),
  maxParallelReadonly: z.number().int().min(1).max(6),
  maxDepth: z.literal(1),
  longRunRemindMinutes: z.number().int().min(0).max(1440),
}).meta({ id: 'SessionCollaborationPolicy' });

/** 手动发布工作项的请求体；不指定 template 时先由分类 Agent 判断类型与清晰度，再由核心确定模板 */
export const NewWorkItemSchema = z.object({
  projectId: z.string().min(1),
  template: z.enum(STAGE_TEMPLATE_IDS).optional().describe('指定后跳过分类；缺省为自动分类'),
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(10_000),
  background: z.string().trim().max(20_000).optional(),
  agents: z.record(z.string().min(1).max(64), z.string().min(1).max(64)).optional()
    .describe('按阶段能力指定执行 Agent（能力 → Agent id），只对该能力阶段的第一次认领有效；模板中没有的能力不生效'),
  permissionMode: z.enum(COCKPIT_PERMISSION_MODES).optional().describe('本机驾驶舱会话权限模式；可选值按所选引擎决定，缺省沿用所选 Agent 的默认值'),
  model: z.string().trim().min(1).max(160).regex(SESSION_MODEL_PATTERN, '模型名称不能包含空白或控制字符').optional()
    .describe('本机驾驶舱会话启动模型（仅 session 模板可用）'),
  effort: z.string().trim().min(1).max(32).regex(SESSION_EFFORT_PATTERN, '思考强度格式无效').optional()
    .describe('本机驾驶舱会话启动思考强度（仅 session 模板可用）'),
  serviceTier: z.string().trim().min(1).max(32).regex(SESSION_SERVICE_TIER_PATTERN, '速度档位格式无效').optional()
    .describe('本机驾驶舱会话启动速度档位（如 priority / fast / ultrafast，仅 session 模板可用）'),
  machineId: z.string().min(1).max(64).optional()
    .describe('绑定一台远端机器（必须存在、未吊销且允许该项目）：研发等 CLI 阶段只在它上面执行，它离线时任务等待'),
  attachments: z.array(AttachmentIdSchema).max(10).optional().describe('驾驶舱会话开始时带的附件（先经 POST /api/v1/attachments 上传）；只适用于 session 模板'),
  skills: z.array(RequestedSkillSchema).max(20).optional().describe('驾驶舱会话开始时显式调用的 Skill（仅 session 模板可用）'),
  workspaceMode: SessionWorkspaceModeSchema.optional().describe('本机驾驶舱会话工作区模式：local（默认）直接在本地项目目录运行，worktree 在独立托管目录运行'),
  workspaceBaseRef: z.string().trim().min(1).max(200).optional().describe('新建 Worktree 会话时可选指定的起始基准分支或提交；缺省取主仓库当前 HEAD'),
  goalMode: WorkItemGoalModeSchema.optional().describe('新建本机驾驶舱会话时是否直接以引擎原生目标模式启动'),
  collaboration: SessionCollaborationPolicyInputSchema.optional().describe('新建本机驾驶舱会话时是否开启自主协作与主从委派'),
}).meta({ id: 'NewWorkItem' });

/** 工作项（不含阶段） */
export const SessionHandoffSourceSchema = z.object({ requestId: z.string(), workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), round: z.number().int(),
  controlVersion: z.number().int(), agentId: z.string().optional(), tree: z.string(), commit: z.string(), instruction: z.string(),
  workspaceMode: z.enum(['worktree']).optional(), includeLocalDirty: z.boolean().optional() }).meta({ id: 'SessionHandoffSource' });
export const WorkItemSchema = z.object({
  accountId:z.string().optional(), accountPinned:z.boolean().optional(),
  inputRevision: z.number().int().default(1), controlVersion: z.number().int().default(1),
  id: z.string(),
  projectId: z.string(),
  template: z.enum(WORK_ITEM_TEMPLATES).describe('triage 表示尚未分类'),
  title: z.string(),
  goal: z.string(),
  background: z.string().optional(),
  sessionSource: SessionHandoffSourceSchema.optional(),
  attachments: z.array(AttachmentSchema).optional(),
  skills: z.array(z.object({ name: z.string(), path: z.string(), displayName: z.string().optional(), scope: z.string().optional() })).optional(),
  projectPlanId: z.string().optional(),
  dependencies: z.array(z.string()).optional(),
  status: z.enum(['pending', 'running', 'needs_attention', 'completed', 'failed']),
  classification: ClassificationSchema.optional().describe('分类 Agent 的结论（仅供参考，模板由核心按规则确定）'),
  pullRequest: z.object({
    number: z.number().int(),
    url: z.string(),
    branch: z.string(),
    headSha: z.string(),
    previewUrl: z.string().optional().describe('CI 核对阶段发现的预览环境地址'),
    mergedSha: z.string().optional().describe('合并门禁批准后，PR 合并产生的提交'),
  }).optional().describe('交付阶段创建或更新的草稿 PR'),
  repairRounds: z.number().int().describe('已自动退回研发的次数（测试 / CI 失败），人工批准继续后清零'),
  reworkFeedback: z.string().optional().describe('最近一次退回研发的原因'),
  approvedPlanId: z.string().optional().describe('管理员批准的方案（产品产物 id）；研发等后续阶段以这一版为输入'),
  requestedAgents: z.record(z.string(), z.string()).optional().describe('发布时按阶段能力指定的执行 Agent，只用于各阶段的第一次认领'),
  permissionMode: z.enum(COCKPIT_PERMISSION_MODES).optional().describe('本机驾驶舱会话使用的权限模式'),
  model: z.string().optional().describe('本机驾驶舱会话创建时指定的初始模型'),
  effort: z.string().optional().describe('本机驾驶舱会话创建时指定的初始思考强度'),
  serviceTier: z.string().optional().describe('本机驾驶舱会话创建时指定的初始速度档位'),
  workspaceMode: SessionWorkspaceModeSchema.optional().describe('本机驾驶舱会话工作区模式（local / worktree）；历史空值视为 worktree'),
  workspaceBaseRef: z.string().optional().describe('新建 Worktree 会话时指定的起始基准分支或提交'),
  worktreePinned: z.boolean().optional().describe('是否锁定托管 Worktree，豁免后台上限自动清理'),
  goalMode: WorkItemGoalModeSchema.optional().describe('新建本机驾驶舱会话时附带的初始目标模式配置'),
  collaboration: SessionCollaborationPolicySchema.optional().describe('本机驾驶舱会话的自主协作策略配置'),
  parentWorkItemId: z.string().optional().describe('若为协作子会话，指向所属父会话工作项 ID'),
  source: z.object({
    kind: z.literal('issue'),
    candidateId: z.string(),
    platform: z.string(),
    repo: z.string().describe('owner/repo'),
    number: z.number().int(),
    url: z.string(),
    sourceVersion: z.string().describe('生成工作项时的源版本'),
  }).optional().describe('来源 Issue；手动发布的工作项没有'),
  sourceUpdatedAt: z.string().optional().describe('「来源已更新」：开工后来源 Issue 有变化的时间；工作项的输入保持开工时的快照'),
  publishedBy: z.string().optional().describe('发布人：在飞书发布的为 feishu:<显示名>；桌面端发布没有'),
  machineId: z.string().optional().describe('绑定的远端机器：CLI 阶段只派给它，离线、满载或不再允许该项目时等待，不退回本机或别的机器'),
  endedAt: z.string().optional().describe('进入终态的时间；清理按它计时'),
  stoppedAt: z.string().optional().describe('被管理员停止或拒绝的时间；据此关闭草稿 PR、按期删除远端分支'),
  stopReason: z.string().optional(),
  archivedAt: z.string().optional().describe('归档时间：已结束的任务从看板收起，不改变状态与清理；没有表示未归档'),
  pausedByInstruction: z.string().optional().describe('正在应用的运行中纠正（指令 id）：有值时任务不会被认领，旧尝试的结果也不会推进'),
  correctionCount: z.number().int().default(0).describe('已应用的纠正次数，与故障重试分开统计'),
  correctsWorkItemId: z.string().optional().describe('修正任务的来源：已合并或已完成后才收到纠正的原任务'),
  createdAt: z.string(),
  updatedAt: z.string(),
}).meta({ id: 'WorkItem' });

/** 阶段任务 */
export const StageTaskSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  seq: z.number().int(),
  stageKey: z.string(),
  capability: z.string(),
  status: z.enum(['blocked', 'ready', 'claimed', 'needs_attention', 'completed', 'failed']),
  owner: z.string().optional(),
  leaseExpiresAt: z.number().int().optional().describe('毫秒时间戳；续租不产生事件，看板上的值可能滞后'),
  attempts: z.number().int(),
  inputRevision: z.number().int().optional().describe('最近一次认领时依据的输入版本；迁移前的认领没有'),
  controlVersion: z.number().int().optional().describe('最近一次认领时的控制版本；与工作项当前值不同说明这次尝试已被运行中纠正取代'),
  retryBase: z.number().int().optional().describe('最近一次手动重试时的认领次数；自动重试上限只统计这之后的尝试（被纠正中止的尝试也不计入）'),
  agentId: z.string().optional().describe('最近一次执行该阶段的 Agent'),
  retryAgentId: z.string().optional().describe('等待下次认领的指定 Agent'),
  waitingReason: z.string().optional().describe('就绪却无法开始的原因，例如没有合适 Agent'),
  result: z.string().optional(),
  error: z.string().optional(),
  attentionReason: z.string().optional().describe('needs_attention 时的原因，例如重启时无法确认执行结果'),
  takeover: z.object({ by: z.string(), at: z.string() }).optional().describe('人正在直接接管这次执行（PC-07）：只在接管的那次尝试仍在执行时出现；期间总管只旁观'),
  resumedFrom: z.number().int().optional().describe('这次尝试接着第几次尝试的会话（PC-07 第五片）'),
  resumeRequest: z.object({ attempt: z.number().int(), by: z.string() }).optional().describe('等待认领的续接请求：接着第 attempt 次的会话，认领时由 by 直接接管'),
  createdAt: z.string(),
  updatedAt: z.string(),
}).meta({ id: 'StageTask' });

/** 交还时核对的现场（PC-07）：头提交、这次尝试新增的提交与未提交的已跟踪文件 */
export const TakeoverSnapshotSchema = z.object({
  head: z.string(),
  commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
  modified: z.array(z.string()),
}).meta({ id: 'TakeoverSnapshot' });

/** 越界请求 */
export const EscalationSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workItemId: z.string(),
  stageId: z.string(),
  attempt: z.number().int(),
  kind: z.enum(['network', 'agent', 'delivery', 'repair']).describe('network：依赖代理拒绝的域名；agent：Agent 主动申请；delivery：交付检查未通过；repair：自动修复达到上限'),
  subject: z.string().describe('network 为主机名；agent 为申请事项摘要；delivery 为检查发现'),
  detail: z.string().optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'dismissed']),
  decisionNote: z.string().optional(),
  decidedBy: z.string().optional().describe('决定人：桌面端为 admin，飞书为 feishu:<显示名>'),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
}).meta({ id: 'Escalation' });

/** 依赖代理拒绝记录（按尝试汇总） */
export const NetworkDenialSchema = z.object({
  stageId: z.string(),
  attempt: z.number().int(),
  host: z.string(),
  port: z.number().int(),
  count: z.number().int(),
  firstAt: z.string(),
  lastAt: z.string(),
}).meta({ id: 'NetworkDenial' });

/** 批准或拒绝越界请求的请求体 */
export const EscalationDecisionSchema = z.object({
  note: z.string().trim().max(2_000).optional().describe('说明；批准时会写进重新开始的执行的提示词'),
}).meta({ id: 'EscalationDecision' });

/** 门禁审批 */
export const GateApprovalSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workItemId: z.string(),
  stageId: z.string(),
  gate: z.enum(['plan', 'merge', 'release']).describe('plan：方案审核；merge：合并门禁；release：发布门禁'),
  subject: z.record(z.string(), z.unknown()).describe('审批对象：方案审核为 { artifactId, version, content }；合并门禁为 PR 与头提交；发布门禁为合并提交、目标环境与流水线配置'),
  objectVersion: z.string().describe('审批对象版本。合并绑定仓库、PR、目标分支、头提交和 CI/测试证据；发布绑定合并提交、环境和工作流等。版本变更后旧审批作废'),
  evidence: z.record(z.string(), z.unknown()).describe('证据：CI 结论、测试结果、修复轮次、预览地址'),
  status: z.enum(['pending', 'approved', 'rejected', 'changes_requested', 'stopped', 'superseded']),
  decidedBy: z.string().optional(),
  decisionNote: z.string().optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
}).meta({ id: 'GateApproval' });

/** 产品阶段产物：带版本的 Markdown 方案，或一轮澄清问题 */
export const ProductArtifactSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workItemId: z.string(),
  stageId: z.string(),
  attempt: z.number().int().describe('产生它的尝试次数'),
  kind: z.enum(['plan', 'clarification']),
  version: z.number().int().describe('同一工作项内按种类递增：方案第 N 版、第 N 轮澄清'),
  content: z.string().describe('Markdown：方案全文，或澄清问题列表'),
  questions: z.array(z.string()).optional().describe('澄清问题（仅 clarification）'),
  questionOptions: z.array(z.object({ choices: z.array(z.string()), recommended: z.number().int(), reason: z.string().optional() }).nullable()).optional()
    .describe('各问题的单选选项，与 questions 一一对应；没有选项的问题为 null'),
  answers: z.array(z.string()).optional().describe('管理员的回答，与 questions 一一对应'),
  answerKinds: z.array(z.enum(['recommended', 'option', 'custom'])).optional().describe('各回答的来源：采纳推荐、选了其他选项、自己填写'),
  status: z.enum(['submitted', 'pending', 'answered', 'superseded']).describe('方案恒为 submitted（去向看方案审核）；澄清为 pending / answered，被同阶段更新的产物取代时为 superseded'),
  createdAt: z.string(),
  answeredAt: z.string().optional(),
  answeredBy: z.string().optional().describe('作答人：桌面端为 admin，飞书为 feishu:<显示名>'),
}).meta({ id: 'ProductArtifact' });

/** 工作项讨论区的一条消息 */
export const DiscussionMessageSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workItemId: z.string(),
  seq: z.number().int().describe('工作项内从 1 递增'),
  role: z.enum(['admin', 'agent']),
  agentId: z.string().optional(),
  body: z.string(),
  toolCalls: z.array(z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) })).optional()
    .describe('回复过程中调用的只读工具（只含工具名与参数，不含读到的内容）'),
  artifactId: z.string().optional().describe('这条回复提交的方案'),
  replyStatus: z.enum(['pending', 'replied', 'failed']).optional().describe('管理员消息的回复状态'),
  replyError: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).meta({ id: 'DiscussionMessage' });

export const ProjectDiscussionMessageSchema = DiscussionMessageSchema.omit({ workItemId: true, artifactId: true }).extend({inspection:z.boolean().optional(),inspectionCommit:z.string().optional()}).meta({ id: 'ProjectDiscussionMessage' });
export const ProjectPlanSchema = z.object({ ...ProjectPlanInputSchema.shape, id:z.string(),projectId:z.string(),messageId:z.string(),version:z.number().int(),
  status:z.enum(['pending','approved','rejected','changes_requested','superseded']),workItems:z.record(z.string(),z.string()),createdAt:z.string(),decidedAt:z.string().optional(),decidedBy:z.string().optional(),decisionNote:z.string().optional() }).meta({id:'ProjectPlan'});
export const ProjectPlanDecisionSchema = z.object({version:z.number().int().positive(),decision:z.enum(['approved','rejected','changes_requested']),note:z.string().trim().max(4000).optional()}).strict().superRefine((input,ctx)=>{
  if(input.decision==='changes_requested'&&!input.note)ctx.addIssue({code:'custom',path:['note'],message:'请填写需要修改的内容'});
}).meta({id:'ProjectPlanDecision'});
export const ProjectSuggestionSchema = InspectionSuggestionsSchema.shape.suggestions.element.extend({
  id:z.string(),projectId:z.string(),messageId:z.string(),commit:z.string(),status:z.enum(['proposed','accepted','rejected']),
  workItemId:z.string().optional(),createdAt:z.string(),decidedAt:z.string().optional(),
}).meta({id:'ProjectSuggestion'});
export const ProjectInspectionSchema = z.object({scope:z.string().trim().min(1).max(4000)}).strict().meta({id:'ProjectInspection'});
export const ProjectSuggestionsDecisionSchema = z.object({ids:z.array(z.string().min(1)).min(1).max(20),decision:z.enum(['accepted','rejected'])}).strict().meta({id:'ProjectSuggestionsDecision'});
export const ProjectReviewsSchema = z.object({plans:z.array(ProjectPlanSchema),suggestions:z.array(ProjectSuggestionSchema)}).meta({id:'ProjectReviews'});
export const ProjectSuggestionsSchema = z.object({suggestions:z.array(ProjectSuggestionSchema)}).meta({id:'ProjectSuggestions'});
export const ProjectDiscussionSchema = z.object({ messages: z.array(ProjectDiscussionMessageSchema), plans:z.array(ProjectPlanSchema), suggestions:z.array(ProjectSuggestionSchema) }).meta({ id: 'ProjectDiscussion' });

/** 工作项讨论区 */
export const DiscussionSchema = z.object({
  messages: z.array(DiscussionMessageSchema),
  canSubmitPlan: z.boolean().describe('产品阶段正在等待讨论：产品经理可在讨论中提交方案'),
}).meta({ id: 'Discussion' });

/** 在讨论区发言的请求体 */
export const DiscussionPostSchema = z.object({
  body: z.string().trim().min(1, '请输入内容').max(8_000, '一条消息最多 8000 字'),
}).meta({ id: 'DiscussionPost' });

/** Issue 候选的一次评分 */
export const CandidateScoreSchema = z.object({
  id: z.string(),
  candidateId: z.string(),
  sourceVersion: z.string(),
  round: z.number().int().describe('管理员要求重评的轮次'),
  score: z.number().int(),
  verdict: IssueScoreSchema,
  provider: z.string(),
  model: z.string(),
  promptVersion: z.string(),
  createdAt: z.string(),
}).meta({ id: 'CandidateScore' });

/** Issue 候选 */
export const IssueCandidateSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  platform: z.string(),
  repoId: z.string().describe('仓库稳定 id'),
  repo: z.string().describe('owner/repo'),
  number: z.number().int(),
  url: z.string(),
  title: z.string(),
  body: z.string(),
  labels: z.array(z.string()),
  author: z.string(),
  authorRole: z.string().describe('作者在仓库中的角色；none 表示非协作者'),
  sourceAuthorized: z.boolean().describe('来源授权：维护者创建，或带可信标签'),
  authorizationReason: z.string(),
  issueState: z.enum(['open', 'closed']),
  sourceVersion: z.string(),
  sourceUpdatedAt: z.string(),
  status: z.enum(['pending', 'suggested', 'admitted', 'rejected', 'closed']).describe('pending 待评估；suggested 建议区；admitted 已生成工作项；rejected 已拒绝；closed 准入前已关闭'),
  reason: z.string().optional().describe('进入建议区的原因，或待评估卡住的原因'),
  scoreRound: z.number().int(),
  latestScore: CandidateScoreSchema.optional(),
  scoreCurrent: z.boolean().describe('latestScore 是否针对当前源版本与轮次'),
  workItemId: z.string().optional(),
  decidedBy: z.string().optional().describe('auto 表示自动准入'),
  decisionNote: z.string().optional(),
  decidedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).meta({ id: 'IssueCandidate' });

/** 项目的 Issue 准入状态 */
export const IntakeStateSchema = z.object({
  projectId: z.string(),
  mode: z.enum(['shadow', 'active']).describe('shadow：影子模式，只评分、不自动准入；active：按阈值自动准入'),
  threshold: z.number().int().optional().describe('生效的自动准入阈值；影子模式下没有'),
  startedAt: z.string(),
  activatedAt: z.string().optional(),
  activatedBy: z.string().optional().describe('admin：管理员确认；config：配置关闭了影子模式'),
  skipped: z.boolean().describe('是否跳过影子模式直接使用配置阈值'),
  updatedAt: z.string(),
}).meta({ id: 'IntakeState' });

/** 项目的收录概况：准入模式、影子模式进度与校准统计 */
export const IntakeReportSchema = z.object({
  projectId: z.string(),
  mode: z.enum(['not_started', 'shadow', 'active']).describe('not_started：还没有执行过收录'),
  threshold: z.number().int().optional(),
  configThreshold: z.number().int().describe('配置中的阈值，跳过影子模式时使用'),
  state: IntakeStateSchema.optional(),
  shadow: z.object({
    endsAt: z.string().describe('按天数结束的时间'),
    scoredCandidates: z.number().int(),
    targetCandidates: z.number().int(),
    complete: z.boolean().describe('已达到天数或候选数（先到为准），可以确认阈值'),
  }).optional(),
  calibration: z.object({
    approved: z.number().int(),
    rejected: z.number().int(),
    approvedUnauthorized: z.number().int().describe('管理员批准但来源未授权：无论阈值多少都不会自动准入'),
    rows: z.array(z.object({
      threshold: z.number().int(),
      wouldAdmit: z.number().int(),
      falseAdmits: z.number().int().describe('误放：会被自动准入、但管理员拒绝了'),
      misses: z.number().int().describe('漏放：管理员批准且来源获准、但评分低于阈值'),
    })),
    recommended: z.number().int().optional().describe('误放 + 漏放最少的阈值（并列取更高）'),
  }),
}).meta({ id: 'IntakeReport' });

/** 确认自动准入阈值的请求体 */
export const ThresholdConfirmSchema = z.object({
  threshold: z.number().int().min(0).max(100),
}).meta({ id: 'ThresholdConfirm' });

/** 对候选作决定的请求体 */
export const CandidateDecisionSchema = z.object({
  note: z.string().trim().max(2_000).optional(),
}).meta({ id: 'CandidateDecision' });

/** 回答一轮澄清的请求体 */
export const ClarificationAnswerSchema = z.object({
  answers: z.array(z.string().trim().min(1, '每个问题都需要回答').max(4_000)).min(1).describe('与问题一一对应'),
}).meta({ id: 'ClarificationAnswer' });

/** 对门禁审批作决定的请求体 */
export const GateDecisionSchema = z.object({
  note: z.string().trim().max(4_000).optional().describe('说明；要求修改时会作为反馈写进下一轮研发的提示词'),
}).meta({ id: 'GateDecision' });

/** 工作项的提交与 diff 摘要：worktree 删除后仍可查看 */
export const DiffSummarySchema = z.object({
  workItemId: z.string(),
  branch: z.string(),
  base: z.string(),
  head: z.string(),
  commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
  files: z.array(z.object({ status: z.string(), path: z.string() })),
  stat: z.string().describe('git diff --stat 的输出'),
  recordedAt: z.string(),
}).meta({ id: 'DiffSummary' });

/** 清理操作：业务键为「种类:工作项」 */
export const CleanupTaskSchema = z.object({
  key: z.string(),
  workItemId: z.string(),
  kind: z.enum(['close_pr', 'delete_branch', 'remove_worktrees']),
  dueAt: z.string(),
  status: z.enum(['pending', 'done']),
  attempts: z.number().int().describe('失败次数'),
  lastError: z.string().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).meta({ id: 'CleanupTask' });

export const WorkItemControlSchema = z.object({
  stageId: z.string().min(1),
  attempt: z.number().int().nonnegative(),
  note: z.string().trim().max(2000).optional(),
  agentId: z.string().min(1).max(64).optional(),
}).strict().meta({ id: 'WorkItemControl' });
export const WorkItemControlsSchema = z.object({
  stageId: z.string(), attempt: z.number().int(), retry: z.boolean(), stop: z.boolean(), reason: z.string().optional(),
  exitUnconfirmed: z.string().optional().describe('上一次重试或停止没能确认旧 Worker 已退出的原因；恢复执行环境后可再次操作'),
  agents: z.array(z.object({ id: z.string(), role: z.string(), engine: z.string(), provider: z.string(), model: z.string(), connectionId: z.string().optional(), reason: z.string().optional() })).optional(),
}).meta({ id: 'WorkItemControls' });

export const ReleaseReceiptInputSchema = z.object({
  stageId: z.string().min(1), attempt: z.number().int().positive(), operationKey: z.string().min(1).max(512),
  runId: z.number().int().positive().nullable()
    .describe('原派发的 Actions 运行编号；null 表示已在 Actions 核对、这条意图没有对应的运行（按平台拒绝派发处理，重试后须重新批准）'),
  note: z.string().trim().min(1).max(2000).describe('核对说明，必填'),
}).strict().meta({ id: 'ReleaseReceiptInput' });
const MissingReleaseReceiptSchema = z.object({
  stageId: z.string(), attempt: z.number().int(), operationKey: z.string(), repo: z.string(), workflow: z.string(),
  environment: z.string(), sha: z.string(), ref: z.string(), dispatchedAt: z.string(),
}).meta({ id: 'MissingReleaseReceipt' });

/** 追加执行要求（PC-02）：先阻挡旧方向，确认旧执行退出后再载入 */
export const WorkItemInstructionInputSchema = z.object({
  clientKey: z.string().trim().min(1).max(200).describe('幂等键：网络重试沿用原键；同键不同内容返回 409'),
  expectedControlVersion: z.number().int().positive().describe('调用方看到的工作项 controlVersion；与当前不符返回 409，不会覆盖他人的修改'),
  body: z.string().trim().min(1).max(20_000),
  mode: z.enum(['constraint', 'replan']).default('constraint')
    .describe('constraint：补充约束，旧执行退出后直接载入；replan：改变方案，旧执行退出后等管理员批准'),
}).strict().meta({ id: 'WorkItemInstructionInput' });

export const WorkItemInstructionSchema = z.object({
  id: z.string(), workItemId: z.string(), clientKey: z.string(), body: z.string(),
  mode: z.enum(['constraint', 'replan']), actor: z.string(),
  controlVersion: z.number().int().describe('本指令建立的控制版本'),
  inputRevision: z.number().int().optional().describe('载入的输入版本；应用前没有'),
  status: z.enum(['pausing', 'awaiting_approval', 'applied', 'loaded', 'verified', 'rejected', 'superseded'])
    .describe('pausing：已阻挡、正在中止并确认旧执行退出；awaiting_approval：等批准改变方案；applied：等新尝试；loaded：新尝试已带着要求开始（不是已完成）；verified：载入后测试通过或任务完成；rejected：改变方案被拒绝；superseded：任务被停止'),
  stoppedStageId: z.string().optional(), stoppedAttempt: z.number().int().optional().describe('被中止的尝试'),
  exitError: z.string().optional().describe('最近一次没能确认旧执行退出的原因；任务保持暂停，之后自动再试'),
  exitConfirmedAt: z.string().optional(),
  exitLocation: z.string().optional().describe('旧执行实际停在哪里：远端尝试的未提交文件保留在那台机器上的位置（不是核心副本）'),
  targetWorkItemId: z.string().describe('载入本指令的工作项：通常是原任务；已合并或已完成的任务为新建的修正任务'),
  loadedStageId: z.string().optional(), loadedAttempt: z.number().int().optional(),
  verifiedNote: z.string().optional().describe('核验依据'),
  decidedBy: z.string().optional(), decisionNote: z.string().optional(),
  createdAt: z.string(), updatedAt: z.string(),
}).meta({ id: 'WorkItemInstruction' });

export const WorkItemInstructionDecisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().max(2000).optional(),
}).strict().meta({ id: 'WorkItemInstructionDecision' });

/** 任务关系（PC-03）：context 交付来源结论的固定版本（不阻止执行），depends_on 等来源完整完成；可以跨项目 */
export const WorkItemRelationInputSchema = z.object({
  kind: z.enum(['context', 'depends_on']),
  sourceWorkItemId: z.string().min(1),
  targetWorkItemId: z.string().min(1),
  reason: z.string().trim().min(1).max(2_000),
  evidence: z.string().trim().max(4_000).optional(),
  affectsCommitments: z.boolean().optional().describe('会改变目标、业务优先级或交付承诺：先等管理员批准'),
  clientKey: z.string().trim().min(1).max(200).optional().describe('幂等键：同键同内容返回原关系，同键不同内容 409'),
}).strict().meta({ id: 'WorkItemRelationInput' });

export const WorkItemRelationSchema = z.object({
  id: z.string(), kind: z.enum(['context', 'depends_on']), sourceWorkItemId: z.string(), targetWorkItemId: z.string(),
  reason: z.string(), origin: z.enum(['admin', 'coordination']), evidence: z.string().optional(), actor: z.string(), clientKey: z.string().optional(),
  status: z.enum(['awaiting_decision', 'active', 'rejected', 'removed']),
  decidedBy: z.string().optional(), decisionNote: z.string().optional(),
  pinned: z.object({ stageId: z.string(), attempt: z.number().int(), digest: z.string(), summary: z.string(), at: z.string() }).optional()
    .describe('来源结论的固定版本：来源任务完成后固定；目标载入后不再替换'),
  sourceChangedAt: z.string().optional().describe('目标载入后来源又产生了不同的结论：只标记，不替换'),
  delivered: z.object({ stageId: z.string(), attempt: z.number().int(), inputRevision: z.number().int(), digest: z.string(), at: z.string() }).optional()
    .describe('已送达：目标的哪次尝试载入了哪个版本'),
  adopted: z.object({ stageId: z.string(), attempt: z.number().int(), evidence: z.string(), at: z.string() }).optional()
    .describe('已采用：目标在结果里声明 CONTEXT_USED 的那次尝试与原文；只送达不算采用'),
  removedReason: z.string().optional(),
  createdAt: z.string(), updatedAt: z.string(),
}).meta({ id: 'WorkItemRelation' });

export const WorkItemRelationDecisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().max(2000).optional(),
}).strict().meta({ id: 'WorkItemRelationDecision' });

export const WorkItemRelationRemoveSchema = z.object({ reason: z.string().trim().min(1).max(2000) }).strict().meta({ id: 'WorkItemRelationRemove' });

/** 发布任务时按阶段能力可选的执行 Agent（#90）；reason 为当前不可用原因 */
export const PublishAgentOptionsSchema = z.object({
  options: z.array(z.object({
    capability: z.string(),
    agents: z.array(z.object({ id: z.string(), role: z.string(), engine: z.string(), provider: z.string(), model: z.string(),
      connectionId: z.string().optional(), reason: z.string().optional() })),
  })),
}).meta({ id: 'PublishAgentOptions' });

/** 工作项详情：带全部阶段、越界请求、门禁审批与网络拒绝记录 */
export const WorkItemDetailSchema = WorkItemSchema.extend({
  stages: z.array(StageTaskSchema),
  escalations: z.array(EscalationSchema),
  gates: z.array(GateApprovalSchema),
  artifacts: z.array(ProductArtifactSchema).describe('产品阶段的方案与澄清，按创建顺序'),
  networkDenials: z.array(NetworkDenialSchema),
  diffSummary: DiffSummarySchema.optional().describe('工作项结束后记录；worktree 删除后仍可查看'),
  cleanups: z.array(CleanupTaskSchema),
  controls: WorkItemControlsSchema.optional(),
  missingReleaseReceipt: MissingReleaseReceiptSchema.optional(),
  instructions: z.array(WorkItemInstructionSchema).default([]).describe('运行中追加的要求，按收到的顺序'),
  relations: z.array(WorkItemRelationSchema).default([]).describe('与本任务相关的关系（本任务是来源或目标），按登记顺序'),
  inputManifests: z.record(z.string(), z.object({ inputRevision: z.number().int(), contexts: z.array(z.object({
    relationId: z.string(), sourceWorkItemId: z.string(), sourceStageId: z.string(), sourceAttempt: z.number().int(), digest: z.string() })) }))
    .default({}).describe('各阶段最近一次尝试的输入清单：输入版本与载入的资料固定版本'),
}).meta({ id: 'WorkItemDetail' });

export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  issues: z.boolean().describe('是否配置了 Issue 收录'),
}).meta({ id: 'ProjectSummary' });

/** 看板快照 */
export const SnapshotSchema = z.object({
  seq: z.number().int().describe('快照对应的最新事件序号；订阅 /events 时作为 lastEventId 传入'),
  workItems: z.array(WorkItemSchema.extend({ stages: z.array(StageTaskSchema) })),
}).meta({ id: 'Snapshot' });

/** 用量汇总（D21 只统计、不限额）：costUsd 只含能按官方价折算的调用，费用未知的调用单独列出 */
const TokenTotalsSchema = z.object({ inputTokens: z.number().int(), outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(), cacheWriteTokens: z.number().int() });
const UsageTotalsSchema = z.object({
  calls: z.number().int(),
  costUsd: z.number().describe('按官方价格表折算的费用合计；不含费用未知的调用'),
  tokens: TokenTotalsSchema.describe('全部调用的 token 合计（含费用未知的调用）；inputTokens 只含未命中缓存的部分'),
  unmeterableCalls: z.number().int().describe('响应缺少用量、标记为无法计量的调用数'),
  unpriced: TokenTotalsSchema.extend({ calls: z.number().int() }).describe('费用未知的调用：模型不在官方价格表中，或成功响应缺少用量、连接中断'),
});

/** 项目模型用量概览；金额单位为美元，只用于统计 */
export const ProjectUsageSchema = UsageTotalsSchema.extend({
  projectId: z.string(),
  global: UsageTotalsSchema,
  recent: z.array(z.object({
    projectId: z.string(),
    workItemId: z.string().optional(),
    stageId: z.string().optional(),
    connectionId: z.string().optional(),
    attempt: z.number().int().optional(),
    provider: z.enum(MODEL_PROVIDERS),
    model: z.string(),
    statusCode: z.number().int(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cacheReadTokens: z.number().int(),
    cacheWriteTokens: z.number().int(),
    costUsd: z.number().nullable().describe('费用未知时为 null：模型不在官方价格表中，或响应缺少用量'),
    metering: z.enum(['metered', 'estimated', 'unmeterable']),
    createdAt: z.string(),
  })).describe('最近 20 次调用，新的在前'),
}).meta({ id: 'ProjectUsage' });

/** 用量总览：所有项目合计 + 各项目合计（没有调用记录的项目不出现） */
export const UsageOverviewSchema = z.object({
  global: UsageTotalsSchema,
  coordination: UsageTotalsSchema,
  projects: z.array(UsageTotalsSchema.extend({ projectId: z.string() })),
}).meta({ id: 'UsageOverview' });

/** 进度图（偃师大厅）：每个任务停在哪个阶段、什么状态、从何时到何时；由核心从事件历史重放得出 */
export const ProgressSchema = z.object({
  since: z.string(),
  now: z.string().describe('生成快照的时刻：最后一段画到这里'),
  items: z.array(z.object({
    id: z.string(), projectId: z.string(), title: z.string(), status: z.enum(['pending', 'running', 'needs_attention', 'completed', 'failed']),
    stoppedAt: z.string().optional(), archivedAt: z.string().optional(), createdAt: z.string(), updatedAt: z.string(),
    incomplete: z.boolean().describe('较早的事件已清理，起点之前的时刻不完整'),
    reason: z.string().optional().describe('当前等待或待人处理的原因'),
    segments: z.array(z.object({
      stageKey: z.string().describe('核心的阶段标识；任务完成后为 done'),
      state: z.enum(['queued', 'running', 'waiting', 'failed', 'done']),
      attempt: z.number().int(),
      agentId: z.string().optional(),
      startedAt: z.string(),
      endedAt: z.string().nullable().describe('还在这一段时为 null'),
      returned: z.string().optional().describe('这一段之后退回了更早的阶段（返工）的原因'),
    })),
  })),
  relations: z.array(WorkItemRelationSchema.pick({ id: true, kind: true, sourceWorkItemId: true, targetWorkItemId: true, status: true })),
}).meta({ id: 'Progress' });

/** 阶段某次尝试的执行日志（容器原始输出）；过长时只返回末尾部分 */
export const StageLogSchema = z.object({
  stageId: z.string(),
  attempt: z.number().int(),
  text: z.string(),
  truncated: z.boolean().describe('为 true 时 text 只是日志末尾'),
}).meta({ id: 'StageLog' });

/** 轮换后返回的新管理员令牌 */
export const TokenSchema = z.object({ token: z.string() }).meta({ id: 'Token' });

/** 给执行中的 Agent 补充一条消息（PC-07 第一片） */
export const FollowUpDeliveryModeSchema = z.enum(['auto', 'queue', 'steer', 'interrupt_redirect']).meta({ id: 'FollowUpDeliveryMode' });
export const StageInputSchema = z.object({
  delegation: TaskCommandSchema.pick({ revision: true, runNo: true, attemptNo: true }).strict().optional(),
  body: z.string().trim().max(8000),
  attachments: z.array(AttachmentIdSchema).max(10).optional().describe('随这条消息送达的附件；只适用于本机驾驶舱会话'),
  skills: z.array(RequestedSkillSchema).max(20).optional().describe('随这条消息显式调用的 Skill；仅本机驾驶舱会话可用'),
  clientMessageId: z.string().trim().min(1).max(128).optional().describe('客户端生成的幂等消息 ID，用于网络回包丢失重试去重与 SSE 对账'),
  deliveryMode: FollowUpDeliveryModeSchema.optional().describe('运行中消息投递模式：queue（进入输入框上方引导队列）、steer（立即引导）、interrupt_redirect（打断并引导）、auto（兼容默认）'),
}).strict().refine(input => input.body.length > 0 || (input.attachments?.length ?? 0) > 0, { message: '请输入内容或附上文件' }).meta({ id: 'StageInput' });
export const StageQueueUpdateSchema = z.object({
  body: z.string().trim().max(8000).optional(),
  attachments: z.array(AttachmentIdSchema).max(10).optional(),
  skills: z.array(RequestedSkillSchema).max(20).optional(),
  moveToTop: z.boolean().optional(),
}).strict().refine(
  input => input.body !== undefined || input.attachments !== undefined || input.skills !== undefined || input.moveToTop === true,
  { message: '请提供要更新的内容或排序操作' },
).meta({ id: 'StageQueueUpdate' });
export const StageQueueSteerSchema = z.object({
  expectedMode: z.enum(['native-steer', 'interrupt-redirect']).optional(),
}).strict().meta({ id: 'StageQueueSteer' });
export const StageCommandSchema = z.object({
  name: z.string().trim().min(1).max(64),
  args: z.string().trim().max(4000).optional(),
}).strict().meta({ id: 'StageCommand' });
export const StageRetryInputSchema = z.object({
  attempt: z.number().int().min(1),
  seq: z.number().int(),
  kind: z.enum(['inbox', 'wakeup', 'initial']),
  inputId: z.string().trim().min(1).max(128).optional().describe('不可变唤醒/重启输入标识，用于跨归档精确匹配失败消息'),
  mode: z.enum(['retry', 'continue']).optional(),
  accountId: z.string().trim().min(1).max(120).optional(),
}).strict().meta({ id: 'StageRetryInput' });
export const StageRetryInputResultSchema = z.object({
  ok: z.literal(true),
  seq: z.number().int(),
  mode: z.enum(['retry', 'continue']),
  delivery: z.enum(['live', 'resume', 'restart']),
}).meta({ id: 'StageRetryInputResult' });
export const StageGoalSetSchema = z.object({
  objective: z.string().trim().min(1, '请填写目标描述').max(4000),
  tokenBudget: z.number().int().positive().max(100_000_000).nullable().optional(),
}).strict().meta({ id: 'StageGoalSet' });
export const StageGoalResumeSchema = z.object({
  tokenBudget: z.number().int().positive().max(100_000_000).nullable().optional(),
}).strict().meta({ id: 'StageGoalResume' });
export const StageGoalClearSchema = z.object({
  confirmInterrupt: z.boolean().optional(),
}).strict().meta({ id: 'StageGoalClear' });
export const CockpitSkillsRefreshSchema = z.object({
  engine: z.enum(['claude-code', 'codex', 'agy']).optional(),
  projectId: z.string().min(1).optional(),
}).strict().meta({ id: 'CockpitSkillsRefresh' });
export const CockpitSkillToggleSchema = z.object({
  engine: z.enum(['claude-code', 'codex', 'agy']),
  skillId: z.string().min(1).max(400),
  enabled: z.boolean(),
  projectId: z.string().min(1).optional(),
  stageId: z.string().min(1).optional(),
}).strict().meta({ id: 'CockpitSkillToggle' });
const SkillEngineEnumSchema = z.enum(['claude-code', 'codex', 'agy']);
const SkillScopeEnumSchema = z.enum(['project', 'user', 'plugin', 'builtin']);
const SkillToggleCapabilitySchema = z.enum(['native_global', 'cockpit_session', 'menu_hide_only']);
const SkillShadowRefSchema = z.object({ id: z.string(), scope: SkillScopeEnumSchema, originPath: z.string() });
export const DiscoveredSkillSchema = z.object({
  id: z.string(),
  engine: SkillEngineEnumSchema,
  name: z.string(),
  displayName: z.string().optional(),
  description: z.string(),
  shortDescription: z.string().optional(),
  scope: SkillScopeEnumSchema,
  originPath: z.string(),
  resolvedPath: z.string(),
  entryFilePath: z.string(),
  nativePath: z.string().optional(),
  isSymlink: z.boolean(),
  projectId: z.string().optional(),
  pluginId: z.string().optional(),
  enabled: z.boolean(),
  hiddenInMenu: z.boolean(),
  toggleCapability: SkillToggleCapabilitySchema,
  shadowedBy: SkillShadowRefSchema.optional(),
  shadows: z.array(SkillShadowRefSchema).optional(),
  loadError: z.string().optional(),
  extraFiles: z.array(z.object({
    relativePath: z.string(),
    kind: z.enum(['reference', 'script', 'example', 'resource', 'other']),
    size: z.number().int().min(0),
  })).optional(),
  argumentHint: z.string().optional(),
}).meta({ id: 'DiscoveredSkill' });
const SkillEngineSummarySchema = z.object({
  probedAt: z.string().optional(),
  refreshing: z.boolean().optional(),
  error: z.string().optional(),
  skillVersion: z.string().optional().describe('技能目录内容版本，与 /api/v1/cockpit 引擎状态的 skillVersion 同口径'),
  counts: z.object({
    total: z.number().int().min(0),
    enabled: z.number().int().min(0),
    disabled: z.number().int().min(0),
    errors: z.number().int().min(0),
    shadowed: z.number().int().min(0),
  }),
});
export const CockpitSkillsSnapshotSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  selectedProjectId: z.string().optional(),
  engines: z.record(SkillEngineEnumSchema, SkillEngineSummarySchema),
  skills: z.array(DiscoveredSkillSchema),
  diagnostics: z.array(z.object({ engine: SkillEngineEnumSchema, path: z.string(), message: z.string() })),
}).meta({ id: 'CockpitSkillsSnapshot' });
export const SkillContentResultSchema = z.object({
  skillId: z.string(),
  file: z.string(),
  content: z.string(),
  size: z.number().int().min(0),
  truncated: z.boolean().optional(),
  resolvedPath: z.string(),
  rootPath: z.string(),
}).meta({ id: 'SkillContentResult' });
export const SkillToggleResultSchema = z.object({
  skill: DiscoveredSkillSchema,
  effectScope: SkillToggleCapabilitySchema,
  notice: z.string().optional(),
}).meta({ id: 'SkillToggleResult' });
export const CockpitSlashCatalogSchema = z.object({
  engine: SkillEngineEnumSchema,
  skills: z.array(z.object({
    id: z.string(),
    name: z.string(),
    displayName: z.string().optional(),
    description: z.string(),
    shortDescription: z.string().optional(),
    scope: SkillScopeEnumSchema,
    originPath: z.string(),
    resolvedPath: z.string(),
    entryFilePath: z.string(),
    pluginId: z.string().optional(),
    argumentHint: z.string().optional(),
    overridesGlobal: z.boolean().optional(),
  })),
  commands: z.array(z.object({
    name: z.string(),
    label: z.string(),
    description: z.string(),
    category: z.enum(['ui_submenu', 'engine_native']),
    submenuKind: z.enum(['model', 'effort', 'mode']).optional(),
    requiresActiveSession: z.boolean(),
    blockedWhileRunning: z.boolean(),
    argumentHint: z.string().optional(),
    isMaintenanceCommand: z.boolean(),
    probeVerified: z.boolean(),
  })),
  catalogVersion: z.string(),
}).meta({ id: 'CockpitSlashCatalog' });
export const StageCommandResultSchema = z.object({
  accepted: z.literal(true),
  seq: z.number().int(),
  isMaintenanceCommand: z.boolean(),
  event: SessionSystemEventSchema.optional(),
}).meta({ id: 'StageCommandResult' });
/** 驾驶舱会话运行中切换权限模式；实际可用值由所选引擎决定 */
export const PermissionModeSchema = z.object({ mode: z.enum(COCKPIT_SELECTABLE_PERMISSION_MODES) }).strict().meta({ id: 'PermissionMode' });
export const SessionServiceTierOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
}).meta({ id: 'SessionServiceTierOption' });
export const SessionModelOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  source: z.enum(['default', 'config', 'cli', 'builtin']),
  isDefault: z.boolean().optional(),
  supportedEfforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
  serviceTiers: z.array(SessionServiceTierOptionSchema).optional(),
  defaultServiceTier: z.string().optional(),
}).meta({ id: 'SessionModelOption' });
export const CockpitQuotaWindowSchema = z.object({
  label: z.string(),
  windowMinutes: z.number().int().optional(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().optional(),
});
export const CockpitEngineStatusSchema = z.object({
  activeAccountId: z.string().optional(), activeAccountName: z.string().optional(), enabled: z.boolean().optional(), installed: z.boolean().optional(), accountsPreview: z.array(accountPreview).optional(), poolSummary: poolSummary.optional(), usageSummary: usageSummary.optional(),
  displayName: z.string().optional(), shortName: z.string().optional(), iconKey: z.string().optional(), protocol: z.enum(['claude-stream', 'codex-rpc', 'acp', 'pi-rpc']).optional(), category: z.string().optional(), sortOrder: z.number().int().optional(), safetyTier: z.enum(['L1-sandbox', 'L2-host-gate', 'L3-snapshot']).optional(), capabilities: engineCapabilities.optional(), modelPrefs: engineModelPrefs.optional(),
  engine: z.string().regex(ENGINE_ID_PATTERN),
  version: z.string().optional(),
  routeKind: z.enum(['official', 'relay', 'api-key', 'unknown']),
  routeLabel: z.string(),
  accountLabel: z.string().optional(),
  quotaState: z.enum(['available', 'unsupported', 'relay', 'unavailable']),
  quota: z.object({
    windows: z.array(CockpitQuotaWindowSchema),
    ordinaryUsageAllowed: z.boolean().optional(),
    spendControlReached: z.boolean().optional(),
    creditsSummary: z.string().optional(),
  }).optional(),
  quotaError: z.string().optional(),
  modelCount: z.number().int().min(0),
  skillCount: z.number().int().min(0).optional(),
  skillErrorCount: z.number().int().min(0).optional(),
  skillVersion: z.string().optional().describe('技能目录内容版本：技能增删、描述、启用 / 隐藏等变化时改变，不随探测时间变化；桌面端据此按需重拉技能页与 `/` 浮层'),
  lastRuntimeAlert: z.object({
    code: z.enum(['auth_expired', 'rate_limited', 'quota_exceeded', 'provider_error']),
    summary: z.string(),
    at: z.string(),
  }).optional(),
  probedAt: z.string().optional(),
  refreshing: z.boolean().optional(),
  stale: z.boolean().optional(),
  error: z.string().optional(),
}).meta({ id: 'CockpitEngineStatus' });
export const CockpitEngineRefreshSchema = z.object({
  engine: z.string().regex(ENGINE_ID_PATTERN).optional(),
  maxAgeMs: z.number().int().min(1_000).max(24 * 60 * 60_000).optional().describe('按需懒刷新阈值（毫秒）：传入时仅重探上次检查早于该时长或尚未探测的引擎，新鲜引擎直接复用缓存'),
}).strict().meta({ id: 'CockpitEngineRefresh' });
export const CockpitEngineRefreshResponseSchema = z.object({
  engines: z.array(CockpitEngineStatusSchema),
}).meta({ id: 'CockpitEngineRefreshResponse' });
export const SessionModelStateSchema = z.object({
  requested: z.string().describe('用户期望或会话记录的模型（缺省 default）'),
  value: z.string().optional().describe('CLI / ACP 运行时当前生效的模型 ID'),
  source: z.enum(['claude', 'codex', 'acp', 'pi-rpc']).optional(),
  options: z.array(SessionModelOptionSchema).optional().describe('运行时探测到的该引擎实时模型列表'),
  switchable: z.boolean(),
  pending: z.boolean().optional().describe('新模型请求已发出，正在等待控制面确认或下一轮生效'),
  appliesNextTurn: z.boolean().optional().describe('Codex 会在下一轮 turn/start 时切换到新模型'),
  error: z.string().optional(),
}).meta({ id: 'SessionModelState' });
export const SessionModelChangeSchema = z.object({
  model: z.string().trim().min(1).max(160).regex(SESSION_MODEL_PATTERN, '模型名称不能包含空白或控制字符'),
  effort: z.string().trim().min(1).max(32).regex(SESSION_EFFORT_PATTERN, '思考强度格式无效').optional(),
  serviceTier: z.string().trim().min(1).max(32).regex(SESSION_SERVICE_TIER_PATTERN, '速度档位格式无效').optional(),
}).strict().meta({ id: 'SessionModelChange' });
export const SessionEffortStateSchema = z.object({
  requested: z.string().describe('用户期望或会话记录的思考强度（缺省 default）'),
  value: z.string().optional().describe('运行时当前生效的思考强度'),
  supported: z.array(z.string()).optional().describe('当前模型支持的思考强度档位列表'),
  defaultEffort: z.string().optional().describe('当前模型的默认思考强度档位'),
  switchable: z.boolean(),
  pending: z.boolean().optional(),
  appliesNextTurn: z.boolean().optional(),
  error: z.string().optional(),
}).meta({ id: 'SessionEffortState' });
export const SessionEffortChangeSchema = z.object({
  effort: z.string().trim().min(1).max(32).regex(SESSION_EFFORT_PATTERN, '思考强度格式无效'),
}).strict().meta({ id: 'SessionEffortChange' });
export const SessionServiceTierStateSchema = z.object({
  requested: z.string().describe('用户期望或会话记录的速度档位（缺省 default）'),
  value: z.string().optional().describe('运行时当前生效的速度档位'),
  supported: z.array(SessionServiceTierOptionSchema).optional().describe('当前模型支持的加速档位列表（如 Fast / Ultrafast）'),
  defaultServiceTier: z.string().optional().describe('当前模型目录默认速度档位'),
  state: z.enum(['on', 'off', 'cooldown']).optional().describe('运行时加速模式状态（Claude Code fast_mode_state）'),
  disabledReason: z.string().optional().describe('运行时加速模式受限原因（Claude Code fast_mode_disabled_reason）'),
  switchable: z.boolean(),
  pending: z.boolean().optional(),
  appliesNextTurn: z.boolean().optional(),
  error: z.string().optional(),
}).meta({ id: 'SessionServiceTierState' });
export const SessionServiceTierChangeSchema = z.object({
  serviceTier: z.string().trim().min(1).max(32).regex(SESSION_SERVICE_TIER_PATTERN, '速度档位格式无效'),
}).strict().meta({ id: 'SessionServiceTierChange' });

/** 接管的人对一次工具调用的审批（PC-07 第三片）：只允许这一次，或拒绝并说明 */
export const StageApprovalDecisionSchema = z.object({
  decision: z.enum(['allow', 'deny']),
  /** 拒绝原因会随工具结果交给 Agent；允许时忽略。 */
  message: z.string().trim().max(2000).optional(),
  /** 结构化提问（Codex requestUserInput）的回答：按题 id 给出；allow 即提交，deny 即跳过 */
  answers: z.record(z.string().max(200), z.array(z.string().max(4000)).max(20)).optional(),
}).strict().meta({ id: 'StageApprovalDecision' });

/** Agent 向人提出的一道结构化问题 */
const StageApprovalQuestionSchema = z.object({
  id: z.string(), header: z.string(), question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string() })).optional().describe('有选项时单选'),
  isOther: z.boolean().optional().describe('允许不选选项、自己填写'),
  isSecret: z.boolean().optional().describe('按密码输入；回答在记录里打码'),
}).meta({ id: 'StageApprovalQuestion' });

export const SafetyRedlineCodeSchema = z.enum([
  'destructive_fs',
  'privilege_or_scope_breach',
  'sensitive_credentials',
  'write_delegation',
]).meta({ id: 'SafetyRedlineCode' });

export const SafetyRedlineHitSchema = z.object({
  code: SafetyRedlineCodeSchema,
  label: z.string(),
  reason: z.string(),
  matchedTarget: z.string().optional(),
}).meta({ id: 'SafetyRedlineHit' });

/** 接管期间交来的一次工具审批（PC-07 第三片） */
export const StageApprovalSchema = z.object({
  scope: z.literal('turn').optional(),
  id: z.string(), tool: z.string(), detail: z.string().describe('命令、地址或文件；其余参数截断'), at: z.string(),
  status: z.enum(['pending', 'allowed', 'denied', 'cancelled']).describe('cancelled：Agent 那边已不再等这个请求（所属一轮已结束或 Codex 撤回），不能再回答'),
  by: z.string().optional().describe('回答的人；core 表示无人接管或交还时按白名单拒绝'), decidedAt: z.string().optional(),
  questions: z.array(StageApprovalQuestionSchema).optional().describe('结构化提问（Codex requestUserInput）；有它时按表单作答'),
  answers: z.record(z.string(), z.array(z.string())).optional().describe('已提交的回答；isSecret 的题已打码'),
  safetyHits: z.array(SafetyRedlineHitSchema).optional().describe('CD2-04：命中的协作子任务绝对安全红线列表'),
}).meta({ id: 'StageApproval' });

/** 执行中的 Agent 在做什么（大厅 L6 的第一步：旁观） */
export const StageActivitySchema = z.object({
  stageId: z.string(), stageKey: z.string(), attempt: z.number().int(), agentId: z.string().optional(), engine: z.string(),
  running: z.boolean().describe('这次尝试是否还在执行'),
  steps: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), text: z.string() }),
    z.object({ kind: z.literal('tool'), id: z.string(), label: z.string(), detail: z.string().optional(), status: z.enum(['running', 'ok', 'failed']) }),
    z.object({ kind: z.literal('result'), text: z.string() }),
    z.object({ kind: z.literal('error'), text: z.string() }),
    z.object({ kind: z.literal('interrupted') }).describe('被接管的人打断的一轮（PC-07），不是执行出错'),
  ])),
  input: z.object({ available: z.boolean(), reason: z.string().optional(),
    sent: z.array(z.object({ seq: z.number().int(), text: z.string(), at: z.string(), actor: z.string().optional(), delivered: z.boolean(), attachments: z.array(AttachmentSchema).optional() })) })
    .optional().describe('运行中输入（PC-07 第一片）：能否补充消息、不能时的原因，以及补充过的消息与是否已送达'),
  takeover: z.object({ available: z.boolean(), reason: z.string().optional(), by: z.string().optional(), at: z.string().optional() })
    .describe('直接接管（PC-07）：能否接管、不能时的原因；by / at 表示正在被谁接管'),
  approvals: z.array(StageApprovalSchema).optional().describe('接管期间白名单外的工具调用交给人审批（PC-07 第三片）；pending 的等接管的人决定'),
  resumedFrom: z.number().int().optional().describe('这次尝试接着第几次尝试的会话（PC-07 第五片）'),
  resume: z.object({ available: z.boolean(), reason: z.string().optional() }).optional()
    .describe('能否接着这次执行的会话重新执行（PC-07 第五片）：只在阶段受阻、看的是最近一次尝试时给出'),
}).meta({ id: 'StageActivity' });

const SessionInputSchema = z.object({ seq: z.number().int(), text: z.string(), at: z.string(), delivered: z.boolean(), attempt: z.number().int().positive().optional(), attachments: z.array(AttachmentSchema).optional(), skills: z.array(SessionInputSkillSchema).optional(), actor: z.string().optional(), clientMessageId: z.string().optional(), injectedMidTurn: z.boolean().optional(), insertedAfterStepId: z.string().optional(), injectionKind: z.enum(['native-steer', 'interrupt-redirect']).optional() });
export const SessionQueuedInputSchema = z.object({
  id: z.string(),
  sortOrder: z.number().int(),
  text: z.string(),
  at: z.string(),
  actor: z.string().optional(),
  attachments: z.array(AttachmentSchema).optional(),
  skills: z.array(SessionInputSkillSchema).optional(),
  clientMessageId: z.string().optional(),
  status: z.enum(['queued', 'steering']),
  dispatchMode: z.enum(['queue', 'steer', 'interrupt_redirect']),
  lastError: z.string().optional(),
}).meta({ id: 'SessionQueuedInput' });
export const InterventionCategorySchema = z.enum(['called', 'proactive', 'acceptance', 'handoff', 'escape', 'auto_delegation']);
export const InterventionCorrectionSchema = z.object({ category: InterventionCategorySchema, subtype: z.string().trim().min(1).max(100), reason: z.string().trim().max(2000).optional() }).strict().meta({ id: 'InterventionCorrection' });
export const SessionEscapeSchema = z.object({ mode: z.enum(['now', 'wait', 'interrupt']) }).strict().meta({ id: 'SessionEscape' });
export const LocalEscapeResultSchema = z.object({ accepted: z.boolean(), pending: z.boolean(), mode: z.enum(['now', 'wait', 'interrupt']), command: z.string(), worktree: z.string(), sessionId: z.string() }).meta({ id: 'LocalEscapeResult' });
/** 本会话交接：同一会话里换成另一个 Agent 接着做，按 requestId 幂等；支持指定目标模型与思考强度；补充说明与附件随目标 Agent 的第一条输入送达 */
export const SessionSwitchSchema = z.object({
  requestId: z.string().uuid(),
  agentId: z.string().min(1).max(64),
  model: z.string().trim().min(1).max(160).regex(SESSION_MODEL_PATTERN, '模型名称不能包含空白或控制字符').optional(),
  effort: z.string().trim().min(1).max(32).regex(SESSION_EFFORT_PATTERN, '思考强度格式无效').optional(),
  note: z.string().trim().max(8000).optional(),
  attachments: z.array(z.string().min(1).max(128)).max(10).optional(),
}).strict().meta({ id: 'SessionSwitch' });
/** 带摘要新开会话（NX-04）：同一个 Agent 在同一 worktree 开新的原生会话，第一条输入是本会话的结构化摘要 */
export const SessionForkSummarySchema = z.object({
  requestId: z.string().uuid(),
  model: z.string().trim().min(1).max(160).regex(SESSION_MODEL_PATTERN, '模型名称不能包含空白或控制字符').optional(),
  effort: z.string().trim().min(1).max(32).regex(SESSION_EFFORT_PATTERN, '思考强度格式无效').optional(),
  note: z.string().trim().max(8000).optional(),
}).strict().meta({ id: 'SessionForkSummary' });
export const SessionSwitchResultSchema = z.object({
  accepted: z.boolean(),
  pending: z.boolean(),
  degradations: z.array(z.string()).optional(),
}).meta({ id: 'SessionSwitchResult' });
export const SessionSwitchCancelSchema = z.object({ cancelled: z.boolean() }).meta({ id: 'SessionSwitchCancel' });
export const SessionHandoffSchema = z.object({
  requestId: z.string().uuid(),
  agentId: z.string().min(1).max(64),
  round: z.number().int().min(1),
  model: z.string().trim().min(1).max(160).regex(SESSION_MODEL_PATTERN, '模型名称不能包含空白或控制字符').optional(),
  effort: z.string().trim().min(1).max(32).regex(SESSION_EFFORT_PATTERN, '思考强度格式无效').optional(),
  note: z.string().trim().max(8000).optional(),
  workspaceMode: z.literal('worktree').optional().describe('Local 会话转出到同项目独立 Worktree 时传入 worktree'),
  includeLocalDirty: z.boolean().optional().describe('Local → Worktree 转出时是否一并带入主仓库当前未提交改动；缺省 false（基于干净 HEAD）'),
  allowSameAgent: z.boolean().optional().describe('仅 Local → Worktree 转出时可设为 true 以沿用同一 Agent'),
}).strict().meta({ id: 'SessionHandoff' });
export const SessionHandoffResponseSchema = z.object({
  created: z.boolean(),
  workItem: WorkItemDetailSchema,
  degradations: z.array(z.string()).optional(),
}).meta({ id: 'SessionHandoffResponse' });
export const InterventionSchema = z.object({
  id: z.number().int(), sourceKey: z.string(), projectId: z.string(), workItemId: z.string(), stageId: z.string().optional(), attempt: z.number().int().optional(),
  agentId: z.string().optional(), category: InterventionCategorySchema, subtype: z.string(),
  permissionMode: z.enum(COCKPIT_PERMISSION_MODES).optional(), actor: z.string(), reason: z.string().optional(), createdAt: z.string(),
}).meta({ id: 'Intervention' });
const InterventionCountsSchema = z.object({
  called: z.number().int(),
  proactive: z.number().int(),
  acceptance: z.number().int(),
  handoff: z.number().int(),
  escape: z.number().int(),
  auto_delegation: z.number().int().optional(),
});
export const InterventionSummarySchema = z.object({
  projectId: z.string().optional().describe('只统计一个项目时为该项目；统计全部驾驶舱项目时不给'),
  from: z.string().optional(), to: z.string().optional(), totals: InterventionCountsSchema,
  averagePerTask: z.object({ called: z.number(), proactive: z.number(), northStarTotal: z.number(), taskCount: z.number().int() }),
  byCategory: z.array(z.object({ category: InterventionCategorySchema, count: z.number().int() })),
  bySubtype: z.array(z.object({ category: InterventionCategorySchema, subtype: z.string(), count: z.number().int() })),
  byPermissionMode: z.array(z.object({ mode: z.enum([...COCKPIT_PERMISSION_MODES, 'unknown']), called: z.number().int(), proactive: z.number().int(), count: z.number().int() })),
  byAgent: z.array(z.object({ agentId: z.string(), called: z.number().int(), proactive: z.number().int(), count: z.number().int() })),
  perWorkItem: z.array(z.object({ workItemId: z.string(), projectId: z.string().optional(), title: z.string(), agentId: z.string().optional(), counts: InterventionCountsSchema, northStarTotal: z.number().int() })),
}).meta({ id: 'InterventionSummary' });
export const LocalDiffFileSchema = z.object({ status: z.string(), path: z.string(), additions: z.number().int(), deletions: z.number().int(), binary: z.boolean().optional() }).meta({ id: 'LocalDiffFile' });
const LocalRoundDiffSummarySchema = z.object({ attempt: z.number().int(), round: z.number().int(), base: z.string(), head: z.string(), tree: z.string().optional(), files: z.array(LocalDiffFileSchema), recordedAt: z.string(), error: z.string().optional() });
export const LocalRoundDiffSchema = LocalRoundDiffSummarySchema.extend({ scope: z.enum(['round', 'total']), stat: z.string(), patch: z.string(), truncated: z.boolean().optional(), selectedFile: z.string().optional(), fromArchive: z.boolean().optional() }).meta({ id: 'LocalRoundDiff' });
export const LocalDiffResponseSchema = z.object({ rounds: z.array(LocalRoundDiffSummarySchema), current: LocalRoundDiffSchema.optional(), reason: z.string().optional() }).meta({ id: 'LocalDiffResponse' });
const WorktreeFileReadOnlyReasonSchema = z.enum(['running', 'unloaded', 'archived', 'accepted', 'elsewhere', 'truncated', 'binary', 'git_internal']);
/** 会话 worktree 的文件浏览（附 etag、mtimeMs 与可写状态，供右侧分屏工作台使用） */
export const WorktreeFileSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('directory'), path: z.string(), entries: z.array(z.object({ name: z.string(), type: z.enum(['file', 'directory', 'other']), size: z.number().int().nonnegative().optional() })), truncated: z.literal(true).optional() }),
  z.object({
    kind: z.literal('text'),
    path: z.string(),
    size: z.number().int().nonnegative(),
    content: z.string(),
    truncated: z.literal(true).optional(),
    etag: z.string().optional(),
    mtimeMs: z.number().int().nonnegative().optional(),
    writable: z.boolean().optional(),
    readOnlyReason: WorktreeFileReadOnlyReasonSchema.optional(),
  }),
  z.object({ kind: z.literal('image'), path: z.string(), size: z.number().int().nonnegative(), mediaType: z.string() }),
  z.object({
    kind: z.literal('binary'),
    path: z.string(),
    size: z.number().int().nonnegative(),
    writable: z.literal(false).optional(),
    readOnlyReason: WorktreeFileReadOnlyReasonSchema.optional(),
  }),
]).meta({ id: 'WorktreeFile' });
export const WorktreeFileWriteSchema = z.object({
  path: z.string().trim().min(1, '缺少文件路径'),
  content: z.string(),
  expectedEtag: z.string().min(1, '缺少 expectedEtag'),
}).meta({ id: 'WorktreeFileWrite' });
export const WorktreeFileWriteResultSchema = z.object({
  ok: z.literal(true),
  path: z.string(),
  etag: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().int().nonnegative(),
}).meta({ id: 'WorktreeFileWriteResult' });
export const WorktreeFileWriteConflictSchema = z.object({
  error: z.string(),
  ok: z.literal(false),
  conflict: z.literal(true),
  path: z.string(),
  currentEtag: z.string(),
  currentContent: z.string(),
  currentSize: z.number().int().nonnegative(),
  currentMtimeMs: z.number().int().nonnegative(),
}).meta({ id: 'WorktreeFileWriteConflict' });
export const WorktreeTreeEntrySchema = z.object({
  path: z.string(),
  name: z.string(),
  type: z.enum(['file', 'directory']),
  size: z.number().int().nonnegative().optional(),
  gitStatus: z.enum(['M', 'A', 'D', 'R', '?']).optional(),
}).meta({ id: 'WorktreeTreeEntry' });
export const WorktreeTreeResponseSchema = z.object({
  root: z.string(),
  entries: z.array(WorktreeTreeEntrySchema),
  totalFiles: z.number().int().nonnegative(),
  changedCount: z.number().int().nonnegative(),
  truncated: z.literal(true).optional(),
  fromArchive: z.literal(true).optional(),
}).meta({ id: 'WorktreeTreeResponse' });
export const SessionGoalCapabilitiesSchema = z.object({
  supported: z.boolean(),
  canPauseResume: z.boolean(),
  canEdit: z.boolean(),
  supportsTokenBudget: z.boolean(),
  stateSync: z.enum(['native', 'partial', 'inferred']),
  unsupportedReason: z.string().optional(),
}).meta({ id: 'SessionGoalCapabilities' });

export const SessionGoalStateSchema = z.object({
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete', 'cancelling']),
  statusDetail: z.string().optional(),
  tokenBudget: z.number().int().positive().nullable().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  timeUsedSeconds: z.number().int().nonnegative().optional(),
  iterations: z.number().int().nonnegative().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  source: z.enum(['user', 'engine']),
  pendingAction: z.enum(['clear']).optional(),
  longRunRemindedAt: z.string().optional(),
  needsCancelMarker: z.boolean().optional(),
  error: z.string().optional(),
  capabilities: SessionGoalCapabilitiesSchema,
}).meta({ id: 'SessionGoalState' });

export const StageGoalActionResultSchema = z.object({
  ok: z.boolean(),
  pending: z.boolean().optional(),
  requiresConfirmation: z.boolean().optional(),
  message: z.string().optional(),
  seq: z.number().int().optional(),
  goal: SessionGoalStateSchema.optional(),
}).meta({ id: 'StageGoalActionResult' });

const SessionFaultKindSchema = z.enum(['network', 'auth', 'quota', 'client_not_allowed', 'forbidden', 'model_unavailable', 'user_cancelled', 'process_fatal']);
export const DelegationModeSchema = z.enum(['readonly', 'write']);
export const DelegationStatusSchema = z.enum([
  'queued', 'running', 'waiting_approval', 'rate_limited', 'stop_unconfirmed',
  'completed', 'needs_clarification', 'failed', 'cancelled',
]);
export const DelegationRecordSchema = z.object({
  task: z.object({ revision: z.number().int(), runNo: z.number().int(), attemptNo: z.number().int(), recoveries: z.number().int(),
    owner: z.enum(['agent', 'user']), origin: z.enum(['auto', 'review', 'user', 'manual']), route: z.record(z.string(), z.unknown()),
    findings: z.array(FindingSchema).optional() }).passthrough().optional(),
  id: z.string(),
  parentWorkItemId: z.string(),
  parentStageId: z.string(),
  parentAttempt: z.number().int(),
  parentRoundNumber: z.number().int(),
  chainId: z.string(),
  chainSeq: z.number().int(),
  depth: z.literal(1),
  childWorkItemId: z.string(),
  childStageId: z.string(),
  targetAgentId: z.string(),
  targetEngine: z.string(),
  targetModel: z.string().optional(),
  targetEffort: z.string().optional(),
  execution: z.object({
    stageAttempt: z.number().int().positive(),
    inputSeq: z.number().int().nonnegative(),
    requestedModel: z.string().optional(),
    requestedEffort: z.string().optional(),
    reportedModel: z.string().optional(),
    reportedEffort: z.string().optional(),
    accountLabel: z.string().optional(),
    routeLabel: z.string().optional(),
    inputTokens: z.number().int().positive().optional(),
    outputTokens: z.number().int().positive().optional(),
    durationMs: z.number().int().positive().optional(),
  }).optional(),
  faultKind: SessionFaultKindSchema.optional(),
  effectivePermissionMode: z.enum(['default', 'auto', 'bypassPermissions']),
  mode: DelegationModeSchema,
  title: z.string(),
  instruction: z.string(),
  triggerReason: z.string().optional(),
  startApprovalStatus: z.enum(['pending', 'approved', 'denied']).optional(),
  startApprovalReason: z.string().optional(),
  focusFiles: z.array(z.string()).optional(),
  includeParentContext: z.boolean().optional(),
  continuedFromRun: z.number().int(),
  status: DelegationStatusSchema,
  deliveredToParent: z.boolean(),
  deliveredAt: z.string().optional(),
  beforeTree: z.string().optional(),
  afterTree: z.string().optional(),
  changedFilesCount: z.number().int(),
  readonlyBreachFiles: z.array(z.string()).optional(),
  readonlyVerification: z.enum(['clean', 'breach', 'shared_dirty', 'unverifiable']).optional(),
  conclusion: z.string().optional(),
  error: z.string().optional(),
  consecutiveFailures: z.number().int(),
  clientRequestId: z.string(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  longRunRemindedAt: z.string().optional(),
  livePreview: z.string().optional(),
}).meta({ id: 'DelegationRecord' });

export const DelegationPendingApprovalSchema = z.object({
  delegationId: z.string(),
  childStageId: z.string(),
  childWorkItemId: z.string(),
  childAttempt: z.number().int().positive().optional(),
  targetAgentId: z.string(),
  targetEngine: z.string(),
  title: z.string(),
  approvalId: z.string(),
  tool: z.string(),
  detail: z.string().optional(),
  kind: z.enum(['approval', 'question', 'write_delegation', 'delegation_start']).optional(),
  questions: z.array(StageApprovalQuestionSchema).optional(),
  safetyHits: z.array(SafetyRedlineHitSchema).optional(),
  createdAt: z.string(),
}).meta({ id: 'DelegationPendingApproval' });

export const CollaborationRouteSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  name: z.string(),
  engine: z.string(),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  model: z.string(),
  effort: z.string().optional(),
  defaultEffort: z.boolean().optional(),
  accountId: z.string().optional(),
  accountLabel: z.string(),
  routeLabel: z.string(),
  channel: z.string(),
  unavailable: z.string().optional(),
  unverified: z.boolean().optional(),
  cannotPinModel: z.boolean().optional(),
  fixedAccount: z.boolean().optional(),
  restrictedSince: z.string().optional(),
}).meta({ id: 'CollaborationRoute' });

export const CollaborationRoutesResponseSchema = z.object({
  routes: z.array(CollaborationRouteSchema),
}).meta({ id: 'CollaborationRoutesResponse' });

export const CollaborationUsageSummarySchema = z.object({
  inputTokens: z.number().int().positive().optional(),
  outputTokens: z.number().int().positive().optional(),
  measuredAttempts: z.number().int().nonnegative(),
  unknownAttempts: z.number().int().nonnegative(),
}).meta({ id: 'CollaborationUsageSummary' });

export const ChainExecutionSummarySchema = z.object({
  chainId: z.string(),
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  startedCount: z.number().int().nonnegative(),
  usage: CollaborationUsageSummarySchema,
}).meta({ id: 'ChainExecutionSummary' });

export const SessionCollaborationStateSchema = z.object({
  deliveryGap: z.string().optional(),
  deliveryGapDelegationIds: z.array(z.string()).optional(),
  policy: SessionCollaborationPolicySchema,
  activeChainId: z.string().optional(),
  activeChainUsed: z.number().int(),
  activeChainLimit: z.number().int(),
  activeChainSummary: ChainExecutionSummarySchema.optional(),
  waitingForDelegations: z.boolean(),
  autoResumePaused: z.boolean(),
  blockedReason: z.enum(['limit_reached', 'consecutive_failures', 'rate_limited', 'stop_unconfirmed', 'loop_detected']).optional(),
  blockedDetail: z.string().optional(),
  blockedDelegationIds: z.array(z.string()).optional(),
  pendingApprovals: z.array(DelegationPendingApprovalSchema).optional(),
  delegations: z.array(DelegationRecordSchema),
  envReady: z.boolean().optional(),
  pendingRestartNotice: z.string().optional(),
}).meta({ id: 'SessionCollaborationState' });

export const StageCollaborationPatchSchema = z.object({
  ...collaborationSettings,
  enabled: z.boolean().optional(),
  strategy: CollaborationStrategySchema.optional(),
  strategyScope: CollaborationStrategyScopeSchema.optional(),
  returnAfterTurn: CollaborationReturnTargetSchema.nullable().optional(),
  reviewers: z.array(CollaborationReviewerSpecSchema).max(4).nullable().optional(),
  allowedAgentIds: z.array(z.string().trim().min(1).max(64)).max(50).nullable().optional(),
  maxDelegationsPerChain: z.number().int().min(1).max(50).optional(),
  maxParallelReadonly: z.number().int().min(1).max(6).optional(),
  longRunRemindMinutes: z.number().int().min(0).max(1440).optional(),
}).strict().meta({ id: 'StageCollaborationPatch' });

export const CollaborationDefaultUpdateSchema = z.object({
  ...collaborationSettings,
  enabled: z.boolean(),
  strategy: CollaborationStrategySchema.optional(),
  strategyScope: CollaborationStrategyScopeSchema.optional(),
  returnAfterTurn: CollaborationReturnTargetSchema.optional(),
  reviewers: z.array(CollaborationReviewerSpecSchema).max(4).optional(),
  allowedAgentIds: z.array(z.string().trim().min(1).max(64)).max(50).nullable().optional(),
  maxDelegationsPerChain: z.number().int().min(1).max(50).optional(),
  maxParallelReadonly: z.number().int().min(1).max(6).optional(),
  longRunRemindMinutes: z.number().int().min(0).max(1440).optional(),
  scope: z.enum(['global', 'project']).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
}).strict().meta({ id: 'CollaborationDefaultUpdate' });

export const CollaborationDefaultResponseSchema = z.object({
  policy: SessionCollaborationPolicySchema.nullable(),
  scope: z.enum(['project', 'global', 'none']),
}).meta({ id: 'CollaborationDefaultResponse' });

export const StageDelegationDispatchSchema = z.object({
  preset: z.enum(['verify', 'dual_review']).optional(),
  targetAgentId: z.string().trim().min(1).max(64).optional(),
  targetModel: z.string().trim().min(1).max(160).optional(),
  targetEffort: z.string().trim().min(1).max(64).optional(),
  mode: DelegationModeSchema.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  task: z.string().trim().min(1).max(4000).optional(),
  roundNumber: z.number().int().positive().optional(),
  includeContext: z.boolean().optional(),
}).strict().meta({ id: 'StageDelegationDispatch' });

export const StageCollaborationPauseSchema = z.object({
  paused: z.boolean(),
}).strict().meta({ id: 'StageCollaborationPause' });

export const StageCollaborationExtendSchema = z.object({
  delta: z.number().int().min(1).max(50).default(6),
  resumeNow: z.boolean().optional(),
}).strict().meta({ id: 'StageCollaborationExtend' });

export const StageCollaborationDismissSchema = z.object({
  kind: z.enum(['consecutive_failures', 'rate_limited', 'limit_reached', 'loop_detected', 'held_tasks']).optional(),
  delegationIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  reason: z.string().trim().max(500).optional(),
  resumeParent: z.boolean().optional(),
}).strict().meta({ id: 'StageCollaborationDismiss' });

export const DelegationCancelSchema = z.object({
  reason: z.string().trim().max(500).optional(),
}).strict().meta({ id: 'DelegationCancel' });

export const DelegationStartApprovalSchema = z.object({
  allow: z.boolean(),
  reason: z.string().trim().max(500).optional(),
}).strict().meta({ id: 'DelegationStartApproval' });

export const DelegationReassignSchema = z.object({
  targetAgentId: z.string().trim().min(1).max(64),
  targetModel: z.string().trim().min(1).max(160).optional(),
  targetEffort: z.string().trim().min(1).max(64).optional(),
}).strict().meta({ id: 'DelegationReassign' });

const SessionRoundRetrySourceSchema = z.object({
  attempt: z.number().int(),
  seq: z.number().int(),
  kind: z.enum(['inbox', 'wakeup', 'initial']),
  inputId: z.string().optional(),
});
const SessionRoundErrorSchema = z.object({
  kind: SessionFaultKindSchema,
  summary: z.string(),
  detail: z.string().optional(),
  retryable: z.boolean(),
  hadSideEffects: z.boolean().optional(),
  retrySource: SessionRoundRetrySourceSchema.optional(),
  accountId: z.string().optional(),
  accountLabel: z.string().optional(),
});
const SessionFaultSchema = z.object({
  kind: SessionFaultKindSchema,
  summary: z.string(),
  detail: z.string().optional(),
  at: z.string(),
  recoverable: z.boolean(),
  recoveryMode: z.enum(['live', 'resume', 'restart', 'none']),
  accountId: z.string().optional(),
  accountLabel: z.string().optional(),
  accountKind: z.string().optional(),
});
const NativeSubagentStepSchema = z.object({
  kind: z.enum(['text', 'reasoning', 'read', 'search', 'edit', 'command', 'compact', 'goal_check', 'other']),
  name: z.string(),
  detail: z.string().optional(),
  status: z.enum(['running', 'ok', 'failed']).optional(),
  at: z.string().optional(),
});
const NativeSubagentRecordSchema = z.object({
  id: z.string(),
  engine: z.enum(['agy', 'claude-code', 'codex']),
  role: z.string(),
  typeName: z.string().optional(),
  title: z.string(),
  model: z.string().optional(),
  roundNumber: z.number().int(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  lastActivityAt: z.string().optional(),
  liveActivity: z.string().optional(),
  recentSteps: z.array(NativeSubagentStepSchema).optional(),
  resultSummary: z.string().optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
});
export const SessionHistoryMetaSchema = z.object({ totalRounds: z.number().int(), hasEarlier: z.boolean(), nextBeforeRound: z.number().int().optional() }).meta({ id: 'SessionHistoryMeta' });
export const SessionRoundSchema = z.object({ number: z.number().int(), inputs: z.array(SessionInputSchema),
  reportedModel: z.string().optional(), reportedEffort: z.string().optional(), cancelledByUser: z.boolean().optional(),
  state: z.enum(['running', 'question', 'review', 'waiting', 'interrupted', 'elsewhere', 'accepted']), conclusion: z.string().optional(), durationMs: z.number().optional(), inputTokens: z.number().int().positive().optional(), outputTokens: z.number().int().positive().optional(), outputDurationMs: z.number().positive().optional(), lastRequestOutputTokens: z.number().int().positive().optional(), lastRequestDurationMs: z.number().positive().optional(), thinkingTokens: z.number().int().positive().optional(), source: z.literal('terminal').optional(),
  goalContinuation: z.boolean().optional().describe('Codex 目标模式自主续跑轮次'),
  goalContinuationIndex: z.number().int().positive().optional().describe('Codex 目标续跑序号（从 1 起）'),
  diff: z.object({ attempt: z.number().int(), index: z.number().int(), files: z.number().int(), additions: z.number().int(), deletions: z.number().int(), fileList: z.array(LocalDiffFileSchema).optional(), error: z.string().optional() }).optional(),
  intervention: z.object({ id: z.number().int(), category: InterventionCategorySchema, subtype: z.string(), reason: z.string().optional() }).optional(),
  agent: z.object({ id: z.string(), engine: z.string() }).optional(),
  handoff: z.object({ fromAgentId: z.string().optional(), toAgentId: z.string(), fromAttempt: z.number().int(), model: z.string().optional(), effort: z.string().optional(), note: z.string().optional(), at: z.string(), resumedNative: z.boolean().optional(), fresh: z.boolean().optional().describe('带摘要新开会话：同一个 Agent 换了干净的上下文') }).optional(),
  steps: z.array(z.object({ kind: z.enum(['text', 'reasoning', 'read', 'search', 'edit', 'command', 'compact', 'goal_check', 'other']), id: z.string(), name: z.string(), text: z.string().optional(), input: z.record(z.string(), z.unknown()).optional(), output: z.string().optional(), status: z.enum(['running', 'ok', 'failed']).optional() })),
  error: SessionRoundErrorSchema.optional(),
}).meta({ id: 'SessionRound' });
export const SessionHistoryPageSchema = z.object({ stageId: z.string(), attempt: z.number().int(), rounds: z.array(SessionRoundSchema), totalRounds: z.number().int(), hasEarlier: z.boolean(), nextBeforeRound: z.number().int().optional() }).meta({ id: 'SessionHistoryPage' });
export const SessionContextUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  contextWindowTokens: z.number().int().positive().optional(),
  source: z.enum(['claude', 'codex', 'acp', 'pi-rpc']).optional(),
  updatedAt: z.string().optional(),
  inputTokens: z.number().int().nonnegative().optional().describe('最近一次请求的提示 token，已归一为含缓存读写（Anthropic / agy 输入不含缓存，Codex 输入已含）'),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional().describe('命中提示缓存读取的 token'),
  cacheWriteTokens: z.number().int().nonnegative().optional().describe('写入提示缓存的 token'),
  cacheHitRate: z.number().min(0).max(1).optional().describe('cacheReadTokens ÷ inputTokens'),
}).meta({ id: 'SessionContextUsage' });
export const SessionSchema = z.object({
  account:sessionAccount.optional(), rotationNotice:rotationNotice.optional(),
  stageId: z.string(), attempt: z.number().int(), state: z.enum(['running', 'question', 'review', 'waiting', 'interrupted', 'elsewhere', 'accepted']),
  sessionId: z.string().optional(), worktree: z.string().optional(), branch: z.string().optional(), workspace: SessionWorkspaceSchema.optional(), waitingSince: z.string().optional(),
  lastActivityAt: z.string().optional().describe('运行中会话最近一次收到 CLI 输出、事件或输入的时间戳，供驾驶舱识别长时间静默'),
  permissionMode: z.enum(COCKPIT_PERMISSION_MODES), canAccept: z.boolean(),
  model: SessionModelStateSchema.optional(),
  effort: SessionEffortStateSchema.optional(),
  serviceTier: SessionServiceTierStateSchema.optional(),
  contextUsage: SessionContextUsageSchema.optional(),
  goal: SessionGoalStateSchema.optional().describe('本机驾驶舱会话当前的原生目标模式状态'),
  collaboration: SessionCollaborationStateSchema.optional().describe('本机驾驶舱会话的自主协作策略、活跃委派与子任务状态'),
  handoff: z.object({ at: z.string(), mode: z.enum(['now', 'wait', 'interrupt']), command: z.string() }).optional(),
  history: SessionHistoryMetaSchema.optional().describe('历史轮次摘要；summary 驾驶舱响应只返回最近一页，旧轮次由 session-history 取回'),
  handoffReady: z.object({ available: z.boolean(), round: z.number().int().optional(), reason: z.string().optional() }).optional(),
  changes: z.object({ files: z.number().int(), additions: z.number().int(), deletions: z.number().int() }).optional(),
  resume: z.object({ available: z.boolean(), reason: z.string().optional() }).optional()
    .describe('本机会话中断后能否在原 worktree 以原 CLI 会话续接'),
  restart: z.object({ available: z.boolean(), reason: z.string().optional(), kind: z.enum(['start', 'switch']).optional() }).optional()
    .describe('原原生 CLI 会话尚未建立且无已落定对话时，能否保留原 worktree 与配置重新开始或重试交接'),
  hibernated: z.object({
    at: z.string(),
    reason: z.enum(['idle', 'account_changed', 'manual', 'lru', 'version_changed', 'config_changed']),
    message: z.string().optional(),
  }).optional().describe('本机会话因空闲、LRU 上限、切号、升级、配置更新或手动操作已优雅休眠，发消息、命令或交接时透明恢复'),
  retireAfterTurn: z.boolean().optional().describe('当前轮次结束后将自动回收该常驻进程（切号、版本升级、配置更新、LRU 或手动休眠）'),
  retireReason: z.enum(['idle', 'account_changed', 'manual', 'lru', 'version_changed', 'config_changed']).optional().describe('本轮结束后自动回收常驻进程的原因'),
  pendingSwitch: z.object({ requestId: z.string(), agentId: z.string(), fromAgentId: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), note: z.string().optional(), requestedAt: z.string(), blocked: z.string().optional(), fresh: z.boolean().optional().describe('带摘要新开会话') }).optional()
    .describe('已登记、等这一轮结束后执行的本会话交接；blocked 为这一轮已结束、但 worktree 状态不允许交接（如 rebase 做到一半）的原因，处理好后自动交接'),
  nativeAgents: z.record(z.string(), z.object({
    attempt: z.number().int().positive(),
    engine: z.string().optional(),
    lastRound: z.number().int().positive().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
  })).optional().describe('本会话尝试链上各参与过且保留原生会话的 Agent 最近一次记录（含上次使用的模型与推理强度）'),
  pendingInputs: z.array(SessionInputSchema), approvals: z.array(StageApprovalSchema),
  queuedInputs: z.array(SessionQueuedInputSchema).optional().describe('输入框上方核心托管引导队列（支持编辑、撤回与一键引导）'),
  queuePausedReason: z.enum(['approval', 'error', 'interrupted', 'switch_pending', 'manual']).optional().describe('队列自动排空暂停原因'),
  midTurnInputCapability: z.enum(['native-steer', 'interrupt-redirect', 'queue-only']).optional().describe('当前会话引擎运行中引导能力分层'),
  rounds: z.array(SessionRoundSchema),
  systemEvents: z.array(SessionSystemEventSchema).optional(),
  fault: SessionFaultSchema.optional().describe('当前会话的网络/账号/限额等结构化故障摘要'),
  nativeSubagents: z.array(NativeSubagentRecordSchema).optional().describe('引擎原生子智能体运行态与进展汇总'),
}).meta({ id: 'Session' });
export const CockpitProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  workspaceDir: z.string().optional().describe('本机项目目录绝对路径'),
  pathExists: z.boolean().optional().describe('本机项目目录当前是否存在于磁盘'),
  isGitRepo: z.boolean().optional(),
  gitRoot: z.string().optional().describe('Git 仓库顶层目录路径（Monorepo 子目录项目与 workspaceDir 不同）'),
  relativeSubdir: z.string().optional().describe('项目相对 Git 仓库根的 POSIX 子目录路径'),
  currentBranch: z.string().optional(),
  headSha: z.string().optional(),
  branches: z.array(z.string()).optional(),
  remoteLabel: z.string().optional().describe('从本地 .git 自动只读探测并脱敏后的远端展示标识（如 github.com/owner/repo）'),
  origin: z.enum(['cockpit', 'config']).optional().describe('项目来源：cockpit（驾驶舱热添加）或 config（静态配置）'),
  customName: z.boolean().optional().describe('是否由用户自定义别名'),
  worktree: z.object({
    setupCommand: z.string().optional(),
    cleanupCommand: z.string().optional(),
  }).optional(),
  activeLocalCount: z.number().int().nonnegative().optional(),
  worktreeCount: z.number().int().nonnegative().optional(),
  legacyCleanupCount: z.number().int().nonnegative().optional(),
  accountPolicies: z.record(z.string(), z.object({
    projectId: z.string(),
    engine: z.string(),
    mode: z.enum(['inherit', 'pin', 'allowlist']),
    allowedAccountIds: z.array(z.string()),
    blockRelays: z.boolean(),
    updatedAt: z.string(),
  })).optional(),
}).meta({ id: 'CockpitProject' });

export const CockpitProjectsAddSchema = z.object({
  paths: z.array(z.string().trim().min(1, '目录路径不能为空').max(2048)).min(1, '请至少选择一个本地目录').max(50, '单次最多添加 50 个本地目录'),
}).strict().meta({ id: 'CockpitProjectsAdd' });

export const CockpitProjectAddItemResultSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'restored', 'existing', 'rejected']),
  project: CockpitProjectSchema.optional(),
  error: z.string().optional(),
}).meta({ id: 'CockpitProjectAddItemResult' });

export const CockpitProjectsAddResponseSchema = z.object({
  results: z.array(CockpitProjectAddItemResultSchema),
  projects: z.array(CockpitProjectSchema),
}).meta({ id: 'CockpitProjectsAddResponse' });

export const CockpitProjectInspectSchema = z.object({
  path: z.string().trim().min(1, '请填写目录路径').max(2048),
}).strict().meta({ id: 'CockpitProjectInspect' });

export const CockpitProjectInspectResultSchema = z.object({
  resolvedPath: z.string().optional(),
  exists: z.boolean(),
  isDirectory: z.boolean(),
  suggestedName: z.string().optional(),
  alreadyAdded: z.boolean(),
  existingProjectId: z.string().nullable(),
  hiddenProjectId: z.string().nullable(),
  rejectedReason: z.string().nullable(),
  git: z.object({
    isGitRepo: z.boolean(),
    gitRoot: z.string().optional(),
    relativeSubdir: z.string().optional(),
    currentBranch: z.string().optional(),
    remoteLabel: z.string().optional(),
  }).optional(),
}).meta({ id: 'CockpitProjectInspectResult' });

export const CockpitProjectAccountPolicySchema = z.object({
  mode: z.enum(['inherit', 'pin', 'allowlist']),
  allowedAccountIds: z.array(z.string().min(1)).max(50).optional(),
  blockRelays: z.boolean().optional(),
}).strict();

export const CockpitProjectPatchSchema = z.object({
  name: z.string().max(200).nullable().optional().describe('项目别名；传 null 或空串恢复目录默认名'),
  workspaceDir: z.string().trim().min(1).max(2048).optional().describe('重新定位的本机目录路径'),
  worktree: z.object({
    setupCommand: z.string().max(2_000).nullable().optional(),
    cleanupCommand: z.string().max(2_000).nullable().optional(),
  }).strict().optional(),
  accountPolicies: z.object({
    'claude-code': CockpitProjectAccountPolicySchema.optional(),
    codex: CockpitProjectAccountPolicySchema.optional(),
    agy: CockpitProjectAccountPolicySchema.optional(),
  }).strict().optional().describe('项目级各引擎账号白名单与禁中转策略（AP-06）'),
}).strict().meta({ id: 'CockpitProjectPatch' });

export const CockpitProjectPatchResponseSchema = z.object({
  project: CockpitProjectSchema,
  projects: z.array(CockpitProjectSchema),
}).meta({ id: 'CockpitProjectPatchResponse' });

export const CockpitProjectsOrderSchema = z.object({
  projectIds: z.array(z.string().min(1)).max(500),
}).strict().meta({ id: 'CockpitProjectsOrder' });

export const CockpitProjectsOrderResponseSchema = z.object({
  projects: z.array(CockpitProjectSchema),
}).meta({ id: 'CockpitProjectsOrderResponse' });

export const CockpitProjectRemoveSchema = z.object({
  dryRun: z.boolean().optional().describe('仅执行移除前安全守卫预检，不写入移除状态'),
  worktreeAction: z.enum(['unload', 'keep']).optional().describe('存在未合入挂载 Worktree 时的处理：unload（冻结快照释放磁盘后移除）或 keep（保留目录仅隐藏）'),
}).strict().meta({ id: 'CockpitProjectRemove' });

export const CockpitProjectRemoveResponseSchema = z.object({
  removed: z.boolean(),
  projectId: z.string(),
  blocked: z.boolean().optional(),
  reason: z.enum(['active_sessions', 'external_worktree']).optional(),
  requiresConfirmation: z.boolean().optional(),
  activeSessions: z.array(z.object({
    workItemId: z.string(),
    title: z.string(),
    status: z.string(),
  })).optional(),
  dirtyWorktrees: z.array(z.object({
    workItemId: z.string(),
    title: z.string(),
    worktree: z.string(),
    changeKind: z.enum(['dirty', 'unmerged', 'clean', 'merged']),
    dirtyFiles: z.number().int().nonnegative(),
    unmergedCommits: z.number().int().nonnegative(),
    externalProcess: z.boolean(),
  })).optional(),
  unloadedWorktrees: z.number().int().nonnegative().optional(),
  projects: z.array(CockpitProjectSchema).optional(),
}).meta({ id: 'CockpitProjectRemoveResponse' });
export const CockpitSessionItemSchema = z.object({
  workItem: WorkItemSchema,
  stage: StageTaskSchema,
  session: SessionSchema,
  actorLabels: z.record(z.string(), z.string()).optional().describe('该会话轮次输入涉及的设备 actor 最小显示名映射（mobile:* / desktop:* -> deviceName）'),
}).meta({ id: 'CockpitSessionItem' });

export const DelegationDetailResponseSchema = z.object({
  attempts: z.array(DelegationRecordSchema).optional(), controls: z.array(z.record(z.string(), z.unknown())).optional(),
  chainSummary: ChainExecutionSummarySchema.optional(),
  delegation: DelegationRecordSchema,
  workItem: WorkItemSchema,
  stage: StageTaskSchema,
  session: SessionSchema,
}).meta({ id: 'DelegationDetailResponse' });

export const DelegationActionResponseSchema = z.object({
  delegation: DelegationRecordSchema,
  collaboration: SessionCollaborationStateSchema,
}).meta({ id: 'DelegationActionResponse' });

export const CockpitSchema = z.object({
  available: z.boolean(), reason: z.string().optional(),
  sessionStream: z.boolean().optional().describe('是否支持按激活会话订阅 SSE 增量流（/api/v1/cockpit/sessions/:stageId/stream）'),
  project: CockpitProjectSchema.optional().describe('默认项目；与 projects 里同 id 的一项相同，保留给只认单项目的旧桌面端'),
  defaultProjectId: z.string().optional().describe('默认项目 id（local.projectId，省略时为第一个本机项目）'),
  projects: z.array(CockpitProjectSchema).optional().describe('驾驶舱纳入的全部本机项目：默认项目置顶，其余按配置顺序'),
  agents: z.array(z.object({
    id: z.string(), name: z.string(), engine: z.string(),
    permissionMode: z.enum(COCKPIT_PERMISSION_MODES).optional(),
    projectIds: z.array(z.string()).optional().describe('这个 Agent 有研发准入的驾驶舱项目，按 projects 的顺序'),
    defaultModel: z.string().optional(),
    models: z.array(SessionModelOptionSchema).optional(),
    allowCustomModel: z.boolean().optional(),
  })),
  todayInterventions: InterventionCountsSchema,
  engines: z.array(CockpitEngineStatusSchema).optional(),
  collaborationDefault: SessionCollaborationPolicySchema.optional(),
  collaborationProjectDefaults: z.record(z.string(), SessionCollaborationPolicySchema).optional(),
  items: z.array(CockpitSessionItemSchema),
  latestEventSeq: z.number().int().nonnegative().optional().describe('快照生成时刻的核心全局事件序号，供远端桌面初始化 SSE 游标'),
  actorLabels: z.record(z.string(), z.string()).optional().describe('各会话轮次输入涉及的设备 actor 最小显示名映射（mobile:* / desktop:* -> deviceName）'),
}).meta({ id: 'Cockpit' });

/** 审批规则的一条代办（大厅 L7）：命中的条件、证据快照，以及登记 / 执行 / 撤销 / 跳过 */
export const PolicyActionSchema = z.object({
  id: z.string(), projectId: z.string(), workItemId: z.string(),
  rule: z.enum(['clarification', 'merge-low-risk', 'escalation-known-host', 'blocked-retry']),
  objectKey: z.string().describe('对象及其版本：同一对象同一版本只代办一次'),
  action: z.enum(['approve-gate', 'approve-escalation', 'retry', 'answer']), targetId: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
  conditions: z.array(z.string()).describe('命中的条件'), evidence: z.record(z.string(), z.unknown()).describe('登记时的证据快照'),
  status: z.enum(['scheduled', 'done', 'revoked', 'skipped']).describe('scheduled：到 executeAt 再核对一次才执行，期间可撤销'),
  executeAt: z.string(), reason: z.string().optional().describe('跳过或撤销的原因'),
  createdAt: z.string(), decidedAt: z.string().optional(), decidedBy: z.string().optional(),
}).meta({ id: 'PolicyAction' });

/** 打开或关闭某个项目的一条审批规则 */
export const PolicySetSchema = z.object({
  projectId: z.string().min(1), rule: z.string().min(1), enabled: z.boolean(),
}).strict().meta({ id: 'PolicySet' });

/** 审批规则：规则表（含不能打开与锁定的类别）、各项目开关、最近的代办 */
export const PoliciesSchema = z.object({
  catalog: z.array(z.object({ category: z.string(), rule: z.string().optional(), locked: z.boolean().optional(), condition: z.string() })),
  policies: z.array(z.object({ projectId: z.string(), rule: z.string(), enabled: z.boolean(), updatedAt: z.string().optional(), updatedBy: z.string().optional() })),
  actions: z.array(PolicyActionSchema),
}).meta({ id: 'Policies' });

/** SSE 事件：payload 为变更后的完整实体；stage_task.updated 按「有则更新、无则插入」处理 */
export const TaskEventSchema = z.discriminatedUnion('type', [
  z.object({ seq:z.number().int(), type:z.literal('cockpit.engines.updated'), createdAt:z.string(), payload:z.object({action:z.string(),engines:z.array(z.string())}) }),
  z.object({ seq:z.number().int(), type:z.literal('cockpit.accounts.updated'), createdAt:z.string(), payload:z.object({action:z.string(),engines:z.array(z.string()),accountIds:z.array(z.string())}) }),
  z.object({ seq:z.number().int(), type:z.literal('coordination.updated'), createdAt:z.string(), payload:z.object({conversationId:z.string()}) }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.created'), createdAt: z.string(), payload: z.object({ workItem: WorkItemSchema, stages: z.array(StageTaskSchema) }) }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.updated'), createdAt: z.string(), payload: z.object({ workItem: WorkItemSchema, collaborationOnly: z.boolean().optional(), actor: z.string().optional() }) }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.updated'), createdAt: z.string(), payload: z.object({ stageTask: StageTaskSchema, route: z.object({provider:z.string(),model:z.string(),engine:z.string(),connectionId:z.string().optional()}).optional() }) }),
  z.object({ seq: z.number().int(), type: z.literal('escalation.updated'), createdAt: z.string(), payload: z.object({ escalation: EscalationSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('gate.updated'), createdAt: z.string(), payload: z.object({ gate: GateApprovalSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('artifact.updated'), createdAt: z.string(), payload: z.object({ artifact: ProductArtifactSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('discussion.updated'), createdAt: z.string(), payload: z.object({ message: DiscussionMessageSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('project_discussion.updated'), createdAt: z.string(), payload: z.object({ message: ProjectDiscussionMessageSchema }) }),
  z.object({seq:z.number().int(),type:z.literal('project_suggestion.updated'),createdAt:z.string(),payload:z.object({suggestion:ProjectSuggestionSchema})}),
  z.object({ seq: z.number().int(), type: z.literal('project_plan.updated'), createdAt: z.string(), payload: z.object({ plan:ProjectPlanSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('candidate.updated'), createdAt: z.string(), payload: z.object({ candidate: IssueCandidateSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.archived'), createdAt: z.string(), payload: z.object({ workItemId: z.string(), archived: z.boolean(), actor: z.string() })
    .describe('归档或取消归档任务；工作项本身的变化另见 work_item.updated') }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.deleted'), createdAt: z.string(), payload: z.object({ workItemId: z.string(), actor: z.string() })
    .describe('删除驾驶舱会话工作项；桌面端看板据此移除') }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.controlled'), createdAt: z.string(), payload: z.object({ workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), action: z.enum(['retry', 'stop', 'resume', 'switch']), actor: z.string(), note: z.string().optional(), oldAgentId: z.string().optional(), newAgentId: z.string().optional(), route: z.object({provider:z.string(),model:z.string(),engine:z.string(),connectionId:z.string().optional()}).optional() }) }),
  z.object({ seq: z.number().int(), type: z.literal('intake.updated'), createdAt: z.string(), payload: z.object({ intake: IntakeStateSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.instruction'), createdAt: z.string(), payload: z.object({ instruction: WorkItemInstructionSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('work_item.relation'), createdAt: z.string(), payload: z.object({ relation: WorkItemRelationSchema }) }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.stale_result'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(),
    outcome: z.enum(['completed', 'failed', 'needs_attention', 'rework', 'released']), detail: z.string().optional(),
  }).describe('被运行中纠正取代的旧尝试迟到的结果：只留作历史证据，不推进工作项') }),
  z.object({ seq: z.number().int(), type: z.literal('setup.billing_changed'), createdAt: z.string(), payload: z.object({
    actor: z.string(), scope: z.enum(['connection', 'project']), id: z.string(),
    from: z.union([z.enum(['metered', 'subscription']), z.boolean()]).nullable(), to: z.union([z.enum(['metered', 'subscription']), z.boolean()]),
    affectedAgents: z.array(z.string()), affectedProjects: z.array(z.string()) }).describe('D20 时期的计费变更审计；D21 起不再产生，保留以读取历史事件') }),
  z.object({ seq: z.number().int(), type: z.literal('attempt.usage_alert'), createdAt: z.string(), payload: z.object({
    projectId: z.string(), workItemId: z.string().optional(), stageId: z.string(), attempt: z.number().int(),
    costUsd: z.number(), tokens: z.number().int(), unpricedCalls: z.number().int(), reason: z.string() })
    .describe('执行异常提醒（D21）：单次尝试的用量超过阈值；只提醒，不中止执行') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.input'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), inputSeq: z.number().int(), body: z.string(), actor: z.string() })
    .describe('人在执行中补充的消息（PC-07 第一片）：写进了这次尝试的控制目录，送达见阶段活动的 input.sent') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.takeover'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), action: z.enum(['taken', 'interrupted', 'handed_back', 'cancelled']), actor: z.string(),
    inputSeq: z.number().int().optional(), snapshot: TakeoverSnapshotSchema.optional(), reason: z.string().optional(),
    resumedFrom: z.number().int().optional().describe('接着第几次尝试的会话重新执行时，认领即接管（PC-07 第五片）') })
    .describe('人直接接管一次执行的每一步（PC-07 第二片）：接管、打断这一步（inputSeq 为控制请求的输入序号）、交还（snapshot 为核对过的现场）、接管没有生效（reason）') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.approval'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), requestId: z.string(), tool: z.string(), detail: z.string(), scope: z.literal('turn').optional(), allowed: z.boolean(), actor: z.string(), inputSeq: z.number().int() })
    .describe('接管的人对一次工具调用的审批（PC-07 第三片）：允许这一次或拒绝；无人接管时核心按白名单拒绝的不记') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.permission_mode'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), from: z.enum(COCKPIT_PERMISSION_MODES), to: z.enum(COCKPIT_PERMISSION_MODES), inputSeq: z.number().int().optional().describe('有即时协议请求时为输入序号；Codex 在下一轮应用模式，无即时请求'), actor: z.string() })
    .describe('驾驶舱会话的权限模式变更；不计入人工介入') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.model'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), from: z.string().optional(), to: z.string(),
    inputSeq: z.number().int().optional().describe('有即时协议请求时为输入序号；Codex 在下一轮应用模型，无即时请求'), actor: z.string() })
    .describe('驾驶舱会话的模型变更；不计入人工介入') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.effort'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), from: z.string().optional(), to: z.string(),
    inputSeq: z.number().int().optional().describe('有即时协议请求时为输入序号；Codex 在下一轮应用思考强度，无即时请求'), actor: z.string() })
    .describe('驾驶舱会话的思考强度变更；不计入人工介入') }),
  z.object({ seq: z.number().int(), type: z.literal('stage_task.service_tier'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), from: z.string().optional(), to: z.string(),
    inputSeq: z.number().int().optional().describe('有即时协议请求时为输入序号；Codex 在下一轮应用速度档位，无即时请求'), actor: z.string() })
    .describe('驾驶舱会话的速度档位变更；不计入人工介入') }),
  z.object({ seq: z.number().int(), type: z.literal('intervention.recorded'), createdAt: z.string(), payload: z.object({ intervention: InterventionSchema })
    .describe('驾驶舱人工介入记录；可从独立统计表重算') }),
  z.object({ seq: z.number().int(), type: z.literal('policy_action.updated'), createdAt: z.string(), payload: z.object({ action: PolicyActionSchema })
    .describe('审批规则的代办（大厅 L7）：登记待执行、执行、撤销或跳过') }),
  z.object({ seq: z.number().int(), type: z.literal('attempt.machine'), createdAt: z.string(), payload: z.object({
    workItemId: z.string(), stageId: z.string(), attempt: z.number().int(), machineId: z.string(), machineName: z.string(),
    action: z.enum(['assigned', 'result', 'voided']), reason: z.string().optional() })
    .describe('执行尝试在远端机器上的经过（D24）：派给机器、收下结果，或因失联、吊销、中止而作废') }),
  z.object({ seq: z.number().int(), type: z.literal('collaboration_defaults.updated'), createdAt: z.string(), payload: z.object({
    scope: z.enum(['global', 'project']), projectId: z.string().optional(), actor: z.string().optional() })
    .describe('自主协作全局或项目默认策略变更审计与通知事件') }),
]).meta({ id: 'TaskEvent' });

/** 某个工作项最近 2000 条事件，按序号升序排列；用于任务详情的时间线 */
export const WorkItemEventsSchema = z.object({
  events: z.array(TaskEventSchema),
  truncated: z.boolean().describe('较早的事件已清理或超出最近 2000 条，时间线开头不完整'),
}).meta({ id: 'WorkItemEvents' });

/** SSE sync 水位事件：设备令牌过滤掉工厂事件后下发，用于安全推进 Last-Event-ID（同时兼容 TaskEvent 顶层字段形状） */
export const SyncEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: z.literal('sync'),
  createdAt: z.string(),
  payload: z.object({ seq: z.number().int().nonnegative() }),
}).meta({ id: 'SyncEvent' });

/** SSE reset 事件：无法补发时发送，客户端应重新拉取快照 */
export const ResetEventSchema = z.object({
  reason: z.enum(['gap', 'ahead']).describe('gap：所需事件已被清理；ahead：序号超过核心的最新序号（数据库被重置）'),
  latestSeq: z.number().int(),
}).meta({ id: 'ResetEvent' });

/** 归档或取消归档已结束的任务（一次最多 500 个） */
export const WorkItemArchiveSchema = z.object({
  ids: z.array(z.string().min(1).max(100)).min(1).max(500),
  archived: z.boolean().describe('true 归档，false 取消归档'),
}).meta({ id: 'WorkItemArchive' });

/** 归档结果：实际变化的任务，以及没有变化的任务与原因 */
export const WorkItemArchiveResultSchema = z.object({
  changed: z.array(WorkItemSchema),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
}).meta({ id: 'WorkItemArchiveResult' });

/** 驾驶舱会话随时归档或取消归档 */
export const SessionArchiveSchema = z.object({
  archived: z.boolean().describe('true 归档（运行中时同步停止进程），false 取消归档'),
}).strict().meta({ id: 'SessionArchive' });

export const SessionArchiveResultSchema = z.object({
  workItem: WorkItemSchema,
  changed: z.boolean(),
  worktreeUnloaded: z.boolean().optional(),
  snapshotSaved: z.boolean().optional(),
  worktreeSkippedReason: z.string().optional(),
  hookError: z.string().optional(),
}).meta({ id: 'SessionArchiveResult' });

export const SessionWorktreeUnloadResultSchema = z.object({
  unloaded: z.boolean(),
  alreadyUnloaded: z.boolean().optional(),
  snapshotSaved: z.boolean(),
  archiveRef: z.string().optional(),
  branchRemoved: z.boolean(),
  skippedReason: z.string().optional(),
  hookError: z.string().optional(),
}).meta({ id: 'SessionWorktreeUnloadResult' });

export const SessionWorktreeRehydrateResultSchema = z.object({
  rehydrated: z.boolean(),
  alreadyMounted: z.boolean().optional(),
  worktree: z.string(),
  branch: z.string().optional(),
  restoredDirty: z.boolean().optional(),
  archivePreserved: z.boolean().optional(),
  warning: z.string().optional(),
  hookError: z.string().optional(),
}).meta({ id: 'SessionWorktreeRehydrateResult' });

export const SessionWorktreePinSchema = z.object({
  pinned: z.boolean().describe('true 锁定 Worktree（豁免后台上限自动清理），false 取消锁定'),
}).strict().meta({ id: 'SessionWorktreePin' });

export const SessionWorktreePinResultSchema = z.object({
  workItem: WorkItemSchema,
  pinned: z.boolean(),
  changed: z.boolean(),
}).meta({ id: 'SessionWorktreePinResult' });

export const SessionWorktreeApplyResultSchema = z.object({
  applied: z.boolean(),
  conflict: z.boolean().optional(),
  files: z.array(z.string()),
  appliedAt: z.string().optional(),
  appliedToHead: z.string().optional(),
  usedThreeWay: z.boolean().optional(),
  reason: z.string().optional(),
  message: z.string().optional(),
  error: z.string().optional(),
}).meta({ id: 'SessionWorktreeApplyResult' });

export const SessionWorktreeBranchSchema = z.object({
  name: z.string().trim().min(1, '分支名称不能为空').max(200, '分支名称过长').describe('要创建的本地 Git 分支名'),
}).strict().meta({ id: 'SessionWorktreeBranch' });

export const SessionWorktreeBranchResultSchema = z.object({
  created: z.boolean(),
  branch: z.string(),
  commit: z.string(),
  wipCommitCreated: z.boolean(),
}).meta({ id: 'SessionWorktreeBranchResult' });

export const SessionWorktreeDiscardSnapshotResultSchema = z.object({
  discarded: z.boolean(),
  ref: z.string().optional(),
}).meta({ id: 'SessionWorktreeDiscardSnapshotResult' });

export const WorktreeSettingsPatchSchema = z.object({
  autoCleanup: z.boolean().optional().describe('是否启用后台全局上限自动快照卸载'),
  maxRetained: z.number().int().min(0).max(200).optional().describe('全局保留最近活跃托管 Worktree 上限；0 表示关闭淘汰'),
}).strict().refine(
  input => input.autoCleanup !== undefined || input.maxRetained !== undefined,
  { message: '至少需要提供 autoCleanup 或 maxRetained 中的一项' },
).meta({ id: 'WorktreeSettingsPatch' });

export const WorktreeSettingsSchema = z.object({
  autoCleanup: z.boolean(),
  maxRetained: z.number().int().min(0).max(200),
  worktreeDir: z.string(),
  mountedCount: z.number().int().min(0),
  evicted: z.array(z.string()).optional(),
}).meta({ id: 'WorktreeSettings' });

export const WorktreeInventoryKindSchema = z.enum(['active', 'legacy_flat', 'orphan', 'legacy_branch']);
export const WorktreeInventoryItemSchema = z.object({
  id: z.string(),
  kind: WorktreeInventoryKindSchema,
  projectId: z.string().optional(),
  projectName: z.string().optional(),
  workItemId: z.string().optional(),
  title: z.string().optional(),
  path: z.string().optional(),
  branch: z.string().optional(),
  userBranch: z.string().optional(),
  changeStatus: WorktreeChangeStatusSchema,
  sizeBytes: z.number().int().nonnegative().optional(),
  pinned: z.boolean().optional(),
  liveProcess: z.boolean().optional(),
  externalProcess: z.boolean().optional(),
  safeDefault: z.boolean(),
  reason: z.string().optional(),
}).meta({ id: 'WorktreeInventoryItem' });

export const WorktreeInventoryResponseSchema = z.object({
  settings: WorktreeSettingsSchema,
  items: z.array(WorktreeInventoryItemSchema),
}).meta({ id: 'WorktreeInventoryResponse' });

export const WorktreeCleanupTargetSchema = z.object({
  kind: WorktreeInventoryKindSchema,
  projectId: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  workItemId: z.string().min(1).optional(),
}).strict();

export const WorktreeCleanupRequestSchema = z.object({
  targets: z.array(WorktreeCleanupTargetSchema).min(1, '请至少选择一项要清理的目标').max(200),
  forceDirty: z.boolean().default(false).describe('true 表示允许清理含未提交改动或未合并提交的条目'),
}).strict().meta({ id: 'WorktreeCleanupRequest' });

export const WorktreeCleanupResultSchema = z.object({
  cleaned: z.array(z.object({
    kind: WorktreeInventoryKindSchema,
    projectId: z.string().optional(),
    path: z.string().optional(),
    branch: z.string().optional(),
    workItemId: z.string().optional(),
    freedBytes: z.number().int().nonnegative(),
  })),
  skipped: z.array(z.object({
    kind: WorktreeInventoryKindSchema,
    projectId: z.string().optional(),
    path: z.string().optional(),
    branch: z.string().optional(),
    workItemId: z.string().optional(),
    reason: z.string(),
  })),
  freedBytes: z.number().int().nonnegative(),
}).meta({ id: 'WorktreeCleanupResult' });

export const ProcessParkReasonSchema = z.enum(['idle', 'account_changed', 'manual', 'lru', 'version_changed', 'config_changed']);

export const ProcessPolicySettingsSchema = z.object({
  idleTimeoutMs: z.number().int().min(0).max(86_400_000).describe('三引擎统一空闲休眠时长（毫秒）；0 表示关闭定时休眠'),
  maxIdleHotProcesses: z.number().int().min(0).max(50).describe('全局空闲热进程保留上限（三引擎合并计数）；0 表示不限'),
  autoRetireOutdatedCodex: z.boolean().describe('检测到本机 Codex 升级后是否自动回收旧版常驻进程'),
  goalLongRunRemindMinutes: z.number().int().min(0).max(1440).describe('Claude/agy 目标模式长时运行软提醒阈值（分钟）；0 表示关闭'),
  delegationLongRunRemindMinutes: z.number().int().min(0).max(1440).optional().describe('协作子任务长时运行软提醒阈值（分钟）；0 表示关闭'),
}).meta({ id: 'ProcessPolicySettings' });

export const ProcessPolicyPatchSchema = z.object({
  idleTimeoutMs: z.number().int().min(0).max(86_400_000).optional(),
  maxIdleHotProcesses: z.number().int().min(0).max(50).optional(),
  autoRetireOutdatedCodex: z.boolean().optional(),
  goalLongRunRemindMinutes: z.number().int().min(0).max(1440).optional(),
  delegationLongRunRemindMinutes: z.number().int().min(0).max(1440).optional(),
}).strict().refine(
  input => input.idleTimeoutMs !== undefined
    || input.maxIdleHotProcesses !== undefined
    || input.autoRetireOutdatedCodex !== undefined
    || input.goalLongRunRemindMinutes !== undefined
    || input.delegationLongRunRemindMinutes !== undefined,
  { message: '至少需要提供一项进程治理策略参数' },
).meta({ id: 'ProcessPolicyPatch' });

export const ProcessPolicyUpdateResponseSchema = ProcessPolicySettingsSchema.extend({
  evicted: z.array(z.string()).describe('本次保存后因超出热进程上限立即休眠的工作项 id'),
  retiredOutdated: z.number().int().nonnegative().describe('本次保存后立即通知回收的旧版 Codex 进程数'),
}).meta({ id: 'ProcessPolicyUpdateResponse' });

export const ProcessInventoryItemSchema = z.object({
  workItemId: z.string(),
  stageId: z.string(),
  attempt: z.number().int().positive(),
  title: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  agentId: z.string().optional(),
  engine: z.string(),
  kind: z.enum(['managed', 'elsewhere']),
  state: z.enum(['running', 'idle', 'retiring', 'elsewhere']),
  relayPid: z.number().int().positive().optional(),
  cliPid: z.number().int().positive().optional(),
  cliVersion: z.string().optional(),
  latestVersion: z.string().optional(),
  outdated: z.boolean().optional(),
  startedAt: z.string().optional(),
  lastActivityAt: z.string().optional(),
  idleMs: z.number().int().nonnegative().optional(),
  canPark: z.boolean(),
  parkBlockReason: z.string().optional(),
  retireAfterTurn: z.boolean().optional(),
  retireReason: ProcessParkReasonSchema.optional(),
}).meta({ id: 'ProcessInventoryItem' });

export const ProcessInventorySummarySchema = z.object({
  totalLive: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  idle: z.number().int().nonnegative(),
  outdated: z.number().int().nonnegative(),
  elsewhere: z.number().int().nonnegative(),
  hibernated: z.number().int().nonnegative(),
  byEngine: z.object({
    codex: z.number().int().nonnegative(),
    'claude-code': z.number().int().nonnegative(),
    agy: z.number().int().nonnegative(),
  }),
}).meta({ id: 'ProcessInventorySummary' });

export const ProcessInventoryResponseSchema = z.object({
  settings: ProcessPolicySettingsSchema,
  summary: ProcessInventorySummarySchema,
  items: z.array(ProcessInventoryItemSchema),
}).meta({ id: 'ProcessInventoryResponse' });

export const SessionParkRequestSchema = z.object({
  deferIfBusy: z.boolean().optional().describe('true 时若当前轮次正在运行，则登记本轮结束后自动休眠释放'),
}).strict().meta({ id: 'SessionParkRequest' });

export const SessionParkResultSchema = z.object({
  parked: z.boolean(),
  pending: z.boolean(),
  alreadyParked: z.boolean().optional(),
  reason: z.string().optional(),
}).meta({ id: 'SessionParkResult' });

export const ParkIdleProcessesResultSchema = z.object({
  parked: z.array(z.object({
    workItemId: z.string(),
    stageId: z.string(),
    title: z.string(),
    engine: z.string(),
  })),
  skipped: z.array(z.object({
    workItemId: z.string(),
    stageId: z.string(),
    title: z.string(),
    engine: z.string(),
    reason: z.string(),
  })),
}).meta({ id: 'ParkIdleProcessesResult' });

/** 删除驾驶舱会话前的预检信息（运行状态、外部终端、worktree 脏改动、未合并提交与已卸载归档快照） */
export const SessionDeletePreviewSchema = z.object({
  workItemId: z.string(),
  title: z.string(),
  workspaceMode: SessionWorkspaceModeSchema.optional(),
  running: z.boolean(),
  liveProcess: z.boolean(),
  elsewhere: z.boolean(),
  externalProcess: z.boolean(),
  childHandoffs: z.number().int(),
  worktree: z.object({
    path: z.string(),
    branch: z.string().optional(),
    exists: z.boolean(),
    branchExists: z.boolean(),
    dirty: z.boolean(),
    dirtyFiles: z.number().int(),
    unmergedCommits: z.number().int(),
    hasChanges: z.boolean(),
    defaultRemove: z.boolean(),
    reason: z.string().optional(),
  }).optional(),
  archivedSnapshot: z.object({
    ref: z.string(),
    dirty: z.boolean(),
    dirtyFiles: z.number().int(),
    unmergedCommits: z.number().int(),
    hasChanges: z.boolean(),
  }).optional(),
}).meta({ id: 'SessionDeletePreview' });

/** 删除驾驶舱会话请求 */
export const SessionDeleteSchema = z.object({
  removeWorktree: z.boolean().default(false).describe('是否同时清理本机 worktree 与 agent-os/* 分支'),
}).strict().meta({ id: 'SessionDelete' });

export const SessionDeleteResultSchema = z.object({
  deleted: z.boolean(),
  workItemId: z.string(),
  worktreeRemoved: z.boolean(),
  branchRemoved: z.boolean(),
}).meta({ id: 'SessionDeleteResult' });

/** 远端机器的设置（D24）：名称、最大并发与可执行的项目（null 或不填表示全部项目） */
export const MachineSettingsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  maxConcurrency: z.number().int().min(1).max(32),
  projects: z.array(z.string().min(1)).max(200).nullable().optional(),
}).meta({ id: 'MachineSettings' });

/** 远端机器（不含凭证） */
export const MachineSchema = z.object({
  id: z.string(), name: z.string(), maxConcurrency: z.number().int(), projects: z.array(z.string()).optional(),
  createdAt: z.string(), revokedAt: z.string().optional(), lastSeenAt: z.string().optional(),
  status: z.object({ ready: z.boolean(), reason: z.string().optional(), version: z.string().optional(), platform: z.string().optional() }).optional()
    .describe('守护进程最近一次自检：Docker 与 Worker 镜像是否可用'),
  online: z.boolean().describe('未吊销、最近联络在租约时长内且自检通过'),
  running: z.array(z.object({ stageId: z.string(), workItemId: z.string(), attempt: z.number().int() })),
}).meta({ id: 'Machine' });

export const MachinesSchema = z.object({
  enabled: z.boolean().describe('核心是否配置了 Worker 入口并使用 Docker 执行器'),
  entryUrl: z.string().optional().describe('守护进程连核心用的地址'),
  machines: z.array(MachineSchema),
}).meta({ id: 'Machines' });

/** 一次性加入码：只返回这一次 */
export const JoinCodeSchema = z.object({
  code: z.string(), expiresAt: z.string(), command: z.string().describe('在远端机器上运行的加入命令'),
}).meta({ id: 'JoinCode' });

export const CoordinationConversationSchema = CoordinationConversationInput.extend({id:z.string(),createdAt:z.string()}).meta({id:'CoordinationConversation'});
export const CoordinationPostSchema = CoordinationMessageInput.meta({id:'CoordinationPost'});
export const CoordinationCreateSchema = CoordinationConversationInput.meta({id:'CoordinationCreate'});
export const CoordinationMessageSchema = CoordinationMessageInput.extend({clientKey:z.string(),body:z.string(),id:z.string(),seq:z.number().int(),conversationId:z.string(),role:z.enum(['admin','agent','system']),status:z.enum(['queued','processing','replied','failed']),actor:z.string(),error:z.string().optional(),
  label:z.enum(['urge','context','approval','intervention','other']).optional().describe('介入标签：催办、背景转述、审批、故障介入、其他'),labelSource:z.enum(['auto','admin']).optional(),
  replyTo:z.object({messageId:z.string(),createdAt:z.string(),excerpt:z.string()}).optional().describe('回复对应的原消息：只在两者之间隔着管理员的其他消息时给出（#151）'),createdAt:z.string()}).meta({id:'CoordinationMessage'});
/** 后台跟进（PC-05）：关联任务失败或待人处理时，协调 Agent 只读地给出原因、证据与推荐 */
export const CoordinationFollowupSchema = z.object({ id:z.string(), conversationId:z.string(), objectKey:z.string(), workItemId:z.string(), trigger:z.enum(['failed','needs_attention']),
  status:z.enum(['queued','processing','done','failed','merged']), error:z.string().optional(), createdAt:z.string(), updatedAt:z.string() }).meta({id:'CoordinationFollowup'});
export const CoordinationStatusSchema = z.object({
  paused: z.object({ at:z.string(), by:z.string(), reason:z.string().optional() }).optional().describe('暂停中：不调用协调模型、不回流，用户消息照常排队；任务中心照常运行'),
  processing: z.object({ kind:z.enum(['message','followup']), id:z.string(), conversationId:z.string(), workItemId:z.string().optional() }).optional(),
  queued: z.object({ messages:z.number().int(), followups:z.number().int() }),
  failed: z.object({ messages:z.array(z.object({ id:z.string(), conversationId:z.string(), error:z.string().optional(), createdAt:z.string() })), followups:z.array(CoordinationFollowupSchema) }),
}).meta({id:'CoordinationStatus'});
/** 总管的提议卡：管理员确认后才执行写动作（大厅 L3） */
export const CoordinationProposalSchema = z.object({
  id:z.string(), conversationId:z.string(), messageId:z.string().describe('提出它的那条管理员消息'),
  kind:z.enum(['publish','instruct','relate']), input:CoordinationActionInput, summary:z.string().describe('卡片上写明会做什么'),
  status:z.enum(['proposed','confirmed','declined','failed']),
  result:z.object({workItemId:z.string().optional(),instructionId:z.string().optional(),relationId:z.string().optional()}).optional(),
  error:z.string().optional().describe('确认时业务校验不通过的原因'),
  createdAt:z.string(), decidedAt:z.string().optional(), decidedBy:z.string().optional(),
}).meta({id:'CoordinationProposal'});
/** 总管对一组待决定事项的处理建议（大厅 L4）：只是建议，决定仍由管理员在原入口作出 */
export const CoordinationAdviceSchema = z.object({
  group:z.enum(['merge-ready','merge','release','plan','clarification','escalation']),
  objects:z.array(z.string()).describe('组里当前的事项（对象键，含版本）'),
  status:z.enum(['queued','processing','done','failed']),
  fresh:z.boolean().describe('false：组里的事项或版本在建议写好之后变了，总管还没看过最新版本'),
  text:z.string().optional().describe('一句话建议'), basis:z.array(z.string()).optional().describe('依据'),
  order:z.array(z.string()).optional().describe('建议的处理顺序（合并组为门禁 id）'),
  approve:z.array(z.string()).optional().describe('方案组：建议直接批准的方案（方案门禁 id 或项目方案 id）'),
  error:z.string().optional(), updatedAt:z.string(),
}).meta({id:'CoordinationAdvice'});
export const CoordinationIndexSchema = z.object({
  mainId:z.string().optional().describe('总管对话（常驻、覆盖协调 Agent 获准的全部项目）；其余对话是只读的历史对话'),
  conversations:z.array(CoordinationConversationSchema),
  agents:z.array(z.object({id:z.string(),role:z.string(),unavailable:z.string().optional(),projects:z.array(z.object({id:z.string(),name:z.string()}))})),
}).meta({id:'CoordinationIndex'});
export const CoordinationSnapshotSchema = z.object({
  conversation:CoordinationConversationSchema,messages:z.array(CoordinationMessageSchema),nextBefore:z.number().int().nullable(),seq:z.number().int(),
  actions:z.array(z.object({messageId:z.string(),kind:z.enum(['publish','plan','instruct','relate']),status:z.enum(['pending','done']),input:CoordinationActionInput,
    result:z.object({workItemId:z.string().optional(),planId:z.string().optional(),instructionId:z.string().optional(),relationId:z.string().optional()}).nullable()})),
  workItems:z.array(WorkItemSchema),
  plans:z.array(z.object({id:z.string(),projectId:z.string(),version:z.number().int(),status:z.enum(['pending','approved','rejected','changes_requested','superseded']),
    decisionNote:z.string().optional(),decidedAt:z.string().optional(),supersededBy:z.number().int().optional().describe('被取代时，取代它的新版本号'),
    workItems:z.array(z.object({id:z.string(),title:z.string()})).optional().describe('批准后创建的工作项')})).optional()
    .describe('对话提交过的项目方案的当前结果（#150）；旧核心不返回'),
  main:z.boolean().optional().describe('是否总管对话；有总管对话时其余对话只读'),
  proposals:z.array(CoordinationProposalSchema).optional().describe('总管的提议卡，按提出顺序'),
}).meta({id:'CoordinationSnapshot'});

/* ==================== 移动端伴侣接入与核心运行时控制契约（M-CORE-01 ~ M-CORE-05 / CR-01） ==================== */
export const CoreManagedBySchema = z.enum(['launchd', 'systemd', 'sidecar', 'docker', 'manual']).meta({ id: 'CoreManagedBy' });

export const CoreRuntimeMetaSchema = z.object({
  coreVersion: z.string(),
  schemaVersion: z.number().int().positive(),
  buildCommit: z.string().optional(),
  startedAt: z.string(),
  pid: z.number().int().positive(),
  managedBy: CoreManagedBySchema,
  canSelfRestart: z.boolean(),
  configRestartRequired: z.boolean(),
  codeUpdatePending: z.boolean(),
  diskCommit: z.string().optional(),
}).meta({ id: 'CoreRuntimeMeta' });

export const CoreRestartRequestSchema = z.object({
  force: z.boolean().optional(),
  reason: z.string().trim().max(120).optional(),
}).strict().meta({ id: 'CoreRestartRequest' });

export const CoreRestartResponseSchema = z.object({
  restarting: z.boolean(),
  previousPid: z.number().int().positive(),
  previousStartedAt: z.string(),
  managedBy: CoreManagedBySchema,
}).meta({ id: 'CoreRestartResponse' });

export const DevicePlatformSchema = z.enum(['ios', 'android', 'macos', 'other']).meta({ id: 'DevicePlatform' });
export const DeviceScopeSchema = z.enum(['mobile_cockpit', 'remote_desktop']).meta({ id: 'DeviceScope' });

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  protocolVersion: z.number().int().positive(),
  hostId: z.string().optional(),
  capabilities: z.object({
    mobilePairing: z.boolean(),
    keepAwake: z.boolean(),
    pushRelay: z.boolean(),
    collaborationV2: z.boolean().optional(),
    collaborationV3: z.boolean().optional(),
    collaborationDefaults: z.boolean().optional(),
    coreRestart: z.boolean().optional(),
    dynamicEngines: z.boolean().optional(),
    mcpCollaboration: z.boolean().optional(),
    multiHost: z.boolean().optional(),
    remoteDesktopPairing: z.boolean().optional(),
  }),
  runtime: CoreRuntimeMetaSchema.optional(),
}).meta({ id: 'HealthResponse' });

export const AuthWhoAmISchema = z.object({
  kind: z.enum(['admin', 'device']),
  scope: DeviceScopeSchema.optional(),
  actor: z.string(),
  deviceId: z.string().optional(),
  deviceName: z.string().optional(),
  platform: DevicePlatformSchema.optional(),
  hostId: z.string(),
  hostName: z.string(),
  remoteProjectAddAllowed: z.boolean().optional(),
  protocolVersion: z.number().int().positive(),
}).meta({ id: 'AuthWhoAmI' });

export const PairChallengeRequestSchema = z.object({
  endpointHint: z.string().trim().max(512).optional(),
  ttlSeconds: z.number().int().min(30).max(300).optional(),
  scope: DeviceScopeSchema.optional(),
}).strict().meta({ id: 'PairChallengeRequest' });

export const PairChallengeResponseSchema = z.object({
  challengeId: z.string(),
  code: z.string(),
  scope: DeviceScopeSchema,
  hostId: z.string(),
  hostName: z.string(),
  expiresAt: z.string(),
  ttlSeconds: z.number().int().positive(),
  endpoint: z.string(),
  qrPayload: z.string(),
  pairingBundle: z.string().optional(),
  tailscale: z.object({
    installed: z.boolean(),
    serveUrl: z.string().optional(),
    dnsName: z.string().optional(),
    warning: z.string().optional(),
  }),
}).meta({ id: 'PairChallengeResponse' });

export const PairRedeemRequestSchema = z.object({
  code: z.string().trim().min(6, '配对码长度不足').max(40, '配对码过长'),
  deviceName: z.string().trim().min(1, '设备名不能为空').max(80),
  platform: DevicePlatformSchema.default('ios'),
  scope: DeviceScopeSchema.optional(),
  appVersion: z.string().trim().max(40).optional(),
}).strict().meta({ id: 'PairRedeemRequest' });

export const PairRedeemResponseSchema = z.object({
  deviceId: z.string(),
  deviceName: z.string(),
  platform: DevicePlatformSchema,
  scope: DeviceScopeSchema,
  actor: z.string(),
  token: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  protocolVersion: z.number().int().positive(),
}).meta({ id: 'PairRedeemResponse' });

export const DeviceTokenViewSchema = z.object({
  deviceId: z.string(),
  deviceName: z.string(),
  platform: DevicePlatformSchema,
  scope: DeviceScopeSchema,
  appVersion: z.string(),
  actor: z.string(),
  createdAt: z.string(),
  lastSeenAt: z.string().optional(),
  revokedAt: z.string().optional(),
}).meta({ id: 'DeviceTokenView' });

export const PairChallengeStatusResponseSchema = z.object({
  challengeId: z.string(),
  scope: DeviceScopeSchema,
  status: z.enum(['pending', 'consumed', 'expired']),
  expiresAt: z.string(),
  consumedDevice: DeviceTokenViewSchema.optional(),
}).meta({ id: 'PairChallengeStatusResponse' });

export const DeviceListResponseSchema = z.object({
  devices: z.array(DeviceTokenViewSchema),
}).meta({ id: 'DeviceListResponse' });

export const HostIdentitySchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  customName: z.string(),
  osHostname: z.string(),
}).meta({ id: 'HostIdentity' });

export const HostIdentityPatchSchema = z.object({
  customName: z.string().max(40),
}).strict().meta({ id: 'HostIdentityPatch' });

export const RemoteHostPolicySchema = z.object({
  allowedProjectRoots: z.array(z.string()),
  permissionModeCap: z.enum(['default', 'auto']).nullable(),
}).meta({ id: 'RemoteHostPolicy' });

export const RemoteHostPolicyPatchSchema = z.object({
  allowedProjectRoots: z.array(z.string().max(2048)).max(32).optional(),
  permissionModeCap: z.enum(['default', 'auto']).nullable().optional(),
}).strict().meta({ id: 'RemoteHostPolicyPatch' });

export const HostSummaryResponseSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  protocolVersion: z.number().int().positive(),
  cockpitAvailable: z.boolean(),
  attentionCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  activeSessionCount: z.number().int().nonnegative(),
  keepAwakeActive: z.boolean(),
  acPower: z.boolean().nullable(),
  asOfSeq: z.number().int().nonnegative(),
}).meta({ id: 'HostSummaryResponse' });

export const HostKeepAwakeStatusSchema = z.object({
  supported: z.boolean(),
  enabled: z.boolean(),
  active: z.boolean(),
  pid: z.number().int().positive().optional(),
  acPower: z.boolean().nullable(),
}).meta({ id: 'HostKeepAwakeStatus' });

export const HostKeepAwakePatchSchema = z.object({
  enabled: z.boolean(),
}).strict().meta({ id: 'HostKeepAwakePatch' });

export const PushRelayProviderSchema = z.enum(['none', 'ntfy', 'bark', 'webhook']);

export const PushRelaySettingsSchema = z.object({
  provider: PushRelayProviderSchema,
  serverUrl: z.string(),
  topic: z.string(),
  hasSecret: z.boolean(),
  secretPreview: z.string(),
  redacted: z.boolean(),
  includeHostName: z.boolean(),
  suppressWhenDesktopActiveSeconds: z.number().int().min(0).max(600),
}).meta({ id: 'PushRelaySettings' });

export const PushRelayPatchSchema = z.object({
  provider: PushRelayProviderSchema.optional(),
  serverUrl: z.string().max(512).optional(),
  topic: z.string().max(128).optional(),
  secret: z.string().max(512).optional(),
  clearSecret: z.boolean().optional(),
  redacted: z.boolean().optional(),
  confirmFullPreview: z.boolean().optional(),
  includeHostName: z.boolean().optional(),
  suppressWhenDesktopActiveSeconds: z.number().int().min(0).max(600).optional(),
}).strict().meta({ id: 'PushRelayPatch' });

export const PushRelayTestResultSchema = z.object({
  ok: z.boolean(),
  outcome: z.enum(['sent', 'disabled', 'duplicate', 'suppressed_desktop_active', 'failed']),
  provider: PushRelayProviderSchema,
  status: z.number().int().optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
}).meta({ id: 'PushRelayTestResult' });

export const DesktopActivityRequestSchema = z.object({
  active: z.boolean().optional(),
}).strict().meta({ id: 'DesktopActivityRequest' });

/** 写入 components.schemas 的全部结构，顺序即文档中的顺序 */
const SCHEMAS = [
  CoreManagedBySchema, CoreRuntimeMetaSchema, CoreRestartRequestSchema, CoreRestartResponseSchema,
  DevicePlatformSchema, DeviceScopeSchema,
  HealthResponseSchema, AuthWhoAmISchema, PairChallengeRequestSchema, PairChallengeResponseSchema, PairChallengeStatusResponseSchema, PairRedeemRequestSchema, PairRedeemResponseSchema, DeviceTokenViewSchema, DeviceListResponseSchema, HostIdentitySchema, HostIdentityPatchSchema, RemoteHostPolicySchema, RemoteHostPolicyPatchSchema, HostSummaryResponseSchema, HostKeepAwakeStatusSchema, HostKeepAwakePatchSchema, PushRelaySettingsSchema, PushRelayPatchSchema, PushRelayTestResultSchema, DesktopActivityRequestSchema,
  CoordinationIndexSchema, CoordinationSnapshotSchema, CoordinationProposalSchema, CoordinationAdviceSchema, CoordinationFollowupSchema, CoordinationStatusSchema, CoordinationConversationSchema, CoordinationCreateSchema, CoordinationPostSchema, CoordinationMessageSchema,
  ConnectionDiagnosticsSchema, ConnectionDiagnosticsResultSchema, SetupChangeSchema, SetupSnapshotSchema, RepositoryCheckSchema, RepositoryCheckResultSchema,
  DiscussionMessageSchema, DiscussionSchema, DiscussionPostSchema, ProjectDiscussionMessageSchema, ProjectDiscussionSchema,ProjectPlanSchema,ProjectPlanDecisionSchema,ProjectSuggestionSchema,ProjectInspectionSchema,ProjectSuggestionsDecisionSchema,ProjectReviewsSchema,ProjectSuggestionsSchema,
  WorkItemControlSchema, WorkItemControlsSchema, MissingReleaseReceiptSchema, ReleaseReceiptInputSchema, WorkItemInstructionInputSchema, WorkItemInstructionSchema, WorkItemInstructionDecisionSchema, WorkItemRelationInputSchema, WorkItemRelationSchema, WorkItemRelationDecisionSchema, WorkItemRelationRemoveSchema, PublishAgentOptionsSchema, ErrorSchema, AttachmentSchema, NewWorkItemSchema, WorkItemSchema, StageTaskSchema, WorkItemDetailSchema,
  ProjectSummarySchema, SnapshotSchema, ProjectUsageSchema, UsageOverviewSchema, ProgressSchema, StageActivitySchema, SessionSchema, SessionRoundSchema, SessionHistoryMetaSchema, SessionHistoryPageSchema, CockpitProjectSchema, CockpitProjectsAddSchema, CockpitProjectAddItemResultSchema, CockpitProjectsAddResponseSchema, CockpitProjectInspectSchema, CockpitProjectInspectResultSchema, CockpitProjectPatchSchema, CockpitProjectPatchResponseSchema, CockpitProjectsOrderSchema, CockpitProjectsOrderResponseSchema, CockpitProjectRemoveSchema, CockpitProjectRemoveResponseSchema, CockpitSessionItemSchema, CockpitSchema, InterventionSchema, InterventionSummarySchema, InterventionCorrectionSchema, SessionEscapeSchema, LocalEscapeResultSchema, SessionSwitchSchema, SessionSwitchResultSchema, SessionSwitchCancelSchema, SessionHandoffSourceSchema, SessionHandoffSchema, SessionHandoffResponseSchema, LocalDiffFileSchema, LocalRoundDiffSchema, LocalDiffResponseSchema, WorktreeFileSchema, WorktreeFileWriteSchema, WorktreeFileWriteResultSchema, WorktreeFileWriteConflictSchema, WorktreeTreeEntrySchema, WorktreeTreeResponseSchema, PoliciesSchema, PolicyActionSchema, StageLogSchema, TokenSchema,
  EscalationSchema, NetworkDenialSchema, EscalationDecisionSchema, GateApprovalSchema, GateDecisionSchema,
  ProductArtifactSchema, ClarificationAnswerSchema, CandidateScoreSchema, IssueCandidateSchema, CandidateDecisionSchema,
  IntakeStateSchema, IntakeReportSchema, ThresholdConfirmSchema, DiffSummarySchema, CleanupTaskSchema,
  TaskEventSchema, WorkItemEventsSchema, SyncEventSchema, ResetEventSchema, MachineSettingsSchema, MachineSchema, MachinesSchema, JoinCodeSchema, WorkItemArchiveSchema, WorkItemArchiveResultSchema, SessionArchiveSchema, SessionArchiveResultSchema, SessionWorkspaceSchema, WorktreeChangeStatusSchema, SessionWorktreeUnloadResultSchema, SessionWorktreeRehydrateResultSchema, SessionWorktreePinSchema, SessionWorktreePinResultSchema, SessionWorktreeApplyResultSchema, SessionWorktreeBranchSchema, SessionWorktreeBranchResultSchema, SessionWorktreeDiscardSnapshotResultSchema, WorktreeSettingsPatchSchema, WorktreeSettingsSchema, WorktreeInventoryItemSchema, WorktreeInventoryResponseSchema, WorktreeCleanupRequestSchema, WorktreeCleanupResultSchema, ProcessPolicySettingsSchema, ProcessPolicyPatchSchema, ProcessPolicyUpdateResponseSchema, ProcessInventoryItemSchema, ProcessInventorySummarySchema, ProcessInventoryResponseSchema, SessionParkRequestSchema, SessionParkResultSchema, ParkIdleProcessesResultSchema, SessionDeletePreviewSchema, SessionDeleteSchema, SessionDeleteResultSchema, PermissionModeSchema, SessionModelOptionSchema, SessionModelStateSchema, SessionModelChangeSchema, SessionEffortStateSchema, SessionEffortChangeSchema, CockpitEngineStatusSchema, CockpitEngineRefreshSchema, CockpitEngineRefreshResponseSchema, SessionSystemEventSchema, StageCommandSchema, StageCommandResultSchema, StageRetryInputSchema, StageRetryInputResultSchema, FollowUpDeliveryModeSchema, StageQueueUpdateSchema, StageQueueSteerSchema, SessionQueuedInputSchema, WorkItemGoalModeSchema, SessionGoalCapabilitiesSchema, SessionGoalStateSchema, StageGoalSetSchema, StageGoalResumeSchema, StageGoalClearSchema, StageGoalActionResultSchema, CockpitSkillsRefreshSchema, CockpitSkillToggleSchema, DiscoveredSkillSchema, CockpitSkillsSnapshotSchema, SkillContentResultSchema, SkillToggleResultSchema, CockpitSlashCatalogSchema, CollaborationStrategySchema, CollaborationStrategyScopeSchema, CollaborationReturnTargetSchema, CollaborationTurnBindingSchema, CollaborationReviewerSpecSchema, SafetyRedlineCodeSchema, SafetyRedlineHitSchema, SessionCollaborationPolicyInputSchema, SessionCollaborationPolicySchema, CollaborationDefaultUpdateSchema, CollaborationDefaultResponseSchema, CollaborationRouteSchema, CollaborationRoutesResponseSchema, CollaborationUsageSummarySchema, ChainExecutionSummarySchema, DelegationRecordSchema, DelegationPendingApprovalSchema, SessionCollaborationStateSchema, StageCollaborationPatchSchema, StageDelegationDispatchSchema, StageCollaborationPauseSchema, StageCollaborationExtendSchema, StageCollaborationDismissSchema, TaskCommandSchema, DelegationCancelSchema, DelegationStartApprovalSchema, DelegationReassignSchema, DelegationDetailResponseSchema, DelegationActionResponseSchema,
];

/** OpenAPI 引用与常用响应片段的简写 */
const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });
const json = (id: string) => ({ content: { 'application/json': { schema: ref(id) } } });
const errors = {
  400: { description: '参数错误', ...json('Error') },
  401: { description: '缺少或无效的管理员令牌', ...json('Error') },
};

const REQUEST_SCHEMAS = new Set<z.ZodType>([CoreRestartRequestSchema, PairChallengeRequestSchema, PairRedeemRequestSchema, HostIdentityPatchSchema, RemoteHostPolicyPatchSchema, HostKeepAwakePatchSchema, PushRelayPatchSchema, DesktopActivityRequestSchema, SessionForkSummarySchema, WorktreeFileWriteSchema, CockpitProjectsAddSchema, CockpitProjectInspectSchema, CockpitProjectPatchSchema, CockpitProjectsOrderSchema, CockpitProjectRemoveSchema, SessionHandoffSchema, StageInputSchema, StageQueueUpdateSchema, StageQueueSteerSchema, StageCommandSchema, StageRetryInputSchema, StageGoalSetSchema, StageGoalResumeSchema, StageGoalClearSchema, StageCollaborationPatchSchema, CollaborationDefaultUpdateSchema, StageDelegationDispatchSchema, StageCollaborationPauseSchema, StageCollaborationExtendSchema, StageCollaborationDismissSchema, TaskCommandSchema, DelegationCancelSchema, DelegationStartApprovalSchema, DelegationReassignSchema, PermissionModeSchema, SessionModelChangeSchema, SessionEffortChangeSchema, CockpitEngineRefreshSchema, CockpitSkillsRefreshSchema, CockpitSkillToggleSchema, StageApprovalDecisionSchema, PolicySetSchema, CoordinationPostSchema, CoordinationCreateSchema,ProjectInspectionSchema,ProjectSuggestionsDecisionSchema,ProjectPlanDecisionSchema, ConnectionDiagnosticsSchema, DiscussionPostSchema, SetupChangeSchema, RepositoryCheckSchema, WorkItemControlSchema, ReleaseReceiptInputSchema, WorkItemInstructionInputSchema, WorkItemInstructionDecisionSchema, WorkItemRelationInputSchema, WorkItemRelationDecisionSchema, WorkItemRelationRemoveSchema, NewWorkItemSchema, EscalationDecisionSchema, GateDecisionSchema, ClarificationAnswerSchema, CandidateDecisionSchema, ThresholdConfirmSchema, MachineSettingsSchema, WorkItemArchiveSchema, SessionArchiveSchema, SessionWorktreePinSchema, SessionWorktreeBranchSchema, WorktreeSettingsPatchSchema, WorktreeCleanupRequestSchema, ProcessPolicyPatchSchema, SessionParkRequestSchema, SessionDeleteSchema]);

function componentSchemas(): Record<string, unknown> {
  // Requests are described as clients send them (defaults optional), responses as the core returns them.
  const render = (io: 'input' | 'output') => (z.toJSONSchema(z.globalRegistry, {
    uri: id => `#/components/schemas/${id}`,
    io,
  }) as { schemas: Record<string, Record<string, unknown>> }).schemas;
  const views = { input: render('input'), output: render('output') };
  return Object.fromEntries(SCHEMAS.map(schema => {
    const id = z.globalRegistry.get(schema)!.id!;
    const { $schema: _schema, $id: _id, id: _metaId, ...rest } = views[REQUEST_SCHEMAS.has(schema) ? 'input' : 'output'][id];
    return [id, rest];
  }));
}

/** 生成 OpenAPI 3.1 文档；路径描述手写，结构从 Zod 定义自动导出 */
export function buildOpenApiDocument(version: string): Record<string, unknown> {
  const stageAttempt = { name: 'attempt', in: 'query', required: true, schema: { type: 'integer', minimum: 1 } };
  const stopActiveDelegationsQuery = { name: 'stopActiveDelegations', in: 'query', required: false, schema: { type: 'string', enum: ['1'] }, description: '存在活跃协作子任务时传 1 可级联中止子任务后继续执行' };
  return {
    openapi: '3.1.0',
    info: { title: 'Agent OS 任务中心', version },
    components: {
      schemas: componentSchemas(),
      securitySchemes: { adminToken: { type: 'http', scheme: 'bearer' } },
    },
    security: [{ adminToken: [] }],
    paths: {
      ...accountApiPaths(errors),
      '/api/v1/health': { get: { summary: '健康探活、核心运行时自省与协议能力协商（免鉴权）', security: [], responses: { 200: { description: '健康、能力清单与运行时元信息', ...json('HealthResponse') } } } },
      '/api/v1/core/restart': { post: { summary: '请求核心优雅退出并由托管进程自动拉起新版本（允许本机管理员与远端 Mac 桌面端 remote_desktop；运行中会话需 force 确认）', requestBody: { required: false, ...json('CoreRestartRequest') }, responses: { 202: { description: '已受理重启请求，响应完成后立即优雅停机', ...json('CoreRestartResponse') }, ...errors, 403: { description: '移动端返回 403 DESKTOP_ONLY', ...json('Error') }, 409: { description: '存在运行中会话未确认（ACTIVE_SESSIONS_RUNNING）或非托管模式无法自重启（CORE_MANUAL_MANAGED）', ...json('Error') } } } },
      '/api/v1/auth/pair/challenge': { post: { summary: '生成 2 分钟一次性配对码与二维码/Mac配对串（仅目标 Mac 本机管理员）', requestBody: { required: false, ...json('PairChallengeRequest') }, responses: { 201: { description: '一次性配对挑战', ...json('PairChallengeResponse') }, ...errors, 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') } } } },
      '/api/v1/auth/pair/challenge/{challengeId}': { get: { summary: '按 challengeId 精准查询配对码当前状态（仅目标 Mac 本机管理员）', parameters: [{ name: 'challengeId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '配对挑战状态', ...json('PairChallengeStatusResponse') }, ...errors, 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') }, 404: { description: '配对挑战不存在', ...json('Error') } } } },
      '/api/v1/auth/pair': { post: { summary: '使用一次性配对码换取每设备独立令牌（免鉴权，按来源限流，强校验 scope 与平台匹配）', security: [], requestBody: { required: true, ...json('PairRedeemRequest') }, responses: { 201: { description: '已签发独立设备令牌（明文仅此一次）', ...json('PairRedeemResponse') }, 400: errors[400], 401: { description: '配对码无效', ...json('Error') }, 409: { description: '配对码已过期、已使用或作用域不匹配（PAIRING_SCOPE_MISMATCH）', ...json('Error') }, 429: { description: '失败次数过多，暂时限流', ...json('Error') } } } },
      '/api/v1/auth/whoami': { get: { summary: '轻量核验当前 Bearer 令牌身份、作用域与主机标识（冷启动检测 401 吊销）', responses: { 200: { description: '当前认证主体与主机标识', ...json('AuthWhoAmI') }, 401: errors[401] } } },
      '/api/v1/auth/devices': { get: { summary: '列出已配对设备（手机与远端 Mac）及最近 30 天吊销记录（仅目标 Mac 本机管理员）', responses: { 200: { description: '设备列表', ...json('DeviceListResponse') }, 401: errors[401], 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') } } } },
      '/api/v1/auth/devices/me': { delete: { summary: '已配对设备（手机或远端 Mac）主动解除自身配对并吊销当前令牌', responses: { 200: { description: '已吊销', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, deviceId: { type: 'string' } }, required: ['ok', 'deviceId'] } } } }, 401: errors[401], 403: { description: '仅已配对设备令牌可自解绑', ...json('Error') } } } },
      '/api/v1/auth/devices/{deviceId}': { delete: { summary: '吊销指定设备令牌（仅目标 Mac 本机管理员，立即生效）', parameters: [{ name: 'deviceId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '已吊销', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, deviceId: { type: 'string' }, alreadyRevoked: { type: 'boolean' } }, required: ['ok', 'deviceId', 'alreadyRevoked'] } } } }, 401: errors[401], 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') }, 404: { description: '设备不存在', ...json('Error') } } } },
      '/api/v1/desktop/activity': { post: { summary: '桌面端聚焦活跃心跳（驱动 60 秒手机推送静默抑制，允许本机管理员与远端 Mac 桌面端）', requestBody: { required: false, ...json('DesktopActivityRequest') }, responses: { 200: { description: '已记录', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } } } }, 401: errors[401], 403: { description: '仅限桌面端', ...json('Error') } } } },
      '/api/v1/host/identity': {
        get: { summary: '读取当前主机持久化 128-bit hostId 与有效显示名', responses: { 200: { description: '主机身份信息', ...json('HostIdentity') }, 401: errors[401] } },
        patch: { summary: '更新当前主机自定义显示名（仅目标 Mac 本机管理员）', requestBody: { required: true, ...json('HostIdentityPatch') }, responses: { 200: { description: '更新后的主机身份', ...json('HostIdentity') }, ...errors, 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') } } },
      },
      '/api/v1/host/remote-policy': {
        get: { summary: '读取远端 Mac 根目录白名单与权限模式上限策略（仅目标 Mac 本机管理员）', responses: { 200: { description: '远端策略配置', ...json('RemoteHostPolicy') }, 401: errors[401], 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') } } },
        patch: { summary: '更新远端 Mac 根目录白名单与权限模式上限策略（仅目标 Mac 本机管理员）', requestBody: { required: true, ...json('RemoteHostPolicyPatch') }, responses: { 200: { description: '最新远端策略配置', ...json('RemoteHostPolicy') }, ...errors, 403: { description: '仅限目标 Mac 本机管理员', ...json('Error') } } },
      },
      '/api/v1/host/summary': {
        get: { summary: '轻量主机运行摘要（hostId/hostName/待办与运行计数/异步电源状态，供多主机切换器并发轻探）', responses: { 200: { description: '主机摘要', ...json('HostSummaryResponse') }, 401: errors[401] } },
      },
      '/api/v1/host/keep-awake': {
        get: { summary: '查询家机防休眠（caffeinate -i -s）与 AC 供电状态', responses: { 200: { description: '防休眠状态', ...json('HostKeepAwakeStatus') }, 401: errors[401] } },
        patch: { summary: '开启或关闭家机防休眠（caffeinate -i -s -w <pid>）', requestBody: { required: true, ...json('HostKeepAwakePatch') }, responses: { 200: { description: '最新防休眠状态', ...json('HostKeepAwakeStatus') }, ...errors } },
      },
      '/api/v1/notifications/push': {
        get: { summary: '查询通用 Push Relay 配置（密钥字段脱敏）', responses: { 200: { description: '脱敏推送配置', ...json('PushRelaySettings') }, 401: errors[401] } },
        patch: { summary: '更新 Push Relay 通道、脱敏开关与 60s 静默窗口', requestBody: { required: true, ...json('PushRelayPatch') }, responses: { 200: { description: '最新推送配置', ...json('PushRelaySettings') }, ...errors } },
      },
      '/api/v1/notifications/push/test': { post: { summary: '发送一条脱敏测试推送以验证 Push Relay 可达性', responses: { 200: { description: '发送结果', ...json('PushRelayTestResult') }, ...errors } } },
      '/api/v1/cockpit': { get: { summary: '本机驾驶舱：全部本机项目（按用户排序）、可用 Agent 及其项目、全部项目的按轮会话；history=summary 时只返回每个会话最近一页', parameters: [{ name: 'history', in: 'query', required: false, schema: { type: 'string', enum: ['summary'] } }, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } }], responses: { 200: { description: '驾驶舱', ...json('Cockpit') }, 401: errors[401] } } },
      '/api/v1/cockpit/sessions/{id}': { get: { summary: '读取单个驾驶舱会话快照（{id} 同时兼容 stageId 与 workItemId；支持 history=summary&limit=1..50）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'stageId 或 session workItemId' }, { name: 'history', in: 'query', required: false, schema: { type: 'string', enum: ['summary'] } }, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } }], responses: { 200: { description: '单个会话视图', ...json('CockpitSessionItem') }, ...errors, 404: { description: '阶段或会话不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱或非驾驶舱会话', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/stream': { get: { summary: '按激活会话订阅 SSE 增量流（{id} 同时兼容 stageId 与 workItemId；首帧 session.snapshot，轮内增量 session.patch，结构变化重推 session.snapshot，删除推 session.closed）。session.patch 的 round.steps 只带相对上一帧的变化：same 表示元数据沿用，text / output 给完整值、*Append 只给追加部分（at 为起点）、keep* 表示沿用（见 session-stream.ts）；推送出错时核心关闭这条流，客户端退避重连', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'stageId 或 session workItemId' }, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } }], responses: { 200: { description: 'text/event-stream 事件流' }, ...errors, 404: { description: '阶段或会话不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱或非驾驶舱会话', ...json('Error') } } } },
      '/api/v1/cockpit/projects': { post: { summary: '批量或单个热添加本机文件夹为驾驶舱项目（免重启核心；realpath 去重，曾软移除同路径无损恢复）', requestBody: { required: true, ...json('CockpitProjectsAdd') }, responses: { 200: { description: '逐项添加结果与最新项目列表', ...json('CockpitProjectsAddResponse') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/projects/inspect': { post: { summary: '预检本机/远端核心主机目录路径与只读 Git 概要（供远端核心与浏览器模式路径输入弹层使用）', requestBody: { required: true, ...json('CockpitProjectInspect') }, responses: { 200: { description: '目录预检结果', ...json('CockpitProjectInspectResult') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/projects/order': { put: { summary: '持久化驾驶舱侧栏项目拖拽排序（免重启核心）', requestBody: { required: true, ...json('CockpitProjectsOrder') }, responses: { 200: { description: '重排后的项目列表', ...json('CockpitProjectsOrderResponse') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/projects/{id}': { patch: { summary: '热更新本地项目别名、Worktree 生命周期钩子或重新定位目录（免重启核心）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('CockpitProjectPatch') }, responses: { 200: { description: '更新后的项目与列表', ...json('CockpitProjectPatchResponse') }, ...errors, 404: { description: '项目不存在', ...json('Error') }, 409: { description: '目录与其他项目冲突或未启用驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/projects/{id}/remove': { post: { summary: '软移除驾驶舱本地项目（不删源码；支持 dryRun 预检、运行中阻断与脏 Worktree 确认卸载/保留）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: false, ...json('CockpitProjectRemove') }, responses: { 200: { description: '预检结果或移除成功', ...json('CockpitProjectRemoveResponse') }, ...errors, 404: { description: '项目不存在', ...json('Error') }, 409: { description: '存在活跃会话或外部终端占用而被阻断', ...json('Error') } } } },
      '/api/v1/cockpit/engines/refresh': { post: { summary: '手动或按需懒刷新本机驾驶舱一个或多个 CLI 引擎的模型目录、通道与额度状态（只读探测，不发计费提示词；传 maxAgeMs 时跳过新鲜引擎）', requestBody: { required: false, ...json('CockpitEngineRefresh') }, responses: { 200: { description: '刷新后的本机引擎状态列表', ...json('CockpitEngineRefreshResponse') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/skills': { get: { summary: '本机驾驶舱三引擎 Skill 盘点、同名覆盖与加载错误诊断', parameters: [{ name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }, { name: 'stageId', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: '技能盘点快照', ...json('CockpitSkillsSnapshot') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/skills/refresh': { post: { summary: '手动刷新本机驾驶舱一个或多个引擎的 Skill 目录', requestBody: { required: false, ...json('CockpitSkillsRefresh') }, responses: { 200: { description: '刷新后的技能快照', ...json('CockpitSkillsSnapshot') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/skills/content': { get: { summary: '只读预览指定 Skill 的 SKILL.md 或附属文件（严格路径 containment 校验）', parameters: [{ name: 'skillId', in: 'query', required: true, schema: { type: 'string' } }, { name: 'file', in: 'query', required: false, schema: { type: 'string' } }, { name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }, { name: 'stageId', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: '文件内容', ...json('SkillContentResult') }, ...errors, 403: { description: '越界拒绝', ...json('Error') }, 404: { description: '技能或文件不存在', ...json('Error') } } } },
      '/api/v1/cockpit/skills/toggle': { post: { summary: '按三引擎真实能力分层切换 Skill 启用/禁用或菜单隐藏', requestBody: { required: true, ...json('CockpitSkillToggle') }, responses: { 200: { description: '切换结果与生效边界说明', ...json('SkillToggleResult') }, ...errors, 404: { description: '技能不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/slash-catalog': { get: { summary: '获取指定 Agent 与上下文的统一 / 候选列表（Skills + UI 子菜单 + 无头实测原生命令）', parameters: [{ name: 'agentId', in: 'query', required: true, schema: { type: 'string' } }, { name: 'scope', in: 'query', required: false, schema: { type: 'string', enum: ['new', 'session'] } }, { name: 'stageId', in: 'query', required: false, schema: { type: 'string' } }, { name: 'projectId', in: 'query', required: false, description: '新建会话所选的驾驶舱项目；给了 stageId 时取会话所属项目，都没有时为默认项目', schema: { type: 'string' } }], responses: { 200: { description: '统一 / 目录', ...json('CockpitSlashCatalog') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/stages/{id}/command': { post: { summary: '执行经无头协议实测准入的引擎原生命令（如 /compact、/review）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: true, ...json('StageCommand') }, responses: { 202: { description: '命令已派发', ...json('StageCommandResult') }, ...errors, 409: { description: '当前轮运行中或会话不可执行', ...json('Error') } } } },
      '/api/v1/stages/{id}/retry-input': { post: { summary: '原位重试或继续执行本机驾驶舱会话中的失败消息（支持一键切换就绪账号并原会话续接/重启）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('StageRetryInput') }, responses: { 202: { description: '失败消息已重新投递或已排队恢复', ...json('StageRetryInputResult') }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '失败来源无效、已重试、存在副作用不可原位重试、会话已归档或切号停驻失败', ...json('Error') } } } },
      '/api/v1/stages/{id}/goal': {
        post: { summary: '为本机驾驶舱会话设置或更新引擎原生目标（Codex/Claude/agy 统一入口）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: true, ...json('StageGoalSet') }, responses: { 202: { description: '目标已设置或已排队唤醒', ...json('StageGoalActionResult') }, ...errors, 409: { description: '会话状态或引擎能力不支持', ...json('Error') } } },
        delete: { summary: '解除当前目标（Codex 立即清除、Claude 本轮后解除、agy 运行中二次确认后打断并清空）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, { name: 'confirmInterrupt', in: 'query', required: false, schema: { type: 'boolean' } }], requestBody: { required: false, ...json('StageGoalClear') }, responses: { 200: { description: 'agy 运行中解除需前端确认', ...json('StageGoalActionResult') }, 202: { description: '目标已解除或已排队解除', ...json('StageGoalActionResult') }, ...errors, 409: { description: '会话状态不支持', ...json('Error') } } },
      },
      '/api/v1/stages/{id}/goal/pause': { post: { summary: '优雅暂停当前目标（仅 Codex 支持；当前轮自然完成，不再自主续跑）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], responses: { 202: { description: '目标已暂停', ...json('StageGoalActionResult') }, ...errors, 409: { description: '引擎不支持暂停或当前无目标', ...json('Error') } } } },
      '/api/v1/stages/{id}/goal/resume': { post: { summary: '恢复已暂停/受阻/预算用尽的目标（仅 Codex 支持，可顺带提高 tokenBudget）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: false, ...json('StageGoalResume') }, responses: { 202: { description: '目标已恢复', ...json('StageGoalActionResult') }, ...errors, 409: { description: '引擎不支持恢复或当前无目标', ...json('Error') } } } },
      '/api/v1/collaboration/routes': { get: { summary: '列出当前项目或会话可用的自主协作有效组合（Agent × 模型 × 强度 × 账号 × 渠道，已脱敏只读不探活，桌面与已配对移动端均可读）', parameters: [{ name: 'stageId', in: 'query', required: false, schema: { type: 'string' } }, { name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: '可用组合清单', ...json('CollaborationRoutesResponse') }, ...errors, 404: { description: '驾驶舱项目或会话不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作', ...json('Error') } } } },
      '/api/v1/collaboration/defaults': {
        get: { summary: '读取自主协作新会话默认策略（优先项目级覆盖，缺省回退全局默认）', parameters: [{ name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: '默认策略', ...json('CollaborationDefaultResponse') }, ...errors, 404: { description: '驾驶舱项目不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作', ...json('Error') } } },
        put: { summary: '保存自主协作新会话默认策略（默认写入全局作用域，自动剥离单轮临时复核与运行时绑定）', requestBody: { required: true, ...json('CollaborationDefaultUpdate') }, responses: { 200: { description: '已保存的默认策略', ...json('CollaborationDefaultResponse') }, ...errors, 400: { description: '策略参数无效', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作', ...json('Error') } } },
      },
      '/api/v1/stages/{id}/collaboration': { patch: { summary: '热切换或调整本机驾驶舱主会话的自主协作策略（含启停、允许委派的本地 Agent、单链上限）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('StageCollaborationPatch') }, responses: { 200: { description: '最新协作状态', content: { 'application/json': { schema: { type: 'object', properties: { collaboration: ref('SessionCollaborationState') }, required: ['collaboration'] } } } }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '非主会话或未启用协作', ...json('Error') } } } },
      '/api/v1/stages/{id}/collaboration/pause': { post: { summary: '暂停或恢复本机驾驶舱主会话的子任务完成后自动续跑（暂停后结果仍归档，由人决定是否交回主 Agent）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('StageCollaborationPause') }, responses: { 200: { description: '最新协作状态', content: { 'application/json': { schema: { type: 'object', properties: { collaboration: ref('SessionCollaborationState') }, required: ['collaboration'] } } } }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '非主会话或未启用协作', ...json('Error') } } } },
      '/api/v1/stages/{id}/collaboration/extend-limit': { post: { summary: '为单链委派达到上限的主会话追加额度并按需立即恢复唤醒', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: false, ...json('StageCollaborationExtend') }, responses: { 200: { description: '最新协作状态', content: { 'application/json': { schema: { type: 'object', properties: { collaboration: ref('SessionCollaborationState') }, required: ['collaboration'] } } } }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '非主会话或未启用协作', ...json('Error') } } } },
      '/api/v1/stages/{id}/collaboration/dismiss': { post: { summary: '结案并消除当前协作异常终止阻塞（连续失败 / 额度不足 / 单链上限 / 循环熔断；强制任务留存 waive 审计，不伪装通过）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: false, ...json('StageCollaborationDismiss') }, responses: { 200: { description: '最新协作状态', content: { 'application/json': { schema: { type: 'object', properties: { collaboration: ref('SessionCollaborationState') }, required: ['collaboration'] } } } }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '非主会话、未启用协作或存在安全红线待确认', ...json('Error') } } } },
      '/api/v1/stages/{id}/delegations': { get: { summary: '列出本机驾驶舱主会话关联的全部协作子任务与运行状态', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '协作状态', content: { 'application/json': { schema: { type: 'object', properties: { collaboration: ref('SessionCollaborationState') }, required: ['collaboration'] } } } }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '未启用协作或非本机驾驶舱会话', ...json('Error') } } } },
      '/api/v1/stages/{id}/delegations/dispatch': { post: { summary: '由用户在驾驶舱一键补派只读兜底校验或双引擎复核（支持指定强模型与推理强度）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: false, ...json('StageDelegationDispatch') }, responses: { 201: { description: '已创建的子任务列表与最新协作状态', content: { 'application/json': { schema: { type: 'object', properties: { delegations: { type: 'array', items: ref('DelegationRecord') }, collaboration: ref('SessionCollaborationState') }, required: ['delegations', 'collaboration'] } } } }, ...errors, 404: { description: '阶段不存在', ...json('Error') }, 409: { description: '目标不可用或互斥锁冲突', ...json('Error') } } } },
      '/api/v1/delegations/{id}': { get: { summary: '读取单个协作子任务记录及对应隐藏子会话完整快照（供右侧分屏透视）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '子任务与子会话视图', ...json('DelegationDetailResponse') }, ...errors, 404: { description: '子任务不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作', ...json('Error') } } } },
      '/api/v1/delegations/{id}/control': { post: { summary: '按版本控制协作任务', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('TaskCommand') }, responses: { 200: { description: '更新后的子任务与父协作状态', ...json('DelegationActionResponse') }, ...errors, 404: { description: '子任务不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作或状态冲突', ...json('Error') } } } },
      '/api/v1/delegations/{id}/cancel': { post: { summary: '中止指定协作子任务，并尝试触发父会话唤醒屏障检查', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: false, ...json('DelegationCancel') }, responses: { 200: { description: '更新后的子任务与父协作状态', ...json('DelegationActionResponse') }, ...errors, 404: { description: '子任务不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作或状态冲突', ...json('Error') } } } },
      '/api/v1/delegations/{id}/start-approval': { post: { summary: '审批或拒绝处于启动前确认状态的自主可写委派（红线 6）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('DelegationStartApproval') }, responses: { 200: { description: '审批后的子任务与父协作状态', ...json('DelegationActionResponse') }, ...errors, 404: { description: '子任务不存在', ...json('Error') }, 409: { description: '状态冲突或工作区写互斥锁冲突', ...json('Error') } } } },
      '/api/v1/delegations/{id}/reassign': { post: { summary: '当子任务遇到 429 限额或失败时一键改派到另一个已接入引擎/模型', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('DelegationReassign') }, responses: { 200: { description: '新子任务与父协作状态', ...json('DelegationActionResponse') }, ...errors, 404: { description: '子任务不存在', ...json('Error') }, 409: { description: '目标不可用、互斥锁冲突或当前状态不支持改派', ...json('Error') } } } },
      '/api/v1/delegations/{id}/diff': { get: { summary: '读取指定协作子任务执行前后的工作区快照增量 Diff（beforeTree..afterTree）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'file', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: '子任务增量改动与 patch', ...json('LocalDiffResponse') }, ...errors, 404: { description: '子任务或工作区不存在', ...json('Error') }, 409: { description: '未启用本机驾驶舱协作', ...json('Error') } } } },
      '/api/v1/stages/{id}/session-history': { get: { summary: '按轮次游标读取本机会话较早历史；不改变会话状态（attempt 省略时默认取当前最新尝试，传入时校验乐观锁）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'attempt', in: 'query', required: false, schema: { type: 'integer', minimum: 1 }, description: '可选乐观锁尝试号；省略时默认当前 stage.attempts' }, { name: 'beforeRound', in: 'query', required: true, schema: { type: 'integer', minimum: 1 } }, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } }], responses: { 200: { description: '会话历史页', ...json('SessionHistoryPage') }, ...errors, 409: { description: '不是本机驾驶舱会话或参数已变化', ...json('Error') } } } },
      '/api/v1/cockpit/interventions': { get: { summary: '驾驶舱介入记录复盘；to 为不含的上界，北极星平均只包含被叫与主动，并以区间内创建的会话数为分母',
        parameters: [
          { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
          { name: 'projectId', in: 'query', required: false, description: '只统计这个驾驶舱项目；缺省统计全部驾驶舱项目', schema: { type: 'string' } },
        ], responses: { 200: { description: '按类别、子类、模式、Agent 与工作项汇总', ...json('InterventionSummary') }, ...errors,
          400: { description: '日期范围无效', ...json('Error') }, 404: { description: '不是驾驶舱项目', ...json('Error') }, 409: { description: '未启用本机驾驶舱', ...json('Error') } } } },
      '/api/v1/cockpit/interventions/{id}/correct': { post: { summary: '手动更正一条驾驶舱介入的类别；保留原记录，统计使用新记录',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], requestBody: { required: true, ...json('InterventionCorrection') },
        responses: { 200: { description: '更正后的有效记录', ...json('Intervention') }, ...errors, 400: { description: '请求无效', ...json('Error') }, 404: { description: '记录不存在', ...json('Error') }, 409: { description: '记录已更正', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/archive': { post: { summary: '随时归档或取消归档驾驶舱会话；归档活跃会话时自动停止本机进程，Worktree 会话同步快照卸载磁盘目录',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stopActiveDelegationsQuery], requestBody: { required: true, ...json('SessionArchive') },
        responses: { 200: { description: '归档结果', ...json('SessionArchiveResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '不是驾驶舱会话或进程无法停止', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/worktree/unload': { post: { summary: '手动快照卸载 Worktree 目录以释放磁盘（有未提交或未合并改动时自动冻结到 refs/agent-os/archived/<id>）',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stopActiveDelegationsQuery],
        responses: { 200: { description: '卸载结果', ...json('SessionWorktreeUnloadResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '会话正在运行、被外部终端占用或不是 Worktree 模式', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/worktree/rehydrate': { post: { summary: '在原确定性路径无损复水已卸载的 Worktree（含未提交改动还原）',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '复水结果', ...json('SessionWorktreeRehydrateResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '不是 Worktree 模式或无法恢复', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/worktree/pin': { post: { summary: '切换 Worktree 会话锁定状态（锁定后豁免后台全局上限自动卸载）',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('SessionWorktreePin') },
        responses: { 200: { description: '锁定结果', ...json('SessionWorktreePinResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '不是 Worktree 模式或不是驾驶舱会话', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/worktree/apply': { post: { summary: '安全预检并将 Worktree（挂载中或已卸载快照）改动以 Patch 方式应用回主仓库工作区；遇冲突零破坏返回 409 与冲突文件列表',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '应用结果', ...json('SessionWorktreeApplyResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '存在冲突（含 conflict/files）或无法应用', ...json('SessionWorktreeApplyResult') } } } },
      '/api/v1/cockpit/sessions/{id}/worktree/branch': { post: { summary: '为 Worktree 会话创建具名本地分支（挂载中保留未提交改动；已卸载含未提交改动时自动封装顶部 WIP 提交）',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('SessionWorktreeBranch') },
        responses: { 200: { description: '创建分支结果', ...json('SessionWorktreeBranchResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '分支重名、不是 Worktree 模式或无法创建', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/worktree/discard-snapshot': { post: { summary: '显式丢弃已卸载 Worktree 的未合入归档快照 refs/agent-os/archived/<id>',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '丢弃结果', ...json('SessionWorktreeDiscardSnapshotResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '目录仍在磁盘上或不是 Worktree 模式', ...json('Error') } } } },
      '/api/v1/cockpit/worktrees': {
        get: {
          summary: '按项目或跨项目盘点四类 Worktree（活跃 / 历史平铺 / 孤儿 / 遗留 agent-os/* 分支）与全局回收策略',
          parameters: [{ name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { 200: { description: 'Worktree 盘点清单与全局设置', ...json('WorktreeInventoryResponse') }, ...errors, 404: { description: '项目不存在', ...json('Error') }, 409: { description: '当前核心未启用本机驾驶舱', ...json('Error') } },
        },
      },
      '/api/v1/cockpit/worktrees/cleanup': {
        post: {
          summary: '批量安全清理勾选的存量 Worktree、孤儿目录与遗留 agent-os/* 分支；未合入或脏目录须显式 forceDirty: true',
          requestBody: { required: true, ...json('WorktreeCleanupRequest') },
          responses: { 200: { description: '批量清理结果', ...json('WorktreeCleanupResult') }, ...errors, 409: { description: '当前核心未启用本机驾驶舱', ...json('Error') } },
        },
      },
      '/api/v1/cockpit/worktrees/settings': {
        get: { summary: '读取本机驾驶舱全局 Worktree 自动清理策略与当前挂载数量',
          responses: { 200: { description: '当前策略', ...json('WorktreeSettings') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } },
        patch: { summary: '更新全局 Worktree 自动清理策略并立即持久化到 cockpit-worktree-prefs.json，按需触发一次 LRU 检查',
          requestBody: { required: true, ...json('WorktreeSettingsPatch') },
          responses: { 200: { description: '更新后的策略及本轮淘汰列表', ...json('WorktreeSettings') }, ...errors, 409: { description: '未启用本机驾驶舱', ...json('Error') } } },
      },
      '/api/v1/cockpit/processes': {
        get: {
          summary: '盘点当前所有存活本机会话进程（含引擎版本、空闲时长、可休眠状态、外部终端占用）与全局治理策略',
          responses: { 200: { description: '本机进程治理快照', ...json('ProcessInventoryResponse') }, ...errors, 409: { description: '当前核心未启用本机驾驶舱', ...json('Error') } },
        },
      },
      '/api/v1/cockpit/processes/settings': {
        patch: {
          summary: '更新全局本机进程治理策略并立即持久化到 cockpit-process-prefs.json，即时触发版本漂移检查与 LRU 休眠',
          requestBody: { required: true, ...json('ProcessPolicyPatch') },
          responses: { 200: { description: '更新后的策略及本轮回收结果', ...json('ProcessPolicyUpdateResponse') }, ...errors, 409: { description: '当前核心未启用本机驾驶舱', ...json('Error') } },
        },
      },
      '/api/v1/cockpit/processes/park-idle': {
        post: {
          summary: '一键优雅休眠当前所有可安全休眠的空闲本机会话进程（运行中、待审批或含后台命令的会话自动跳过）',
          responses: { 200: { description: '批量休眠结果', ...json('ParkIdleProcessesResult') }, ...errors, 409: { description: '当前核心未启用本机驾驶舱', ...json('Error') } },
        },
      },
      '/api/v1/cockpit/sessions/{id}/park': {
        post: {
          summary: '手动优雅休眠单个驾驶舱会话进程；下次发消息、命令或交接时自动按原生会话恢复',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: false, ...json('SessionParkRequest') },
          responses: { 200: { description: '休眠结果', ...json('SessionParkResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '当前不能休眠', ...json('Error') } },
        },
      },
      '/api/v1/cockpit/sessions/{id}/delete-preview': { get: { summary: '删除驾驶舱会话前的预检：运行状态、外部终端、worktree 脏改动与未合并提交',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '预检信息', ...json('SessionDeletePreview') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '不是驾驶舱会话', ...json('Error') } } } },
      '/api/v1/cockpit/sessions/{id}/delete': { post: { summary: '删除驾驶舱会话：停止进程、清理控制目录/日志/附件，并按需清理本机 worktree 与 agent-os/* 分支',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stopActiveDelegationsQuery], requestBody: { required: false, ...json('SessionDelete') },
        responses: { 200: { description: '删除结果', ...json('SessionDeleteResult') }, ...errors, 404: { description: '会话不存在', ...json('Error') }, 409: { description: '不能安全删除', ...json('Error') } } } },
      '/api/v1/stages/{id}/diffs': { get: { summary: '本机会话只读改动；默认是任务起点至当前工作区的累计改动，round 选择某轮增量，file 选择单个文件的 patch；读取不新增历史',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, { name: 'round', in: 'query', required: false, schema: { type: 'integer' } }, { name: 'file', in: 'query', required: false, schema: { type: 'string' } }],
        responses: { 200: { description: '改动快照与 patch', ...json('LocalDiffResponse') }, ...errors, 409: { description: '不是本机驾驶舱会话', ...json('Error') } } } },
      '/api/v1/stages/{id}/files': {
        get: { summary: '浏览本机会话 worktree 里的文件或目录（附 etag、mtimeMs 与可写状态）；path 为相对 worktree 根的路径或落在 worktree 内的绝对路径，越界与符号链接逃逸一律拒绝；文本最多返回 1 MB',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, { name: 'path', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '文本内容、目录条目，或图片 / 二进制的类型与大小', ...json('WorktreeFile') }, ...errors, 404: { description: '文件不存在', ...json('Error') }, 409: { description: '不是本机驾驶舱会话或执行尝试已变化', ...json('Error') }, 415: { description: '不是普通文件', ...json('Error') } } },
        put: { summary: '以乐观锁（expectedEtag）安全写回本机会话 worktree 中的已有文本文件；拒绝越界、符号链接逃逸与 .git 内部元数据，运行中/已卸载/归档/验收/在别处返回 409，并发修改返回 409 与最新内容',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt],
          requestBody: { required: true, ...json('WorktreeFileWrite') },
          responses: { 200: { description: '原子写回成功与新 etag', ...json('WorktreeFileWriteResult') }, ...errors, 403: { description: '禁止修改 .git 元数据', ...json('Error') }, 404: { description: '文件不存在', ...json('Error') }, 409: { description: '会话只读或 etag 冲突（含最新内容）', ...json('WorktreeFileWriteConflict') }, 413: { description: '超过 1 MB 上限', ...json('Error') }, 415: { description: '非文本或二进制文件', ...json('Error') } } },
      },
      '/api/v1/stages/{id}/files/tree': { get: { summary: '递归读取会话 worktree 的可筛选目录树（忽略 .git/node_modules/dist/target 等高频构建目录，带上限截断并叠加相对基线的 Git 变更状态 M/A/D/R/?；兼容已卸载快照树）',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          stageAttempt,
          { name: 'query', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'onlyChanged', in: 'query', required: false, schema: { type: 'boolean' } },
        ],
        responses: { 200: { description: '可筛选文件树与变更计数', ...json('WorktreeTreeResponse') }, ...errors, 404: { description: '工作区或快照不存在', ...json('Error') }, 409: { description: '不是本机驾驶舱会话或执行尝试已变化', ...json('Error') } } } },
      '/api/v1/stages/{id}/files/raw': { get: { summary: '会话 worktree 里一张图片的原始字节（PNG / JPEG / GIF / WebP / SVG，最多 20 MB），供桌面端预览；其他类型拒绝',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, { name: 'path', in: 'query', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '图片字节，content-type 为识别出的图片类型' }, ...errors, 404: { description: '文件不存在', ...json('Error') }, 409: { description: '不是本机驾驶舱会话或执行尝试已变化', ...json('Error') }, 413: { description: '图片过大', ...json('Error') }, 415: { description: '不是可预览的图片', ...json('Error') } } } },
      '/api/v1/stages/{id}/escape': { post: { summary: '先停止驾驶舱的本机 Agent 进程，再返回安全的终端 resume 命令；支持 Claude、Codex 与 agy，模式可立即交出、等待本轮结束或打断后交出',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, stopActiveDelegationsQuery], requestBody: { required: true, ...json('SessionEscape') },
        responses: { 202: { description: '交出完成或已排队，返回 worktree、sessionId 与对应 Agent 的 resume 命令', ...json('LocalEscapeResult') }, ...errors, 409: { description: '不能安全交出或执行尝试已变化', ...json('Error') } } } },
      '/api/v1/stages/{id}/switch': { post: { summary: '在本会话里把驾驶舱会话交给另一个 Agent：这一轮结束后停止当前 Agent，同一 worktree 上由目标 Agent 接着（接回它自己以前的会话或开新会话），沿用权限档位',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, stopActiveDelegationsQuery], requestBody: { required: true, ...json('SessionSwitch') },
        responses: { 202: { description: '已登记；pending 为 true 表示这一轮还在跑，结束后交接', ...json('SessionSwitchResult') }, ...errors, 409: { description: '不能交接或执行尝试已变化', ...json('Error') } } },
        delete: { summary: '取消还没执行的本会话交接；已经开始停当前 Agent 时不能取消',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, { name: 'requestId', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { 200: { description: '是否取消了一条登记', ...json('SessionSwitchCancel') }, ...errors, 409: { description: '已经在交接或执行尝试已变化', ...json('Error') } } } },
      '/api/v1/stages/{id}/fork-summary': { post: { summary: '带摘要新开会话：这一轮结束后停止当前 Agent，同一个 Agent 在同一 worktree 上开新的原生会话，第一条输入是本会话的结构化摘要；不计入人工介入，可用 DELETE /switch 取消',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, stopActiveDelegationsQuery], requestBody: { required: true, ...json('SessionForkSummary') },
        responses: { 202: { description: '已登记；pending 为 true 表示这一轮还在跑，结束后换上下文', ...json('SessionSwitchResult') }, ...errors, 409: { description: '不能换上下文或执行尝试已变化', ...json('Error') } } } },
      '/api/v1/stages/{id}/accept': { post: { summary: '验收驾驶舱会话最后一个已完成轮次，关闭输入并结束工作项',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, stopActiveDelegationsQuery],
        responses: { 202: { description: '已提交验收，等待 CLI 退出' }, ...errors, 409: { description: '轮次仍在运行、未声明完成、或执行尝试已变化', ...json('Error') } } } },
      '/api/v1/stages/{id}/handoff': { post: { summary: '以已完成轮次的完整快照、最近对话流（含说话角色）、结论、关联附件和改动创建另一个 Agent 的独立会话；requestId 重试不重复创建或计数',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt, stopActiveDelegationsQuery], requestBody: { required: true, ...json('SessionHandoff') },
        responses: { 201: { description: '已创建转交会话', ...json('SessionHandoffResponse') }, 200: { description: '返回已创建的同一次转交', ...json('SessionHandoffResponse') }, ...errors,
          404: { description: '来源不存在', ...json('Error') }, 409: { description: '来源状态或快照已变化', ...json('Error') } } } },
      '/api/v1/coordination/conversations': {
        get: { summary:'总协调对话及可用 Agent',responses:{200:{description:'对话列表与 Agent 的获准项目',...json('CoordinationIndex')},401:errors[401]} },
        post: { summary:'创建总协调对话',requestBody:{required:true,...json('CoordinationCreate')},responses:{201:{description:'对话',...json('CoordinationConversation')},...errors} },
      },
      '/api/v1/coordination/conversations/{id}/messages': {
        parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],
        get:{summary:'协调快照：消息、动作和关联任务；nextBefore 为较早历史游标',parameters:[{name:'before',in:'query',schema:{type:'integer',minimum:1}}],responses:{200:{description:'快照与事件序号',...json('CoordinationSnapshot')},...errors}},
        post:{summary:'持久接收消息。总管对话：scope 为这条消息的项目范围，写动作先出提议卡；旧对话：discuss 只讨论，delegate 明确允许单任务发布（有总管对话后旧对话只读，返回 409）',requestBody:{required:true,...json('CoordinationPost')},responses:{202:{description:'已收到',...json('CoordinationMessage')},...errors,409:{description:'幂等键冲突'}}},
      },
      '/api/v1/coordination/advice': { get: { summary: '总管对每组待决定事项的处理建议（只含现在还有事项的组）；fresh 为 false 表示总管还没看过最新版本', responses: { 200: { description: '建议', content: { 'application/json': { schema: { type: 'object', properties: { advice: { type: 'array', items: ref('CoordinationAdvice') } }, required: ['advice'] } } } }, 401: errors[401] } } },
      '/api/v1/coordination/advice/{group}/retry': { post: { summary: '重试写失败的处理建议', parameters: [{ name: 'group', in: 'path', required: true, schema: { type: 'string' } }], responses: { 202: { description: '已排队' }, ...errors } } },
      '/api/v1/coordination/main': { post: { summary: '取得（必要时创建）总管对话：常驻、覆盖协调 Agent 获准的全部项目；之后其余对话只读', responses: { 200: { description: '总管对话', ...json('CoordinationConversation') }, ...errors } } },
      '/api/v1/coordination/proposals/{id}/confirm': { post: { summary: '确认总管的提议：同一事务里登记并执行写动作，重复确认返回同一结果；业务校验不通过时提议记为失败', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '提议', ...json('CoordinationProposal') }, ...errors } } },
      '/api/v1/coordination/proposals/{id}/decline': { post: { summary: '作废总管的提议（「先不」）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '提议', ...json('CoordinationProposal') }, ...errors } } },
      '/api/v1/coordination/status': { get: { summary: '协调的运行状态：是否暂停、正在处理什么、排队与失败的输入', responses: { 200: { description: '状态', ...json('CoordinationStatus') }, 401: errors[401] } } },
      '/api/v1/coordination/pause': { post: { summary: '暂停协调：不再调用协调模型、不再回流；用户消息照常排队，任务中心与 Worker 照常运行', responses: { 200: { description: '状态', ...json('CoordinationStatus') }, ...errors } } },
      '/api/v1/coordination/resume': { post: { summary: '恢复协调：全量核对补齐暂停期间的状态，再处理排队的输入', responses: { 200: { description: '状态', ...json('CoordinationStatus') }, 401: errors[401] } } },
      '/api/v1/coordination/interventions': { get: { summary: '介入记录：各标签的消息数、未标注的管理员消息数与后台跟进的状态分布', parameters: [{ name: 'conversationId', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: '统计' }, 401: errors[401] } } },
      '/api/v1/coordination/conversations/{id}/followups': { get: { summary: '对话的后台跟进', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '跟进', content: { 'application/json': { schema: { type: 'object', properties: { followups: { type: 'array', items: ref('CoordinationFollowup') } }, required: ['followups'] } } } }, 401: errors[401], 404: { description: '对话不存在', ...json('Error') } } } },
      '/api/v1/coordination/followups/{id}/retry': { post: { summary: '重试失败的后台跟进', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 202: { description: '已排队' }, ...errors, 409: { description: '当前不能重试' } } } },
      '/api/v1/coordination/conversations/{id}/messages/{messageId}/label': { post: { summary: '标注自己发出的消息的介入类型（null 清除）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'messageId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '更新后的消息', ...json('CoordinationMessage') }, ...errors, 404: { description: '只能标注自己发出的消息', ...json('Error') } } } },
      '/api/v1/coordination/conversations/{id}/messages/{messageId}/retry': {
        post:{summary:'重试失败消息，沿用已保存动作',parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}},{name:'messageId',in:'path',required:true,schema:{type:'string'}}],responses:{202:{description:'已排队'},...errors,409:{description:'当前不能重试'}}},
      },
      '/api/v1/openapi.json': { get: { summary: '本文档', security: [], responses: { 200: { description: 'OpenAPI 3.1' } } } },
      '/api/v1/auth/rotate': { post: { summary: '轮换管理员令牌（旧令牌立即失效，新令牌只返回这一次）', responses: { 200: { description: '新令牌', ...json('Token') }, 401: errors[401] } } },
      '/api/v1/setup': {
        get: { summary: '读取桌面接入配置（不返回 Key）', responses: { 200: { description: '配置', ...json('SetupSnapshot') }, 401: errors[401] } },
        post: { summary: '保存连接、Agent 或项目配置；重启核心后生效', requestBody: { required: true, ...json('SetupChange') },
          responses: { 200: { description: '保存后的配置', ...json('SetupSnapshot') }, ...errors, 409: { description: '配置已变化', ...json('Error') } } },
      },
      '/api/v1/setup/connection-creations/{key}': { get: { summary: '按幂等键检查供应商创建结果', parameters: [{ name:'key', in:'path', required:true, schema:{type:'string',format:'uuid'} }],
        responses: { 200: { description:'当前配置；若创建成功含 createdConnectionId', ...json('SetupSnapshot') }, ...errors } } },
      '/api/v1/setup/connection-diagnostics': { post: { summary: '检测草稿连接、获取模型列表或测试模型（用量计入所选项目的统计，不保存草稿）', requestBody: { required: true, ...json('ConnectionDiagnostics') },
        responses: { 200: { description: '诊断结果；上游失败也以结构化结果返回', ...json('ConnectionDiagnosticsResult') }, ...errors,
          409: { description: '配置已变化或项目已有测试在执行', ...json('Error') }, 503: { description: '未启用连接诊断', ...json('Error') } } } },
      '/api/v1/setup/check-repository': { post: { summary: '检查 GitHub App 是否能访问仓库', requestBody: { required: true, ...json('RepositoryCheck') },
        responses: { 200: { description: '检查结果', ...json('RepositoryCheckResult') }, ...errors } } },
      '/api/v1/machines': { get: { summary: '远端机器列表（D24）', responses: { 200: { description: '机器', ...json('Machines') }, 401: errors[401] } } },
      '/api/v1/machines/join-codes': { post: { summary: '生成一次性加入码（10 分钟内有效，只返回这一次）', requestBody: { required: true, ...json('MachineSettings') },
        responses: { 200: { description: '加入码', ...json('JoinCode') }, ...errors, 503: { description: '未配置 Worker 入口', ...json('Error') } } } },
      '/api/v1/machines/{id}': { put: { summary: '修改机器的名称、最大并发与可执行的项目（立即生效）', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, ...json('MachineSettings') }, responses: { 200: { description: '修改后的机器', ...json('Machine') }, ...errors, 404: { description: '机器不存在或已吊销', ...json('Error') } } } },
      '/api/v1/machines/{id}/revoke': { post: { summary: '吊销机器：凭证立即失效，运行中的尝试作废并重新指派', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '吊销后的机器', ...json('Machine') }, ...errors, 404: { description: '机器不存在', ...json('Error') } } } },
      '/api/v1/projects': { get: { summary: '项目列表', responses: { 200: { description: '项目', content: { 'application/json': { schema: { type: 'object', properties: { projects: { type: 'array', items: ref('ProjectSummary') } }, required: ['projects'] } } } }, 401: errors[401] } } },
      '/api/v1/projects/{id}/agent-options': {
        get: {
          summary: '发布任务时按阶段能力可选的执行 Agent',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '可选 Agent', ...json('PublishAgentOptions') }, 401: errors[401], 404: { description: '项目不存在', ...json('Error') } },
        },
      },
      '/api/v1/stages/{id}/activity': { get: { summary: '执行中的 Agent 在做什么：这次尝试的日志按引擎解析成按时间排列的步骤（说的话、工具调用与成败、结论），以及能否补充消息与接管（PC-07）',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'attempt', in: 'query', required: false, schema: { type: 'integer' } }],
        responses: { 200: { description: '活动', ...json('StageActivity') }, 401: errors[401], 404: { description: '阶段不存在', ...json('Error') } } } },
      '/api/v1/attachments': { post: { summary: '上传一个附件（驾驶舱会话用）：请求体是文件原始字节，Content-Type 为文件类型，X-Attachment-Name 为 URI 编码的文件名；图片按文件头识别，单个最多 20 MB、图片最多 5 MB',
        parameters: [{ name: 'X-Attachment-Name', in: 'header', required: false, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        responses: { 201: { description: '已保存', ...json('Attachment') }, ...errors, 413: { description: '附件过大', ...json('Error') } } } },
      '/api/v1/attachments/{id}': { get: { summary: '读取附件内容（桌面端预览）；图片按识别出的类型返回，其他一律以下载返回',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '附件内容' }, 401: errors[401], 404: { description: '附件不存在', ...json('Error') } } } },
      '/api/v1/stages/{id}/input': { post: { summary: '给执行中的 Agent 补充一条消息（PC-07 第一片，只支持本机执行的 Claude Code 与 Codex 且须打开 worker.liveInput）：并入当前一轮，它做完当前这一步后看到',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, ...json('StageInput') },
        responses: { 202: { description: '已写进控制目录（送达见阶段活动）' }, ...errors, 409: { description: '这次执行不能补充消息，原因见 error', ...json('Error') } } } },
      '/api/v1/stages/{id}/permission-mode': { post: { summary: '切换驾驶舱会话的引擎权限模式；Codex 从下一轮生效，不计入人工介入',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: true, ...json('PermissionMode') },
        responses: { 202: { description: '模式切换已写进控制目录' }, ...errors, 409: { description: '会话不能切换模式', ...json('Error') } } } },
      '/api/v1/stages/{id}/model': { post: { summary: '切换驾驶舱会话的模型；Claude Code 与 agy 立即切换，Codex 从下一轮生效，不计入人工介入',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: true, ...json('SessionModelChange') },
        responses: { 202: { description: '模型切换已写进控制目录' }, ...errors, 409: { description: '会话不能切换模型', ...json('Error') } } } },
      '/api/v1/stages/{id}/effort': { post: { summary: '切换驾驶舱会话的思考强度；Claude Code 与 agy 立即切换，Codex 从下一轮生效，不计入人工介入',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: true, ...json('SessionEffortChange') },
        responses: { 202: { description: '思考强度切换已写进控制目录' }, ...errors, 409: { description: '会话不能切换思考强度', ...json('Error') } } } },
      '/api/v1/stages/{id}/service-tier': { post: { summary: '切换驾驶舱会话的速度档位（Fast / Ultrafast / 标准）；Claude Code 立即切换，Codex 从下一轮生效，不计入人工介入',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt], requestBody: { required: true, ...json('SessionServiceTierChange') },
        responses: { 202: { description: '速度档位切换已写进控制目录' }, ...errors, 409: { description: '会话不能切换速度档位', ...json('Error') } } } },
      '/api/v1/stages/{id}/takeover': { post: { summary: '直接接管这次执行（PC-07 第二片，条件同运行中输入）：之后每一轮结束都等你说话，总管、关系安排与追加要求不再中止它；不按静默超时与时长上限中止，偃师断线也不会自动交还',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt],
        responses: { 200: { description: '已接管（同一个人重复接管返回原来的接管）', ...json('StageTask') }, ...errors, 409: { description: '不能接管，原因见 error', ...json('Error') } } } },
      '/api/v1/stages/{id}/interrupt': { post: { summary: '打断这一步（只在接管期间）：正在跑的工具被拒绝、这一轮结束，进程不退出，等你再说话',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt],
        responses: { 202: { description: '已写进控制目录（这一轮的结束见阶段活动）' }, ...errors, 409: { description: '没有接管或执行已结束，原因见 error', ...json('Error') } } } },
      '/api/v1/stages/{id}/handback': { post: { summary: '交还总管：先核对这次执行开始时的提交仍在分支历史里，再关闭输入；它做完手上这一轮后正常结束，结论照常交给后续阶段。最后一轮被打断后没有再继续时，阶段转待人处理',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt],
        responses: { 200: { description: '已交还，附核对过的现场（stageTask、snapshot）' }, ...errors, 409: { description: '没有接管，或分支历史被改写不能直接交还，原因见 error', ...json('Error') } } } },
      '/api/v1/stages/{id}/approvals/{requestId}': { post: { summary: '工具审批（仅接管期间）：普通工具批准一次，Codex 权限请求批准本轮。批准只在容器与核心代理的边界内生效',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'requestId', in: 'path', required: true, schema: { type: 'string' } }, stageAttempt],
        requestBody: { required: true, ...json('StageApprovalDecision') },
        responses: { 202: { description: '已写进控制目录（seq、approval）' }, ...errors, 409: { description: '没有接管、请求不存在或已回答，原因见 error', ...json('Error') } } } },
      '/api/v1/policies': {
        get: { summary: '审批规则（总管代办）：规则表、各项目开关与最近 100 条代办', responses: { 200: { description: '审批规则', ...json('Policies') }, 401: errors[401] } },
        put: { summary: '打开或关闭某个项目的一条规则；锁定的类别不能打开；关闭时撤销这条规则还没执行的代办', requestBody: { required: true, ...json('PolicySet') },
          responses: { 200: { description: '各项目开关' }, ...errors } },
      },
      '/api/v1/policies/actions/{id}/revoke': { post: { summary: '撤销还没执行的代办，事情留给你', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '代办', ...json('PolicyAction') }, ...errors } } },
      '/api/v1/progress': {
        get: {
          summary: '进度图：未归档、还没结束或 since 之后有变化的任务，每个任务按阶段的时间段；以及它们之间的关系',
          parameters: [
            { name: 'since', in: 'query', required: false, description: '缺省为 7 天前', schema: { type: 'string', format: 'date-time' } },
            { name: 'project', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'workItemId', in: 'query', required: false, description: '只要这一个任务（含已归档的），用于按事件增量更新', schema: { type: 'string' } },
          ],
          responses: { 200: { description: '进度', ...json('Progress') }, 400: errors[400], 401: errors[401], 404: { description: '项目未配置', ...json('Error') } },
        },
      },
      '/api/v1/usage': {
        get: {
          summary: '模型用量总览：所有项目合计与各项目合计（按官方价折算，只统计不限额）',
          parameters: [{ name: 'since', in: 'query', required: false, description: '只统计该时刻（ISO 时间）及之后的调用；缺省为全部', schema: { type: 'string', format: 'date-time' } }],
          responses: { 200: { description: '用量总览', ...json('UsageOverview') }, 400: errors[400], 401: errors[401] },
        },
      },
      '/api/v1/projects/{id}/usage': {
        get: {
          summary: '项目模型用量统计（按官方价折算，只统计不限额）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '用量', ...json('ProjectUsage') }, 401: errors[401], 404: { description: '项目不存在', ...json('Error') } },
        },
      },
      '/api/v1/gates': {
        get: {
          summary: '门禁审批列表（桌面端「需要我决定」）',
          parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'approved', 'rejected', 'changes_requested', 'stopped', 'superseded'] } }],
          responses: { 200: { description: '门禁审批', content: { 'application/json': { schema: { type: 'object', properties: { gates: { type: 'array', items: ref('GateApproval') } }, required: ['gates'] } } } }, 401: errors[401] },
        },
      },
      '/api/v1/gates/{id}/{decision}': {
        post: {
          summary: '对门禁审批作决定：approve 批准（方案审核交给研发；合并门禁由 App 合并；发布门禁触发发布流水线）、reject 拒绝、request-changes 要求修改（方案审核按意见出新一版；合并门禁退回研发；发布门禁不支持）、stop 停止任务',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'decision', in: 'path', required: true, schema: { type: 'string', enum: ['approve', 'reject', 'request-changes', 'stop'] } },
          ],
          requestBody: { required: false, ...json('GateDecision') },
          responses: { 200: { description: '决定后的审批', ...json('GateApproval') }, 401: errors[401], 404: { description: '不存在', ...json('Error') }, 409: { description: '已决定或已作废', ...json('Error') } },
        },
      },
      '/api/v1/candidates': {
        get: {
          summary: 'Issue 候选列表（桌面端「建议区」取 status=suggested）',
          parameters: [
            { name: 'projectId', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'suggested', 'admitted', 'rejected', 'closed'] } },
          ],
          responses: { 200: { description: '候选', content: { 'application/json': { schema: { type: 'object', properties: { candidates: { type: 'array', items: ref('IssueCandidate') } }, required: ['candidates'] } } } }, 401: errors[401] },
        },
      },
      '/api/v1/candidates/{id}/{decision}': {
        post: {
          summary: '对候选作决定：approve 生成工作项（不改写原评分）、reject 拒绝、rescore 要求重评（下一轮收录时重新评分）',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'decision', in: 'path', required: true, schema: { type: 'string', enum: ['approve', 'reject', 'rescore'] } },
          ],
          requestBody: { required: false, ...json('CandidateDecision') },
          responses: { 200: { description: '决定后的候选', ...json('IssueCandidate') }, 401: errors[401], 404: { description: '不存在', ...json('Error') }, 409: { description: '当前状态不能作此决定', ...json('Error') } },
        },
      },
      '/api/v1/projects/{id}/intake': {
        get: {
          summary: 'Issue 收录概况：准入模式、影子模式进度、各阈值下的误放与漏放',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '概况', ...json('IntakeReport') }, 401: errors[401], 404: { description: '项目没有配置 Issue 收录', ...json('Error') } },
        },
      },
      '/api/v1/projects/{id}/intake/confirm': {
        post: {
          summary: '确认自动准入阈值：影子模式须已达到天数或候选数；已开启自动准入时用于调整阈值',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('ThresholdConfirm') },
          responses: { 200: { description: '新的概况', ...json('IntakeReport') }, ...errors, 404: { description: '项目没有配置 Issue 收录', ...json('Error') }, 409: { description: '影子模式尚未结束或还没有开始收录', ...json('Error') } },
        },
      },
      '/api/v1/projects/{id}/intake/skip-shadow': {
        post: {
          summary: '跳过影子模式，直接按配置阈值（默认 80）开启自动准入',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '新的概况', ...json('IntakeReport') }, 401: errors[401], 404: { description: '项目没有配置 Issue 收录', ...json('Error') }, 409: { description: '已开启自动准入', ...json('Error') } },
        },
      },
      '/api/v1/projects/{id}/issues/sync': {
        post: {
          summary: '立即执行一轮 Issue 收录（同步、评分、准入）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 204: { description: '已完成' }, 401: errors[401], 404: { description: '项目没有配置 Issue 收录', ...json('Error') } },
        },
      },
      '/api/v1/clarifications': {
        get: {
          summary: '澄清问题列表（桌面端「需要我决定」）',
          parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'answered', 'superseded'] } }],
          responses: { 200: { description: '澄清', content: { 'application/json': { schema: { type: 'object', properties: { clarifications: { type: 'array', items: ref('ProductArtifact') } }, required: ['clarifications'] } } } }, 401: errors[401] },
        },
      },
      '/api/v1/clarifications/{id}/answer': {
        post: {
          summary: '回答一轮澄清；产品阶段随即带着回答重新执行',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('ClarificationAnswer') },
          responses: { 200: { description: '作答后的澄清', ...json('ProductArtifact') }, ...errors, 404: { description: '不存在', ...json('Error') }, 409: { description: '已经作答或已作废', ...json('Error') } },
        },
      },
      '/api/v1/escalations': {
        get: {
          summary: '越界请求列表（桌面端「需要我决定」）',
          parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'approved', 'rejected'] } }],
          responses: { 200: { description: '越界请求', content: { 'application/json': { schema: { type: 'object', properties: { escalations: { type: 'array', items: ref('Escalation') } }, required: ['escalations'] } } } }, 401: errors[401] },
        },
      },
      '/api/v1/escalations/{id}/{decision}': {
        post: {
          summary: '批准（approve）或拒绝（reject）越界请求；批准后阶段重新开始，拒绝后任务停止',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'decision', in: 'path', required: true, schema: { type: 'string', enum: ['approve', 'reject'] } },
          ],
          requestBody: { required: false, ...json('EscalationDecision') },
          responses: { 200: { description: '决定后的越界请求', ...json('Escalation') }, 401: errors[401], 404: { description: '不存在', ...json('Error') }, 409: { description: '已经决定过', ...json('Error') } },
        },
      },
      '/api/v1/stages/{id}/logs': {
        get: {
          summary: '阶段执行日志（容器原始输出）',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'attempt', in: 'query', required: false, schema: { type: 'integer' }, description: '缺省为最近一次有日志的尝试' },
          ],
          responses: { 200: { description: '日志', ...json('StageLog') }, 401: errors[401], 404: { description: '阶段不存在或没有日志', ...json('Error') } },
        },
      },
      '/api/v1/snapshot': { get: { summary: '看板完整快照', responses: { 200: { description: '快照', ...json('Snapshot') }, 401: errors[401] } } },
      '/api/v1/events': {
        get: {
          summary: 'SSE 事件流（设备令牌按驾驶舱会话做服务端投影过滤）',
          description: [
            '每条消息带 `id: <seq>`，`event:` 为 TaskEvent.type，`data:` 为 TaskEvent JSON。',
            '重连时用 `Last-Event-ID` 头（或首次连接时用 `lastEventId` 查询参数，取快照的 seq）补发其后的全部事件。',
            '都不提供时只推送连接之后的新事件。',
            '当认证主体为已配对设备（`mobile_cockpit` / `remote_desktop`）时，服务端按正向白名单过滤掉所有工厂实体事件，并在跳过事件后下发 `event: sync`（data 为 SyncEvent，同时兼容 TaskEvent 字段形状）以推进 `Last-Event-ID` 续传水位。',
            '无法补发时发送 `event: reset`（data 为 ResetEvent）并关闭连接：本机管理员应重新拉取 `/api/v1/snapshot`，设备令牌（手机与远端 Mac）应重新拉取 `/api/v1/cockpit` 并以 `latestEventSeq` 续传。',
          ].join('\n'),
          parameters: [
            { name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'integer' } },
            { name: 'lastEventId', in: 'query', required: false, schema: { type: 'integer' } },
          ],
          responses: { 200: { description: 'text/event-stream', content: { 'text/event-stream': { schema: { oneOf: [ref('TaskEvent'), ref('SyncEvent'), ref('ResetEvent')] } } } }, 401: errors[401] },
        },
      },
      '/api/v1/work-items/archive': { post: { summary: '归档或取消归档已结束的任务（只是从看板收起，不改变状态与清理）', requestBody: { required: true, ...json('WorkItemArchive') },
        responses: { 200: { description: '实际变化与没有变化的任务', ...json('WorkItemArchiveResult') }, ...errors } } },
      '/api/v1/work-items': {
        get: {
          summary: '工作项列表',
          parameters: [{ name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { 200: { description: '工作项', content: { 'application/json': { schema: { type: 'object', properties: { workItems: { type: 'array', items: ref('WorkItem') } }, required: ['workItems'] } } } }, 401: errors[401] },
        },
        post: {
          summary: '手动发布工作项',
          requestBody: { required: true, ...json('NewWorkItem') },
          responses: { 201: { description: '已创建', ...json('WorkItemDetail') }, ...errors },
        },
      },
      '/api/v1/work-items/{id}': {
        get: {
          summary: '工作项详情',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '详情', ...json('WorkItemDetail') }, 401: errors[401], 404: { description: '不存在', ...json('Error') } },
        },
      },
      ...Object.fromEntries(['retry', 'stop', 'resume'].map(action => [`/api/v1/work-items/{id}/${action}`, {
        post: {
          summary: action === 'retry' ? '重试当前受阻阶段（新尝试，保留历史与审批）'
            : action === 'resume' ? '接着这次执行的 Claude Code / Codex 会话重新执行（PC-07 第五、六片）：校验同重试，沿用原来的 Agent、只在本机执行，认领即由你直接接管；会话记录要还在'
            : '停止受阻工作项（不撤销已发生的外部操作）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('WorkItemControl') },
          responses: { 200: { description: '更新后的详情', ...json('WorkItemDetail') }, ...errors,
            404: { description: '工作项不存在', ...json('Error') },
            409: { description: '状态已变化、等待审批或前置条件未满足', ...json('Error') },
            503: { description: '核心未启用任务控制', ...json('Error') } },
        },
      }])),
      '/api/v1/work-items/{id}/release-receipt': { post: {
        summary: '人工关联原派发的运行，或以 runId: null 确认没有派发。只登记核对结果，不派发工作流也不重试阶段',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, ...json('ReleaseReceiptInput') },
        responses: { 200: { description: '已登记。关联运行后重试会核验部署；确认没有派发后重试会重新开出发布审批', ...json('WorkItemDetail') }, ...errors,
          404: { description: '工作项不存在', ...json('Error') }, 409: { description: '发布意图已变化，或运行与部署证据不匹配', ...json('Error') },
          503: { description: '核心未启用发布回执恢复', ...json('Error') } },
      } },
      '/api/v1/work-item-relations': {
        get: {
          summary: '按状态列出任务关系（缺省为等批准的），供「待我决定」使用',
          parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['awaiting_decision', 'active', 'rejected', 'removed'] } }],
          responses: { 200: { description: '关系', content: { 'application/json': { schema: { type: 'object', properties: { relations: { type: 'array', items: ref('WorkItemRelation') } }, required: ['relations'] } } } }, 400: errors[400], 401: errors[401] },
        },
        post: {
          summary: '登记任务关系（可跨项目）：context 交付来源结论的固定版本，depends_on 等来源完整完成；给已开始的目标加前置依赖会经运行中纠正暂停',
          requestBody: { required: true, ...json('WorkItemRelationInput') },
          responses: { 201: { description: '已登记', ...json('WorkItemRelation') }, ...errors,
            403: { description: '来源或目标不在核心配置的项目内', ...json('Error') }, 404: { description: '来源或目标不存在', ...json('Error') },
            409: { description: '会形成循环、已有相同关系、目标已完成或已停止、同键不同内容', ...json('Error') } },
        },
      },
      '/api/v1/work-item-relations/{id}/decision': {
        post: {
          summary: '批准或拒绝等决定的关系',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('WorkItemRelationDecision') },
          responses: { 200: { description: '更新后的关系', ...json('WorkItemRelation') }, ...errors, 404: { description: '不存在', ...json('Error') }, 409: { description: '当前不需要决定', ...json('Error') } },
        },
      },
      '/api/v1/work-item-relations/{id}/remove': {
        post: {
          summary: '移除关系：前置依赖不再阻止目标；已送达的资料不会从已执行的尝试里撤回',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('WorkItemRelationRemove') },
          responses: { 200: { description: '更新后的关系', ...json('WorkItemRelation') }, ...errors, 404: { description: '不存在', ...json('Error') }, 409: { description: '已不再生效', ...json('Error') } },
        },
      },
      '/api/v1/instructions': {
        get: {
          summary: '按状态列出运行中纠正的要求（缺省为待批准的改变方案），供「待我决定」使用',
          parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pausing', 'awaiting_approval', 'applied', 'loaded', 'verified', 'rejected', 'superseded'] } }],
          responses: { 200: { description: '要求', content: { 'application/json': { schema: { type: 'object', properties: { instructions: { type: 'array', items: ref('WorkItemInstruction') } }, required: ['instructions'] } } } },
            400: errors[400], 401: errors[401] },
        },
      },
      '/api/v1/work-items/{id}/instructions': {
        post: {
          summary: '给任务追加执行要求（运行中纠正）：立即阻挡旧方向，确认旧执行退出后再载入；已合并或已完成的任务改为新建修正任务',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('WorkItemInstructionInput') },
          responses: { 202: { description: '已收到并建立阻挡；之后的进展见 instruction.status 与 work_item.instruction 事件',
            content: { 'application/json': { schema: { type: 'object', properties: { instruction: ref('WorkItemInstruction'), workItem: ref('WorkItemDetail') }, required: ['instruction', 'workItem'] } } } }, ...errors,
            404: { description: '工作项不存在', ...json('Error') },
            409: { description: '控制版本已变化（他人刚修改过）、同键不同内容、任务已停止或已进入清理', ...json('Error') },
            503: { description: '核心未启用任务控制', ...json('Error') } },
        },
      },
      '/api/v1/work-items/{id}/instructions/{instructionId}/decision': {
        post: {
          summary: '批准或拒绝「改变方案」的要求；拒绝后任务按原要求继续',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'instructionId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('WorkItemInstructionDecision') },
          responses: { 200: { description: '更新后的详情', ...json('WorkItemDetail') }, ...errors,
            404: { description: '要求不存在', ...json('Error') },
            409: { description: '这条要求当前不需要审批', ...json('Error') },
            503: { description: '核心未启用任务控制', ...json('Error') } },
        },
      },
      '/api/v1/work-items/{id}/discussion/interrupt': {
        post: {
          summary: '打断这一步：中止这个任务正在生成的产品经理回复，那条消息记为回复失败（可重试）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 202: { description: '已打断' }, 401: errors[401], 404: { description: '工作项不存在', ...json('Error') }, 409: { description: '没有正在生成的回复', ...json('Error') } },
        },
      },
      '/api/v1/work-items/{id}/discussion': {
        get: {
          summary: '工作项讨论区的全部消息',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '讨论区', ...json('Discussion') }, 401: errors[401], 404: { description: '不存在', ...json('Error') } },
        },
        post: {
          summary: '在讨论区发言；产品经理在后台回复，进度经 discussion.updated 事件推送',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('DiscussionPost') },
          responses: { 202: { description: '已收下的消息（回复中）', ...json('DiscussionMessage') }, ...errors, 404: { description: '不存在', ...json('Error') }, 409: { description: '正在回复上一条', ...json('Error') }, 503: { description: '核心未启用讨论区', ...json('Error') } },
        },
      },
      '/api/v1/projects/{id}/discussion': {
        get: { summary: '项目总对话，与工作项讨论隔离', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '项目消息', ...json('ProjectDiscussion') }, 401: errors[401], 404: { description: '项目不存在', ...json('Error') } } },
        post: { summary: '在项目总对话中发言，用量计入项目统计', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json('DiscussionPost') }, responses: { 202: { description: '已收下的消息', ...json('ProjectDiscussionMessage') }, ...errors,
            404: { description: '项目不存在', ...json('Error') }, 409: { description: '正在回复', ...json('Error') }, 503: { description: '未启用讨论', ...json('Error') } } },
      },
      '/api/v1/projects/{id}/discussion/retry': { post: { summary: '重试项目最近一条失败回复',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 202: { description: '等待回复的消息', ...json('ProjectDiscussionMessage') }, ...errors, 404: { description: '项目不存在', ...json('Error') },
          409: { description: '没有失败消息或正在回复', ...json('Error') }, 503: { description: '未启用讨论', ...json('Error') } } } },
      '/api/v1/project-reviews': {get:{summary:'全部已配置项目的待审方案与巡检建议',responses:{200:{description:'待审事项',...json('ProjectReviews')},401:errors[401]}}},
      '/api/v1/projects/{id}/inspection': {post:{summary:'管理员主动发起只读巡检，用量计入项目统计',
        parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],requestBody:{required:true,...json('ProjectInspection')},
        responses:{202:{description:'巡检消息',...json('ProjectDiscussionMessage')},...errors,404:{description:'项目不存在',...json('Error')},409:{description:'已有回复进行中',...json('Error')},503:{description:'未启用讨论',...json('Error')}}}},
      '/api/v1/projects/{id}/suggestions/decision': {post:{summary:'挑选巡检建议转需求或拒绝，批量原子且幂等',
        parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],requestBody:{required:true,...json('ProjectSuggestionsDecision')},
        responses:{200:{description:'已处理建议',...json('ProjectSuggestions')},...errors,404:{description:'项目或建议不存在',...json('Error')},409:{description:'建议已处理',...json('Error')}}}},
      '/api/v1/projects/{id}/plans/{planId}/decision': {post:{summary:'审核指定版本项目方案，批准时幂等创建任务与依赖',
        parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}},{name:'planId',in:'path',required:true,schema:{type:'string'}}],
        requestBody:{required:true,...json('ProjectPlanDecision')},responses:{200:{description:'审核结果',...json('ProjectPlan')},...errors,404:{description:'方案不存在',...json('Error')},409:{description:'版本或状态已变化',...json('Error')}}}},
      '/api/v1/work-items/{id}/discussion/retry': {
        post: {
          summary: '重新回复最近一条回复失败的消息',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 202: { description: '重新进入回复中的消息', ...json('DiscussionMessage') }, 401: errors[401], 404: { description: '工作项不存在', ...json('Error') }, 409: { description: '没有可重试的消息或正在回复', ...json('Error') }, 503: { description: '核心未启用讨论区', ...json('Error') } },
        },
      },
      '/api/v1/work-items/{id}/events': {
        get: {
          summary: '工作项的事件历史（任务详情时间线）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '按序号排列的事件', ...json('WorkItemEvents') }, 401: errors[401], 404: { description: '不存在', ...json('Error') } },
        },
      },
    },
  };
}
