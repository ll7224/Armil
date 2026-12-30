/**
 * 任务中心管理 API (`/api/v1`)
 *
 * - 除 health、openapi.json 与通知用的跳转页 /open/task/<id> 外，所有接口都要求管理员 Bearer 令牌；
 * - /snapshot 返回看板快照与对应事件序号，/events 以 SSE 推送其后的事件；
 * - 请求与响应结构以 api-contract.ts 为准。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { gzip, gzipSync } from 'node:zlib';
import { openApiBuffers } from './openapi-asset.js';
import { CoreRestartRequestSchema, DesktopActivityRequestSchema, HostIdentityPatchSchema, HostKeepAwakePatchSchema, HostSummaryResponseSchema, PairChallengeRequestSchema, PairRedeemRequestSchema, PushRelayPatchSchema, RemoteHostPolicyPatchSchema, CockpitProjectsAddSchema, CockpitProjectsAddResponseSchema, CockpitProjectInspectSchema, CockpitProjectInspectResultSchema, CockpitProjectPatchSchema, CockpitProjectPatchResponseSchema, CockpitProjectsOrderSchema, CockpitProjectsOrderResponseSchema, CockpitProjectRemoveSchema, CockpitProjectRemoveResponseSchema, WorkItemControlSchema, NewWorkItemSchema, WorkItemArchiveSchema, SessionArchiveSchema, SessionDeletePreviewSchema, SessionDeleteSchema, SessionWorktreeUnloadResultSchema, SessionWorktreeRehydrateResultSchema, SessionWorktreePinSchema, SessionWorktreePinResultSchema, SessionWorktreeApplyResultSchema, SessionWorktreeBranchSchema, SessionWorktreeBranchResultSchema, SessionWorktreeDiscardSnapshotResultSchema, WorktreeSettingsPatchSchema, WorktreeSettingsSchema, WorktreeInventoryResponseSchema, WorktreeCleanupRequestSchema, WorktreeCleanupResultSchema, ProcessPolicyPatchSchema, ProcessPolicyUpdateResponseSchema, ProcessInventoryResponseSchema, SessionParkRequestSchema, SessionParkResultSchema, ParkIdleProcessesResultSchema, WorktreeFileWriteSchema, StageInputSchema, StageQueueUpdateSchema, StageQueueSteerSchema, StageCommandSchema, StageRetryInputSchema, StageGoalSetSchema, StageGoalResumeSchema, StageGoalClearSchema, StageApprovalDecisionSchema, PermissionModeSchema, SessionModelChangeSchema, SessionEffortChangeSchema, SessionServiceTierChangeSchema, CockpitEngineRefreshSchema, CockpitSkillsRefreshSchema, CockpitSkillToggleSchema, InterventionSummarySchema, InterventionCorrectionSchema, SessionEscapeSchema, SessionHandoffSchema, SessionSwitchSchema, SessionForkSummarySchema, SessionHistoryPageSchema, StageCollaborationPatchSchema, StageCollaborationPauseSchema, StageCollaborationExtendSchema, StageCollaborationDismissSchema, StageDelegationDispatchSchema, DelegationCancelSchema, DelegationStartApprovalSchema, DelegationReassignSchema } from './api-contract.js';
import { WorkItemControlError } from './stage-control.js';
import { diffStreamRound, roundBaseline, SessionFrameIndex, type StreamRoundBaseline } from './session-stream.js';
import type { TaskScheduler } from './scheduler.js';
import { bearerToken, DEVICE_TOKEN_PREFIX, isOwnerActor, PairingError, type AdminTokenStore, type AuthIdentity } from './auth.js';
import { checkDeviceRouteAccess, forbiddenCodeForScope, forbiddenDetailsForAuth, isDeviceAllowedRoute, projectTaskEventForDevice } from './device-route-policy.js';
import { HostIdentityError, HostIdentityService } from './host-identity.js';
import { HostKeepAwakeService } from './host-keep-awake.js';
import { extractCockpitPushCandidate, PushRelayError, PushRelayService } from './push-relay.js';
import { assertMobileIntakeSessionPatch, IntakeQueueError, IntakeQueueService } from './intake-queue.js';
import { handleIntakeRoute } from './intake-routes.js';
import { OutboundWebhookError, OutboundWebhookService } from './outbound-webhooks.js';
import { probeTailscaleServe, type TailscaleProbeResult } from './tailscale-probe.js';
import { isLoopbackHost, type ProjectConfig, type TaskCenterConfig } from './config.js';
import { type Intervention, type StageTask, type TakeoverSnapshot, type TaskEvent, type TaskStore, type WorkItem } from './store.js';
import { SetupChangeSchema, SetupError, type SetupService } from './setup.js';
import { AcpRegistrySyncService, DEFAULT_AGENT_CATALOG } from './engines/index.js';
import { TaskCommandSchema, CollaborationDefaultUpdateSchema, StageCollaborationPlanDecisionSchema } from './api-contract.js';
import { toCollaborationDefaultInput } from './collaboration-defaults.js';
import { CollaborationPresetStore } from './collaboration-presets.js';
import { computeHandoffPreflight } from './handoff-preflight.js';
import type { LocalEscapeMode, LocalStageExecutor } from './local-executor.js';
import { resolveWorktreeSettings, validateLocalProjectPath, writeWorktreePrefs, type WorktreePolicySettings } from './local-worktrees.js';
import { MAX_TEXT_BYTES, WorktreeFileError } from './session-files.js';
import type { AgentConfig } from './config.js';
import type { ApprovalView } from './live-input.js';
import type { AgentEngine } from './config.js';
import {
  enrichCockpitEngineStatus,
  handleCockpitEnginesRoute,
  type CockpitEnginesRouteContext,
} from './cockpit-engines-routes.js';
import {
  EngineAccountError,
  isBuiltinCockpitEngine,
  type EngineAccountRegistry,
} from './engine-account-registry.js';
import type { CliScanner } from './cli-scanner.js';
import { CliInstallManager } from './cli-installer.js';
import { CliUpdateManager } from './cli-updater.js';
import { EngineLifecycleCoordinator } from './engine-lifecycle-coordinator.js';
import type { AccountAuthManager } from './account-auth.js';
import type { AccountPoolSelector } from './account-pool.js';
import { collectAccountUsageSummaries } from './account-usage.js';
import type { InteractiveIndex } from './interactive-index.js';
import { performanceEnabled } from './interactive-performance.js';
import { coerceStoredPermissionMode, normalizePermissionMode, type CockpitPermissionMode } from './permission.js';
import { AttachmentError, MAX_ATTACHMENT_BYTES, type AttachmentMeta, type AttachmentStore } from './attachments.js';
import { isSessionModelEngine, mergeAgentModelCatalog, normalizeRequestedEffort, normalizeRequestedModel, normalizeRequestedServiceTier, validateSessionEffort, validateSessionModel, validateSessionServiceTier, type LocalModelCatalog } from './session-model.js';
import { SkillCatalogError, type LocalSkillCatalog, type SkillEngine, type SkillRef } from './session-skills.js';
import { LocalMcpCatalog } from './session-mcp.js';
import { handleCockpitMcpRoutes } from './cockpit-mcp-routes.js';
import { canonicalizeDirectory, ProjectRegistryError, type ProjectRegistry } from './project-registry.js';
import { executeSessionAccept, SessionAcceptError, type SessionAcceptDeps } from './session-accept.js';
import { StewardAcceptService } from './steward/acceptance.js';
import { StewardCapacityService } from './steward/capacity.js';
import { StewardCharterService } from './steward/charters.js';
import { StewardCompanionService } from './steward/companion.js';
import { StewardDecisionService } from './steward/decisions.js';
import { StewardDirectiveService } from './steward/directives.js';
import { StewardDispatchService } from './steward/dispatch.js';
import { StewardChecks } from './steward/checks.js';
import { StewardEvidenceService } from './steward/evidence.js';
import { StewardLearningService } from './steward/learning.js';
import { handleStewardRoute } from './steward/routes.js';
import { StewardError, StewardPreferences } from './steward/settings.js';
import { UserPriority } from './steward/control-fence.js';
import { StewardConversation } from './steward/messages.js';
import { StewardMandates } from './steward/mandates.js';
import { StewardMemoryService } from './steward/memory.js';
import { StewardReader } from './steward/overview.js';
import { StewardResultService } from './steward/results.js';
import { isActivelyManagedWorkItem, StewardAttentionService } from './steward/attention.js';
import { StewardReworkService } from './steward/rework.js';
import { OfficialTextRoutes } from './steward/reasoner.js';
import { ToollessTextRunner } from './toolless-text-runner.js';

import { capDelegationPermission, collaborationPolicySignature, normalizeCollaborationPolicy } from './delegation.js';
import type { DelegationCoordinator, RoutingPreview } from './delegation-coordinator.js';
import { CollabBrainStore } from './collab-brain-store.js';
import { handleCollabBrainRoute } from './collab-brain-routes.js';
import { CollabDreamRunner } from './collab-dream-runner.js';
import { createCockpitDelegationCoordinator } from './delegation-runtime.js';
import { createCoreRuntimeInspector, type CoreRuntimeInspector } from './core-runtime.js';
import { FollowUpQueueError, resolveMidTurnInputCapability, SessionFollowUpCoordinator, type FollowUpDeliveryMode } from './session-followup-queue.js';

function isStewardLocal(req: IncomingMessage): boolean {
  if (!isLoopbackHost((req.socket?.remoteAddress ?? '').replace(/^::ffff:/i, ''))) return false;
  if (Object.keys(req.headers).some(h => /^(forwarded$|via$|x-forwarded-|x-real-ip$|x-client-ip$|cf-connecting-ip$|true-client-ip$|tailscale-)/i.test(h))) return false;
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function sessionForWorkItem(
  cockpit: NonNullable<TaskCenterApiDeps['cockpit']>,
  item: Pick<WorkItem, 'permissionMode' | 'model' | 'effort' | 'serviceTier' | 'requestedAgents' | 'workspaceMode' | 'workspaceBaseRef' | 'worktreePinned' | 'goal' | 'createdAt' | 'attachments' | 'skills'>,
  stage: StageTask,
  project?: Pick<ProjectConfig, 'workspaceDir' | 'baseRef'>,
  options?: { includeChangeStatus?: boolean },
) {
  const agent = cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
  return cockpit.executor.session(
    stage,
    item.permissionMode ?? agent?.permissionMode ?? 'auto',
    normalizeRequestedModel(item.model ?? agent?.model),
    normalizeRequestedEffort(item.effort),
    {
      ...(item.workspaceMode ? { mode: item.workspaceMode } : {}),
      ...(item.workspaceBaseRef ? { baseRef: item.workspaceBaseRef } : {}),
      ...(item.worktreePinned ? { pinned: true } : {}),
      ...(project?.workspaceDir ? { projectWorkspaceDir: project.workspaceDir } : {}),
      ...(project?.baseRef ? { projectBaseRef: project.baseRef } : {}),
      ...(options?.includeChangeStatus ? { includeChangeStatus: true } : {}),
      ...(item.goal ? {
        initialPrompt: {
          text: item.goal,
          at: item.createdAt,
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.skills?.length ? { skills: item.skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) })) } : {}),
        },
      } : {}),
    },
    normalizeRequestedServiceTier(item.serviceTier),
  );
}

/** JSON 请求体上限（字节） */
const MAX_BODY_BYTES = 64 * 1024;
/** 管理员操作者标识；首版只有一名管理员 */
const ADMIN_ACTOR = 'admin';
/** 未启用实时输入通道时的提示 */
const TAKEOVER_UNAVAILABLE = '当前核心未启用实时输入通道（仅本机驾驶舱支持）';
/** 日志接口单次最多返回的字符数，超出时只返回末尾 */
const MAX_LOG_CHARS = 1_000_000;
/** 移动端伴侣协议版本号（与 Armil PROTOCOL.md 一致） */
const MOBILE_PROTOCOL_VERSION = 1;
/** 配对接口单来源每分钟最大失败次数 */
const MAX_PAIR_FAILURES_PER_MINUTE = 5;

/** 设备令牌路由策略现委托至 `device-route-policy.ts`（保留导出/锚点引用：isDeviceAllowedRoute、DESKTOP_ONLY / HOST_ADMIN_ONLY） */
void isDeviceAllowedRoute;

type LocalSession = ReturnType<LocalStageExecutor['session']>;
/** 把当前有效的介入分类挂回对应轮次；旧尝试的补读轮次保留原记录但不覆盖当前尝试。 */
function decorateSessionInterventions(session: LocalSession, store: TaskStore, workItemId: string, stage: StageTask, preloaded?: Intervention[]): LocalSession {
  const all = preloaded ?? store.listInterventions({ workItemId });
  const byId = new Map(all.map(intervention => [intervention.id, intervention]));
  const replaced = new Set(all.flatMap(intervention => intervention.supersedesId === undefined ? [] : [intervention.supersedesId]));
  const current = all.filter(intervention => !replaced.has(intervention.id) && intervention.stageId === stage.id && intervention.attempt === stage.attempts);
  const remainingBySeq = new Map<number, Intervention>();
  for (const intervention of current) {
    let base = intervention;
    while (base.supersedesId !== undefined && byId.get(base.supersedesId)) base = byId.get(base.supersedesId)!;
    const match = /^input:[^:]+:\d+:(\d+)$/.exec(base.sourceKey);
    if (match) remainingBySeq.set(Number(match[1]), intervention);
  }
  if (remainingBySeq.size === 0 || session.rounds.length === 0) return session;
  // 从最新轮次逆序匹配当前 attempt，遇到跨 attempt 边界（diff.attempt 不同、前轮为 handoff 起点，或 seq 逆序跳增）即停止，避免把当前 attempt 的介入误贴到旧 attempt 同 seq 轮次上
  const decorated: Array<LocalSession['rounds'][number] & { intervention?: { id: number; category: Intervention['category']; subtype: string; reason?: string } }> = [...session.rounds];
  let minSeenSeq = Number.POSITIVE_INFINITY;
  for (let i = decorated.length - 1; i >= 0 && remainingBySeq.size > 0; i--) {
    const round = decorated[i];
    if (round.source === 'terminal') continue;
    if (round.diff && round.diff.attempt !== stage.attempts) break;
    const roundSeqs = round.inputs.map(input => input.seq).filter(seq => Number.isFinite(seq) && seq > 0);
    if (roundSeqs.length > 0) {
      const roundMaxSeq = Math.max(...roundSeqs);
      if (roundMaxSeq >= minSeenSeq) break;
      minSeenSeq = Math.min(minSeenSeq, ...roundSeqs);
      let matchedSeq: number | undefined;
      for (const seq of roundSeqs) {
        if (remainingBySeq.has(seq)) { matchedSeq = seq; break; }
      }
      if (matchedSeq !== undefined) {
        const intervention = remainingBySeq.get(matchedSeq)!;
        remainingBySeq.delete(matchedSeq);
        decorated[i] = { ...round, intervention: { id: intervention.id, category: intervention.category, subtype: intervention.subtype, ...(intervention.reason ? { reason: intervention.reason } : {}) } };
      }
    }
    if (round.handoff) break;
  }
  return { ...session, rounds: decorated } as LocalSession;
}

export interface TaskCenterApiDeps {
  store: TaskStore;
  /** 管理员令牌校验与轮换 */
  tokens: AdminTokenStore;
  /** 已配置的项目；未传入 projectRegistry 时用于静态列表 */
  projects: ProjectConfig[];
  /** 运行时本地项目注册表（LP-01）；传入后所有项目视图与校验均实时热读取 */
  projectRegistry?: ProjectRegistry;
  cockpit?: {
    executor: LocalStageExecutor;
    interactiveIndex?: InteractiveIndex;
    /** 默认项目（多项目时置顶的那个；0 项目启动时可省略） */
    projectId?: string;
    /** 驾驶舱纳入的全部本机项目 id，默认项目置顶；缺省时由 projectRegistry 或 projectId 决定 */
    projectIds?: string[];
    agents: AgentConfig[];
    /** 每个驾驶舱 Agent 有研发准入的本机项目 id（按 projectIds 的顺序） */
    agentProjectIds?: Record<string, string[]>;
    /** 运行时动态计算驾驶舱 Agent 可参与的本机项目 id（LP-01） */
    resolveAgentProjectIds?: (agentId: string) => readonly string[];
    modelCatalog?: LocalModelCatalog;
    skillCatalog?: LocalSkillCatalog;
    mcpCatalog?: LocalMcpCatalog;
    engineAccounts?: EngineAccountRegistry;
    cliScanner?: CliScanner;
    authManager?: AccountAuthManager;
    accountPool?: AccountPoolSelector;
    pricing?: readonly import('./config.js').ModelPrice[];
    dataDir?: string;
    worktreeDefaults?: Partial<WorktreePolicySettings>;
    delegationCoordinator?: DelegationCoordinator;
    dreamReflector?: import('./collab-dream-runner.js').ReflectorModelInvoker;
    toollessTextRunner?: ToollessTextRunner;
    dreamSubscriptions?: import('./collab-dream-subscriptions.js').DreamSubscriptions;
    registrySync?: AcpRegistrySyncService;
    cliInstaller?: CliInstallManager;
    cliUpdater?: CliUpdateManager;
    engineCoordinator?: EngineLifecycleCoordinator;
    collaborationPresets?: CollaborationPresetStore;
  };
  /** 驾驶舱会话的附件存储；没有时上传接口返回 409，发布与发消息不接受附件 */
  attachments?: AttachmentStore;
  /** 允许跨域访问的来源（桌面端）；未提供时不发送任何 CORS 头 */
  corsOrigins?: readonly string[];
  /** 读取阶段日志；未提供时日志接口一律返回 404 */
  readLog?: (stage: StageTask, attempt?: number) => Promise<{ attempt: number; text: string } | undefined>;
  /**
   * 运行中输入与直接接管（PC-07）：本机 Docker 执行器；没有时一律不可用。
   * 接管与补充消息走同一条输入通道，所以 liveState 同时说明能否接管。
   */
  liveInput?: {
    liveState(stage: StageTask): Promise<{ available: boolean; reason?: string; inputs: Array<{ seq: number; text: string; at: string; actor?: string; delivered: boolean }>; approvals: ApprovalView[] }>;
    /** @param attachments 已核对存在的附件；只有本机驾驶舱执行器支持，其他执行器由路由先拒绝 */
    sendInput(stage: StageTask, text: string, actor: string, attachments?: AttachmentMeta[], skills?: SkillRef[], clientMessageId?: string): Promise<number>;
    takeOver(stage: StageTask, actor: string): Promise<void>;
    interrupt(stage: StageTask, actor: string): Promise<number>;
    setPermissionMode?(stage: StageTask, mode: CockpitPermissionMode, actor: string): Promise<{ from: CockpitPermissionMode; seq?: number }>;
    setModel?(stage: StageTask, model: string, actor: string, effort?: string, serviceTier?: string): Promise<{ from: string; to: string; seq?: number; appliesNextTurn?: boolean; effortFrom?: string; effortTo?: string; serviceTierFrom?: string; serviceTierTo?: string }>;
    setServiceTier?(stage: StageTask, serviceTier: string, actor: string): Promise<{ from: string; to: string; seq?: number; appliesNextTurn?: boolean }>;
    /** 能否接着这次尝试的会话（第五片） */
    resumeState(stage: StageTask): Promise<{ available: boolean; reason?: string }>;
    /** 工具审批（第三片）：允许这一次或拒绝；结构化提问时允许 = 提交 answers。返回回答的输入序号与被回答的请求 */
    decide(stage: StageTask, requestId: string, allow: boolean, actor: string, message?: string, answers?: Record<string, string[]>, options?: { allowOnceOnly?: boolean }): Promise<{ seq: number; request: ApprovalView }>;
    handBack(stage: StageTask): Promise<TakeoverSnapshot>;
  };
  /** Agent 的执行引擎 */
  engineOf?: (agentId: string) => AgentEngine | undefined;
  /** SSE 心跳间隔（毫秒），防止代理或浏览器因空闲断开；默认 15 秒 */
  heartbeatMs?: number;
  /** SSE 令牌有效性复核周期（毫秒），默认 3 秒 */
  tokenCheckMs?: number;
  /** SSE `/api/v1/events` 单次重连最多允许补发的历史事件数，超过则发送 reset 让客户端拉取快照；默认 250 */
  maxSseReplayEvents?: number;
  /** 激活会话 SSE 增量流的合并节流间隔（毫秒），默认 50ms */
  sessionStreamThrottleMs?: number;
  /** 激活会话 SSE 对非 claimed 会话的外部 rollout / 写入锁低频巡检间隔（毫秒），默认 2000ms */
  externalSessionPollMs?: number;
  controls?: Pick<TaskScheduler, 'workItemControls' | 'controlWorkItem' | 'requestedAgentsReason'> & Partial<Pick<TaskScheduler, 'runExclusiveSessionAction' | 'nudge'>>;
  /** 桌面接入配置；旧核心与只读调用者可以不启用 */
  setup?: SetupService;
  /** 移动端与多主机服务（M-CORE-01 ~ MH-CORE-04）；未传入时由核心基于同一 SQLite 按默认参数装配 */
  mobile?: {
    hostIdentity?: HostIdentityService;
    keepAwake?: HostKeepAwakeService;
    pushRelay?: PushRelayService;
    probeTailscale?: (localPort: number) => TailscaleProbeResult;
    listenPort?: number;
    hostName?: string;
  };
  /** 24 小时无人值守异步任务队列与出站 Webhook 服务（支柱 3）；未传入时由核心基于同一 SQLite 自动装配 */
  intake?: {
    queue?: IntakeQueueService;
    webhooks?: OutboundWebhookService;
  };
  /** 核心运行时自省器（CR-01）；未传入时基于当前进程与源码目录自动创建 */
  coreRuntime?: CoreRuntimeInspector;
  /** 核心优雅重启回调（CR-01）；返回 202 响应冲刷完成后异步调用（由外部 launchd/systemd/sidecar 拉起新进程） */
  requestCoreRestart?: (reason: string) => void;
}

/** 唤醒休眠会话的公共编排：检查归档、原子入队并立即调度 resume，失败时按本次入队 ID 精确回滚 pending-wakeup.json */
async function wakeParkedStage<T>(
  deps: TaskCenterApiDeps,
  item: WorkItem,
  stage: StageTask,
  queue: () => T,
  mapQueueError: (error: Error) => HttpError = error => new HttpError(409, error.message),
  actor: string = ADMIN_ACTOR,
): Promise<T> {
  if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
  if (!deps.controls) throw new HttpError(503, '该核心未启用调度，无法唤醒休眠会话');
  let queued: T;
  try {
    queued = queue();
  } catch (error) {
    throw mapQueueError(error as Error);
  }
  const wakeupId = typeof queued === 'string'
    ? queued
    : (queued && typeof queued === 'object' && typeof (queued as Record<string, unknown>).wakeupId === 'string'
      ? (queued as Record<string, unknown>).wakeupId as string
      : undefined);
  try {
    await deps.controls.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: stage.attempts }, actor);
  } catch (error) {
    if (wakeupId) deps.cockpit?.executor.cancelWakeup(stage, wakeupId);
    if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
    throw new HttpError(409, (error as Error).message);
  }
  return queued;
}

/** 携带 HTTP 状态码的业务错误，由路由统一转成 `{ error, ...extra }` 响应 */
class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
  }
}

/** 启用 gzip 压缩的最小 JSON 响应体积（字节） */
const MIN_GZIP_BYTES = 1024;
/** 同步 gzip 快速路径体积上限（字节）；超过 64 KiB 改走异步 zlib.gzip 避免阻塞 Core 主事件循环 */
const MAX_SYNC_GZIP_BYTES = 64 * 1024;
/** SSE `/api/v1/events` 单次重连最大补发条数上限，避免过旧 Last-Event-ID 触发数 MB 历史事件重放风暴 */
const DEFAULT_MAX_SSE_REPLAY_EVENTS = 250;

/** 按 RFC 9110 q-value 规则判断客户端是否允许 gzip（显式 gzip;q=0 优先于通配符 *;q=1） */
function acceptsGzip(req: IncomingMessage | undefined): boolean {
  const header = req?.headers?.['accept-encoding'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  let explicitGzipQ: number | undefined;
  let wildcardQ: number | undefined;
  for (const part of raw.split(',')) {
    const tokens = part.trim().toLowerCase().split(';').map(s => s.trim()).filter(Boolean);
    if (!tokens.length) continue;
    const coding = tokens[0];
    if (coding !== 'gzip' && coding !== '*') continue;
    let q = 1;
    for (const param of tokens.slice(1)) {
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          q = parsed;
        }
      }
    }
    if (coding === 'gzip') {
      explicitGzipQ = explicitGzipQ === undefined ? q : Math.max(explicitGzipQ, q);
    } else {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }
  if (explicitGzipQ !== undefined) return explicitGzipQ > 0;
  if (wildcardQ !== undefined) return wildcardQ > 0;
  return false;
}

/** 合并已有的 Vary 响应头（例如保留 CORS 的 Vary: Origin 并追加 Accept-Encoding） */
function mergedVaryHeader(res: ServerResponse): string {
  const existing = res.getHeader('vary');
  const existingValues = (Array.isArray(existing) ? existing.join(',') : String(existing ?? ''))
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
  if (!existingValues.some(v => v.toLowerCase() === 'accept-encoding')) {
    existingValues.push('Accept-Encoding');
  }
  return existingValues.join(', ');
}

interface SendJsonOptions {
  /** 预压缩好的 gzip Buffer（如静态 OpenAPI 文档），命中时零 CPU 开销直接发送 */
  precompressed?: Buffer;
  /** 敏感响应（配对、令牌等）显式禁用压缩，避免压缩侧信道 */
  noCompress?: boolean;
  /** 敏感响应附加 Cache-Control: no-store */
  noStore?: boolean;
}

/** 发送 JSON Buffer：小响应同步压缩，大响应（> 64 KiB）异步 gzip 卸载出主事件循环，且正确保留 Vary: Origin */
function sendJsonBuffer(res: ServerResponse, status: number, payload: Buffer, options?: SendJsonOptions): void {
  const baseHeaders: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    ...(options?.noStore ? { 'cache-control': 'no-store' } : {}),
  };
  const compressible = !options?.noCompress && payload.length >= MIN_GZIP_BYTES;
  if (compressible) {
    baseHeaders.vary = mergedVaryHeader(res);
  }
  if (compressible && acceptsGzip(res.req)) {
    if (options?.precompressed && options.precompressed.length < payload.length) {
      res.writeHead(status, {
        ...baseHeaders,
        'content-encoding': 'gzip',
        'content-length': options.precompressed.length,
      });
      res.end(options.precompressed);
      return;
    }
    if (payload.length <= MAX_SYNC_GZIP_BYTES) {
      const compressed = gzipSync(payload, { level: 3 });
      if (compressed.length < payload.length) {
        res.writeHead(status, {
          ...baseHeaders,
          'content-encoding': 'gzip',
          'content-length': compressed.length,
        });
        res.end(compressed);
        return;
      }
    } else {
      gzip(payload, { level: 3 }, (err, compressed) => {
        if (res.writableEnded || res.destroyed) return;
        if (!err && compressed && compressed.length < payload.length) {
          res.writeHead(status, {
            ...baseHeaders,
            'content-encoding': 'gzip',
            'content-length': compressed.length,
          });
          res.end(compressed);
          return;
        }
        res.writeHead(status, {
          ...baseHeaders,
          'content-length': payload.length,
        });
        res.end(payload);
      });
      return;
    }
  }
  res.writeHead(status, {
    ...baseHeaders,
    'content-length': payload.length,
  });
  res.end(payload);
}

/** 发送 JSON 响应（单次 UTF-8 编码 + 按体积与客户端能力自适应同步/异步 gzip） */
function send(res: ServerResponse, status: number, body: unknown, options?: SendJsonOptions): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  sendJsonBuffer(res, status, payload, options);
}

/** 发送预序列化静态 JSON Buffer */
function sendRawJson(res: ServerResponse, status: number, payload: Buffer, options?: SendJsonOptions): void {
  sendJsonBuffer(res, status, payload, options);
}

/** 工作项 id 的合法字符；与桌面端 deep-link.ts 的校验一致，核心生成的是 UUID */
const WORK_ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * 「在偃师中打开」跳转页：飞书等通知平台不处理卡片里的 agent-os:// 自定义协议链接，按钮改指向本页，
 * 由浏览器把 agent-os://task/<id> 交给系统唤起桌面端。页面只含转交用的链接，不查也不透露任务内容，因此不要求令牌。
 * @param workItemId 已通过 WORK_ITEM_ID 校验的工作项 id
 */
export function openTaskPage(workItemId: string): string {
  const deepLink = `agent-os://task/${workItemId}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>打开偃师</title>
<style>
  body { font: 15px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; max-width: 520px; margin: 15vh auto; padding: 0 16px; color: #1f2328; background: #fff; }
  a.button { display: inline-block; padding: 8px 16px; border-radius: 6px; background: #2f6fed; color: #fff; text-decoration: none; }
  code { font-size: 13px; word-break: break-all; }
  p.muted { color: #656d76; font-size: 13px; }
</style>
</head>
<body>
<h1>正在打开偃师…</h1>
<p><a class="button" href="${deepLink}">没有自动打开？点这里</a></p>
<p class="muted">如果仍然没有反应：请在系统浏览器（Safari / Chrome）中打开本页，或复制下面的链接到浏览器地址栏。</p>
<p><code>${deepLink}</code></p>
<script>location.href = ${JSON.stringify(deepLink)};</script>
</body>
</html>
`;
}

const COMPANION_RESULT_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

/** ST-17 受限跨端成果深链跳转页：仅校验标识并转交协议链接，绝不查询或泄露成果正文、标题或路径。 */
export function openCompanionResultPage(resultId: string): string {
  const deepLink = `agent-os://companion/result/${resultId}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>在偃师中查看成果摘要</title>
<style>
  body { font: 15px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; max-width: 520px; margin: 15vh auto; padding: 0 16px; color: #1f2328; background: #fff; }
  a.button { display: inline-block; padding: 8px 16px; border-radius: 6px; background: #2f6fed; color: #fff; text-decoration: none; }
  code { font-size: 13px; word-break: break-all; }
</style>
</head>
<body>
<h1>正在打开受限成果视图…</h1>
<p><a class="button" href="${deepLink}">在伴侣端中打开</a></p>
<p><code>${deepLink}</code></p>
<script>location.href = ${JSON.stringify(deepLink)};</script>
</body>
</html>
`;
}

/** 读取并解析 JSON 请求体；超限返回 413，格式错误返回 400 */
/** 读原始请求体（附件上传）；超过 limit 字节时 413 */
async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) throw new HttpError(413, `附件不能超过 ${Math.round(limit / 1024 / 1024)} MB`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, `附件不能超过 ${Math.round(limit / 1024 / 1024)} MB`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** 核对请求里引用的附件；AttachmentError 转成同状态码的 HttpError */
function resolveAttachments(store: AttachmentStore | undefined, ids: readonly string[] | undefined): AttachmentMeta[] {
  if (!ids?.length) return [];
  if (!store) throw new HttpError(409, '核心没有启用附件');
  try { return store.resolve(ids); }
  catch (error) { if (error instanceof AttachmentError) throw new HttpError(error.status, error.message); throw error; }
}

/** 在线编辑写回请求体上限（允许最多 1 MB 文本 + JSON 包装与转义开销） */
const MAX_FILE_WRITE_BODY_BYTES = MAX_TEXT_BYTES + 256 * 1024;

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

async function readOptionalJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

/** 解析事件序号（Last-Event-ID 或 lastEventId 参数）；缺省返回 undefined，非数字返回 400 */
function parseSeq(raw: string | null | undefined): number | undefined {
  if (raw == null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `事件序号无效: ${raw}`);
  return Number(raw);
}

/** 按 SSE 格式写出一条事件：id 为序号，event 为类型，data 为完整事件 JSON；返回 false 表示遇到背压需等待 drain */
function writeEvent(res: ServerResponse, event: TaskEvent): boolean {
  return res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

/** 按 SSE 格式写出一条轻量游标推进事件（同时保留 TaskEvent 顶层四字段，兼容旧版客户端安全忽略并推进 Last-Event-ID） */
function writeSyncEvent(res: ServerResponse, seq: number): boolean {
  const frame = { seq, type: 'sync' as const, createdAt: new Date().toISOString(), payload: { seq } };
  return res.write(`id: ${seq}\nevent: sync\ndata: ${JSON.stringify(frame)}\n\n`);
}

/**
 * SSE 事件流：先补发 requested 之后的历史事件，再推送实时事件。
 * 无法补发（所需事件已清理 gap，或序号超前 ahead）时发送 reset 并关闭，客户端应重新拉取快照。
 * 当认证主体为 `device`（`mobile_cockpit` 或 `remote_desktop`）时，在服务端执行正向白名单投影，绝不推送工厂实体或未知事件。
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: TaskCenterApiDeps,
  auth: AuthIdentity,
  isCockpitProject: (projectId: string) => boolean,
  isCompanionProjectAllowed?: (projectId: string) => boolean,
): void {
  const { store } = deps;
  const header = req.headers['last-event-id'];
  /** 客户端已收到的最后一个序号；重连时浏览器自动带 Last-Event-ID 头，首次连接用查询参数 */
  const requested = parseSeq(Array.isArray(header) ? header[0] : header) ?? parseSeq(url.searchParams.get('lastEventId'));

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  // 建议客户端断线后 2 秒重连
  res.write('retry: 2000\n\n');

  const latestSeq = store.latestEventSeq();
  const maxReplayEvents = Math.max(1, deps.maxSseReplayEvents ?? DEFAULT_MAX_SSE_REPLAY_EVENTS);
  if (requested !== undefined) {
    const oldest = store.oldestEventSeq();
    // gap：requested+1 已被清理，或落后超过单次补发上限（默认 250 条）时直接发送 reset，
    // 引导客户端拉取一次压缩快照并用最新 latestSeq 续传，避免弱网/移动端断线重连触发数 MB 事件重放风暴。
    const reason = requested > latestSeq
      ? 'ahead'
      : requested < latestSeq && (oldest === undefined || requested < oldest - 1 || (latestSeq - requested) > maxReplayEvents)
        ? 'gap'
        : undefined;
    if (reason) {
      res.end(`event: reset\ndata: ${JSON.stringify({ reason, latestSeq })}\n\n`);
      return;
    }
  }

  // 打开时已经过令牌认证；之后令牌是否仍有效由 SseStreams 核对（经接口轮换或单设备吊销立即关闭，命令行轮换几秒内关闭）
  const token = bearerToken(req.headers.authorization);
  const authorized = () => {
    if (deps.tokens.authenticate(token).ok) return true;
    res.end();
    return false;
  };
  /** 已扫描到的数据库事件序号；未指定起点时只推送连接之后的新事件 */
  let cursor = requested ?? latestSeq;
  /** 最近一次真正写给客户端的事件/同步序号 */
  let lastSentSeq = cursor;
  let filteredSinceLastSend = 0;
  const SYNC_WATERMARK_STRIDE = 20;
  const deviceFilter = auth.kind === 'device'
    ? (event: TaskEvent) => projectTaskEventForDevice(event, {
        getWorkItem: (id, options) => store.getWorkItem(id, options),
        isCockpitProject,
        isCompanionProjectAllowed,
      })
    : isStewardLocal(req) ? undefined : (event: TaskEvent) => event.type.startsWith('steward.') ? undefined : event;
  /** 防止 flush 重入（写事件期间又触发通知） */
  let flushing = false;
  let waitingDrain = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const SSE_BACKPRESSURE_TIMEOUT_MS = 30_000;
  const scheduleDrainBackpressure = () => {
    waitingDrain = true;
    res.once('drain', onDrain);
    drainTimer = setTimeout(() => {
      drainTimer = undefined;
      if (!res.writableEnded) res.end();
    }, SSE_BACKPRESSURE_TIMEOUT_MS);
    drainTimer.unref?.();
  };
  const onDrain = () => {
    waitingDrain = false;
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
    flush();
  };
  /** 从数据库读出 cursor 之后的全部事件并按主体投影写出；遇背压暂停等待 drain 后按游标续传 */
  const flush = () => {
    if (flushing || waitingDrain || res.writableEnded) return;
    flushing = true;
    try {
      let scannedAny = false;
      for (let batch = store.listEventsAfter(cursor); batch.length > 0; batch = store.listEventsAfter(cursor)) {
        scannedAny = true;
        for (const event of batch) {
          if (res.writableEnded) return;
          cursor = event.seq;
          const projected = deviceFilter ? deviceFilter(event) : event;
          if (!projected) {
            filteredSinceLastSend += 1;
            if (filteredSinceLastSend >= SYNC_WATERMARK_STRIDE) {
              filteredSinceLastSend = 0;
              lastSentSeq = cursor;
              if (!writeSyncEvent(res, cursor)) {
                scheduleDrainBackpressure();
                return;
              }
            }
            continue;
          }
          filteredSinceLastSend = 0;
          lastSentSeq = projected.seq;
          if (!writeEvent(res, projected)) {
            scheduleDrainBackpressure();
            return;
          }
        }
      }
      if (scannedAny && deviceFilter && cursor > lastSentSeq && !res.writableEnded) {
        filteredSinceLastSend = 0;
        lastSentSeq = cursor;
        if (!writeSyncEvent(res, cursor)) {
          scheduleDrainBackpressure();
          return;
        }
      }
    } finally {
      flushing = false;
    }
  };

  const unsubscribe = store.onEvents(flush);
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  const unregister = sseStreams(deps.tokens).add(token, () => res.end(), Math.min(heartbeatMs, deps.tokenCheckMs ?? SSE_TOKEN_CHECK_MS));
  const heartbeat = setInterval(() => { if (!res.writableEnded && !waitingDrain && authorized()) res.write(': ping\n\n'); }, heartbeatMs);
  res.on('close', () => {
    unsubscribe();
    unregister();
    clearInterval(heartbeat);
    res.off('drain', onDrain);
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
  });
  flush();
}

/** 令牌有效性的核对间隔上限：命令行（另一个进程）轮换令牌后，旧令牌打开的事件流最迟这么久关闭 */
const SSE_TOKEN_CHECK_MS = 3_000;

/**
 * 同一令牌存储上打开着的 SSE 事件流。
 * - 本进程经 `/api/v1/auth/rotate` 轮换令牌：`closeExcept` 立即关闭旧令牌打开的流；
 * - 命令行在另一个进程轮换：定时核对，每轮对每个不同的令牌只查一次库（按哈希的主键查询），推送事件时不查库。
 * 没有打开的流时停掉定时器；定时器 unref，不阻止进程退出。
 */
class SseStreams {
  private readonly streams = new Set<{ token: string | undefined; close: () => void }>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly tokens: Pick<AdminTokenStore, 'verify'>) {}

  /** 登记一条流；返回注销函数（流关闭时调用） */
  add(token: string | undefined, close: () => void, checkMs: number): () => void {
    const entry = { token, close };
    this.streams.add(entry);
    if (!this.timer) {
      this.timer = setInterval(() => this.check(), checkMs);
      this.timer.unref();
    }
    return () => {
      this.streams.delete(entry);
      if (this.streams.size === 0 && this.timer) { clearInterval(this.timer); this.timer = undefined; }
    };
  }

  /** 关闭不是用 keep 打开的全部流（经接口轮换令牌后调用，新令牌刚签发，还没有流用它） */
  closeExcept(keep: string): void {
    for (const entry of [...this.streams]) if (entry.token !== keep) entry.close();
  }

  /** 立即复核全部在途流的令牌有效性（用于单设备吊销后零延迟断流） */
  checkNow(): void {
    this.check();
  }

  /** 核对每个令牌是否仍有效，关闭失效令牌的流；查库出错时按失效处理（宁可让客户端重连，也不放过已吊销的令牌） */
  private check(): void {
    const valid = new Map<string | undefined, boolean>();
    for (const entry of [...this.streams]) {
      if (!valid.has(entry.token)) {
        let ok = false;
        try { ok = this.tokens.verify(entry.token); } catch { ok = false; }
        valid.set(entry.token, ok);
      }
      if (!valid.get(entry.token)) entry.close();
    }
  }
}

/** 按令牌存储共享事件流登记：轮换接口与事件流用同一个 AdminTokenStore 实例 */
const sseRegistries = new WeakMap<object, SseStreams>();
function sseStreams(tokens: Pick<AdminTokenStore, 'verify'>): SseStreams {
  let registry = sseRegistries.get(tokens);
  if (!registry) sseRegistries.set(tokens, registry = new SseStreams(tokens));
  return registry;
}

/** 构造管理 API 的请求处理函数（不含监听），便于测试直接挂到任意 server 上 */
export function createTaskCenterHandler(deps: TaskCenterApiDeps): RequestListener {
  const { store, tokens, projectRegistry } = deps;
  // HTTP 与所有会话流共用采集时序。同步签发，不能让异步 gzip / 网络完成顺序决定新旧。
  const asOfEpoch = randomUUID();
  const sessionFrames = new SessionFrameIndex((id, n) => deps.cockpit?.executor.sessionProgressVersion?.(id, n));
  let asOfSeq = 0;
  const nextAsOf = (): { epoch: string; seq: number } => ({ epoch: asOfEpoch, seq: ++asOfSeq });
  const registrySync = deps.cockpit
    ? (deps.cockpit.registrySync ?? new AcpRegistrySyncService({ dataDir: deps.cockpit.dataDir ?? deps.cockpit.executor?.dataDir }))
    : undefined;
  const cliInstaller = deps.cockpit
    ? (deps.cockpit.cliInstaller ?? new CliInstallManager({ catalog: deps.cockpit.engineAccounts?.catalog }))
    : undefined;
  const cliUpdater = deps.cockpit
    ? (deps.cockpit.cliUpdater ?? new CliUpdateManager({ catalog: deps.cockpit.engineAccounts?.catalog }))
    : undefined;
  const engineCoordinator = deps.cockpit?.engineCoordinator
    ?? (deps.cockpit?.engineAccounts && deps.cockpit.cliScanner && cliUpdater
      ? new EngineLifecycleCoordinator({
        engineAccounts: deps.cockpit.engineAccounts,
        cliScanner: deps.cockpit.cliScanner,
        cliUpdater,
        cliInstaller,
        modelCatalog: deps.cockpit.modelCatalog,
        executor: deps.cockpit.executor,
        store,
        backgroundUpdateIntervalMs: 0,
        warmUpdatesOnStart: false,
      })
      : undefined);
  const collaborationPresets = deps.cockpit
    ? (deps.cockpit.collaborationPresets ?? new CollaborationPresetStore(store.getDatabase()))
    : undefined;
  const priority = new UserPriority(store, deps.cockpit?.executor);
  /** 按 stageId 串行化输入 / 失败重试临界区，防止并发唤醒或双重试竞态 */
  const stageInputLocks = new Map<string, Promise<void>>();
  const withStageInputLock = async <T>(stageId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = stageInputLocks.get(stageId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.catch(() => undefined).then(() => gate);
    stageInputLocks.set(stageId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (stageInputLocks.get(stageId) === tail) stageInputLocks.delete(stageId);
    }
  };
  const activeProjects = (): ProjectConfig[] => projectRegistry ? projectRegistry.allProjects() : deps.projects;
  const allProjectsIncludingHidden = (): ProjectConfig[] => projectRegistry ? projectRegistry.allProjectsIncludingHidden() : deps.projects;
  const activeProjectIds = (): Set<string> => new Set(activeProjects().map(project => project.id));
  const findActiveProject = (id: string): ProjectConfig | undefined =>
    projectRegistry ? projectRegistry.getById(id) : deps.projects.find(project => project.id === id);
  const findAnyProject = (id: string): ProjectConfig | undefined =>
    projectRegistry ? projectRegistry.getByIdIncludingHidden(id) : deps.projects.find(project => project.id === id);
  /** 驾驶舱当前可见的本机项目 id（按用户排序；0 项目时为空数组） */
  const getCockpitProjectIds = (): readonly string[] => {
    if (!deps.cockpit) return [];
    if (projectRegistry) return projectRegistry.activeCockpitProjects().map(project => project.id);
    if (deps.cockpit.projectIds !== undefined) return deps.cockpit.projectIds;
    return deps.cockpit.projectId ? [deps.cockpit.projectId] : [];
  };
  const getCockpitProjectSet = (): Set<string> => new Set(getCockpitProjectIds());
  const getCockpitDefaultProjectId = (): string | undefined => {
    if (!deps.cockpit) return undefined;
    if (projectRegistry) return projectRegistry.defaultCockpitProjectId();
    return deps.cockpit.projectId ?? getCockpitProjectIds()[0];
  };
  /** 包含已软移除本地项目的驾驶舱项目判定（用于历史只读日志、Diff 与文件查看） */
  const isCockpitProjectIncludingHidden = (projectId: string): boolean => {
    if (getCockpitProjectSet().has(projectId)) return true;
    if (!projectRegistry) return false;
    const project = projectRegistry.getByIdIncludingHidden(projectId);
    return Boolean(project && !project.managedSource && project.workspaceDir);
  };
  /** 驾驶舱 Agent 能用的本机项目；动态解析优先，其次静态映射，缺省视为全部驾驶舱项目 */
  const cockpitAgentProjects = (agentId: string): readonly string[] => {
    if (deps.cockpit?.resolveAgentProjectIds) return deps.cockpit.resolveAgentProjectIds(agentId);
    if (deps.cockpit?.agentProjectIds) return deps.cockpit.agentProjectIds[agentId] ?? [];
    return getCockpitProjectIds();
  };
  /** 驾驶舱三引擎自主协作编排器（CD-03）：有 cockpit 配置时自动接入，支持核心重启幂等接回 */
  const delegationCoordinator: DelegationCoordinator | undefined = deps.cockpit
    ? (deps.cockpit.delegationCoordinator ?? createCockpitDelegationCoordinator({
      store,
      executor: deps.cockpit.executor,
      agents: () => deps.cockpit!.agents,
      resolveAgentProjectIds: cockpitAgentProjects,
      projectWorkspaceDir: id => findAnyProject(id)?.workspaceDir,
      dataDir: deps.cockpit.dataDir ?? deps.cockpit.executor.dataDir,
      controlWorkItem: deps.controls
        ? (workItemId, action, input, actor) => {
          const st = input.stageId ? store.getStageTask(input.stageId) : store.listStageTasks(workItemId)[0];
          return deps.controls!.controlWorkItem(
            workItemId,
            action,
            {
              stageId: st?.id ?? input.stageId ?? '',
              attempt: input.attempt ?? st?.attempts ?? 0,
              ...(input.reason ? { note: input.reason } : {}),
            },
            actor,
          );
        }
        : undefined,
      runExclusiveSessionAction: deps.controls?.runExclusiveSessionAction
        ? (workItemId, stageId, stopActive, reason, work) =>
          deps.controls!.runExclusiveSessionAction!(workItemId, stageId, stopActive, reason, work)
        : undefined,
      notifyParentChanged: (_parentWorkItemId, parentStageId) => {
        deps.cockpit?.executor.notifySessionChange(parentStageId);
      },
      nudgeScheduler: deps.controls?.nudge ? () => deps.controls!.nudge!() : undefined,
    }))
    : undefined;
  /** 驾驶舱运行中引导队列与轮内插队编排器（MF-01）：持久化于 SQLite v71，核心重启不丢队列 */
  const followUpCoordinator: SessionFollowUpCoordinator | undefined = deps.cockpit
    ? new SessionFollowUpCoordinator({
      db: store.getDatabase(),
      withStageInputLock,
      beforeManualChange: sid => priority.queueChanged(sid),
      getStageAndItem: sid => {
        const st = store.getStageTask(sid);
        const wi = st ? store.getWorkItem(st.workItemId) : undefined;
        return st && wi ? { stage: st, item: wi } : undefined;
      },
      getSessionView: (wi, st) => {
        const project = findAnyProject(wi.projectId);
        const base = sessionForWorkItem(deps.cockpit!, wi, st, project);
        return delegationCoordinator && !wi.parentWorkItemId ? attachCollaborationState(wi, base) : base;
      },
      getMidTurnCapability: (wi, st) => {
        const agent = deps.cockpit!.agents.find(candidate => candidate.id === (st.agentId ?? wi.requestedAgents?.develop));
        return typeof deps.cockpit!.executor.midTurnInputCapabilityForStage === 'function'
          ? deps.cockpit!.executor.midTurnInputCapabilityForStage(st, agent?.engine)
          : resolveMidTurnInputCapability(DEFAULT_AGENT_CATALOG.capabilitiesFor(agent?.engine ?? 'claude-code'));
      },
      isStageLiveAvailable: async st => (await deps.cockpit!.executor.liveState(st)).available,
      dispatchInput: async (wi, st, payload, options) => {
        const agent = deps.cockpit!.agents.find(candidate => candidate.id === (st.agentId ?? wi.requestedAgents?.develop));
        const session = sessionForWorkItem(deps.cockpit!, wi, st);
        const pendingApproval = session.approvals.some(request => request.status === 'pending');
        const category = ['question', 'waiting'].includes(session.state) || pendingApproval ? 'called' as const : 'proactive' as const;
        const subtype = pendingApproval ? 'tool_approval_followup' : session.state === 'question' ? 'answer_question'
          : session.state === 'waiting' ? 'answer_unspecified' : session.state === 'review' ? 'rework' : 'running_input';
        const seq = await intakeQueue.withExecutionSlot(wi.id, () => deps.cockpit!.executor.sendInput(
          st,
          payload.text,
          payload.actor,
          payload.attachments.length ? payload.attachments : undefined,
          payload.skills.length ? payload.skills : undefined,
          payload.clientMessageId,
          undefined,
          options.deliveryKey,
          false,
          {
            ...(options.midTurnSteer !== undefined ? { midTurnSteer: options.midTurnSteer } : {}),
            ...(options.injectionKind ? { injectionKind: options.injectionKind } : {}),
          },
        ));
        deps.cockpit!.executor.recordClientInput?.(st.id, payload.clientMessageId, seq);
        const shouldBeginCollab = Boolean(
          !wi.parentWorkItemId && wi.collaboration?.enabled && wi.collaboration.version !== 3 && delegationCoordinator,
        );
        if (shouldBeginCollab) delegationCoordinator!.beginUserChain(wi.id, payload.text);
        const names = payload.attachments.map(att => att.name).join('、');
        store.recordStageInput(
          st,
          seq,
          [payload.text, names ? `（附件：${names}）` : ''].filter(Boolean).join('\n'),
          payload.actor,
          {
            sourceKey: `input:${st.id}:${st.attempts}:${seq}`,
            projectId: wi.projectId,
            workItemId: wi.parentWorkItemId ?? wi.id,
            stageId: st.id,
            attempt: st.attempts,
            agentId: st.agentId ?? agent?.id,
            category,
            subtype,
            permissionMode: session.permissionMode,
            actor: payload.actor,
          },
        );
        return seq;
      },
      interruptStage: async (st, actor) => deps.cockpit!.executor.interrupt(st, actor),
      notifyChange: sid => deps.cockpit!.executor.notifySessionChange(sid),
      isWaitingForDelegations: wiId => Boolean(delegationCoordinator && store.listActiveDelegations(wiId).length > 0),
    })
    : undefined;
  if (followUpCoordinator && deps.cockpit) {
    deps.cockpit.executor.setFollowUpHooks?.({
      snapshot: sid => followUpCoordinator.snapshot(sid),
      hasActiveItems: sid => followUpCoordinator.hasActiveItems(sid),
      onRoundSettled: sid => { void followUpCoordinator.onRoundSettled(sid).catch(() => {}); },
    });
  }
  const hostIdentity = deps.mobile?.hostIdentity ?? new HostIdentityService({
    db: tokens.db,
    ...(deps.mobile?.hostName ? { osHostname: deps.mobile.hostName } : {}),
  });
  hostIdentity.ensure();
  const hostKeepAwake = deps.mobile?.keepAwake ?? new HostKeepAwakeService({ db: tokens.db });
  const ownedKeepAwake = !deps.mobile?.keepAwake;
  const pushRelay = deps.mobile?.pushRelay ?? new PushRelayService({ db: tokens.db, hostIdentity });
  const outboundWebhooks = deps.intake?.webhooks ?? new OutboundWebhookService({ db: store.getDatabase() });
  const intakeQueue = deps.intake?.queue ?? new IntakeQueueService({
    db: store.getDatabase(),
    store,
    listProjects: () => activeProjects(),
    listEligibleAgents: projectId => deps.cockpit?.agents
      .filter(a => a.capabilities.includes('develop') && a.engine !== 'core' && a.engine !== 'direct'
        && (deps.cockpit?.resolveAgentProjectIds || deps.cockpit?.agentProjectIds || !a.projects || a.projects.includes(projectId))
        && cockpitAgentProjects(a.id).includes(projectId))
      .map(({ id, engine, permissionMode }) => ({ id, engine, permissionMode })) ?? [],
    listAgentIds: projectId => deps.cockpit
      ? deps.cockpit.agents.filter(a => cockpitAgentProjects(a.id).includes(projectId)).map(a => a.id)
      : [],
    resolveAgent: (projectId, preferredAgentId) => {
      if (!deps.cockpit) return undefined;
      const eligible = deps.cockpit.agents.filter(a => cockpitAgentProjects(a.id).includes(projectId));
      const picked = (preferredAgentId ? eligible.find(a => a.id === preferredAgentId) : undefined) ?? eligible[0];
      return picked ? { id: picked.id, engine: picked.engine, permissionMode: picked.permissionMode } : undefined;
    },
    capRemotePermission: (engine, requestedMode, agentDefaultMode, authCtx) => {
      try {
        const resolved = normalizePermissionMode(engine, requestedMode ?? agentDefaultMode ?? 'auto');
        if (authCtx.kind === 'device') {
          const capCheck = hostIdentity.exceedsRemotePermissionCap(resolved);
          if (capCheck.blocked) {
            if (requestedMode !== undefined) {
              const code = authCtx.scope === 'remote_desktop' ? 'HOST_ADMIN_ONLY' : 'DESKTOP_ONLY';
              return { ok: false, status: 403, code, error: `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，不允许以 ${resolved} 入队会话` };
            }
            return { ok: true, permissionMode: hostIdentity.capRemotePermissionMode(resolved) };
          }
        }
        return { ok: true, permissionMode: resolved };
      } catch (error) {
        return { ok: false, status: 400, code: 'INVALID_PERMISSION_MODE', error: (error as Error).message };
      }
    },
    nudgeScheduler: () => deps.controls?.nudge?.(),
    webhooks: outboundWebhooks,
    hostIdentity,
    keepAwake: hostKeepAwake,
  });
  const toollessTextRunner = deps.cockpit?.toollessTextRunner
    ?? (deps.cockpit?.engineAccounts && deps.cockpit.accountPool
      ? new ToollessTextRunner({
        registry: deps.cockpit.engineAccounts,
        pool: deps.cockpit.accountPool,
        dataDir: deps.cockpit.dataDir ?? deps.cockpit.executor.dataDir,
        modelCatalog: deps.cockpit.modelCatalog,
      })
      : undefined);
  const customDreamReflector = deps.cockpit?.dreamReflector;
  const collabBrainStore = new CollabBrainStore(store.getDatabase());
  let lastCockpitActiveMs = Date.now();
  const collabDreamRunner = new CollabDreamRunner({
    brainStore: collabBrainStore,
    subscriptions: deps.cockpit?.dreamSubscriptions,
    listAvailableRoutes: projectId => {
      if (!delegationCoordinator) return [];
      if (projectId) return getCockpitProjectSet().has(projectId) ? delegationCoordinator.routesForProject(projectId) : [];
      const seen = new Map<string, import('./collaboration-v3.js').Route>();
      for (const pid of getCockpitProjectIds()) {
        for (const r of delegationCoordinator.routesForProject(pid)) {
          if (!seen.has(r.id)) seen.set(r.id, r);
        }
      }
      return [...seen.values()];
    },
    priceForModel: model => deps.cockpit?.pricing?.find(p => p.model === model || model.endsWith(`/${p.model}`)),
    invokeReflector: customDreamReflector
      ?? (toollessTextRunner ? (prompt, route, opts) => toollessTextRunner.invokeForDream(prompt, route, opts) : undefined),
    supportsRoute: customDreamReflector
      ? undefined
      : (toollessTextRunner ? (route, projectId) => toollessTextRunner.supportsDreamRoute(route, projectId) : undefined),
    getIdleStatus: () => {
      const hasActiveChild = store.listActiveDelegations().length > 0;
      const running = hasActiveChild || store.listWorkItems().some(w => {
        if (w.archivedAt || w.template !== 'session') return false;
        const st = store.listStageTasks(w.id)[0];
        if (!st || st.status !== 'claimed') return false;
        try {
          const session = deps.cockpit?.executor.session(st);
          if (session?.lastActivityAt) lastCockpitActiveMs = Math.max(lastCockpitActiveMs, Date.parse(session.lastActivityAt) || 0);
          return session?.state === 'running';
        } catch { return false; }
      });
      if (running) {
        lastCockpitActiveMs = Date.now();
        return { idle: false, idleMs: 0 };
      }
      return { idle: true, idleMs: Math.max(0, Date.now() - lastCockpitActiveMs) };
    },
  });
  if (delegationCoordinator) {
    delegationCoordinator.setBrainStore(collabBrainStore);
    delegationCoordinator.setDreamRunner(collabDreamRunner);
    collabDreamRunner.startBackgroundSweep();
    delegationCoordinator.setWakeupGuard((id, deliver) => intakeQueue.deliverWakeup(id, deliver));
    intakeQueue.setResumeHandler(id => {
      void delegationCoordinator.maybeWakeParent(id).catch(() => { /* 保留待投递批次供下次对账 */ });
    });
    if (!deps.cockpit?.delegationCoordinator) void delegationCoordinator.reconcileOnStartup().catch(() => {});
  }
  const wakeWithSlot = <T>(item: WorkItem, stage: StageTask, queue: () => T,
    mapError?: (error: Error) => HttpError, actor?: string) =>
    intakeQueue.withExecutionSlot(item.id, () => wakeParkedStage(deps, item, stage, queue, mapError, actor));
  const tailscaleProbe = deps.mobile?.probeTailscale ?? probeTailscaleServe;
  const listenPort = deps.mobile?.listenPort ?? 7420;
  let hostSummaryEpoch = 0;
  let hostSummaryCache: { key: string; atMs: number; value: ReturnType<typeof HostSummaryResponseSchema.parse> } | undefined;
  const invalidateHostSummary = () => {
    hostSummaryEpoch += 1;
    hostSummaryCache = undefined;
  };
  const collectDeviceActorLabels = (
    items: Array<{ session: { rounds: Array<{ inputs: Array<{ actor?: string }> }> } }>,
  ): Record<string, string> => {
    const labels: Record<string, string> = {};
    if (typeof tokens.deviceNameForActor !== 'function') return labels;
    for (const entry of items) {
      for (const round of entry.session.rounds) {
        for (const inp of round.inputs) {
          if (inp.actor && (inp.actor.startsWith('mobile:') || inp.actor.startsWith('desktop:')) && !(inp.actor in labels)) {
            const name = tokens.deviceNameForActor(inp.actor);
            if (name) labels[inp.actor] = name;
          }
        }
      }
    }
    return labels;
  };
  const stopHostIdentitySummarySub = hostIdentity.onChange(invalidateHostSummary);
  const stopSessionSummarySub = deps.cockpit?.executor.subscribeAnySession?.(() => {
    invalidateHostSummary();
  });
  const computeHostSummary = () => {
    const identity = hostIdentity.getIdentity();
    const asOfSeq = store.latestEventSeq();
    const power = hostKeepAwake.cachedSummaryStatus();
    const cacheKey = `${hostSummaryEpoch}:${asOfSeq}:${identity.hostId}:${identity.hostName}:${power.active ? 1 : 0}:${power.acPower === null ? 'n' : power.acPower ? '1' : '0'}`;
    const nowMs = Date.now();
    if (hostSummaryCache && hostSummaryCache.key === cacheKey && nowMs - hostSummaryCache.atMs < 1500) {
      return hostSummaryCache.value;
    }
    const cockpit = deps.cockpit;
    if (!cockpit) {
      const empty = HostSummaryResponseSchema.parse({
        hostId: identity.hostId,
        hostName: identity.hostName,
        protocolVersion: MOBILE_PROTOCOL_VERSION,
        cockpitAvailable: false,
        attentionCount: 0,
        runningCount: 0,
        activeSessionCount: 0,
        keepAwakeActive: power.active,
        acPower: power.acPower,
        asOfSeq,
      });
      hostSummaryCache = { key: cacheKey, atMs: nowMs, value: empty };
      return empty;
    }
    const cockpitIds = getCockpitProjectIds();
    const activeItems = store.listSessionWorkItemsPaged(cockpitIds, { archived: false });
    const stageByWorkItemId = store.listPrimaryStageTasksByWorkItemIds(activeItems.map(item => item.id));
    const defaultProject = cockpitProjectConfig(getCockpitDefaultProjectId());
    let attentionCount = 0;
    let runningCount = 0;
    let activeSessionCount = 0;
    for (const workItem of activeItems) {
      if (workItem.archivedAt || workItem.parentWorkItemId) continue;
      const stage = stageByWorkItemId.get(workItem.id) ?? store.listStageTasks(workItem.id)[0];
      if (!stage) continue;
      const project = findAnyProject(workItem.projectId) ?? defaultProject;
      const baseSummary = sessionSummaryForWorkItem(cockpit, workItem, stage, project);
      const summary = attachCollaborationState(workItem, baseSummary, true);
      activeSessionCount += 1;
      const collab = summary.collaboration;
      const waitingForDelegations = Boolean(collab?.waitingForDelegations && !collab.autoResumePaused);
      const hasRunningDelegation = Boolean(collab?.delegations.some(d => d.status === 'running' || d.status === 'queued'));
      if (summary.state === 'running' || hasRunningDelegation) {
        runningCount += 1;
      }
      const pendingApp = summary.approvals.find(req => req.status === 'pending' && !req.questions?.length);
      const pendingQ = summary.approvals.find(req => req.status === 'pending' && Boolean(req.questions?.length));
      const childApp = collab?.pendingApprovals?.[0];
      const hasCollabHold = Boolean(
        collab?.blockedReason
        || collab?.delegations.some(d => d.task && !d.task.waived && !d.task.stopping && Boolean(d.task.hold) && d.startApprovalStatus !== 'pending')
        || collab?.delegations.some(d => d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0 && !d.deliveredToParent),
      );
      const pushCandidate = extractCockpitPushCandidate({
        workItemId: workItem.id,
        stageId: stage.id,
        archived: false,
        attempt: stage.attempts,
        sessionState: summary.state,
        waitingForDelegations,
        ...(pendingApp ? { pendingApproval: { id: pendingApp.id, tool: pendingApp.tool, detail: pendingApp.detail } } : {}),
        ...(childApp ? {
          pendingDelegationApproval: {
            delegationId: childApp.delegationId,
            approvalId: childApp.approvalId,
            title: childApp.title,
            tool: childApp.tool,
            detail: childApp.detail,
          },
        } : {}),
        ...(pendingQ ? { pendingQuestion: { id: pendingQ.id, prompt: pendingQ.questions?.[0]?.question ?? pendingQ.detail } } : {}),
        ...(summary.goal ? {
          goal: {
            status: summary.goal.status,
            objective: summary.goal.objective,
            statusDetail: summary.goal.statusDetail,
            updatedAt: summary.goal.updatedAt,
          },
        } : {}),
      });
      if (pushCandidate || hasCollabHold) {
        attentionCount += 1;
      }
    }
    const result = HostSummaryResponseSchema.parse({
      hostId: identity.hostId,
      hostName: identity.hostName,
      protocolVersion: MOBILE_PROTOCOL_VERSION,
      cockpitAvailable: true,
      attentionCount,
      runningCount,
      activeSessionCount,
      keepAwakeActive: power.active,
      acPower: power.acPower,
      asOfSeq,
    });
    hostSummaryCache = { key: cacheKey, atMs: nowMs, value: result };
    return result;
  };
  const coreRuntime = deps.coreRuntime ?? createCoreRuntimeInspector({
    isConfigRestartRequired: () => Boolean(deps.setup?.view().restartRequired),
  });
  let coreRestartScheduled = false;
  /** 收集当前正在运行中的会话列表，用于重启前防误触护栏（CR-01 / R2） */
  const listRunningSessionsForRestart = (): Array<{ workItemId: string; title: string; agentId: string; activeDelegations?: number }> => {
    const running: Array<{ workItemId: string; title: string; agentId: string; activeDelegations?: number }> = [];
    if (deps.cockpit) {
      const cockpit = deps.cockpit;
      const cockpitIds = getCockpitProjectIds();
      const activeItems = store.listSessionWorkItemsPaged(cockpitIds, { archived: false });
      const stageByWorkItemId = store.listPrimaryStageTasksByWorkItemIds(activeItems.map(item => item.id));
      const defaultProject = cockpitProjectConfig(getCockpitDefaultProjectId());
      for (const workItem of activeItems) {
        const stage = stageByWorkItemId.get(workItem.id) ?? store.listStageTasks(workItem.id)[0];
        if (!stage) continue;
        const project = findAnyProject(workItem.projectId) ?? defaultProject;
        const summary = sessionSummaryForWorkItem(cockpit, workItem, stage, project);
        const activeDelegations = delegationCoordinator ? store.listActiveDelegations(workItem.id).length : 0;
        if (summary.state === 'running' || activeDelegations > 0) {
          running.push({
            workItemId: workItem.id,
            title: workItem.title,
            agentId: stage.agentId ?? workItem.requestedAgents?.develop ?? '',
            ...(activeDelegations > 0 ? { activeDelegations } : {}),
          });
        }
      }
      return running;
    }
    const snapshot = store.snapshot();
    for (const item of snapshot.workItems) {
      if (item.archivedAt) continue;
      const claimed = store.listStageTasks(item.id).find(stage => stage.status === 'claimed');
      if (claimed) {
        running.push({
          workItemId: item.id,
          title: item.title,
          agentId: claimed.agentId ?? '',
        });
      }
    }
    return running;
  };
  const defaultMcpCatalog = new LocalMcpCatalog();
  const pairFailuresByIp = new Map<string, number[]>();
  const pairInFlightByIp = new Map<string, number>();
  const acquirePairRateLimitSlot = (ip: string): void => {
    const cutoff = Date.now() - 60_000;
    const recent = (pairFailuresByIp.get(ip) ?? []).filter(ts => ts > cutoff);
    if (recent.length > 0) pairFailuresByIp.set(ip, recent);
    else pairFailuresByIp.delete(ip);
    const active = pairInFlightByIp.get(ip) ?? 0;
    if (recent.length + active >= MAX_PAIR_FAILURES_PER_MINUTE) {
      throw new HttpError(429, '配对失败次数过多，请 1 分钟后重试', { code: 'RATE_LIMITED' });
    }
    pairInFlightByIp.set(ip, active + 1);
  };
  const releasePairRateLimitSlot = (ip: string, outcome: 'success' | 'failure'): void => {
    const nextActive = (pairInFlightByIp.get(ip) ?? 1) - 1;
    if (nextActive > 0) pairInFlightByIp.set(ip, nextActive);
    else pairInFlightByIp.delete(ip);
    if (outcome === 'success') {
      pairFailuresByIp.delete(ip);
      return;
    }
    const cutoff = Date.now() - 60_000;
    const recent = (pairFailuresByIp.get(ip) ?? []).filter(ts => ts > cutoff);
    recent.push(Date.now());
    pairFailuresByIp.set(ip, recent);
  };
  const attachCollaborationState = (workItem: WorkItem, session: LocalSession, lightweight = false): LocalSession => {
    if (!delegationCoordinator || workItem.parentWorkItemId) return session;
    const hasPolicy = Boolean(workItem.collaboration);
    const hasDelegations = store.listDelegationsForParent(workItem.id).length > 0;
    if (!hasPolicy && !hasDelegations) return session;
    const collaboration = lightweight ? delegationCoordinator.buildCollaborationSummary(workItem.id) : delegationCoordinator.buildCollaborationState(workItem.id);
    return { ...session, collaboration, ...(collaboration.deliveryGap ? { canAccept: false } : {}) };
  };
  const sessionSummaryForWorkItem = (
    cockpit: NonNullable<TaskCenterApiDeps['cockpit']>,
    workItem: WorkItem,
    stage: StageTask,
    project?: ProjectConfig,
  ): LocalSession => {
    const mode = workItem.workspaceMode ?? (project?.worktree ? 'worktree' : 'local');
    if (typeof cockpit.executor.sessionSidebarSummary === 'function') {
      return cockpit.executor.sessionSidebarSummary(
        stage,
        workItem.permissionMode ?? 'auto',
        workItem.model ?? 'default',
        workItem.effort ?? 'default',
        {
          mode,
          ...(workItem.workspaceBaseRef ? { baseRef: workItem.workspaceBaseRef } : {}),
          ...(workItem.worktreePinned ? { pinned: true } : {}),
          ...(project?.workspaceDir ? { projectWorkspaceDir: project.workspaceDir } : {}),
          ...(project?.baseRef ? { projectBaseRef: project.baseRef } : {}),
        },
        workItem.serviceTier ?? 'default',
      );
    }
    return { ...sessionForWorkItem(cockpit, workItem, stage, project), rounds: [], summaryOnly: true };
  };
  /** Q16：活跃子任务期间阻断父会话生命周期破坏性操作；若传入 stopActiveDelegations=true 则先级联停止 */
  const guardActiveDelegations = async (workItemId: string, actionLabel: string, beforeStop?: (id: string) => void): Promise<void> => {
    if (!delegationCoordinator) return;
    const active = store.listActiveDelegations(workItemId);
    if (active.length === 0) return;
    if (beforeStop) {
      beforeStop(workItemId);
      try {
        await delegationCoordinator.cancelActiveDelegationsForParent(workItemId, `执行「${actionLabel}」前停止活跃子任务`);
      } catch (error) {
        if (error instanceof WorkItemControlError) {
          const code = error.message.startsWith('STOP_UNCONFIRMED:') ? 'STOP_UNCONFIRMED' : undefined;
          const message = code ? error.message.slice('STOP_UNCONFIRMED:'.length) : error.message;
          throw new HttpError(error.status, message, code ? { code } : undefined);
        }
        throw error;
      }
      return;
    }
    const unconfirmedCount = active.filter(d => d.status === 'stop_unconfirmed').length;
    throw new HttpError(
      409,
      unconfirmedCount > 0
        ? `当前有 ${unconfirmedCount} 个协作子任务停止未确认（共 ${active.length} 个占用中），确认进程退出前不能${actionLabel}`
        : `当前有 ${active.length} 个协作子任务正在运行，请先等待完成或确认停止子任务后再${actionLabel}`,
      {
        code: 'ACTIVE_DELEGATIONS',
        activeDelegations: active.map(d => ({ id: d.id, title: d.title, targetAgentId: d.targetAgentId, status: d.status })),
      },
    );
  };
  // 普通归档和队列取消共用同一独占区：先停调度和本机进程，再收口 ready/claimed 阶段。
  const changeSessionArchive = async (
    item: WorkItem, stage: StageTask, project: ProjectConfig, archived: boolean, actor: string, reason: string,
  ) => {
    const executor = deps.cockpit!.executor;
    const apply = async () => {
      let unload: Awaited<ReturnType<LocalStageExecutor['unloadSessionWorktree']>> | undefined;
      if (archived) {
        const latest = store.getStageTask(stage.id) ?? stage;
        await executor.stopForArchive(latest);
        // 等待父进程退出期间，已经在途的委派请求仍可能完成登记。不要卸载它正在使用的目录。
        await guardActiveDelegations(item.id, '归档会话');
        delegationCoordinator?.detachParentSession(latest.id);
        delegationCoordinator?.clearActiveChain(item.id);
        if (typeof executor.unloadSessionWorktree === 'function') {
          unload = await executor.unloadSessionWorktree(item, latest, project, 'archive', { strictExternal: false });
        }
      }
      const result = store.archiveSessionWorkItem(item.id, archived, actor);
      invalidateHostSummary();
      return {
        ...result,
        ...(unload ? {
          worktreeUnloaded: unload.unloaded,
          snapshotSaved: unload.snapshotSaved,
          ...(unload.skippedReason && unload.skippedReason !== 'local' ? { worktreeSkippedReason: unload.skippedReason } : {}),
          ...(unload.hookError ? { hookError: unload.hookError } : {}),
        } : {}),
      };
    };
    return deps.controls?.runExclusiveSessionAction
      ? deps.controls.runExclusiveSessionAction(item.id, stage.id, archived, reason, apply)
      : apply();
  };
  /** 驾驶舱项目的配置；不是驾驶舱项目时取默认项目（0 项目时为 undefined） */
  const cockpitProjectConfig = (projectId?: string | null): ProjectConfig | undefined => {
    const set = getCockpitProjectSet();
    const id = projectId && set.has(projectId) ? projectId : getCockpitDefaultProjectId();
    return id ? findActiveProject(id) : undefined;
  };
  /** 驾驶舱项目的配置，按当前顺序（技能目录只列这些，不含自动克隆项目） */
  const getCockpitProjectConfigs = (): ProjectConfig[] => {
    if (projectRegistry) return projectRegistry.activeCockpitProjects();
    return getCockpitProjectIds()
      .map(id => findActiveProject(id))
      .filter((project): project is ProjectConfig => Boolean(project));
  };
  // 在 listen 前核对静态配置：即使项目这段时间没有产生运行时事件也能撤权。
  const textRoutes = deps.cockpit?.engineAccounts && deps.cockpit.accountPool
    ? new OfficialTextRoutes(
      deps.cockpit.engineAccounts,
      deps.cockpit.accountPool,
      undefined,
      toollessTextRunner ? { runner: toollessTextRunner } : undefined,
    )
    : undefined;
  const steward = deps.cockpit && typeof deps.cockpit.executor.sessionSnapshotForRuntime === 'function'
    ? new StewardReader(store, new StewardPreferences(store, getCockpitProjectConfigs, canonicalizeDirectory, textRoutes),
      getCockpitProjectConfigs, deps.cockpit.executor, delegationCoordinator)
    : undefined;
  const dispatch = steward && deps.cockpit ? new StewardDispatchService({
    store, preferences: steward.preferences, queue: intakeQueue, projects:getCockpitProjectConfigs,
    isGitRepo: dir => deps.cockpit!.executor.inspectProjectGit?.(dir)?.isGitRepo === true,
  }) : undefined;
  dispatch?.reconcilePendingDispatches();
  const conversation = steward ? new StewardConversation(store, steward.preferences, getCockpitProjectConfigs, undefined, dispatch) : undefined;
  const mandates = steward && deps.cockpit ? new StewardMandates(store, steward.preferences, deps.cockpit.executor,
    (id, sid) => priority.busy(id) || stageInputLocks.has(sid)) : undefined;
  const stewardChecks = steward ? new StewardChecks(store, steward.preferences, getCockpitProjectConfigs, canonicalizeDirectory) : undefined;
  const stewardEvidence = steward && mandates && stewardChecks && deps.cockpit
    ? new StewardEvidenceService(store, steward.preferences, mandates, stewardChecks, getCockpitProjectConfigs, deps.cockpit.executor, delegationCoordinator)
    : undefined;
  const stewardDecisions = steward && deps.cockpit
    ? new StewardDecisionService({
      store,
      preferences: steward.preferences,
      projects: getCockpitProjectConfigs,
      executor: deps.cockpit.executor,
      intakeQueue,
      hostId: () => hostIdentity.getHostId(),
      withStageInputLock,
      wakeWithSlot: (item, stage, queue, actor) => wakeWithSlot(item, stage, queue, undefined, actor),
      restartWithInput: deps.controls ? async (item, stage, body, actor, clientMessageId) => {
        const agent = deps.cockpit!.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
        let wakeupId: string | undefined;
        try {
          await intakeQueue.withExecutionSlot(item.id, () => {
            wakeupId = deps.cockpit!.executor.queueRestartInput(stage, body, actor, agent?.engine ?? 'claude-code', [], [], clientMessageId);
            return deps.controls!.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, actor);
          });
        } catch (error) {
          if (wakeupId) deps.cockpit!.executor.cancelWakeup(stage, wakeupId);
          throw error;
        }
      } : undefined,
      coordinator: delegationCoordinator,
      agents: () => deps.cockpit?.agents ?? [],
      userBusy: id => priority.busy(id),
    })
    : undefined;
  const stewardRework = steward && mandates && stewardEvidence && deps.cockpit
    ? new StewardReworkService({
      store,
      preferences: steward.preferences,
      mandates,
      evidence: stewardEvidence,
      intakeQueue,
      executor: deps.cockpit.executor,
      projects: getCockpitProjectConfigs,
      withStageInputLock,
      userBusy: id => priority.busy(id),
      coordinator: delegationCoordinator,
      conversation,
    })
    : undefined;
  stewardRework?.reconcileOnStartup();
  const sessionAcceptDeps: SessionAcceptDeps | undefined = deps.cockpit
    ? {
      store,
      executor: deps.cockpit.executor,
      getCockpitProjectSet,
      findAnyProject,
      sessionForWorkItem: (item, stage) => sessionForWorkItem(deps.cockpit!, item, stage),
      agents: deps.cockpit.agents,
      withStageInputLock,
      runExclusiveSessionAction: deps.controls?.runExclusiveSessionAction?.bind(deps.controls),
      delegationCoordinator,
    }
    : undefined;
  const stewardAccept = steward && mandates && stewardEvidence && deps.cockpit && sessionAcceptDeps
    ? new StewardAcceptService({
      store,
      preferences: steward.preferences,
      mandates,
      evidence: stewardEvidence,
      intakeQueue,
      executor: deps.cockpit.executor,
      sessionAcceptDeps,
      projects: getCockpitProjectConfigs,
      userBusy: id => priority.busy(id),
      coordinator: delegationCoordinator,
    })
    : undefined;
  stewardAccept?.reconcileOnStartup();
  const stewardMemory = steward
    ? new StewardMemoryService({
      store,
      preferences: steward.preferences,
      hostId: () => hostIdentity.getHostId(),
      projects: getCockpitProjectConfigs,
      canonicalDir: canonicalizeDirectory,
    })
    : undefined;
  if (stewardMemory && typeof deps.cockpit?.executor.setStewardMemoryHook === 'function') {
    deps.cockpit.executor.setStewardMemoryHook(stewardMemory);
  }
  const stewardResults = steward && mandates && deps.cockpit
    ? new StewardResultService({
      store,
      preferences: steward.preferences,
      mandates,
      intakeQueue,
      executor: deps.cockpit.executor,
      projects: getCockpitProjectConfigs,
      hostId: () => hostIdentity.getHostId(),
      withStageInputLock,
      userBusy: id => priority.busy(id),
      excludedPreviewPorts: () => new Set<number>([1420, ...(listenPort ? [listenPort] : [])]),
      coordinator: delegationCoordinator,
    })
    : undefined;
  stewardResults?.reconcileOnStartup();
  const stewardAttention = steward && deps.cockpit
    ? new StewardAttentionService({
      store,
      preferences: steward.preferences,
      projects: getCockpitProjectConfigs,
      executor: deps.cockpit.executor,
      hostId: () => hostIdentity.getHostId(),
      coordinator: delegationCoordinator,
      engineStatuses: deps.cockpit.modelCatalog
        ? () => deps.cockpit!.modelCatalog!.engineStatuses(
          [...new Set(deps.cockpit!.agents.map(a => a.engine))].filter(isSessionModelEngine),
        )
        : undefined,
      onFocusEnded: () => { void pushRelay?.flushDeferred(); },
    })
    : undefined;
  if (stewardAttention) {
    stewardAttention.reconcile({ reason: 'startup' });
    pushRelay?.setStewardAttentionHooks({
      // P1-1b：专注静默仅作用于活跃托管会话且管家启用时，非托管普通会话 100% 不受管家专注窗口影响
      isFocusActive: ev => stewardAttention.isFocusActive() && isActivelyManagedWorkItem(store.getDatabase(), ev.workItemId),
      remainingFocusQuietMs: () => stewardAttention.remainingFocusQuietMs(),
      isAlreadySeen: key => stewardAttention.hasSeen(key, 'push_relay'),
      recordSeen: ev => { stewardAttention.markSeen(ev.key, 'push_relay', ev.workItemId, ev.kind); },
    });
  }
  const stewardLearning = steward
    ? new StewardLearningService({
      store,
      preferences: steward.preferences,
      hostId: () => hostIdentity.getHostId(),
      projects: getCockpitProjectConfigs,
      canonicalDir: canonicalizeDirectory,
      memory: stewardMemory,
    })
    : undefined;
  const stewardDirectives = steward && deps.cockpit
    ? new StewardDirectiveService({
      store,
      preferences: steward.preferences,
      hostId: () => hostIdentity.getHostId(),
      projects: getCockpitProjectConfigs,
      canonicalDir: canonicalizeDirectory,
      userBusy: id => priority.busy(id),
      cancelBlockedDispatch: (key, reason) => { dispatch?.cancelBlockedDispatch(key, reason); },
      deliverToMandate: async (target, assertBeforeWrite) => {
        const stage = store.getStageTask(target.stageId);
        if (!stage) return { ok: false, needsHuman: true, reason: '目标会话阶段不存在，请人工核对' };
        if (deps.cockpit!.executor.isParked(stage) || stage.status !== 'claimed') {
          return { ok: false, needsHuman: true, reason: '目标会话当前未处于活跃运行态，已登记纠偏并请人工确认' };
        }
        try {
          await withStageInputLock(stage.id, () => {
            assertBeforeWrite();
            const current = store.getStageTask(stage.id);
            if (!current || current.status !== 'claimed' || current.attempts !== stage.attempts
              || current.controlVersion !== stage.controlVersion || deps.cockpit!.executor.isParked(current))
              throw new Error('目标会话已变更，请人工核对');
            return deps.cockpit!.executor.sendInput(current, target.text, 'steward', [], [], target.clientMessageId,
              undefined, undefined, false, { assertBeforeWrite });
          });
          return { ok: true, detail: '已送达活跃会话并生效' };
        } catch (err) {
          return { ok: false, needsHuman: true, reason: `目标会话失联或暂不可投递：${err instanceof Error ? err.message : String(err)}` };
        }
      },
    })
    : undefined;
  const stewardCapacity = steward && deps.cockpit
    ? new StewardCapacityService({
      store,
      preferences: steward.preferences,
      hostId: () => hostIdentity.getHostId(),
      projects: getCockpitProjectConfigs,
      canonicalDir: canonicalizeDirectory,
      countManualSessions: () => {
        const db = store.getDatabase();
        const activeItems = store.listWorkItems().filter(w =>
          w.template === 'session' && !w.parentWorkItemId && !w.archivedAt && (w.status === 'running' || w.status === 'pending'),
        );
        return activeItems.filter(w => !isActivelyManagedWorkItem(db, w.id)).length;
      },
      countPendingHumanDecisions: () => {
        const snap = stewardAttention?.getSnapshot();
        return snap ? snap.approvalCount + snap.waitableCount : 0;
      },
      quotaState: () => {
        const snap = stewardAttention?.getSnapshot();
        if (snap?.healthStatus === 'quota_exhausted') return 'exhausted';
        if (snap?.healthStatus === 'model_failed') return 'unavailable';
        return 'unknown';
      },
    })
    : undefined;
  const stewardCharters = steward && dispatch
    ? new StewardCharterService({
      store,
      preferences: steward.preferences,
      dispatch,
      capacity: stewardCapacity,
      hostId: () => hostIdentity.getHostId(),
      projects: getCockpitProjectConfigs,
      canonicalDir: canonicalizeDirectory,
    })
    : undefined;
  const stewardCompanion = steward && stewardResults
    ? new StewardCompanionService({
      store,
      tokens,
      preferences: steward.preferences,
      results: stewardResults,
      hostId: () => hostIdentity.getHostId(),
      projects: getCockpitProjectConfigs,
    })
    : undefined;
  /**
   * 技能等接口的项目：显式 projectId 优先，其次 stageId 所属会话的项目，最后默认项目。
   * @throws 404 显式给了不是驾驶舱项目的 projectId
   */
  const cockpitScopeProjectId = (explicit: string | null | undefined, stageId: string | null | undefined): string | undefined => {
    const set = getCockpitProjectSet();
    if (explicit) {
      if (!set.has(explicit)) throw new HttpError(404, `不是驾驶舱项目：${explicit}`);
      return explicit;
    }
    const stage = stageId ? store.getStageTask(stageId) : undefined;
    const owner = stage ? store.getWorkItem(stage.workItemId)?.projectId : undefined;
    return owner && set.has(owner) ? owner : getCockpitDefaultProjectId();
  };
  const { json: openApiJsonBuffer, compressed: openApiJsonGzipBuffer } = openApiBuffers();
  let cockpitUsageCache: { key: string; atMs: number; value: ReturnType<typeof collectAccountUsageSummaries> } | undefined;

  /** 工作项详情（含全部阶段、越界请求与网络拒绝记录）；不存在时 404 */
  const workItemView = (id: string) => {
    const workItem = store.getWorkItem(id);
    if (!workItem) throw new HttpError(404, `工作项不存在: ${id}`);
    const diffSummary = store.getDiffSummary(id);
    return {
      ...workItem,
      stages: store.listStageTasks(id),
      ...(diffSummary ? { diffSummary } : {}),
      cleanups: store.listCleanups({ workItemId: id }),
      controls: deps.controls?.workItemControls(id),
    };
  };


  /** 路由分发；抛出的 HttpError 由外层统一转为错误响应 */
  async function route(req: IncomingMessage, res: ServerResponse, userFirst: (id: string) => void): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const method = req.method ?? 'GET';
    const beforeStoppingChildren = url.searchParams.get('stopActiveDelegations') === '1' ? userFirst : undefined;
    // 内存调用没有 socket；照常处理原有接口，但不能据此认定为本机。
    const localRequest = isStewardLocal(req);

    if (path === '/api/v1/health' && method === 'GET') {
      const runtime = coreRuntime.inspect();
      const probeToken = bearerToken(req.headers.authorization);
      const deviceProbe = probeToken?.startsWith(DEVICE_TOKEN_PREFIX);
      const deviceProbeAuth = deviceProbe ? tokens.authenticate(probeToken) : undefined;
      const deviceCompanionCap = Boolean(
        stewardCompanion
        && deviceProbeAuth?.ok
        && deviceProbeAuth.identity.kind === 'device'
        && stewardCompanion.hasActiveDeviceGrant(deviceProbeAuth.identity.deviceId),
      );
      return send(res, 200, {
        ok: true,
        protocolVersion: MOBILE_PROTOCOL_VERSION,
        hostId: hostIdentity.getHostId(),
        capabilities: {
          mobilePairing: true,
          keepAwake: true,
          pushRelay: true,
          collaborationV2: true,
          ...(delegationCoordinator ? { collaborationV3: true, collaborationV4: true, collaborationV5: true, collaborationDefaults: true } : {}),
          intakeQueue: true,
          outboundWebhooks: true,
          coreRestart: true,
          dynamicEngines: true,
          mcpCollaboration: true,
          mcpManagement: true,
          multiHost: true,
          remoteDesktopPairing: true,
          ...(deviceCompanionCap ? { companionResults: true } : {}),
          ...(steward && localRequest && !deviceProbe ? { steward: true, stewardMandates: true, stewardMessages: true, stewardEvidence: true, stewardDispatch: true, stewardDecisions: true, stewardRework: true, stewardAccept: true, stewardMemory: true, stewardResults: true, stewardAttention: true, stewardLearning: true, stewardDirectives: true, stewardCapacity: true, stewardCharters: true, ...(stewardCompanion ? { companionResults: true } : {}) } : {}),
        },
        runtime,
      });
    }
    if (path === '/api/v1/openapi.json' && method === 'GET') {
      return sendRawJson(res, 200, openApiJsonBuffer, { precompressed: openApiJsonGzipBuffer });
    }
    if (path === '/api/v1/auth/pair' && method === 'POST') {
      const remoteIp = req.socket.remoteAddress ?? 'unknown';
      acquirePairRateLimitSlot(remoteIp);
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const parsed = PairRedeemRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new HttpError(400, parsed.error.issues[0]?.message ?? '配对请求参数无效');
        }
        const redeemed = tokens.redeemPairingChallenge(parsed.data);
        const identity = hostIdentity.getIdentity();
        outcome = 'success';
        return send(res, 201, {
          deviceId: redeemed.deviceId,
          deviceName: redeemed.deviceName,
          platform: redeemed.platform,
          scope: redeemed.scope,
          actor: redeemed.actor,
          token: redeemed.token,
          hostId: identity.hostId,
          hostName: identity.hostName,
          protocolVersion: MOBILE_PROTOCOL_VERSION,
        }, { noCompress: true, noStore: true });
      } finally {
        releasePairRateLimitSlot(remoteIp, outcome);
      }
    }
    const open = /^\/open\/task\/([^/]+)$/.exec(path);
    if (open && method === 'GET') {
      const id = decodeURIComponent(open[1]);
      if (!WORK_ITEM_ID.test(id)) throw new HttpError(404, '无效的任务链接');
      const page = openTaskPage(id);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(page),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        // 只允许页内的这段跳转脚本与样式，不加载任何外部资源
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
      });
      return void res.end(page);
    }
    const openCompanion = /^\/open\/companion\/result\/([^/]+)$/.exec(path);
    if (openCompanion && method === 'GET') {
      const id = decodeURIComponent(openCompanion[1]);
      if (!COMPANION_RESULT_ID_RE.test(id)) throw new HttpError(404, '无效的成果链接');
      const page = openCompanionResultPage(id);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(page),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
      });
      return void res.end(page);
    }

    const rawToken = bearerToken(req.headers.authorization);
    const authorize = () => {
      const result = tokens.authenticate(rawToken);
      if (!result.ok) throw new HttpError(401, result.message, { code: result.code });
      const access = checkDeviceRouteAccess(result.identity, method, path);
      if (!access.allowed) throw new HttpError(access.status, access.message, { code: access.code });
      return result.identity;
    };
    const auth = authorize();
    const actor = auth.actor;
    if (path.startsWith('/api/v1/companion/results')) {
      if (!stewardCompanion) throw new HttpError(409, '当前核心不支持跨端成果视图');
      const opts = { noStore: true, noCompress: true };
      try {
        if (path === '/api/v1/companion/results' && method === 'GET') {
          return send(res, 200, stewardCompanion.listResults(auth), opts);
        }
        const decMatch = /^\/api\/v1\/companion\/results\/([^/]+)\/decide$/.exec(path);
        if (decMatch && method === 'POST') {
          return send(res, 200, await stewardCompanion.decide(auth, decodeURIComponent(decMatch[1]), await readJson(req)), opts);
        }
        const singleMatch = /^\/api\/v1\/companion\/results\/([^/]+)$/.exec(path);
        if (singleMatch && method === 'GET') {
          return send(res, 200, stewardCompanion.getResult(auth, decodeURIComponent(singleMatch[1])), opts);
        }
        throw new HttpError(405, '不支持此操作');
      } catch (err) {
        if (err instanceof StewardError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }
    if (path.startsWith('/api/v1/steward/')) {
      if (auth.kind !== 'admin' || !localRequest) throw new HttpError(403, '管家仅供本机管理员使用', { code: 'HOST_ADMIN_ONLY' });
      return handleStewardRoute(req, res, method, path, url, {
        steward, conversation, dispatch, mandates, checks: stewardChecks, evidence: stewardEvidence, decisions: stewardDecisions, rework: stewardRework, acceptance: stewardAccept, memory: stewardMemory, results: stewardResults, attention: stewardAttention, learning: stewardLearning, directives: stewardDirectives, capacity: stewardCapacity, charters: stewardCharters, companion: stewardCompanion,
        readJson, send, httpError: (status, message, extra) => new HttpError(status, message, extra),
      });
    }
    const throwDeviceForbidden = (mobileMsg?: string, remoteDesktopMsg?: string): never => {
      const { code, message } = forbiddenDetailsForAuth(auth, mobileMsg, remoteDesktopMsg);
      throw new HttpError(403, message, { code });
    };
    const assertDevicePermissionCap = (item: WorkItem, stage: StageTask | undefined, actionLabel: string): void => {
      if (auth.kind !== 'device') return;
      const effectiveMode = deps.cockpit && stage
        ? sessionForWorkItem(deps.cockpit, item, stage).permissionMode
        : item.permissionMode;
      if (!effectiveMode) return;
      const capCheck = hostIdentity.exceedsRemotePermissionCap(effectiveMode);
      if (capCheck.blocked) {
        throwDeviceForbidden(
          `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，请先在目标 Mac 本机降级该会话权限后再${actionLabel}`,
          `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，请先在目标 Mac 本机降级该会话权限后再${actionLabel}`,
        );
      }
    };

    // ==================== 核心运行时控制接口（CR-01 / MH-CORE-02） ====================
    if (path === '/api/v1/core/restart' && method === 'POST') {
      if (auth.kind === 'device' && auth.scope !== 'remote_desktop') {
        throwDeviceForbidden('该接口仅限 Mac 桌面端管理员操作');
      }
      const parsed = CoreRestartRequestSchema.safeParse(await readOptionalJson(req));
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? '重启请求参数无效');
      }
      const runtime = coreRuntime.inspect(true);
      if (!runtime.canSelfRestart) {
        throw new HttpError(
          409,
          '当前核心由终端手动启动，无法在进程退出后自动拉起，请在原终端重跑 pnpm start:center',
          { code: 'CORE_MANUAL_MANAGED', managedBy: runtime.managedBy },
        );
      }
      const runningSessions = listRunningSessionsForRestart();
      if (runningSessions.length > 0 && !parsed.data.force) {
        if (auth.kind === 'device' && !deps.cockpit) {
          throw new HttpError(
            409,
            `当前有 ${runningSessions.length} 个运行中任务，确认要立即重启核心吗？`,
            { code: 'ACTIVE_SESSIONS_RUNNING', runningSessions: [], runningCount: runningSessions.length },
          );
        }
        throw new HttpError(
          409,
          `当前有 ${runningSessions.length} 个会话正在执行中，确认要立即重启核心吗？`,
          { code: 'ACTIVE_SESSIONS_RUNNING', runningSessions },
        );
      }
      const reason = parsed.data.reason || 'API_RESTART';
      const triggerOnce = (() => {
        let invoked = false;
        return () => {
          if (invoked) return;
          invoked = true;
          deps.requestCoreRestart?.(reason);
        };
      })();
      if (!coreRestartScheduled) {
        coreRestartScheduled = true;
        const fallbackTimer = setTimeout(triggerOnce, 120);
        fallbackTimer.unref?.();
        res.once('finish', () => {
          clearTimeout(fallbackTimer);
          const settleTimer = setTimeout(triggerOnce, 25);
          settleTimer.unref?.();
        });
      }
      return send(res, 202, {
        restarting: true,
        previousPid: runtime.pid,
        previousStartedAt: runtime.startedAt,
        managedBy: runtime.managedBy,
      });
    }

    // ==================== 移动端伴侣与多主机配对、身份、摘要、保活与推送接口（M-CORE-01 ~ MH-CORE-04） ====================
    if (path === '/api/v1/auth/whoami' && method === 'GET') {
      const identity = hostIdentity.getIdentity();
      return send(res, 200, {
        kind: auth.kind,
        ...(auth.kind === 'device' ? { scope: auth.scope, deviceId: auth.deviceId, deviceName: auth.deviceName, platform: auth.platform } : {}),
        actor: auth.actor,
        hostId: identity.hostId,
        hostName: identity.hostName,
        remoteProjectAddAllowed: auth.kind === 'admin'
          || (auth.kind === 'device' && auth.scope === 'remote_desktop' && hostIdentity.getRemotePolicy().allowedProjectRoots.length > 0),
        protocolVersion: MOBILE_PROTOCOL_VERSION,
      });
    }
    if (path === '/api/v1/auth/pair/challenge' && method === 'POST') {
      const parsed = PairChallengeRequestSchema.safeParse(await readOptionalJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '配对挑战参数无效');
      const tailscale = tailscaleProbe(listenPort);
      const endpoint = parsed.data.endpointHint || tailscale.serveUrl || `http://127.0.0.1:${listenPort}`;
      const identity = hostIdentity.getIdentity();
      const challenge = tokens.createPairingChallenge({
        endpointHint: endpoint,
        ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
        ...(parsed.data.ttlSeconds !== undefined ? { ttlSeconds: parsed.data.ttlSeconds } : {}),
      });
      // 手机二维码严格保持最小 4 字段，防止超过 qr.ts Version 10 ECC M 213 字节上限；远端 Mac 使用 pairingBundle 不输出手机二维码负载
      const qrPayload = challenge.scope === 'remote_desktop'
        ? ''
        : JSON.stringify({
            v: MOBILE_PROTOCOL_VERSION,
            endpoint,
            code: challenge.code,
            expiresAt: challenge.expiresAt,
          });
      const pairingBundle = challenge.scope === 'remote_desktop'
        ? `armil-pair:v1:${Buffer.from(JSON.stringify({
            v: MOBILE_PROTOCOL_VERSION,
            endpoint,
            code: challenge.code,
            expiresAt: challenge.expiresAt,
            hostId: identity.hostId,
            hostName: identity.hostName,
            scope: challenge.scope,
          }), 'utf8').toString('base64url')}`
        : undefined;
      return send(res, 201, {
        challengeId: challenge.challengeId,
        code: challenge.code,
        scope: challenge.scope,
        hostId: identity.hostId,
        hostName: identity.hostName,
        expiresAt: challenge.expiresAt,
        ttlSeconds: challenge.ttlSeconds,
        endpoint,
        qrPayload,
        ...(pairingBundle ? { pairingBundle } : {}),
        tailscale,
      }, { noCompress: true, noStore: true });
    }
    const pairChallengeStatusMatch = /^\/api\/v1\/auth\/pair\/challenge\/([^/]+)$/.exec(path);
    if (pairChallengeStatusMatch && method === 'GET') {
      const challengeId = decodeURIComponent(pairChallengeStatusMatch[1]);
      const status = tokens.getPairingChallengeStatus(challengeId);
      if (!status) throw new HttpError(404, `配对挑战不存在: ${challengeId}`);
      return send(res, 200, status, { noStore: true });
    }
    if (path === '/api/v1/auth/devices' && method === 'GET') {
      return send(res, 200, { devices: tokens.listDevices() });
    }
    if (path === '/api/v1/auth/devices/me' && method === 'DELETE') {
      if (auth.kind !== 'device') throw new HttpError(403, '仅已配对设备令牌支持自解绑', { code: 'DEVICE_ONLY' });
      tokens.revokeDevice(auth.deviceId);
      stewardCompanion?.revokeDeviceGrant(auth.deviceId);
      sseStreams(tokens).checkNow();
      return send(res, 200, { ok: true, deviceId: auth.deviceId });
    }
    const revokeDeviceMatch = /^\/api\/v1\/auth\/devices\/([^/]+)$/.exec(path);
    if (revokeDeviceMatch && method === 'DELETE') {
      const deviceId = decodeURIComponent(revokeDeviceMatch[1]);
      const outcome = tokens.revokeDevice(deviceId);
      if (!outcome.found) throw new HttpError(404, `设备不存在: ${deviceId}`);
      stewardCompanion?.revokeDeviceGrant(deviceId);
      sseStreams(tokens).checkNow();
      return send(res, 200, { ok: true, deviceId, alreadyRevoked: outcome.alreadyRevoked });
    }
    if (path === '/api/v1/host/identity') {
      if (method === 'GET') return send(res, 200, hostIdentity.getIdentity());
      if (method === 'PATCH') {
        const parsed = HostIdentityPatchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '主机名称参数无效');
        return send(res, 200, hostIdentity.updateCustomName(parsed.data.customName));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/host/remote-policy') {
      if (method === 'GET') return send(res, 200, hostIdentity.getRemotePolicy());
      if (method === 'PATCH') {
        const parsed = RemoteHostPolicyPatchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '远端策略参数无效');
        return send(res, 200, hostIdentity.updateRemotePolicy(parsed.data));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/host/summary' && method === 'GET') {
      return send(res, 200, computeHostSummary(), { noStore: true });
    }
    if (path === '/api/v1/desktop/activity' && method === 'POST') {
      const parsed = DesktopActivityRequestSchema.safeParse(await readOptionalJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      if (parsed.data.active !== false) pushRelay.recordDesktopActivity();
      return send(res, 200, { ok: true });
    }
    if (path === '/api/v1/host/keep-awake') {
      if (method === 'GET') return send(res, 200, hostKeepAwake.status());
      if (method === 'PATCH') {
        const parsed = HostKeepAwakePatchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '保活参数无效');
        const updated = hostKeepAwake.setEnabled(parsed.data.enabled);
        invalidateHostSummary();
        return send(res, 200, updated);
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/notifications/push') {
      if (method === 'GET') {
        return send(
          res,
          200,
          auth.kind === 'device' && auth.scope === 'remote_desktop'
            ? pushRelay.getRemoteDesktopSettings()
            : pushRelay.getPublicSettings(),
        );
      }
      if (method === 'PATCH') {
        const parsed = PushRelayPatchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '推送配置参数无效');
        if (auth.kind === 'device' && auth.scope === 'remote_desktop') {
          const forbiddenKeys = (['provider', 'serverUrl', 'topic', 'secret', 'clearSecret', 'redacted', 'confirmFullPreview', 'includeHostName'] as const)
            .filter(key => parsed.data[key] !== undefined);
          if (forbiddenKeys.length > 0) {
            throwDeviceForbidden(undefined, '远端桌面仅允许调整桌面静默秒数，修改推送目标、密钥或脱敏开关仅限目标 Mac 本机管理员执行');
          }
          pushRelay.updateSettings({ suppressWhenDesktopActiveSeconds: parsed.data.suppressWhenDesktopActiveSeconds });
          return send(res, 200, pushRelay.getRemoteDesktopSettings());
        }
        return send(res, 200, pushRelay.updateSettings(parsed.data));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/notifications/push/test' && method === 'POST') {
      return send(res, 200, await pushRelay.sendTest());
    }


    const creation = /^\/api\/v1\/setup\/connection-creations\/([0-9a-f-]+)$/i.exec(path);
    if (creation && method === 'GET') {
      if (!deps.setup) throw new HttpError(503, '当前核心未启用桌面接入配置');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(creation[1])) throw new HttpError(400, '创建请求标识无效');
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, deps.setup.creationStatus(creation[1]));
    }

    if (path === '/api/v1/auth/rotate' && method === 'POST') {
      const token = tokens.issue();
      // 旧令牌打开的事件流立即关闭，不等下一次核对
      sseStreams(tokens).closeExcept(token);
      return send(res, 200, { token });
    }
    if (path === '/api/v1/setup') {
      if (!deps.setup) throw new HttpError(503, '当前核心未启用桌面接入配置');
      res.setHeader('cache-control', 'no-store');
      if (method === 'GET') return send(res, 200, deps.setup.view());
      if (method === 'POST') {
        const parsed = SetupChangeSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；'));
        return send(res, 200, deps.setup.save(parsed.data));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/projects' && method === 'GET') {
      return send(res, 200, { projects: activeProjects().map(({ id, name, issues }) => ({ id, name, issues: Boolean(issues) })) });
    }
    if (path === '/api/v1/snapshot' && method === 'GET') return send(res, 200, store.snapshot());

    const logs = /^\/api\/v1\/stages\/([^/]+)\/logs$/.exec(path);
    if (logs && method === 'GET') {
      const stage = store.getStageTask(decodeURIComponent(logs[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${logs[1]}`);
      const attempt = parseSeq(url.searchParams.get('attempt'));
      const log = await deps.readLog?.(stage, attempt);
      if (!log) throw new HttpError(404, `阶段 ${stage.id} 没有日志`);
      const truncated = log.text.length > MAX_LOG_CHARS;
      return send(res, 200, { stageId: stage.id, attempt: log.attempt, text: truncated ? log.text.slice(-MAX_LOG_CHARS) : log.text, truncated });
    }

    if (path === '/api/v1/cockpit' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit) return send(res, 200, { available: false, asOf: nextAsOf(), reason: '当前核心未启用本机执行器，请使用 executor: local 的驾驶舱配置', agents: [], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [] });
      const summary = url.searchParams.get('history') === 'summary';
      const viewParam = url.searchParams.get('view');
      const sidebarMode = viewParam === 'sidebar';
      const mobileMode = viewParam === 'mobile';
      const selectedWorkItemId = url.searchParams.get('selectedWorkItemId') || undefined;
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 10 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, 'limit 必须是 1 到 50 之间的整数');
      const rawArchivedLimit = url.searchParams.get('archivedLimit');
      const archivedLimit = rawArchivedLimit === null ? (sidebarMode ? 20 : undefined) : Number(rawArchivedLimit);
      if (archivedLimit !== undefined && (!Number.isInteger(archivedLimit) || archivedLimit < 0 || archivedLimit > 200)) {
        throw new HttpError(400, 'archivedLimit 必须是 0 到 200 之间的整数');
      }
      const rawArchivedOffset = url.searchParams.get('archivedOffset');
      const archivedOffset = rawArchivedOffset === null ? 0 : Number(rawArchivedOffset);
      if (!Number.isInteger(archivedOffset) || archivedOffset < 0) {
        throw new HttpError(400, 'archivedOffset 必须是非负整数');
      }
      // 扫描可能跨事件循环；在读取会话、版本号、项目顺序之前完成，避免请求期间的新事件被旧摘要吞掉。
      const projections = sidebarMode && performanceEnabled('sidebar') && typeof cockpit.executor.sidebarProjectViews === 'function'
        ? await cockpit.executor.sidebarProjectViews(store, getCockpitProjectConfigs(), activeProjects())
        : undefined;
      if (projections) {
        if (res.destroyed || res.writableEnded) return;
        authorize();
      }
      // 选中项也会构造完整会话。与流/详情共读，避免周期对账在另一条路径同步重放未读完的日志。
      if (sidebarMode && selectedWorkItemId && cockpit.executor.preloadSession) {
        const selected = store.getWorkItem(selectedWorkItemId);
        if (selected?.template === 'session' && !selected.parentWorkItemId && getCockpitProjectIds().includes(selected.projectId)) {
          const stage = store.listStageTasks(selected.id)[0];
          const preparing = stage && cockpit.executor.preloadSession(stage, () => !res.destroyed && !res.writableEnded);
          if (preparing) {
            await preparing;
            if (res.destroyed || res.writableEnded) return;
            authorize(); // 等待期间令牌、项目和会话都可能变更；下方统一重读当前集合。
          }
        }
      }
      const configuredEngines = [...new Set(cockpit.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      const currentCockpitIds = getCockpitProjectIds();
      const defaultProjectId = getCockpitDefaultProjectId();
      const cockpitProject = cockpitProjectConfig(defaultProjectId);
      const visibleProjects = activeProjects();
      const baseEngines = cockpit.modelCatalog?.engineStatuses(configuredEngines)
        ?? configuredEngines.map(engine => ({
          engine,
          routeKind: 'unknown' as const,
          routeLabel: '等待探测',
          quotaState: 'unavailable' as const,
          modelCount: 0,
        }));
      const usageDataDir = cockpit.dataDir ?? cockpit.executor.dataDir;
      const usageByAccount = (() => {
        if (!cockpit.engineAccounts || !cockpit.cliScanner || !usageDataDir) return undefined;
        const accounts = configuredEngines.flatMap(eng => cockpit.engineAccounts!.listAccounts(eng));
        const activeSessionsByAccount = cockpit.executor.countActiveSessionsByAccount?.();
        const activeSig = activeSessionsByAccount
          ? [...activeSessionsByAccount.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',')
          : '';
        const accountsSig = accounts.map(a => `${a.id}:${a.updatedAt}:${a.enabled ? 1 : 0}`).join('|');
        const cacheKey = `${usageDataDir}\0${accountsSig}\0${activeSig}`;
        const nowMs = Date.now();
        if (cockpitUsageCache && cockpitUsageCache.key === cacheKey && nowMs - cockpitUsageCache.atMs < 20_000) {
          return cockpitUsageCache.value;
        }
        const params = { dataDir: usageDataDir, accounts, activeSessionsByAccount, pricing: cockpit.pricing };
        if (sidebarMode && performanceEnabled('sidebar') && cockpit.interactiveIndex?.available) {
          return cockpit.interactiveIndex.usage(cacheKey, params);
        }
        const value = collectAccountUsageSummaries(params);
        cockpitUsageCache = { key: cacheKey, atMs: nowMs, value };
        return value;
      })();
      const engines = baseEngines.map(status => {
        const skillCounts = cockpit.skillCatalog?.engineSkillCounts(status.engine, cockpitProject);
        const withSkills = skillCounts ? { ...status, ...skillCounts } : status;
        return cockpit.engineAccounts && cockpit.cliScanner
          ? enrichCockpitEngineStatus(withSkills, {
            engineAccounts: cockpit.engineAccounts,
            cliScanner: cockpit.cliScanner,
            modelCatalog: cockpit.modelCatalog,
            usageByAccount,
          })
          : withSkills;
      });
      let workItemsToRender: WorkItem[];
      let archivedPagination: { total: number; loaded: number; hasMore: boolean; nextOffset?: number } | undefined;
      if (sidebarMode || archivedLimit !== undefined) {
        const activeItems = store.listSessionWorkItemsPaged(currentCockpitIds, { archived: false });
        const archivedTotal = store.countArchivedSessionWorkItems(currentCockpitIds);
        const archivedPage = (archivedLimit ?? 20) > 0
          ? store.listSessionWorkItemsPaged(currentCockpitIds, { archived: true, limit: archivedLimit ?? 20, offset: archivedOffset })
          : [];
        const includedIds = new Set([...activeItems, ...archivedPage].map(w => w.id));
        const extraSelected = selectedWorkItemId && !includedIds.has(selectedWorkItemId)
          ? store.getWorkItem(selectedWorkItemId)
          : undefined;
        workItemsToRender = [
          ...activeItems,
          ...archivedPage,
          ...(extraSelected && extraSelected.template === 'session' && !extraSelected.parentWorkItemId && currentCockpitIds.includes(extraSelected.projectId)
            ? [extraSelected]
            : []),
        ];
        const loadedArchived = archivedPage.length;
        const hasMore = archivedOffset + loadedArchived < archivedTotal;
        archivedPagination = {
          total: archivedTotal,
          loaded: loadedArchived,
          hasMore,
          ...(hasMore ? { nextOffset: archivedOffset + loadedArchived } : {}),
        };
      } else {
        workItemsToRender = store.listSessionWorkItems(currentCockpitIds);
      }
      const stageByWorkItemId = store.listPrimaryStageTasksByWorkItemIds(workItemsToRender.map(w => w.id));
      // 移动端 view=mobile 保守降级策略：仅对「已归档」或「已完成（completed）」的历史终态会话走轻量摘要，
      // 严禁把未归档的 needs_attention（含休眠待验收 review/canAccept=true）或 failed（含 fault）误降级。
      const isLightweightForMobile = (wi: WorkItem, st: StageTask | undefined): boolean =>
        wi.id !== selectedWorkItemId
        && (Boolean(wi.archivedAt) || st?.status === 'completed');
      const lightweightWorkItems = sidebarMode
        ? workItemsToRender.filter(w => w.id !== selectedWorkItemId)
        : mobileMode
          ? workItemsToRender.filter(w => isLightweightForMobile(w, stageByWorkItemId.get(w.id)))
          : [];
      const batchedCollabSummaries = lightweightWorkItems.length && delegationCoordinator
        ? delegationCoordinator.buildCollaborationSummariesBatch(lightweightWorkItems)
        : undefined;
      const asOf = nextAsOf();
      const sessionItems = workItemsToRender.map(workItem => {
        const stage = stageByWorkItemId.get(workItem.id) ?? store.listStageTasks(workItem.id)[0];
        const projectForItem = findAnyProject(workItem.projectId) ?? cockpitProject;
        const useLightweight = (sidebarMode && workItem.id !== selectedWorkItemId)
          || (mobileMode && isLightweightForMobile(workItem, stage));
        if (useLightweight) {
          const baseLight = sessionSummaryForWorkItem(cockpit, workItem, stage, projectForItem);
          const preloadedCollab = batchedCollabSummaries?.get(workItem.id);
          const light = preloadedCollab
            ? { ...baseLight, collaboration: preloadedCollab, ...(preloadedCollab.deliveryGap ? { canAccept: false } : {}) }
            : batchedCollabSummaries
              ? baseLight
              : attachCollaborationState(workItem, baseLight, true);
          return { workItem, stage, session: light };
        }
        // 移动端列表轮询跳过每个 Worktree 的同步 git status 扫描，单会话详情再按需拉取
        const full = attachCollaborationState(
          workItem,
          sessionForWorkItem(cockpit, workItem, stage, projectForItem, { includeChangeStatus: !mobileMode }),
        );
        if (!summary) return { workItem, stage, asOf, session: decorateSessionInterventions(full, store, workItem.id, stage) };
        const rounds = full.rounds.slice(-limit);
        const recent = { ...full, rounds,
          history: { totalRounds: full.rounds.length, hasEarlier: rounds.length < full.rounds.length,
            ...(rounds.length < full.rounds.length && rounds[0] ? { nextBeforeRound: rounds[0].number } : {}) } };
        return { workItem, stage, asOf, session: decorateSessionInterventions(recent, store, workItem.id, stage) };
      });
      /** 一个驾驶舱项目的完整展示视图（含路径存在性、Git 概要、脱敏 remote、来源、Worktree 钩子与会话计数） */
      const buildProjectView = (
        project: ProjectConfig,
        ownSessions: ReadonlyArray<{ workItem: WorkItem; stage: StageTask; session: LocalSession }>,
        allVisibleProjects: ProjectConfig[],
      ) => {
        const sample = projections?.get(project.id);
        const projection = sample?.workspaceDir === project.workspaceDir ? sample : undefined;
        const projectGit = projections ? projection?.git : (typeof cockpit.executor.inspectProjectGit === 'function'
          ? cockpit.executor.inspectProjectGit(project.workspaceDir)
          : undefined);
        const activeLocalCount = ownSessions.filter(({ workItem, stage, session }) =>
          !workItem.archivedAt
          && session.state !== 'accepted'
          && (session.workspace?.mode ?? workItem.workspaceMode ?? 'worktree') === 'local'
          && (stage.status === 'claimed' || stage.status === 'ready'),
        ).length;
        const worktreeCount = ownSessions.filter(({ workItem, session }) =>
          (session.workspace?.mode ?? workItem.workspaceMode ?? 'worktree') === 'worktree'
          && session.workspace?.state !== 'unloaded'
          && Boolean(session.worktree),
        ).length;
        const legacyCleanupCount = projections ? projection?.legacyCleanupCount
          : cockpit.executor.cachedProjectLegacyCleanupCount?.(store, allVisibleProjects, project.id) ?? 0;
        const hasHooks = Boolean(project.worktree && (project.worktree.setupCommand || project.worktree.cleanupCommand));
        return {
          id: project.id,
          name: project.name,
          workspaceDir: project.workspaceDir,
          pathExists: projectGit ? projectGit.pathExists : existsSync(project.workspaceDir),
          ...(projectGit ? {
            isGitRepo: projectGit.isGitRepo,
            ...(projectGit.gitRoot ? { gitRoot: projectGit.gitRoot } : {}),
            ...(projectGit.relativeSubdir ? { relativeSubdir: projectGit.relativeSubdir } : {}),
            ...(projectGit.currentBranch ? { currentBranch: projectGit.currentBranch } : {}),
            ...(projectGit.headSha ? { headSha: projectGit.headSha } : {}),
            branches: projectGit.branches,
            ...(projectGit.remoteLabel ? { remoteLabel: projectGit.remoteLabel } : {}),
          } : {}),
          ...(project.origin ? { origin: project.origin } : {}),
          ...(project.customName ? { customName: true } : {}),
          ...(hasHooks ? {
            worktree: {
              ...(project.worktree!.setupCommand ? { setupCommand: project.worktree!.setupCommand } : {}),
              ...(project.worktree!.cleanupCommand ? { cleanupCommand: project.worktree!.cleanupCommand } : {}),
            },
          } : {}),
          activeLocalCount,
          worktreeCount,
          legacyCleanupCount,
          ...(projections && !projection ? { projectInfoPending: true } : {}),
          ...(projection?.refreshing ? { projectInfoAsOf: new Date(projection.inspectedAt).toISOString() } : {}),
          ...(cockpit.engineAccounts ? { accountPolicies: cockpit.engineAccounts.listProjectPolicies(project.id) } : {}),
        };
      };
      const projectViews = getCockpitProjectConfigs().map(project =>
        buildProjectView(project, sessionItems.filter(({ workItem }) => workItem.projectId === project.id), visibleProjects));
      const defaultProjectView = defaultProjectId ? projectViews.find(view => view.id === defaultProjectId) : undefined;
      return send(res, 200, { available: true, asOf,
        sessionStream: true,
        sessionProgress: performanceEnabled('progress'),
        latestEventSeq: store.latestEventSeq(),
        // project 保留为默认项目，兼容只认单项目的旧桌面端；0 项目时省略 project 与 defaultProjectId
        ...(defaultProjectView ? { project: defaultProjectView } : {}),
        ...(defaultProjectId ? { defaultProjectId } : {}),
        projects: projectViews,
        agents: cockpit.agents.map(({ id, role, engine, model, models, permissionMode }) => {
          const engineCatalog = cockpit.engineAccounts?.catalog ?? DEFAULT_AGENT_CATALOG;
          const engineRec = cockpit.engineAccounts?.hasEngine(engine) ? cockpit.engineAccounts.getEngine(engine) : undefined;
          const spec = engineCatalog.get(engine);
          const capabilities = engineCatalog.capabilitiesFor(engine);
          const catalog = cockpit.modelCatalog?.catalogForAgent({
            engine,
            model,
            models,
            modelPrefs: engineRec?.modelPrefs,
            allowCustomOverride: capabilities.allowCustomModel,
          }) ?? (isSessionModelEngine(engine)
            ? mergeAgentModelCatalog({
              engine,
              agentModel: model,
              agentModels: models,
              modelPrefs: engineRec?.modelPrefs,
              allowCustomOverride: capabilities.allowCustomModel,
            })
            : undefined);
          return {
            id,
            name: engine === 'agy' && role.trim().toLowerCase() === 'agy' ? 'Antigravity' : role,
            engine,
            displayName: engineRec?.displayName ?? spec?.meta.displayName ?? role,
            shortName: spec?.meta.shortName ?? engineRec?.displayName ?? role,
            iconKey: spec?.meta.iconKey ?? 'custom',
            protocol: engineRec?.protocol ?? spec?.protocol ?? 'acp',
            category: spec?.meta.category ?? 'custom',
            safetyTier: capabilities.collaboration.safetyTier,
            capabilities,
            permissionMode: normalizePermissionMode(engine, permissionMode ?? 'auto'),
            projectIds: [...cockpitAgentProjects(id)],
            ...(catalog ? { defaultModel: catalog.defaultModel, models: catalog.options, allowCustomModel: catalog.allowCustom } : {}),
          };
        }),
        todayInterventions: store.cockpitTodayInterventionCounts(currentCockpitIds),
        engines,
        ...(delegationCoordinator ? (() => {
          const def = store.getCollaborationDefault();
          const projectDefs = store.listProjectCollaborationDefaults(currentCockpitIds);
          return {
            ...(def ? { collaborationDefault: def.policy } : {}),
            ...(Object.keys(projectDefs).length ? { collaborationProjectDefaults: projectDefs } : {}),
          };
        })() : {}),
        items: sessionItems,
        ...(sidebarMode && steward && auth.kind === 'admin' && localRequest ? { stewardChange: steward.change } : {}),
        ...(archivedPagination ? { archivedPagination } : {}),
        ...(() => {
          const labels = collectDeviceActorLabels(sessionItems);
          return Object.keys(labels).length > 0 ? { actorLabels: labels } : {};
        })(),
      });
    }
    if (path === '/api/v1/cockpit/archived' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 20 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'limit 必须是 1 到 100 之间的整数');
      const rawOffset = url.searchParams.get('offset');
      const offset = rawOffset === null ? 0 : Number(rawOffset);
      if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'offset 必须是非负整数');
      const currentCockpitIds = getCockpitProjectIds();
      const defaultProjectId = getCockpitDefaultProjectId();
      const cockpitProject = cockpitProjectConfig(defaultProjectId);
      const total = store.countArchivedSessionWorkItems(currentCockpitIds);
      const page = store.listSessionWorkItemsPaged(currentCockpitIds, { archived: true, limit, offset });
      const stageByWorkItemId = store.listPrimaryStageTasksByWorkItemIds(page.map(w => w.id));
      const batchedCollabSummaries = delegationCoordinator
        ? delegationCoordinator.buildCollaborationSummariesBatch(page)
        : undefined;
      const items = page.map(workItem => {
        const stage = stageByWorkItemId.get(workItem.id) ?? store.listStageTasks(workItem.id)[0];
        const projectForItem = findAnyProject(workItem.projectId) ?? cockpitProject;
        const baseLight = sessionSummaryForWorkItem(cockpit, workItem, stage, projectForItem);
        const preloadedCollab = batchedCollabSummaries?.get(workItem.id);
        const light = preloadedCollab
          ? { ...baseLight, collaboration: preloadedCollab, ...(preloadedCollab.deliveryGap ? { canAccept: false } : {}) }
          : batchedCollabSummaries
            ? baseLight
            : attachCollaborationState(workItem, baseLight, true);
        return { workItem, stage, session: light };
      });
      const hasMore = offset + items.length < total;
      return send(res, 200, {
        items,
        total,
        hasMore,
        ...(hasMore ? { nextOffset: offset + items.length } : {}),
      });
    }
    const buildCockpitSessionItem = (
      cockpit: NonNullable<TaskCenterApiDeps['cockpit']>,
      workItem: WorkItem,
      stage: StageTask,
      options: { summary: boolean; limit: number; includeChangeStatus: boolean },
    ) => {
      const projectForItem = findAnyProject(workItem.projectId) ?? cockpitProjectConfig(getCockpitDefaultProjectId());
      const full = attachCollaborationState(workItem, sessionForWorkItem(cockpit, workItem, stage, projectForItem, { includeChangeStatus: options.includeChangeStatus }));
      if (!options.summary) {
        return { full, item: { workItem, stage, session: decorateSessionInterventions(full, store, workItem.id, stage) } };
      }
      const rounds = full.rounds.slice(-options.limit);
      const recent = {
        ...full,
        rounds,
        history: {
          totalRounds: full.rounds.length,
          hasEarlier: rounds.length < full.rounds.length,
          ...(rounds.length < full.rounds.length && rounds[0] ? { nextBeforeRound: rounds[0].number } : {}),
        },
      };
      return { full, item: { workItem, stage, session: decorateSessionInterventions(recent, store, workItem.id, stage) } };
    };
    /** 解析驾驶舱单会话目标：同时兼容 stageId（桌面端既有调用）与 workItemId（移动端 PROTOCOL.md 契约） */
    const resolveCockpitSessionStage = (rawId: string): { stage: StageTask; workItem: WorkItem } | undefined => {
      const byStage = store.getStageTask(rawId);
      if (byStage) {
        const wi = store.getWorkItem(byStage.workItemId);
        if (wi) return { stage: byStage, workItem: wi };
      }
      const byItem = store.getWorkItem(rawId);
      if (byItem) {
        const stage = store.listStageTasks(byItem.id)[0];
        if (stage) return { stage, workItem: byItem };
      }
      return undefined;
    };
    const cockpitSessionStreamMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/stream$/.exec(path);
    if (cockpitSessionStreamMatch && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const resolved = resolveCockpitSessionStage(decodeURIComponent(cockpitSessionStreamMatch[1]));
      if (!resolved) throw new HttpError(404, '阶段或会话不存在');
      const initialStage = resolved.stage;
      const initialItem = resolved.workItem;
      const stageId = initialStage.id;
      if (initialItem.template !== 'session' || !isCockpitProjectIncludingHidden(initialItem.projectId)) {
        if (auth.kind === 'device') {
          throwDeviceForbidden('移动端仅允许访问本机驾驶舱会话', '远端桌面仅允许访问本机驾驶舱会话');
        }
        throw new HttpError(409, '仅本机驾驶舱会话支持实时增量流');
      }
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 10 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, 'limit 必须是 1 到 50 之间的整数');

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 2000\n\n');

      const token = bearerToken(req.headers.authorization);
      const authorized = () => {
        if (deps.tokens.verify(token)) return true;
        res.end();
        return false;
      };
      let waitingDrain = false;
      let pendingAfterDrain = false;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const SESSION_SSE_BACKPRESSURE_TIMEOUT_MS = 15_000;
      const onDrain = () => {
        waitingDrain = false;
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
        if (pendingAfterDrain) {
          pendingAfterDrain = false;
          scheduleEmit();
        }
      };
      const writeFrame = (event: string, data: unknown, id?: number): boolean => {
        if (res.writableEnded) return true;
        const prefix = id !== undefined ? `id: ${id}\n` : '';
        const ok = res.write(`${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        if (!ok && !waitingDrain) {
          waitingDrain = true;
          res.once('drain', onDrain);
          drainTimer = setTimeout(() => {
            drainTimer = undefined;
            if (!res.writableEnded) res.end();
          }, SESSION_SSE_BACKPRESSURE_TIMEOUT_MS);
          drainTimer.unref?.();
        }
        return ok;
      };
      const structuralFingerprint = (wi: WorkItem, st: StageTask, sess: ReturnType<typeof sessionForWorkItem>) => JSON.stringify([
        wi.updatedAt, wi.title, wi.archivedAt, st.attempts, st.status, st.agentId, st.resumedFrom, Boolean(st.resumeRequest),
        sess.state === 'running', sess.rounds.length, sess.sessionId, sess.worktree, sess.branch, sess.canAccept, sess.permissionMode,
        sess.handoff, sess.handoffReady, sess.hibernated, sess.retireAfterTurn, sess.retireReason,
        sess.pendingSwitch, sess.changes, sess.resume, sess.restart, sess.fault,
        sess.workspace?.mode, sess.workspace?.state, sess.workspace?.branch, sess.workspace?.userBranch,
        sess.workspace?.pinned, sess.workspace?.appliedAt, sess.workspace?.hookError,
      ]);
      /** 轮次与协作以外的轻量侧栏字段签名；协作状态单独比较，未变化时 patch 帧不再重复携带全部协作历史 */
      const sideFingerprint = (sess: ReturnType<typeof sessionForWorkItem>) => JSON.stringify([
        sess.state, sess.rounds.length, sess.pendingInputs, sess.queuedInputs ?? null, sess.queuePausedReason ?? null, sess.midTurnInputCapability ?? null, sess.approvals,
        sess.model ?? null, sess.effort ?? null, sess.serviceTier ?? null,
        sess.nativeAgents ?? null,
        sess.fault ?? null,
        sess.nativeSubagents ?? null,
        sess.contextUsage, sess.goal ?? null, sess.systemEvents, sess.lastActivityAt, sess.waitingSince,
      ]);
      const collabFingerprint = (sess: ReturnType<typeof sessionForWorkItem>) => JSON.stringify(sess.collaboration ?? null);

      let revision = 0;
      let lastStructural = '';
      let lastSide = '';
      let lastCollab = '';
      let cachedCollabSeq = -1;
      let cachedCollabWorkItemId = '';
      let cachedCollabValue: LocalSession['collaboration'] | undefined;
      let cachedInterventionsSeq = -1;
      let cachedInterventionsWorkItemId = '';
      let cachedInterventions: Intervention[] = [];
      /** 这条流上一帧送出的最后一轮：轮内推送只发相对它的增量（session-stream.ts） */
      let baseline: StreamRoundBaseline | undefined;
      let opening = true;
      let throttleTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingEmit = false;
      const throttleMs = Math.max(10, deps.sessionStreamThrottleMs ?? 50);

      /**
       * 定时器与订阅回调都不在请求的 try/catch 里：这里抛出的异常会变成未捕获异常，整个核心进程退出。
       * 出错时记日志并关掉这条流，桌面端按退避重连、首帧重新拿快照。
       */
      const guard = (work: () => void) => {
        if (res.writableEnded) return;
        try { work(); } catch (error) {
          console.error('[task-center] 会话增量流推送失败，已关闭这条流', error);
          res.end();
        }
      };

      const attachCachedCollaboration = (wi: WorkItem, sess: LocalSession, seq: number): LocalSession => {
        if (!delegationCoordinator || wi.parentWorkItemId) return sess;
        const hasActiveChild = cachedCollabValue?.delegations.some(d => ['queued', 'running', 'waiting_approval', 'rate_limited', 'stop_unconfirmed'].includes(d.status));
        if (cachedCollabSeq === seq && cachedCollabWorkItemId === wi.id && !hasActiveChild) {
          return cachedCollabValue ? { ...sess, collaboration: cachedCollabValue, ...(cachedCollabValue.deliveryGap ? { canAccept: false } : {}) } : sess;
        }
        const attached = attachCollaborationState(wi, sess);
        cachedCollabSeq = seq;
        cachedCollabWorkItemId = wi.id;
        cachedCollabValue = attached.collaboration;
        return attached;
      };

      const emit = (forceSnapshot = false) => {
        if (res.writableEnded) return;
        if (forceSnapshot && !authorized()) return;
        if (waitingDrain && !forceSnapshot) {
          pendingAfterDrain = true;
          return;
        }
        const latestSeq = store.latestEventSeq();
        const latestStage = store.getStageTask(stageId);
        const latestWorkItem = latestStage ? store.getWorkItem(latestStage.workItemId) : undefined;
        if (!latestStage || !latestWorkItem || latestWorkItem.id !== initialItem.id
          || latestWorkItem.template !== 'session' || !isCockpitProjectIncludingHidden(latestWorkItem.projectId)) {
          writeFrame('session.closed', { stageId, reason: 'deleted' });
          res.end();
          return;
        }
        const projectForItem = findAnyProject(latestWorkItem.projectId) ?? cockpitProjectConfig(getCockpitDefaultProjectId());
        const sourceVersion = cockpit.executor.sessionProgressVersion?.(stageId, latestStage.attempts);
        const fastFull = attachCachedCollaboration(
          latestWorkItem,
          sessionForWorkItem(cockpit, latestWorkItem, latestStage, projectForItem, { includeChangeStatus: forceSnapshot }),
          latestSeq,
        );
        const nextStructural = structuralFingerprint(latestWorkItem, latestStage, fastFull);
        const nextCollab = collabFingerprint(fastFull);
        const collabChanged = nextCollab !== lastCollab;
        const canPatch = !forceSnapshot && lastStructural !== '' && nextStructural === lastStructural && fastFull.rounds.length > 0;
        if (canPatch) {
          const tailRound = fastFull.rounds.at(-1)!;
          if (cachedInterventionsSeq !== latestSeq || cachedInterventionsWorkItemId !== latestWorkItem.id) {
            cachedInterventions = store.listInterventions({ workItemId: latestWorkItem.id });
            cachedInterventionsSeq = latestSeq;
            cachedInterventionsWorkItemId = latestWorkItem.id;
          }
          const decoratedTail = cachedInterventions.length
            ? decorateSessionInterventions({ ...fastFull, rounds: [tailRound] }, store, latestWorkItem.id, latestStage, cachedInterventions).rounds[0]
            : tailRound;
          const diff = diffStreamRound(baseline, decoratedTail);
          const nextSide = sideFingerprint(fastFull);
          if (!diff.changed && nextSide === lastSide && !collabChanged) return;
          baseline = diff.next;
          lastSide = nextSide;
          if (collabChanged) lastCollab = nextCollab;
          revision++;
          writeFrame('session.patch', {
            revision,
            asOf: sessionFrames.record(stageId, latestStage.attempts, nextAsOf(), sourceVersion),
            attempt: latestStage.attempts,
            state: fastFull.state,
            round: diff.patch,
            totalRounds: fastFull.rounds.length,
            pendingInputs: fastFull.pendingInputs,
            queuedInputs: fastFull.queuedInputs ?? [],
            queuePausedReason: fastFull.queuePausedReason ?? null,
            ...(fastFull.midTurnInputCapability ? { midTurnInputCapability: fastFull.midTurnInputCapability } : {}),
            approvals: fastFull.approvals,
            ...(fastFull.model ? { model: fastFull.model } : {}),
            ...(fastFull.effort ? { effort: fastFull.effort } : {}),
            ...(fastFull.serviceTier ? { serviceTier: fastFull.serviceTier } : {}),
            ...(collabChanged ? { collaboration: fastFull.collaboration ?? null } : {}),
            fault: fastFull.fault ?? null,
            nativeAgents: fastFull.nativeAgents ?? null,
            nativeSubagents: fastFull.nativeSubagents ?? null,
            contextUsage: fastFull.contextUsage ?? null,
            goal: fastFull.goal ?? null,
            systemEvents: fastFull.systemEvents ?? [],
            ...(fastFull.lastActivityAt ? { lastActivityAt: fastFull.lastActivityAt } : {}),
            ...(fastFull.waitingSince ? { waitingSince: fastFull.waitingSince } : {}),
          }, revision);
          return;
        }
        if (!forceSnapshot && nextStructural === lastStructural && sideFingerprint(fastFull) === lastSide && !collabChanged) return;

        // 初次开流与轮次落定（非 running）才刷新 Worktree git 改动状态；新轮次刚起跑时复用 fastFull，避免同步 git status 阻塞开轮首帧
        const fullForSnapshot = (!forceSnapshot && fastFull.state !== 'running')
          ? attachCachedCollaboration(
            latestWorkItem,
            sessionForWorkItem(cockpit, latestWorkItem, latestStage, projectForItem, { includeChangeStatus: true }),
            latestSeq,
          )
          : fastFull;
        const snapshotRounds = fullForSnapshot.rounds.slice(-limit);
        const recentSession = {
          ...fullForSnapshot,
          rounds: snapshotRounds,
          history: {
            totalRounds: fullForSnapshot.rounds.length,
            hasEarlier: snapshotRounds.length < fullForSnapshot.rounds.length,
            ...(snapshotRounds.length < fullForSnapshot.rounds.length && snapshotRounds[0] ? { nextBeforeRound: snapshotRounds[0].number } : {}),
          },
        };
        if (cachedInterventionsSeq !== latestSeq || cachedInterventionsWorkItemId !== latestWorkItem.id) {
          cachedInterventions = store.listInterventions({ workItemId: latestWorkItem.id });
          cachedInterventionsSeq = latestSeq;
          cachedInterventionsWorkItemId = latestWorkItem.id;
        }
        const asOf = sessionFrames.record(stageId, latestStage.attempts, nextAsOf(), sourceVersion);
        const snapshotItem = {
          asOf,
          workItem: latestWorkItem,
          stage: latestStage,
          session: cachedInterventions.length
            ? decorateSessionInterventions(recentSession, store, latestWorkItem.id, latestStage, cachedInterventions)
            : recentSession,
        };
        lastStructural = structuralFingerprint(latestWorkItem, latestStage, fullForSnapshot);
        lastSide = sideFingerprint(fullForSnapshot);
        lastCollab = collabFingerprint(fullForSnapshot);
        const sentTail = snapshotItem.session.rounds.at(-1);
        baseline = sentTail ? roundBaseline(sentTail) : undefined;
        revision++;
        writeFrame('session.snapshot', { revision, asOf, item: snapshotItem }, revision);
      };

      const scheduleEmit = () => {
        // 分片预读期间所有变更由首帧按最新状态合并。不能先发增量或在回调中同步再读一遍大日志。
        if (opening || res.writableEnded) return;
        if (waitingDrain) { pendingAfterDrain = true; return; }
        if (throttleTimer) { pendingEmit = true; return; }
        throttleTimer = setTimeout(() => {
          throttleTimer = undefined;
          guard(() => emit(false));
          if (pendingEmit) {
            pendingEmit = false;
            scheduleEmit();
          }
        }, throttleMs);
        throttleTimer.unref?.();
      };

      const parentWorkItemId = initialStage.workItemId;
      let lastStoreEventSeq = store.latestEventSeq();
      const onStoreEvents = () => {
        if (res.writableEnded) return;
        const events = store.listEventsAfter(lastStoreEventSeq);
        if (!events.length) return;
        lastStoreEventSeq = events.at(-1)!.seq;
        const relevant = events.some(ev => {
          const payload = ev.payload as Record<string, unknown> | undefined;
          if (!payload) return false;
          const wi = payload.workItem as { id?: string; parentWorkItemId?: string } | undefined;
          const st = payload.stage as { id?: string; workItemId?: string } | undefined;
          if (wi && (wi.id === parentWorkItemId || wi.parentWorkItemId === parentWorkItemId)) return true;
          if (st && (st.id === stageId || st.workItemId === parentWorkItemId)) return true;
          if (payload.workItemId === parentWorkItemId || payload.stageId === stageId) return true;
          return false;
        });
        if (relevant) scheduleEmit();
      };

      const unsubExecutor = typeof cockpit.executor.subscribeSession === 'function'
        ? cockpit.executor.subscribeSession(stageId, scheduleEmit)
        : () => {};
      const unsubStore = store.onEvents(onStoreEvents);
      const heartbeatMs = deps.heartbeatMs ?? 15_000;
      const unregister = sseStreams(deps.tokens).add(token, () => res.end(), Math.min(heartbeatMs, deps.tokenCheckMs ?? SSE_TOKEN_CHECK_MS));
      const heartbeat = setInterval(() => guard(() => { if (!waitingDrain && authorized()) res.write(': ping\n\n'); }), heartbeatMs);
      heartbeat.unref?.();
      // 兜底轻量轮询：捕获无 executor 推送的外部状态或 ack 变化（claimed 高频；needs_attention/failed 低频感知外部 Codex 锁与 rollout 新增轮次）
      const fallbackCheck = setInterval(() => guard(() => {
        if (store.getStageTask(stageId)?.status === 'claimed') scheduleEmit();
      }), Math.max(250, throttleMs * 5));
      fallbackCheck.unref?.();
      let lastExternalVersion = typeof cockpit.executor.externalSessionVersion === 'function'
        ? cockpit.executor.externalSessionVersion(initialStage)
        : undefined;
      const externalCheck = setInterval(() => guard(() => {
        const currentStage = store.getStageTask(stageId);
        if (!currentStage || currentStage.status === 'claimed' || currentStage.status === 'completed') return;
        const nextVersion = typeof cockpit.executor.externalSessionVersion === 'function'
          ? cockpit.executor.externalSessionVersion(currentStage)
          : undefined;
        if (nextVersion !== lastExternalVersion) {
          lastExternalVersion = nextVersion;
          scheduleEmit();
        }
      }), Math.max(100, deps.externalSessionPollMs ?? 2_000));
      externalCheck.unref?.();

      res.on('close', () => {
        unsubExecutor();
        unsubStore();
        unregister();
        clearInterval(heartbeat);
        clearInterval(fallbackCheck);
        clearInterval(externalCheck);
        res.off('drain', onDrain);
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
        if (throttleTimer) clearTimeout(throttleTimer);
      });
      // 历史预读与外部 Codex 占用核对互不依赖，一起等。期间的变更不单独出帧，由首帧按最新状态合并
      await Promise.all([
        cockpit.executor.preloadSession?.(initialStage, () => !res.destroyed && !res.writableEnded),
        cockpit.executor.refreshExternalCodexLock?.(initialStage).catch(() => false),
      ]);
      if (res.destroyed || res.writableEnded) return;
      lastExternalVersion = cockpit.executor.externalSessionVersion?.(store.getStageTask(stageId) ?? initialStage);
      opening = false;
      emit(true); // 重验令牌、当前阶段和项目；此后补丁只基于这份快照。
      return;
    }
    const cockpitSessionSingleMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)$/.exec(path);
    if (cockpitSessionSingleMatch && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const resolved = resolveCockpitSessionStage(decodeURIComponent(cockpitSessionSingleMatch[1]));
      if (!resolved) throw new HttpError(404, '阶段或会话不存在');
      let { stage, workItem } = resolved;
      if (workItem.template !== 'session' || !isCockpitProjectIncludingHidden(workItem.projectId)) {
        if (auth.kind === 'device') {
          throwDeviceForbidden('移动端仅允许访问本机驾驶舱会话', '远端桌面仅允许访问本机驾驶舱会话');
        }
        throw new HttpError(409, '仅本机驾驶舱会话支持单会话读取');
      }
      const summary = url.searchParams.get('history') === 'summary';
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 10 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, 'limit 必须是 1 到 50 之间的整数');
      if (url.searchParams.get('view') === 'progress') {
        return send(res, 200, sessionFrames.progress(stage.id, stage.attempts, stage.status));
      }
      const preparing = cockpit.executor.preloadSession?.(stage, () => !res.destroyed && !res.writableEnded);
      const refreshing = cockpit.executor.refreshExternalCodexLock?.(stage).catch(() => false);
      if (preparing || refreshing) {
        await Promise.all([preparing, refreshing]);
        if (res.destroyed || res.writableEnded) return;
        authorize();
        const fresh = resolveCockpitSessionStage(stage.id);
        if (!fresh || fresh.stage.id !== stage.id || fresh.workItem.id !== workItem.id
          || fresh.workItem.template !== 'session' || !isCockpitProjectIncludingHidden(fresh.workItem.projectId)) {
          throw new HttpError(404, '阶段或会话不存在');
        }
        ({ stage, workItem } = fresh);
      }
      const built = buildCockpitSessionItem(cockpit, workItem, stage, { summary, limit, includeChangeStatus: true });
      const asOf = nextAsOf();
      const labels = collectDeviceActorLabels([built.item]);
      return send(res, 200, { ...built.item, asOf, ...(Object.keys(labels).length ? { actorLabels: labels } : {}) });
    }
    /** 构造轻量驾驶舱项目视图（供 /api/v1/cockpit/projects* 写操作后立即返回最新项目列表） */
    const snapshotCockpitProjectViews = (cockpit: NonNullable<TaskCenterApiDeps['cockpit']>) => {
      const visibleProjects = activeProjects();
      const cockpitConfigs = getCockpitProjectConfigs();
      const ids = cockpitConfigs.map(project => project.id);
      const items = store.listSessionWorkItemsPaged(ids, { archived: false }).map(workItem => {
        const stage = store.listStageTasks(workItem.id)[0];
        const projectForItem = findAnyProject(workItem.projectId);
        return { workItem, stage, session: sessionSummaryForWorkItem(cockpit, workItem, stage, projectForItem) };
      });
      return cockpitConfigs.map(project => {
        const projectGit = typeof cockpit.executor.inspectProjectGit === 'function'
          ? cockpit.executor.inspectProjectGit(project.workspaceDir)
          : undefined;
        const own = items.filter(({ workItem }) => workItem.projectId === project.id);
        const activeLocalCount = own.filter(({ workItem, stage, session }) =>
          !workItem.archivedAt
          && session.state !== 'accepted'
          && (session.workspace?.mode ?? workItem.workspaceMode ?? 'worktree') === 'local'
          && (stage.status === 'claimed' || stage.status === 'ready'),
        ).length;
        const worktreeCount = own.filter(({ workItem, session }) =>
          (session.workspace?.mode ?? workItem.workspaceMode ?? 'worktree') === 'worktree'
          && session.workspace?.state !== 'unloaded'
          && Boolean(session.worktree),
        ).length;
        const legacyCleanupCount = typeof cockpit.executor.cachedProjectLegacyCleanupCount === 'function'
          ? cockpit.executor.cachedProjectLegacyCleanupCount(store, visibleProjects, project.id)
          : 0;
        const hasHooks = Boolean(project.worktree && (project.worktree.setupCommand || project.worktree.cleanupCommand));
        return {
          id: project.id,
          name: project.name,
          workspaceDir: project.workspaceDir,
          pathExists: projectGit ? projectGit.pathExists : existsSync(project.workspaceDir),
          ...(projectGit ? {
            isGitRepo: projectGit.isGitRepo,
            ...(projectGit.gitRoot ? { gitRoot: projectGit.gitRoot } : {}),
            ...(projectGit.relativeSubdir ? { relativeSubdir: projectGit.relativeSubdir } : {}),
            ...(projectGit.currentBranch ? { currentBranch: projectGit.currentBranch } : {}),
            ...(projectGit.headSha ? { headSha: projectGit.headSha } : {}),
            branches: projectGit.branches,
            ...(projectGit.remoteLabel ? { remoteLabel: projectGit.remoteLabel } : {}),
          } : {}),
          ...(project.origin ? { origin: project.origin } : {}),
          ...(project.customName ? { customName: true } : {}),
          ...(hasHooks ? {
            worktree: {
              ...(project.worktree!.setupCommand ? { setupCommand: project.worktree!.setupCommand } : {}),
              ...(project.worktree!.cleanupCommand ? { cleanupCommand: project.worktree!.cleanupCommand } : {}),
            },
          } : {}),
          activeLocalCount,
          worktreeCount,
          legacyCleanupCount,
          ...(cockpit.engineAccounts ? { accountPolicies: cockpit.engineAccounts.listProjectPolicies(project.id) } : {}),
        };
      });
    };
    if (path === '/api/v1/cockpit/projects' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit || !projectRegistry) throw new HttpError(409, '当前核心未启用本机驾驶舱本地项目管理');
      if (auth.kind === 'device' && hostIdentity.getRemotePolicy().allowedProjectRoots.length === 0) {
        throwDeviceForbidden(undefined, '目标 Mac 未配置远端授权根目录，暂不允许远端添加新项目');
      }
      const parsed = CockpitProjectsAddSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请至少选择一个本地目录');
      // 先完成全量预检与远端白名单守卫（零部分写入、零根目录外文件存在性探测/git 执行）
      const prechecked: Array<{ rawPath: string; checked: ReturnType<typeof validateLocalProjectPath> }> = [];
      for (const rawPath of parsed.data.paths) {
        if (auth.kind === 'device' && !hostIdentity.isRawPathLexicallyAllowedForRemote(rawPath)) {
          throwDeviceForbidden(undefined, '目录不在目标 Mac 管理员预授权的远端根目录范围内');
        }
        const checked = validateLocalProjectPath(rawPath, cockpit.executor.worktreeDir);
        if (!checked.ok) {
          if (auth.kind === 'device') {
            const rawResolved = checked.resolvedPath ?? '';
            if (!rawResolved || !hostIdentity.isPathAllowedForRemote(rawResolved)) {
              throwDeviceForbidden(undefined, '目录不在目标 Mac 管理员预授权的远端根目录范围内');
            }
          }
        } else if (auth.kind === 'device' && !hostIdentity.isPathAllowedForRemote(checked.canonicalDir!)) {
          throwDeviceForbidden(undefined, '目录不在目标 Mac 管理员预授权的远端根目录范围内');
        }
        prechecked.push({ rawPath, checked });
      }
      const seenCanonical = new Map<string, string>();
      const rawResults: Array<{ path: string; status: 'added' | 'restored' | 'existing' | 'rejected'; projectId?: string; error?: string }> = [];
      for (const { rawPath, checked } of prechecked) {
        if (!checked.ok) {
          rawResults.push({ path: rawPath, status: 'rejected', error: checked.error ?? '目录路径无效' });
          continue;
        }
        const batchProjectId = seenCanonical.get(checked.canonicalDir!);
        if (batchProjectId) {
          rawResults.push({ path: rawPath, status: 'existing', projectId: batchProjectId });
          continue;
        }
        try {
          const outcome = projectRegistry.addLocalProject(checked.resolvedPath!);
          seenCanonical.set(checked.canonicalDir!, outcome.project.id);
          cockpit.executor.invalidateProjectGitCache?.(outcome.project.workspaceDir);
          rawResults.push({ path: rawPath, status: outcome.status, projectId: outcome.project.id });
        } catch (error) {
          if (error instanceof ProjectRegistryError) {
            rawResults.push({ path: rawPath, status: 'rejected', error: error.message });
          } else {
            throw error;
          }
        }
      }
      if (parsed.data.paths.length === 1 && rawResults[0]?.status === 'rejected') {
        throw new HttpError(400, rawResults[0].error ?? '目录路径无效');
      }
      invalidateHostSummary();
      const projects = snapshotCockpitProjectViews(cockpit);
      const byId = new Map(projects.map(project => [project.id, project]));
      const results = rawResults.map(entry => ({
        path: entry.path,
        status: entry.status,
        ...(entry.projectId && byId.get(entry.projectId) ? { project: byId.get(entry.projectId) } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      }));
      return send(res, 200, CockpitProjectsAddResponseSchema.parse({ results, projects }));
    }
    if (path === '/api/v1/cockpit/projects/inspect' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit || !projectRegistry) throw new HttpError(409, '当前核心未启用本机驾驶舱本地项目管理');
      if (auth.kind === 'device' && hostIdentity.getRemotePolicy().allowedProjectRoots.length === 0) {
        throwDeviceForbidden(undefined, '目标 Mac 未配置远端授权根目录，暂不允许远端预检宿主机目录');
      }
      const parsed = CockpitProjectInspectSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请填写目录路径');
      if (auth.kind === 'device' && !hostIdentity.isRawPathLexicallyAllowedForRemote(parsed.data.path)) {
        throwDeviceForbidden(undefined, '目录不在目标 Mac 管理员预授权的远端根目录范围内');
      }
      const checked = validateLocalProjectPath(parsed.data.path, cockpit.executor.worktreeDir);
      if (!checked.ok) {
        if (auth.kind === 'device') {
          // 防止远端通过不存在/非目录探测枚举授权根目录外的文件系统结构
          const rawResolved = checked.resolvedPath ?? '';
          if (!rawResolved || !hostIdentity.isPathAllowedForRemote(rawResolved)) {
            throwDeviceForbidden(undefined, '目录不在目标 Mac 管理员预授权的远端根目录范围内');
          }
        }
        return send(res, 200, CockpitProjectInspectResultSchema.parse({
          ...(checked.resolvedPath ? { resolvedPath: checked.resolvedPath } : {}),
          exists: checked.exists,
          isDirectory: checked.isDirectory,
          alreadyAdded: false,
          existingProjectId: null,
          hiddenProjectId: null,
          rejectedReason: checked.error ?? '目录路径无效',
        }));
      }
      if (auth.kind === 'device' && !hostIdentity.isPathAllowedForRemote(checked.canonicalDir!)) {
        throwDeviceForbidden(undefined, '目录不在目标 Mac 管理员预授权的远端根目录范围内');
      }
      const existing = projectRegistry.findByCanonicalDir(checked.canonicalDir!);
      const git = cockpit.executor.inspectProjectGit(checked.resolvedPath!);
      return send(res, 200, CockpitProjectInspectResultSchema.parse({
        resolvedPath: checked.resolvedPath,
        exists: true,
        isDirectory: true,
        suggestedName: checked.suggestedName,
        alreadyAdded: Boolean(existing && !existing.hidden),
        existingProjectId: existing && !existing.hidden ? existing.project.id : null,
        hiddenProjectId: existing && existing.hidden ? existing.project.id : null,
        rejectedReason: null,
        git: {
          isGitRepo: git.isGitRepo,
          ...(git.gitRoot ? { gitRoot: git.gitRoot } : {}),
          ...(git.relativeSubdir ? { relativeSubdir: git.relativeSubdir } : {}),
          ...(git.currentBranch ? { currentBranch: git.currentBranch } : {}),
          ...(git.remoteLabel ? { remoteLabel: git.remoteLabel } : {}),
        },
      }));
    }
    if (path === '/api/v1/cockpit/projects/order' && method === 'PUT') {
      const cockpit = deps.cockpit;
      if (!cockpit || !projectRegistry) throw new HttpError(409, '当前核心未启用本机驾驶舱本地项目管理');
      const parsed = CockpitProjectsOrderSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '排序参数无效');
      projectRegistry.reorderProjects(parsed.data.projectIds);
      invalidateHostSummary();
      return send(res, 200, CockpitProjectsOrderResponseSchema.parse({ projects: snapshotCockpitProjectViews(cockpit) }));
    }
    const cockpitProjectPatch = /^\/api\/v1\/cockpit\/projects\/([^/]+)$/.exec(path);
    if (cockpitProjectPatch && method === 'PATCH') {
      const cockpit = deps.cockpit;
      if (!cockpit || !projectRegistry) throw new HttpError(409, '当前核心未启用本机驾驶舱本地项目管理');
      const projectId = decodeURIComponent(cockpitProjectPatch[1]);
      const parsed = CockpitProjectPatchSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '更新参数无效');
      if (auth.kind === 'device') {
        if (parsed.data.worktree !== undefined) {
          throwDeviceForbidden(undefined, '修改项目 Worktree 生命周期钩子仅限目标 Mac 本机管理员执行');
        }
        if (parsed.data.accountPolicies !== undefined) {
          throwDeviceForbidden(undefined, '修改项目账号路由策略仅限目标 Mac 本机管理员执行');
        }
      }
      let nextWorkspaceDir: string | undefined;
      if (parsed.data.workspaceDir !== undefined) {
        if (auth.kind === 'device') {
          const existingProject = projectRegistry.getById(projectId);
          if (existingProject?.worktree?.setupCommand || existingProject?.worktree?.cleanupCommand) {
            throwDeviceForbidden(undefined, '已配置 Worktree 钩子的项目禁止远端重定位，请在目标 Mac 本机确认并操作');
          }
          if (hostIdentity.getRemotePolicy().allowedProjectRoots.length === 0) {
            throwDeviceForbidden(undefined, '目标 Mac 未配置远端授权根目录，暂不允许远端重定位项目');
          }
          if (!hostIdentity.isRawPathLexicallyAllowedForRemote(parsed.data.workspaceDir)) {
            throwDeviceForbidden(undefined, '目标目录不在目标 Mac 管理员预授权的远端根目录范围内');
          }
        }
        const checked = validateLocalProjectPath(parsed.data.workspaceDir, cockpit.executor.worktreeDir);
        if (!checked.ok) {
          if (auth.kind === 'device') {
            const rawResolved = checked.resolvedPath ?? '';
            if (!rawResolved || !hostIdentity.isPathAllowedForRemote(rawResolved)) {
              throwDeviceForbidden(undefined, '目标目录不在目标 Mac 管理员预授权的远端根目录范围内');
            }
          }
          throw new HttpError(400, checked.error ?? '目录路径无效');
        }
        if (auth.kind === 'device' && !hostIdentity.isPathAllowedForRemote(checked.canonicalDir!)) {
          throwDeviceForbidden(undefined, '目标目录不在目标 Mac 管理员预授权的远端根目录范围内');
        }
        nextWorkspaceDir = checked.resolvedPath;
      }
      let updated: ProjectConfig;
      try {
        for (const [engine,policy] of Object.entries(parsed.data.accountPolicies ?? {})) {
          if (policy && isBuiltinCockpitEngine(engine)) cockpit.engineAccounts?.validateProjectPolicy(engine, policy);
        }
        updated = projectRegistry.updateProject(projectId, {
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(nextWorkspaceDir !== undefined ? { workspaceDir: nextWorkspaceDir } : {}),
          ...(parsed.data.worktree !== undefined ? { worktree: parsed.data.worktree } : {}),
        });
        if (parsed.data.accountPolicies && cockpit.engineAccounts) {
          for (const [eng, policy] of Object.entries(parsed.data.accountPolicies)) {
            if (policy && isBuiltinCockpitEngine(eng)) {
              cockpit.engineAccounts.setProjectPolicy(projectId, eng, policy);
            }
          }
        }
      } catch (error) {
        if (error instanceof ProjectRegistryError) throw new HttpError(error.status, error.message);
        if (error instanceof EngineAccountError) throw new HttpError(error.status, error.message);
        throw error;
      }
      cockpit.executor.invalidateProjectGitCache?.();
      invalidateHostSummary();
      const projects = snapshotCockpitProjectViews(cockpit);
      const project = projects.find(entry => entry.id === updated.id)!;
      return send(res, 200, CockpitProjectPatchResponseSchema.parse({ project, projects }));
    }
    const cockpitProjectRemove = /^\/api\/v1\/cockpit\/projects\/([^/]+)\/remove$/.exec(path);
    if (cockpitProjectRemove && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit || !projectRegistry) throw new HttpError(409, '当前核心未启用本机驾驶舱本地项目管理');
      const projectId = decodeURIComponent(cockpitProjectRemove[1]);
      const project = projectRegistry.getById(projectId);
      if (!project || project.managedSource) throw new HttpError(404, `驾驶舱本地项目不存在：${projectId}`);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
        chunks.push(chunk as Buffer);
      }
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      let rawBody: unknown = {};
      if (rawText) {
        try { rawBody = JSON.parse(rawText); }
        catch { throw new HttpError(400, '请求体不是合法 JSON'); }
      }
      const parsed = CockpitProjectRemoveSchema.safeParse(rawBody);
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '移除请求参数无效');
      const dryRun = Boolean(parsed.data.dryRun);
      const worktreeAction = parsed.data.worktreeAction;

      const projectSessions = store.listSessionWorkItems([projectId]).map(workItem => {
        const stage = store.listStageTasks(workItem.id)[0];
        const session = sessionForWorkItem(cockpit, workItem, stage, project, { includeChangeStatus: true });
        return { workItem, stage, session };
      });

      // 守卫 1：检查未归档的进行中 / 待处理会话（硬阻断）
      const activeSessions = projectSessions
        .filter(({ workItem, session }) =>
          !workItem.archivedAt
          && workItem.status !== 'completed'
          && workItem.status !== 'failed'
          && session.state !== 'accepted',
        )
        .map(({ workItem, session }) => ({ workItemId: workItem.id, title: workItem.title, status: session.state }));
      if (activeSessions.length > 0) {
        const body = CockpitProjectRemoveResponseSchema.parse({
          removed: false,
          projectId,
          blocked: true,
          reason: 'active_sessions',
          activeSessions,
        });
        if (dryRun) return send(res, 200, body);
        return send(res, 409, { error: '该项目还有进行中或待处理的会话，请先停止或归档后再移除', ...body });
      }

      // 守卫 2：检查所有仍挂载在磁盘上的 Worktree（外部占用硬阻断，脏/未合入需用户确认）
      const externalWorktrees: Array<{ workItemId: string; title: string; worktree: string; changeKind: 'dirty' | 'unmerged' | 'clean' | 'merged'; dirtyFiles: number; unmergedCommits: number; externalProcess: boolean }> = [];
      const dirtyWorktrees: Array<{ workItem: WorkItem; stage: StageTask; info: { workItemId: string; title: string; worktree: string; changeKind: 'dirty' | 'unmerged' | 'clean' | 'merged'; dirtyFiles: number; unmergedCommits: number; externalProcess: boolean } }> = [];
      const cleanMountedWorktrees: Array<{ workItem: WorkItem; stage: StageTask }> = [];
      for (const { workItem, stage, session } of projectSessions) {
        const mode = session.workspace?.mode ?? workItem.workspaceMode ?? 'worktree';
        if (mode !== 'worktree' || session.workspace?.state === 'unloaded' || !session.worktree || !existsSync(session.worktree)) continue;
        const externalProcess = Boolean(session.handoff) || Boolean(cockpit.executor.hasExternalProcessForStage?.(stage));
        const change = session.workspace?.changeStatus;
        const info = {
          workItemId: workItem.id,
          title: workItem.title,
          worktree: session.worktree,
          changeKind: change?.kind ?? ('clean' as const),
          dirtyFiles: change?.dirtyFiles ?? 0,
          unmergedCommits: change?.unmergedCommits ?? 0,
          externalProcess,
        };
        if (externalProcess) {
          externalWorktrees.push(info);
        } else if (info.changeKind === 'dirty' || info.changeKind === 'unmerged') {
          dirtyWorktrees.push({ workItem, stage, info });
        } else {
          cleanMountedWorktrees.push({ workItem, stage });
        }
      }
      if (externalWorktrees.length > 0) {
        const body = CockpitProjectRemoveResponseSchema.parse({
          removed: false,
          projectId,
          blocked: true,
          reason: 'external_worktree',
          dirtyWorktrees: externalWorktrees,
        });
        if (dryRun) return send(res, 200, body);
        return send(res, 409, { error: '检测到外部终端正在占用该项目的 Worktree，请先关闭终端后再移除', ...body });
      }
      if (dirtyWorktrees.length > 0 && !worktreeAction) {
        return send(res, 200, CockpitProjectRemoveResponseSchema.parse({
          removed: false,
          projectId,
          requiresConfirmation: true,
          dirtyWorktrees: dirtyWorktrees.map(entry => entry.info),
        }));
      }
      if (dryRun) {
        return send(res, 200, CockpitProjectRemoveResponseSchema.parse({
          removed: false,
          projectId,
          blocked: false,
          requiresConfirmation: false,
          activeSessions: [],
          dirtyWorktrees: [],
        }));
      }

      // 执行软移除（绝不删除本机项目原目录）
      let unloadedWorktrees = 0;
      const unloadOne = async (workItem: WorkItem, stage: StageTask, strictExternal: boolean) => {
        if (typeof cockpit.executor.unloadSessionWorktree !== 'function') return;
        const run = () => cockpit.executor.unloadSessionWorktree(workItem, stage, project, 'manual', { strictExternal });
        const result = deps.controls?.runExclusiveSessionAction
          ? await deps.controls.runExclusiveSessionAction(workItem.id, stage.id, false, '移除项目前冻结卸载 Worktree', run)
          : await run();
        if (result.unloaded) unloadedWorktrees++;
      };
      if (worktreeAction === 'unload') {
        for (const { workItem, stage } of [...dirtyWorktrees, ...cleanMountedWorktrees]) {
          try { await unloadOne(workItem, stage, true); }
          catch (error) { throw new HttpError(409, (error as Error).message); }
        }
      } else if (!worktreeAction) {
        for (const { workItem, stage } of cleanMountedWorktrees) {
          try { await unloadOne(workItem, stage, false); }
          catch { /* best-effort unload of already-clean worktree */ }
        }
      }
      projectRegistry.hideProject(projectId);
      cockpit.executor.invalidateProjectGitCache?.(project.workspaceDir);
      invalidateHostSummary();
      return send(res, 200, CockpitProjectRemoveResponseSchema.parse({
        removed: true,
        projectId,
        unloadedWorktrees,
        projects: snapshotCockpitProjectViews(cockpit),
      }));
    }
    // AP-03 / AP-04：引擎扫描、多账号池、原生 OAuth 登录与同对话切号路由
    if (deps.cockpit?.engineAccounts && deps.cockpit.cliScanner && deps.cockpit.authManager && deps.cockpit.accountPool) {
      const enginesCtx: CockpitEnginesRouteContext = {
        dataDir: deps.cockpit.dataDir ?? deps.cockpit.executor.dataDir,
        store,
        executor: deps.cockpit.executor,
        engineForAgent: id => deps.cockpit!.agents.find(a => a.id === id)?.engine,
        confirmRotation: async (stage, item, attempt) => {
          await wakeWithSlot(item, stage, () => deps.cockpit!.executor.queueRotationConfirmation(stage, item, attempt));
        },
        withStageLock: withStageInputLock,
        engineAccounts: deps.cockpit.engineAccounts,
        cliScanner: deps.cockpit.cliScanner,
        authManager: deps.cockpit.authManager,
        accountPool: deps.cockpit.accountPool,
        modelCatalog: deps.cockpit.modelCatalog,
        skillCatalog: deps.cockpit.skillCatalog,
        registrySync,
        cliInstaller,
        cliUpdater,
        engineCoordinator,
        collaborationPresets,
        pricing: deps.cockpit.pricing,
        defaultProject: () => cockpitProjectConfig(getCockpitDefaultProjectId()),
        readJsonBody: async incoming => {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of incoming) {
            size += (chunk as Buffer).length;
            if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
            chunks.push(chunk as Buffer);
          }
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (!text) return {};
          try {
            const val = JSON.parse(text);
            return val && typeof val === 'object' && !Array.isArray(val) ? val as Record<string, unknown> : {};
          } catch {
            throw new HttpError(400, '请求体不是合法 JSON');
          }
        },
        send,
        actor,
      };
      if (await handleCockpitEnginesRoute(req, res, path, method, enginesCtx)) return;
    }

    if (path === '/api/v1/cockpit/engines/refresh' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
        chunks.push(chunk as Buffer);
      }
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      let rawBody: unknown = {};
      if (rawText) {
        try { rawBody = JSON.parse(rawText); }
        catch { throw new HttpError(400, '请求体不是合法 JSON'); }
      }
      const parsed = CockpitEngineRefreshSchema.safeParse(rawBody);
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      const configuredEngines = [...new Set(cockpit.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      if (parsed.data.engine) {
        const known = configuredEngines.includes(parsed.data.engine)
          || Boolean(cockpit.engineAccounts?.hasEngine(parsed.data.engine))
          || DEFAULT_AGENT_CATALOG.has(parsed.data.engine);
        if (!known) throw new HttpError(400, `未知引擎：${parsed.data.engine}`);
      }
      const targets = parsed.data.engine ? [parsed.data.engine] : configuredEngines;
      const engines = cockpit.modelCatalog
        ? await cockpit.modelCatalog.refresh(targets, parsed.data.maxAgeMs ? { maxAgeMs: parsed.data.maxAgeMs } : undefined)
        : targets.map(engine => ({
          engine,
          routeKind: 'unknown' as const,
          routeLabel: '等待探测',
          quotaState: 'unavailable' as const,
          modelCount: 0,
        }));
      // 手动刷新（非懒刷新）同时恢复外部管理凭据/额度的非 OAuth 账号（host_default / relay / api_key）
      if (!parsed.data.maxAgeMs && cockpit.engineAccounts) {
        for (const engine of targets) {
          const active = cockpit.engineAccounts.getActiveAccount(engine);
          if (active && active.kind !== 'oauth' && active.status === 'auth_expired') {
            cockpit.engineAccounts.markAccountReady(active.id);
          }
        }
      }
      const cockpitProject = cockpitProjectConfig(getCockpitDefaultProjectId());
      const usageDataDir = cockpit.dataDir ?? cockpit.executor.dataDir;
      const usageByAccount = cockpit.engineAccounts && cockpit.cliScanner && usageDataDir
        ? collectAccountUsageSummaries({
          dataDir: usageDataDir,
          accounts: targets.flatMap(eng => cockpit.engineAccounts!.listAccounts(eng)),
          activeSessionsByAccount: cockpit.executor.countActiveSessionsByAccount?.(),
          pricing: cockpit.pricing,
        })
        : undefined;
      const enriched = engines.map(status => {
        const skillCounts = cockpit.skillCatalog?.engineSkillCounts(status.engine, cockpitProject);
        const withSkills = skillCounts ? { ...status, ...skillCounts } : status;
        return cockpit.engineAccounts && cockpit.cliScanner
          ? enrichCockpitEngineStatus(withSkills, {
            engineAccounts: cockpit.engineAccounts,
            cliScanner: cockpit.cliScanner,
            modelCatalog: cockpit.modelCatalog,
            usageByAccount,
          })
          : withSkills;
      });
      return send(res, 200, { engines: enriched });
    }
    const assertDeviceStageScope = (stageId: string | undefined): void => {
      if (auth.kind !== 'device' || !stageId) return;
      const stage = store.getStageTask(stageId);
      if (!stage) return;
      const item = store.getWorkItem(stage.workItemId, { includeDeleted: true });
      if (!item || item.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId)) {
        throwDeviceForbidden('移动端仅允许访问本机驾驶舱会话资源', '远端桌面仅允许访问本机驾驶舱会话资源');
      }
    };
    if (path === '/api/v1/cockpit/mcps' || path.startsWith('/api/v1/cockpit/mcps/')) {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const mcpCatalog = cockpit.mcpCatalog ?? defaultMcpCatalog;
      const handledMcp = await handleCockpitMcpRoutes(req, res, url, path, method, {
        auth,
        mcpCatalog,
        engineAccounts: cockpit.engineAccounts,
        cliScanner: cockpit.cliScanner,
        agents: cockpit.agents,
        projects: getCockpitProjectConfigs(),
        resolveProjectId: requested => cockpitScopeProjectId(requested ?? undefined, undefined),
        readJsonBody: async incoming => {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of incoming) {
            size += (chunk as Buffer).length;
            if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
            chunks.push(chunk as Buffer);
          }
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (!text) return {};
          try { return JSON.parse(text); }
          catch { throw new HttpError(400, '请求体不是合法 JSON'); }
        },
        send,
      });
      if (handledMcp) return;
    }
    if (path === '/api/v1/cockpit/skills' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit?.skillCatalog) throw new HttpError(409, '当前核心未启用本机驾驶舱技能目录');
      const configuredEngines = [...new Set(cockpit.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      const stageId = url.searchParams.get('stageId') ?? undefined;
      assertDeviceStageScope(stageId);
      const selectedProjectId = cockpitScopeProjectId(url.searchParams.get('projectId'), stageId);
      const worktree = stageId ? (() => {
        const stage = store.getStageTask(stageId);
        return stage ? cockpit.executor.sessionWorktree?.(stage) : undefined;
      })() : undefined;
      return send(res, 200, cockpit.skillCatalog.snapshot({
        engines: configuredEngines,
        projects: getCockpitProjectConfigs(),
        selectedProjectId,
        ...(worktree ? { worktree } : {}),
      }));
    }
    if (path === '/api/v1/cockpit/skills/refresh' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit?.skillCatalog) throw new HttpError(409, '当前核心未启用本机驾驶舱技能目录');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
        chunks.push(chunk as Buffer);
      }
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      let rawBody: unknown = {};
      if (rawText) {
        try { rawBody = JSON.parse(rawText); }
        catch { throw new HttpError(400, '请求体不是合法 JSON'); }
      }
      const parsed = CockpitSkillsRefreshSchema.safeParse(rawBody);
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      const configuredEngines = [...new Set(cockpit.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      const targets: SkillEngine[] = parsed.data.engine ? [parsed.data.engine] : configuredEngines;
      const selectedProjectId = cockpitScopeProjectId(parsed.data.projectId, undefined);
      const selectedProject = cockpitProjectConfig(selectedProjectId);
      await cockpit.skillCatalog.refresh(targets, selectedProject?.workspaceDir);
      return send(res, 200, cockpit.skillCatalog.snapshot({
        engines: configuredEngines,
        projects: getCockpitProjectConfigs(),
        selectedProjectId,
      }));
    }
    if (path === '/api/v1/cockpit/skills/content' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit?.skillCatalog) throw new HttpError(409, '当前核心未启用本机驾驶舱技能目录');
      const skillId = url.searchParams.get('skillId') ?? '';
      if (!skillId.trim()) throw new HttpError(400, '缺少 skillId');
      const file = url.searchParams.get('file') ?? undefined;
      const stageId = url.searchParams.get('stageId') ?? undefined;
      assertDeviceStageScope(stageId);
      const selectedProjectId = cockpitScopeProjectId(url.searchParams.get('projectId'), stageId);
      const worktree = stageId ? (() => {
        const stage = store.getStageTask(stageId);
        return stage ? cockpit.executor.sessionWorktree?.(stage) : undefined;
      })() : undefined;
      const configuredEngines = [...new Set(cockpit.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      try {
        return send(res, 200, cockpit.skillCatalog.readSkillContent({
          skillId,
          ...(file ? { file } : {}),
          engines: configuredEngines,
          projects: getCockpitProjectConfigs(),
          selectedProjectId,
          ...(worktree ? { worktree } : {}),
        }));
      } catch (error) {
        if (error instanceof SkillCatalogError) throw new HttpError(error.status, error.message);
        throw error;
      }
    }
    if (path === '/api/v1/cockpit/skills/toggle' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit?.skillCatalog) throw new HttpError(409, '当前核心未启用本机驾驶舱技能目录');
      const parsed = CockpitSkillToggleSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      const configuredEngines = [...new Set(cockpit.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      assertDeviceStageScope(parsed.data.stageId);
      const selectedProjectId = cockpitScopeProjectId(parsed.data.projectId, parsed.data.stageId);
      const worktree = parsed.data.stageId ? (() => {
        const stage = store.getStageTask(parsed.data.stageId!);
        return stage ? cockpit.executor.sessionWorktree?.(stage) : undefined;
      })() : undefined;
      try {
        const result = await cockpit.skillCatalog.toggleSkill({
          engine: parsed.data.engine,
          skillId: parsed.data.skillId,
          enabled: parsed.data.enabled,
          engines: configuredEngines,
          projects: getCockpitProjectConfigs(),
          selectedProjectId,
          ...(worktree ? { worktree } : {}),
        });
        return send(res, 200, result);
      } catch (error) {
        if (error instanceof SkillCatalogError) throw new HttpError(error.status, error.message);
        throw new HttpError(409, (error as Error).message);
      }
    }
    if (path === '/api/v1/cockpit/slash-catalog' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit?.skillCatalog) throw new HttpError(409, '当前核心未启用本机驾驶舱技能目录');
      const agentId = url.searchParams.get('agentId') ?? '';
      const agent = cockpit.agents.find(candidate => candidate.id === agentId);
      if (!agent || !isSessionModelEngine(agent.engine)) throw new HttpError(400, '请选择有效的本机驾驶舱 Agent');
      const scope = url.searchParams.get('scope') === 'session' ? 'session' : 'new';
      const stageId = url.searchParams.get('stageId') ?? undefined;
      assertDeviceStageScope(stageId);
      const stage = stageId ? store.getStageTask(stageId) : undefined;
      const worktree = stage ? cockpit.executor.sessionWorktree?.(stage) : undefined;
      const sessionRuntimeCommands = stage ? cockpit.executor.sessionRuntimeCommands?.(stage) : undefined;
      // 会话里取会话所属项目；新建会话取 projectId（默认项目兜底）
      const project = cockpitProjectConfig(cockpitScopeProjectId(url.searchParams.get('projectId'), stageId));
      return send(res, 200, cockpit.skillCatalog.slashCatalog({
        engine: agent.engine,
        scope,
        project,
        ...(worktree ? { worktree } : {}),
        ...(sessionRuntimeCommands ? { sessionRuntimeCommands } : {}),
      }));
    }
    if (path === '/api/v1/cockpit/interventions' && method === 'GET') {
      if (!deps.cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const dateParam = (name: 'from' | 'to'): string | undefined => {
        const raw = url.searchParams.get(name);
        if (raw === null) return undefined;
        const parsed = Date.parse(raw);
        if (Number.isNaN(parsed)) throw new HttpError(400, `${name} 必须是有效的 ISO 日期时间`);
        return new Date(parsed).toISOString();
      };
      const from = dateParam('from'); const to = dateParam('to');
      if (from && to && from >= to) throw new HttpError(400, 'from 必须早于 to');
      // 缺省统计全部驾驶舱项目；projectId 只看一个项目
      const projectIdParam = url.searchParams.get('projectId')?.trim() || undefined;
      if (projectIdParam && !getCockpitProjectSet().has(projectIdParam)) throw new HttpError(404, `不是驾驶舱项目：${projectIdParam}`);
      const summary = store.cockpitInterventionSummary(projectIdParam ?? getCockpitProjectIds(), { ...(from ? { from } : {}), ...(to ? { to } : {}) });
      return send(res, 200, InterventionSummarySchema.parse(summary));
    }
    const interventionCorrection = /^\/api\/v1\/cockpit\/interventions\/(\d+)\/correct$/.exec(path);
    if (interventionCorrection && method === 'POST') {
      if (!deps.cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const interventionId = Number(interventionCorrection[1]);
      if (auth.kind === 'device') {
        const existingIntervention = store.getIntervention(interventionId);
        if (existingIntervention) {
          const item = store.getWorkItem(existingIntervention.workItemId, { includeDeleted: true });
          if (!item || item.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId)) {
            throwDeviceForbidden('移动端仅允许更正本机驾驶舱会话介入记录', '远端桌面仅允许更正本机驾驶舱会话介入记录');
          }
        }
      }
      const parsed = InterventionCorrectionSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      try {
        return send(res, 200, store.correctIntervention(interventionId, parsed.data.category, parsed.data.subtype, actor, parsed.data.reason));
      } catch (error) {
        if (error instanceof WorkItemControlError) throw error;
        throw new HttpError(409, (error as Error).message);
      }
    }
    if (path === '/api/v1/cockpit/worktrees' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const projectIdParam = url.searchParams.get('projectId')?.trim() || undefined;
      if (projectIdParam && !activeProjectIds().has(projectIdParam)) {
        throw new HttpError(404, `项目不存在：${projectIdParam}`);
      }
      const prefsDir = cockpit.dataDir ?? cockpit.executor.dataDir;
      const worktreeDir = cockpit.executor.worktreeDir;
      const settings = resolveWorktreeSettings(prefsDir, cockpit.worktreeDefaults);
      const currentProjects = allProjectsIncludingHidden();
      const mountedCount = cockpit.executor.countMountedWorktrees(store, currentProjects);
      const items = await cockpit.executor.inventoryWorktrees(store, currentProjects, projectIdParam);
      return send(res, 200, WorktreeInventoryResponseSchema.parse({
        settings: { ...settings, worktreeDir, mountedCount },
        items,
      }));
    }
    if (path === '/api/v1/cockpit/worktrees/cleanup' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const parsed = WorktreeCleanupRequestSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '清理请求无效');
      const result = await cockpit.executor.cleanupWorktrees({
        store,
        projects: allProjectsIncludingHidden(),
        targets: parsed.data.targets,
        forceDirty: parsed.data.forceDirty,
        runExclusive: deps.controls?.runExclusiveSessionAction
          ? (workItemId, stageId, stopActive, reason, work) =>
            deps.controls!.runExclusiveSessionAction!(workItemId, stageId, stopActive, reason, work)
          : undefined,
      });
      return send(res, 200, WorktreeCleanupResultSchema.parse(result));
    }
    if (path === '/api/v1/cockpit/worktrees/settings') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const prefsDir = cockpit.dataDir ?? cockpit.executor.dataDir;
      const worktreeDir = cockpit.executor.worktreeDir;
      const currentProjects = allProjectsIncludingHidden();
      if (method === 'GET') {
        const settings = resolveWorktreeSettings(prefsDir, cockpit.worktreeDefaults);
        const mountedCount = cockpit.executor.countMountedWorktrees(store, currentProjects);
        return send(res, 200, WorktreeSettingsSchema.parse({ ...settings, worktreeDir, mountedCount }));
      }
      if (method === 'PATCH') {
        const parsed = WorktreeSettingsPatchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '设置参数无效');
        const settings = writeWorktreePrefs(prefsDir, parsed.data, cockpit.worktreeDefaults);
        if (settings.autoCleanup && settings.maxRetained > 0) {
          const lru = await cockpit.executor.enforceWorktreeLru({
            store,
            projects: currentProjects,
            autoCleanup: settings.autoCleanup,
            maxRetained: settings.maxRetained,
            runExclusive: deps.controls?.runExclusiveSessionAction
              ? (workItemId, stageId, stopActive, reason, work) =>
                deps.controls!.runExclusiveSessionAction!(workItemId, stageId, stopActive, reason, work)
              : undefined,
          });
          return send(res, 200, WorktreeSettingsSchema.parse({
            ...settings,
            worktreeDir,
            mountedCount: lru.mountedCount,
            evicted: lru.evicted,
          }));
        }
        const mountedCount = cockpit.executor.countMountedWorktrees(store, currentProjects);
        return send(res, 200, WorktreeSettingsSchema.parse({ ...settings, worktreeDir, mountedCount, evicted: [] }));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/cockpit/processes' && method === 'GET') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const snapshot = cockpit.executor.inventoryProcesses(store, allProjectsIncludingHidden());
      return send(res, 200, ProcessInventoryResponseSchema.parse(snapshot));
    }
    if (path === '/api/v1/cockpit/processes/settings' && method === 'PATCH') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const parsed = ProcessPolicyPatchSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '进程治理策略参数无效');
      const updated = await cockpit.executor.updateProcessSettings(parsed.data);
      return send(res, 200, ProcessPolicyUpdateResponseSchema.parse(updated));
    }
    if (path === '/api/v1/cockpit/processes/park-idle' && method === 'POST') {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const result = await cockpit.executor.parkAllIdle(store);
      return send(res, 200, ParkIdleProcessesResultSchema.parse(result));
    }
    const cockpitSessionAction = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/(archive|delete-preview|delete|park|worktree\/unload|worktree\/rehydrate|worktree\/pin|worktree\/apply|worktree\/branch|worktree\/discard-snapshot)$/.exec(path);
    if (cockpitSessionAction) {
      const cockpit = deps.cockpit;
      if (!cockpit) throw new HttpError(409, '当前核心未启用本机驾驶舱');
      const workItemId = decodeURIComponent(cockpitSessionAction[1]);
      const action = cockpitSessionAction[2];
      const item = store.getWorkItem(workItemId);
      if (!item) throw new HttpError(404, '会话不存在');
      if (item.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId)) {
        if (auth.kind === 'device') {
          throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
        }
        throw new HttpError(409, '仅本机驾驶舱会话支持此操作');
      }
      if (item.parentWorkItemId) {
        throw new HttpError(409, '协作子会话生命周期随主会话统一治理，不支持直接执行该操作');
      }
      const stage = store.listStageTasks(item.id)[0];
      const project = findAnyProject(item.projectId);
      if (!stage || !project) throw new HttpError(409, '会话阶段或项目配置不完整');
      if (project.managedSource) throw new HttpError(409, '自动克隆项目不支持本机驾驶舱工作区操作');
      const exclusive = <T>(
        stopActive: boolean,
        reason: string,
        work: (helpers: { stopActiveRun: (stopReason?: string) => Promise<void> }) => Promise<T> | T,
      ): Promise<T> =>
        deps.controls?.runExclusiveSessionAction
          ? deps.controls.runExclusiveSessionAction(item.id, stage.id, stopActive, reason, work)
          : Promise.resolve(work({ stopActiveRun: async () => undefined }));

      if (action === 'park') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const rawBody = await readJson(req).catch(() => ({}));
        const parsed = SessionParkRequestSchema.safeParse(rawBody && typeof rawBody === 'object' ? rawBody : {});
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '休眠请求参数无效');
        if (item.archivedAt) throw new HttpError(409, '会话已归档，无需休眠');
        try {
          const result = await cockpit.executor.parkSession(stage, {
            reason: 'manual',
            deferIfBusy: parsed.data.deferIfBusy ?? false,
          });
          return send(res, 200, SessionParkResultSchema.parse(result));
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }
      if (action === 'archive') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const parsed = SessionArchiveSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '归档请求无效');
        if (parsed.data.archived) {
          await guardActiveDelegations(item.id, '归档会话', beforeStoppingChildren);
        }
        try {
          if (parsed.data.archived) userFirst(item.id);
          const result = await changeSessionArchive(item, stage, project, parsed.data.archived, actor, '会话已归档');
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }

      if (action === 'worktree/unload') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        await guardActiveDelegations(item.id, '卸载工作区', beforeStoppingChildren);
        const preSession = sessionForWorkItem(cockpit, item, stage);
        const mode = preSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
        if (mode === 'local') throw new HttpError(409, '本地模式会话不支持卸载工作区');
        if (stage.attempts <= 0) throw new HttpError(409, '会话工作区尚未创建');
        if (preSession.state === 'running' || preSession.pendingInputs.length > 0 || preSession.approvals.some(a => a.status === 'pending')) {
          throw new HttpError(409, '当前轮次正在运行或有待处理输入/审批，请等待本轮结束后再卸载工作区');
        }
        try {
          const result = await exclusive(false, '工作区已卸载', async ({ stopActiveRun }) => {
            const latestStage = store.getStageTask(stage.id) ?? stage;
            const liveSession = sessionForWorkItem(cockpit, item, latestStage);
            if (liveSession.state === 'running' || liveSession.pendingInputs.length > 0 || liveSession.approvals.some(a => a.status === 'pending')) {
              throw new HttpError(409, '当前轮次正在运行或有待处理输入/审批，请等待本轮结束后再卸载工作区');
            }
            if (cockpit.executor.hasExternalProcessForStage?.(latestStage)) {
              throw new HttpError(409, '检测到外部终端仍在运行该会话进程，请先关闭终端后再卸载工作区');
            }
            const wasClaimed = latestStage.status === 'claimed';
            userFirst(item.id);
            if (wasClaimed) {
              await stopActiveRun('工作区已卸载');
              await cockpit.executor.stopForArchive(latestStage);
            }
            const unloaded = await cockpit.executor.unloadSessionWorktree(item, latestStage, project, 'manual', { strictExternal: true });
            if (wasClaimed && (unloaded.unloaded || unloaded.alreadyUnloaded)) {
              store.pauseSessionForWorktreeUnload(item.id);
            }
            return SessionWorktreeUnloadResultSchema.parse({
              unloaded: unloaded.unloaded,
              ...(unloaded.alreadyUnloaded ? { alreadyUnloaded: true } : {}),
              snapshotSaved: unloaded.snapshotSaved,
              ...(unloaded.archiveRef ? { archiveRef: unloaded.archiveRef } : {}),
              branchRemoved: unloaded.branchRemoved,
              ...(unloaded.skippedReason ? { skippedReason: unloaded.skippedReason } : {}),
              ...(unloaded.hookError ? { hookError: unloaded.hookError } : {}),
            });
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }

      if (action === 'worktree/rehydrate') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const preSession = sessionForWorkItem(cockpit, item, stage);
        const mode = preSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
        if (mode === 'local') throw new HttpError(409, '本地模式会话无需恢复工作区');
        if (stage.attempts <= 0) throw new HttpError(409, '会话工作区尚未创建');
        try {
          const result = await exclusive(false, '恢复工作区', async () => {
            const latestStage = store.getStageTask(stage.id) ?? stage;
            const rehydrated = await cockpit.executor.rehydrateSessionWorktree(item, latestStage, project);
            return SessionWorktreeRehydrateResultSchema.parse({
              rehydrated: rehydrated.rehydrated,
              ...(rehydrated.alreadyMounted ? { alreadyMounted: true } : {}),
              worktree: rehydrated.worktree,
              ...(rehydrated.branch ? { branch: rehydrated.branch } : {}),
              ...(rehydrated.restoredDirty ? { restoredDirty: true } : {}),
              ...(rehydrated.archivePreserved ? { archivePreserved: true } : {}),
              ...(rehydrated.warning ? { warning: rehydrated.warning } : {}),
              ...(rehydrated.hookError ? { hookError: rehydrated.hookError } : {}),
            });
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }

      if (action === 'worktree/pin') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const parsed = SessionWorktreePinSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '锁定请求无效');
        const preSession = sessionForWorkItem(cockpit, item, stage, project);
        const mode = preSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
        if (mode === 'local') throw new HttpError(409, '本地模式会话不支持锁定 Worktree');
        try {
          const result = await exclusive(false, parsed.data.pinned ? '锁定工作区' : '取消锁定工作区', () => {
            const updated = store.setWorktreePinned(item.id, parsed.data.pinned, actor);
            return SessionWorktreePinResultSchema.parse({
              workItem: updated.workItem,
              pinned: Boolean(updated.workItem.worktreePinned),
              changed: updated.changed,
            });
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }

      if (action === 'worktree/apply') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const preSession = sessionForWorkItem(cockpit, item, stage, project);
        const mode = preSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
        if (mode === 'local') throw new HttpError(409, '本地模式会话已在主仓库目录中，无需应用回本地');
        if (stage.attempts <= 0) throw new HttpError(409, '会话工作区尚未创建');
        try {
          const applied = await exclusive(false, '应用改动回主仓库', () => {
            const latestStage = store.getStageTask(stage.id) ?? stage;
            const liveSession = sessionForWorkItem(cockpit, item, latestStage, project);
            if (liveSession.state === 'running') {
              throw new HttpError(409, '当前轮次正在运行中，请等待本轮结束后再应用改动回主仓库');
            }
            return cockpit.executor.applySessionWorktree(item, latestStage, project);
          });
          if (applied.conflict) {
            return send(res, 409, SessionWorktreeApplyResultSchema.parse({
              applied: false,
              conflict: true,
              files: applied.files,
              message: applied.message,
              error: applied.message,
            }));
          }
          if (!applied.applied) {
            return send(res, 200, SessionWorktreeApplyResultSchema.parse({
              applied: false,
              files: applied.files,
              reason: applied.reason,
            }));
          }
          return send(res, 200, SessionWorktreeApplyResultSchema.parse({
            applied: true,
            files: applied.files,
            appliedAt: applied.appliedAt,
            appliedToHead: applied.appliedToHead,
            ...(applied.usedThreeWay ? { usedThreeWay: true } : {}),
          }));
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }

      if (action === 'worktree/branch') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const parsed = SessionWorktreeBranchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '分支名称无效');
        const preSession = sessionForWorkItem(cockpit, item, stage, project);
        const mode = preSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
        if (mode === 'local') throw new HttpError(409, '本地模式会话不支持创建 Worktree 分支');
        if (stage.attempts <= 0) throw new HttpError(409, '会话工作区尚未创建');
        try {
          const result = await exclusive(false, '创建本地分支', () => {
            const latestStage = store.getStageTask(stage.id) ?? stage;
            const liveSession = sessionForWorkItem(cockpit, item, latestStage, project);
            if (liveSession.state === 'running') {
              throw new HttpError(409, '当前轮次正在运行中，请等待本轮结束后再创建本地分支');
            }
            const created = cockpit.executor.createSessionWorktreeBranch(item, latestStage, project, parsed.data.name);
            return SessionWorktreeBranchResultSchema.parse({
              created: created.created,
              branch: created.branch,
              commit: created.commit,
              wipCommitCreated: created.wipCommitCreated,
            });
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          const message = (error as Error).message;
          if (/格式无效|不符合 Git 规范/.test(message)) throw new HttpError(400, message);
          throw new HttpError(409, message);
        }
      }

      if (action === 'worktree/discard-snapshot') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const preSession = sessionForWorkItem(cockpit, item, stage, project);
        const mode = preSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
        if (mode === 'local') throw new HttpError(409, '本地模式会话不存在归档快照');
        if (stage.attempts <= 0) throw new HttpError(409, '会话工作区尚未创建');
        try {
          const result = await exclusive(false, '丢弃归档快照', () => {
            const latestStage = store.getStageTask(stage.id) ?? stage;
            const discarded = cockpit.executor.discardSessionArchivedSnapshot(item, latestStage, project);
            return SessionWorktreeDiscardSnapshotResultSchema.parse({
              discarded: discarded.discarded,
              ...(discarded.ref ? { ref: discarded.ref } : {}),
            });
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }

      if (action === 'delete-preview') {
        if (method !== 'GET') throw new HttpError(405, '不支持的请求方法');
        const inspection = cockpit.executor.inspectSessionDelete(item, stage, project);
        const childHandoffs = store.countSessionChildHandoffs(item.id);
        return send(res, 200, SessionDeletePreviewSchema.parse({
          workItemId: item.id,
          title: item.title,
          ...inspection,
          childHandoffs,
        }));
      }

      if (action === 'delete') {
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
          chunks.push(chunk as Buffer);
        }
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        let rawBody: unknown = {};
        if (rawText) {
          try { rawBody = JSON.parse(rawText); }
          catch { throw new HttpError(400, '请求体不是合法 JSON'); }
        }
        const parsed = SessionDeleteSchema.safeParse(rawBody);
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '删除请求无效');
        await guardActiveDelegations(item.id, '删除会话', beforeStoppingChildren);
        try {
          const result = await exclusive(false, '会话已删除', async ({ stopActiveRun }) => {
            const latestStage = store.getStageTask(stage.id) ?? stage;
            const liveSession = sessionForWorkItem(cockpit, item, latestStage);
            const effectiveMode = liveSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
            if (parsed.data.removeWorktree && effectiveMode === 'worktree' && cockpit.executor.hasExternalProcessForStage?.(latestStage)) {
              throw new HttpError(409, '检测到外部终端仍在运行该会话进程，请先关闭终端后再清理 worktree');
            }
            userFirst(item.id);
            await stopActiveRun('会话已删除');
            for (const childItem of store.listChildWorkItems(item.id)) {
              const childStage = store.listStageTasks(childItem.id)[0];
              if (childStage) {
                try {
                  await cockpit.executor.cleanupSession(childItem, childStage, project, { removeWorktree: false });
                } catch { /* best-effort child cleanup */ }
              }
            }
            const cleanup = await cockpit.executor.cleanupSession(item, latestStage, project, { removeWorktree: parsed.data.removeWorktree });
            delegationCoordinator?.detachParentSession(latestStage.id);
            delegationCoordinator?.clearActiveChain(item.id);
            store.deleteSessionWorkItem(item.id, actor);
            invalidateHostSummary();
            return { deleted: true, workItemId: item.id, ...cleanup };
          });
          return send(res, 200, result);
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }
    }
    const sessionHistory = /^\/api\/v1\/stages\/([^/]+)\/session-history$/.exec(path);
    if (sessionHistory && method === 'GET') {
      const stage = store.getStageTask(decodeURIComponent(sessionHistory[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (auth.kind === 'device' && (!deps.cockpit || item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
        throwDeviceForbidden('移动端仅允许读取本机驾驶舱会话历史', '远端桌面仅允许读取本机驾驶舱会话历史');
      }
      if (!deps.cockpit || item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话支持历史读取');
      const rawAttempt = url.searchParams.get('attempt');
      const attempt = rawAttempt === null ? stage.attempts : parseSeq(rawAttempt);
      const beforeRound = parseSeq(url.searchParams.get('beforeRound'));
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 10 : Number(rawLimit);
      if (attempt === undefined || attempt !== stage.attempts) throw new HttpError(409, '执行尝试已变化，请刷新后重试');
      if (beforeRound === undefined || beforeRound < 1) throw new HttpError(400, 'beforeRound 必须是正整数');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, 'limit 必须是 1 到 50 之间的整数');
      const full = decorateSessionInterventions(sessionForWorkItem(deps.cockpit, item, stage), store, item.id, stage);
      const end = Math.min(Math.max(beforeRound - 1, 0), full.rounds.length);
      const start = Math.max(0, end - limit);
      const rounds = full.rounds.slice(start, end);
      return send(res, 200, SessionHistoryPageSchema.parse({ stageId: stage.id, attempt, rounds, totalRounds: full.rounds.length, hasEarlier: start > 0,
        ...(start > 0 && rounds[0] ? { nextBeforeRound: rounds[0].number } : {}) }));
    }
    const sessionDiffs = /^\/api\/v1\/stages\/([^/]+)\/diffs$/.exec(path);
    if (sessionDiffs && method === 'GET') {
      const stage = store.getStageTask(decodeURIComponent(sessionDiffs[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话支持改动视图');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const rawRound = url.searchParams.get('round');
      const round = rawRound === null ? undefined : Number(rawRound);
      if (round !== undefined && (!Number.isInteger(round) || round < 1)) throw new HttpError(400, 'round 必须是正整数');
      const project = findAnyProject(item.projectId);
      try { return send(res, 200, deps.cockpit.executor.diff(stage, round, url.searchParams.get('file') ?? undefined, project?.workspaceDir)); }
      catch (error) { throw new HttpError(409, (error as Error).message); }
    }
    // 会话 worktree 的文件浏览 / 目录树 / 乐观锁写回：GET /files、GET /files/raw、GET /files/tree、PUT /files
    const sessionFiles = /^\/api\/v1\/stages\/([^/]+)\/files(?:\/(raw|tree))?$/.exec(path);
    if (sessionFiles && (method === 'GET' || (method === 'PUT' && !sessionFiles[2]))) {
      const stage = store.getStageTask(decodeURIComponent(sessionFiles[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId)) {
        throw new HttpError(409, method === 'PUT' ? '仅本机驾驶舱会话支持编辑文件' : '仅本机驾驶舱会话支持浏览文件');
      }
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const project = findAnyProject(item.projectId);
      if (method === 'PUT') {
        if (!getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '已移除项目的会话文件仅支持只读浏览');
        if (item.parentWorkItemId) {
          const childDelegation = store.getDelegationByChildStage(stage.id);
          if (!childDelegation || childDelegation.mode === 'readonly') {
            throw new HttpError(409, '只读协作子会话禁止写入工作区文件');
          }
        }
        const parsed = WorktreeFileWriteSchema.safeParse(await readJson(req, MAX_FILE_WRITE_BODY_BYTES));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '文件保存请求无效');
        if (typeof deps.cockpit.executor.writeFile !== 'function') throw new HttpError(409, '当前执行器不支持在线保存文件');
        try {
          const result = deps.cockpit.executor.writeFile(stage, parsed.data, project?.workspaceDir, { archived: Boolean(item.archivedAt) });
          if (result.ok) return send(res, 200, result);
          return send(res, 409, { error: '文件已被 Agent 或外部程序修改，请对比最新内容后再保存', ...result });
        } catch (error) { if (error instanceof WorktreeFileError) throw new HttpError(error.status, error.message); throw error; }
      }
      if (sessionFiles[2] === 'tree') {
        if (typeof deps.cockpit.executor.fileTree !== 'function') throw new HttpError(409, '当前执行器不支持读取文件树');
        const query = url.searchParams.get('query') ?? undefined;
        const rawOnlyChanged = url.searchParams.get('onlyChanged');
        const onlyChanged = rawOnlyChanged === '1' || rawOnlyChanged === 'true';
        try {
          return send(res, 200, deps.cockpit.executor.fileTree(stage, { ...(query ? { query } : {}), ...(onlyChanged ? { onlyChanged: true } : {}) }, project?.workspaceDir));
        } catch (error) { if (error instanceof WorktreeFileError) throw new HttpError(error.status, error.message); throw error; }
      }
      const requested = url.searchParams.get('path');
      if (requested === null) throw new HttpError(400, '缺少 path');
      try {
        if (!sessionFiles[2]) {
          return send(res, 200, deps.cockpit.executor.file(stage, requested, project?.workspaceDir, { archived: Boolean(item.archivedAt) }));
        }
        const image = deps.cockpit.executor.fileImage(stage, requested, project?.workspaceDir);
        // 只按识别出的图片类型返回；SVG 放进 <img> 不会执行脚本，另加 CSP 防止被当成页面打开
        res.writeHead(200, { 'content-type': image.mediaType, 'content-length': image.bytes.length, 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'cache-control': 'no-store' });
        return void res.end(image.bytes);
      } catch (error) { if (error instanceof WorktreeFileError) throw new HttpError(error.status, error.message); throw error; }
    }
    const sessionHandoff = /^\/api\/v1\/stages\/([^/]+)\/handoff$/.exec(path);
    if (sessionHandoff && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(sessionHandoff[1]));
      if (!stage) throw new HttpError(404, '来源阶段不存在');
      const item = store.getWorkItem(stage.workItemId)!;
      const cockpit = deps.cockpit;
      if (!cockpit || item.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话支持转交');
      if (item.parentWorkItemId) throw new HttpError(409, '协作子会话不支持独立转交');
      await guardActiveDelegations(item.id, '转交会话', beforeStoppingChildren);
      const parsed = SessionHandoffSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '转交请求无效');
      const { requestId, agentId, round, workspaceMode: targetWorkspaceMode, includeLocalDirty, allowSameAgent } = parsed.data;
      const instruction = parsed.data.note ?? '';
      const normalizedReqModel = parsed.data.model !== undefined ? normalizeRequestedModel(parsed.data.model) : undefined;
      const normalizedReqEffort = parsed.data.effort !== undefined ? normalizeRequestedEffort(parsed.data.effort) : undefined;
      const attempt = url.searchParams.get('attempt');
      const sourceSession = sessionForWorkItem(cockpit, item, stage);
      const sourceMode = sourceSession.workspace?.mode ?? item.workspaceMode ?? 'worktree';
      const isLocalToWorktree = sourceMode === 'local' && targetWorkspaceMode === 'worktree';
      const expectedWorkspaceMode = isLocalToWorktree ? 'worktree' : undefined;
      const expectedIncludeLocalDirty = isLocalToWorktree ? Boolean(includeLocalDirty) : undefined;
      const existingRecord = store.sessionHandoffRecordByRequest(requestId);
      if (existingRecord) {
        if (existingRecord.deleted) {
          throw new HttpError(409, '该转交请求对应的会话已被删除，请发起新的转交');
        }
        const existing = existingRecord.workItem;
        const source = existing.sessionSource!;
        if (
          source.stageId !== stage.id
          || String(source.attempt) !== attempt
          || source.round !== round
          || source.instruction !== instruction
          || source.workspaceMode !== expectedWorkspaceMode
          || source.includeLocalDirty !== expectedIncludeLocalDirty
          || existing.requestedAgents?.develop !== agentId
          || existing.model !== normalizedReqModel
          || existing.effort !== normalizedReqEffort
        ) {
          throw new HttpError(409, '转交请求标识已用于另一项操作，请刷新后重试');
        }
        return send(res, 200, { created: false, workItem: workItemView(existing.id) });
      }
      if (String(stage.attempts) !== attempt) throw new HttpError(409, '来源执行尝试已变化，请刷新后重试');
      const sourceAgentId = stage.agentId ?? item.requestedAgents?.develop;
      const canUseSameAgent = isLocalToWorktree && allowSameAgent !== false;
      const agent = cockpit.agents.find(candidate => candidate.id === agentId);
      if (!agent || (!canUseSameAgent && agentId === sourceAgentId)) throw new HttpError(400, '请选择另一个已接入驾驶舱的 Agent');
      if (!cockpitAgentProjects(agent.id).includes(item.projectId)) throw new HttpError(400, `Agent ${agent.id} 不能用于项目 ${item.projectId}`);
      if (!deps.controls) throw new HttpError(503, '该核心未启用调度，无法转交');
      const reason = deps.controls.requestedAgentsReason(item.projectId, { develop: agentId });
      if (reason) throw new HttpError(400, reason);
      let validatedModel: string | undefined;
      let validatedEffort: string | undefined;
      try {
        if (parsed.data.model !== undefined) {
          validatedModel = validateSessionModel(agent.engine, parsed.data.model, cockpit.modelCatalog?.knownAgyModelValues());
        }
        if (parsed.data.effort !== undefined) {
          const targetModel = normalizeRequestedModel(validatedModel ?? agent.model);
          const catalog = cockpit.modelCatalog?.catalogForAgent({ engine: agent.engine, model: agent.model, models: agent.models });
          const matchedOpt = targetModel === 'default'
            ? catalog?.options.find(opt => opt.value === 'default')
            : catalog?.options.find(opt => opt.value === targetModel);
          validatedEffort = validateSessionEffort(parsed.data.effort, matchedOpt?.supportedEfforts);
        }
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
      const project = findActiveProject(item.projectId)!;
      try {
        const sourceAgent = sourceAgentId ? cockpit.agents.find(candidate => candidate.id === sourceAgentId) : undefined;
        userFirst(stage.workItemId);
        const prepared = cockpit.executor.prepareSessionHandoff(item, stage, project, round, requestId, agentId, instruction, {
          sourceAgent,
          ...(isLocalToWorktree ? { workspaceMode: 'worktree' as const, includeLocalDirty: Boolean(includeLocalDirty) } : {}),
          ...(validatedModel !== undefined ? { model: validatedModel } : {}),
          ...(validatedEffort !== undefined ? { effort: validatedEffort } : {}),
        });
        const titlePrefix = isLocalToWorktree ? `Worktree 接自 #${item.id.slice(0, 6).toUpperCase()}` : `接自 #${item.id.slice(0, 6).toUpperCase()}`;
        const result = store.createSessionHandoff(
          {
            projectId: item.projectId,
            template: 'session',
            title: `${titlePrefix} · ${item.title}`.slice(0, 200),
            goal: prepared.goal,
            requestedAgents: { develop: agentId },
            permissionMode: (() => {
              const resolved = normalizePermissionMode(agent.engine, agent.permissionMode ?? 'auto');
              return auth.kind === 'device' ? hostIdentity.capRemotePermissionMode(resolved) : resolved;
            })(),
            ...(validatedModel !== undefined ? { model: validatedModel } : {}),
            ...(validatedEffort !== undefined ? { effort: validatedEffort } : {}),
            workspaceMode: 'worktree',
            ...(prepared.attachments.length ? { attachments: prepared.attachments } : {}),
          },
          prepared.source,
          auth.kind === 'device' ? hostIdentity.capRemotePermissionMode(prepared.permissionMode) : prepared.permissionMode,
          actor,
          { allowSameAgent: canUseSameAgent, inheritCollaboration: Boolean(delegationCoordinator) },
        );
        const preflight = computeHandoffPreflight({
          sourceEngine: sourceAgent?.engine ?? 'claude-code',
          targetEngine: agent.engine,
          mode: 'fork',
          hasImages: Boolean(item.attachments?.some(a => a.kind === 'image') || sourceSession.rounds.some(r => r.inputs.some(inp => inp.attachments?.some(a => a.kind === 'image')))),
          hasActiveGoal: Boolean(sourceSession.goal && sourceSession.goal.status !== 'complete'),
          catalog: cockpit.engineAccounts?.catalog ?? DEFAULT_AGENT_CATALOG,
        });
        const degradations = preflight.degradations.map(d => d.message);
        return send(res, result.created ? 201 : 200, {
          created: result.created,
          workItem: workItemView(result.workItem.id),
          ...(degradations.length ? { degradations } : {}),
        });
      } catch (error) {
        if (error instanceof WorkItemControlError) throw error;
        throw new HttpError(409, (error as Error).message);
      }
    }
    const sessionEscape = /^\/api\/v1\/stages\/([^/]+)\/escape$/.exec(path);
    if (sessionEscape && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(sessionEscape[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以交出到终端');
      if (item.parentWorkItemId) throw new HttpError(409, '协作子会话不支持交出到外部终端');
      await guardActiveDelegations(item.id, '交出到终端', beforeStoppingChildren);
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      if (stage.status !== 'claimed' && stage.status !== 'needs_attention') throw new HttpError(409, '这次会话当前不能交出');
      const parsed = SessionEscapeSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '交出模式无效');
      const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
      const project = findActiveProject(item.projectId);
      const before = sessionForWorkItem(deps.cockpit, item, stage);
      const exclusiveEscape = deps.controls?.runExclusiveSessionAction
        ? <T>(work: () => Promise<T> | T) => deps.controls!.runExclusiveSessionAction!(item.id, stage.id, false, '交出到终端', work)
        : <T>(work: () => Promise<T> | T) => Promise.resolve(work());
      let result;
      try {
        result = await exclusiveEscape(async () => {
          const latestStage = store.getStageTask(stage.id) ?? stage;
          if (latestStage.attempts !== stage.attempts) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
          userFirst(stage.workItemId);
          return deps.cockpit!.executor.escape(latestStage, parsed.data.mode as LocalEscapeMode, ADMIN_ACTOR, { workItem: item, project });
        });
      } catch (error) {
        if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
        throw new HttpError(409, (error as Error).message);
      }
      if (!(before as { handoff?: { at: string; mode: LocalEscapeMode; command: string } }).handoff) store.recordSessionIntervention({ sourceKey: `escape:${stage.id}:${stage.attempts}`, projectId: item.projectId, workItemId: item.id,
        stageId: stage.id, attempt: stage.attempts, agentId: stage.agentId ?? agent?.id, category: 'escape', subtype: parsed.data.mode,
        permissionMode: before.permissionMode, actor: ADMIN_ACTOR });
      return send(res, 202, result);
    }
    const handoffPreflightMatch = /^\/api\/v1\/stages\/([^/]+)\/handoff-preflight$/.exec(path);
    if (handoffPreflightMatch && method === 'GET') {
      const stage = store.getStageTask(decodeURIComponent(handoffPreflightMatch[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) {
        throw new HttpError(409, '仅本机驾驶舱会话支持交接预检');
      }
      const targetAgentId = url.searchParams.get('agentId')?.trim();
      const rawMode = url.searchParams.get('mode')?.trim();
      const mode = rawMode === 'fork' ? 'fork' : 'inplace';
      if (!targetAgentId) throw new HttpError(400, '缺少 agentId 查询参数');
      const targetAgent = deps.cockpit.agents.find(candidate => candidate.id === targetAgentId);
      if (!targetAgent) throw new HttpError(404, `目标 Agent 不存在：${targetAgentId}`);
      const sourceAgentId = stage.agentId ?? item.requestedAgents?.develop;
      const sourceAgent = sourceAgentId ? deps.cockpit.agents.find(candidate => candidate.id === sourceAgentId) : undefined;
      const currentSession = sessionForWorkItem(deps.cockpit, item, stage);
      const hasImages = Boolean(
        item.attachments?.some(a => a.kind === 'image')
        || currentSession.rounds.some(r => r.inputs.some(inp => inp.attachments?.some(a => a.kind === 'image'))),
      );
      const hasActiveGoal = Boolean(currentSession.goal && currentSession.goal.status !== 'complete');
      const hasNativeTargetSession = Boolean((currentSession as { nativeAgents?: Record<string, unknown> }).nativeAgents?.[targetAgent.id]);
      const result = computeHandoffPreflight({
        sourceEngine: sourceAgent?.engine ?? 'claude-code',
        targetEngine: targetAgent.engine,
        mode,
        hasImages,
        hasActiveGoal,
        hasNativeTargetSession,
        catalog: deps.cockpit.engineAccounts?.catalog ?? DEFAULT_AGENT_CATALOG,
      });
      return send(res, 200, result);
    }
    const sessionSwitch = /^\/api\/v1\/stages\/([^/]+)\/switch$/.exec(path);
    if (sessionSwitch && method === 'DELETE') {
      const stage = store.getStageTask(decodeURIComponent(sessionSwitch[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const switchItem = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || switchItem?.template !== 'session' || !getCockpitProjectSet().has(switchItem.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以在本会话里交接');
      if (switchItem.parentWorkItemId) throw new HttpError(409, '协作子会话不支持本会话交接');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      let cancelled: boolean;
      try { cancelled = deps.cockpit.executor.cancelSwitch(stage, url.searchParams.get('requestId') ?? undefined); }
      catch (error) { throw new HttpError(409, (error as Error).message); }
      if (cancelled) deps.cockpit.executor.notifySessionChange?.(stage.id);
      return send(res, 200, { cancelled });
    }
    if (sessionSwitch && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(sessionSwitch[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以在本会话里交接');
      if (item.parentWorkItemId) throw new HttpError(409, '协作子会话不支持本会话交接');
      await guardActiveDelegations(item.id, '切换 Agent', beforeStoppingChildren);
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      assertDevicePermissionCap(item, stage, '交接');
      const parkedSwitch = stage.status === 'needs_attention' && deps.cockpit.executor.isParked(stage);
      if (stage.status !== 'claimed' && !parkedSwitch) throw new HttpError(409, '会话已经停下，请先接着这次会话再交接');
      const parsed = SessionSwitchSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '交接请求无效');
      const target = deps.cockpit.agents.find(candidate => candidate.id === parsed.data.agentId);
      if (!target) throw new HttpError(409, '目标 Agent 未接入驾驶舱');
      if (!cockpitAgentProjects(target.id).includes(item.projectId)) throw new HttpError(409, `目标 Agent 不能用于项目 ${item.projectId}`);
      let validatedModel: string | undefined;
      let validatedEffort: string | undefined;
      try {
        if (parsed.data.model !== undefined) {
          validatedModel = validateSessionModel(target.engine, parsed.data.model, deps.cockpit.modelCatalog?.knownAgyModelValues());
        }
        if (parsed.data.effort !== undefined) {
          const priorNativeModel = deps.cockpit.executor.nativeSessionModelFor(stage, target);
          const targetModel = normalizeRequestedModel(validatedModel ?? priorNativeModel ?? target.model);
          const catalog = deps.cockpit.modelCatalog?.catalogForAgent({ engine: target.engine, model: target.model, models: target.models });
          const matchedOpt = targetModel === 'default'
            ? catalog?.options.find(opt => opt.value === 'default')
            : catalog?.options.find(opt => opt.value === targetModel);
          validatedEffort = validateSessionEffort(parsed.data.effort, matchedOpt?.supportedEfforts);
        }
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
      const sourceAgentId = stage.agentId ?? item.requestedAgents?.develop;
      const sourceAgent = sourceAgentId ? deps.cockpit.agents.find(candidate => candidate.id === sourceAgentId) : undefined;
      const currentSessionForPreflight = sessionForWorkItem(deps.cockpit, item, stage);
      const switchPreflight = computeHandoffPreflight({
        sourceEngine: sourceAgent?.engine ?? 'claude-code',
        targetEngine: target.engine,
        mode: 'inplace',
        hasImages: Boolean(
          item.attachments?.some(a => a.kind === 'image')
          || currentSessionForPreflight.rounds.some(r => r.inputs.some(inp => inp.attachments?.some(a => a.kind === 'image'))),
        ),
        hasActiveGoal: Boolean(currentSessionForPreflight.goal && currentSessionForPreflight.goal.status !== 'complete'),
        hasNativeTargetSession: Boolean((currentSessionForPreflight as { nativeAgents?: Record<string, unknown> }).nativeAgents?.[target.id]),
        catalog: deps.cockpit.engineAccounts?.catalog ?? DEFAULT_AGENT_CATALOG,
      });
      const degradations = switchPreflight.degradations.map(d => d.message);
      const attachments = resolveAttachments(deps.attachments, parsed.data.attachments);
      const switchReq = {
        requestId: parsed.data.requestId,
        agentId: target.id,
        actor,
        ...(switchPreflight.forceFreshBriefing ? { skipNativeResume: true } : {}),
        ...(validatedModel !== undefined ? { model: validatedModel } : {}),
        ...(validatedEffort !== undefined ? { effort: validatedEffort } : {}),
        ...(parsed.data.note ? { note: parsed.data.note } : {}),
        ...(attachments.length ? { attachments } : {}),
        requestedAt: new Date().toISOString(),
      };
      if (parkedSwitch) {
        const exclusive = deps.controls?.runExclusiveSessionAction
          ? <T>(work: () => Promise<T> | T) => deps.controls!.runExclusiveSessionAction!(item.id, stage.id, false, '休眠会话交接', work)
          : <T>(work: () => Promise<T> | T) => Promise.resolve(work());
        try {
          await exclusive(async () => {
            const latestItem = store.getWorkItem(item.id);
            const latestStage = store.getStageTask(stage.id);
            if (!latestItem || latestItem.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
            if (!latestStage || latestStage.attempts !== stage.attempts || !deps.cockpit!.executor.isParked(latestStage)) {
              throw new HttpError(409, '会话状态已变化，请刷新后操作');
            }
            const preSession = sessionForWorkItem(deps.cockpit!, latestItem, latestStage);
            userFirst(stage.workItemId);
            const prepared = deps.cockpit!.executor.prepareParkedSwitch(latestStage, switchReq);
            if (!prepared.alreadySwitched) {
              const ok = store.switchParkedSession(latestStage.id, latestStage.attempts, prepared.request, preSession.permissionMode);
              if (!ok) throw new HttpError(409, '会话状态已变化，请刷新后操作');
            }
          });
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
        deps.cockpit.executor.notifySessionChange?.(stage.id);
        return send(res, 202, { accepted: true, pending: false, ...(degradations.length ? { degradations } : {}) });
      }
      let result;
      try {
        userFirst(stage.workItemId);
        result = deps.cockpit.executor.requestSwitch(stage, switchReq);
      } catch (error) { throw new HttpError(409, (error as Error).message); }
      deps.cockpit.executor.notifySessionChange?.(stage.id);
      return send(res, 202, { accepted: true, ...result, ...(degradations.length ? { degradations } : {}) });
    }
    // 带摘要新开会话（NX-04）：走本会话交接的同一条路，目标是当前 Agent 自己、开新的原生会话
    const forkSummary = /^\/api\/v1\/stages\/([^/]+)\/fork-summary$/.exec(path);
    if (forkSummary && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(forkSummary[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以带摘要新开会话');
      if (item.parentWorkItemId) throw new HttpError(409, '协作子会话不支持带摘要新开会话');
      await guardActiveDelegations(item.id, '压缩新建上下文', beforeStoppingChildren);
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      const parkedFork = stage.status === 'needs_attention' && deps.cockpit.executor.isParked(stage);
      if (stage.status !== 'claimed' && !parkedFork) throw new HttpError(409, '会话已经停下，请先接着这次会话再换上下文');
      const parsed = SessionForkSummarySchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      const agentId = stage.agentId ?? item.requestedAgents?.develop;
      const forkAgent = agentId ? deps.cockpit.agents.find(candidate => candidate.id === agentId) : undefined;
      if (!agentId || !forkAgent) throw new HttpError(409, '当前 Agent 未接入驾驶舱');
      let validatedModel: string | undefined;
      let validatedEffort: string | undefined;
      try {
        if (parsed.data.model !== undefined) {
          validatedModel = validateSessionModel(forkAgent.engine, parsed.data.model, deps.cockpit.modelCatalog?.knownAgyModelValues());
        }
        if (parsed.data.effort !== undefined) {
          const currentModel = sessionForWorkItem(deps.cockpit, item, stage).model?.requested;
          const targetModel = normalizeRequestedModel(validatedModel ?? currentModel ?? forkAgent.model);
          const catalog = deps.cockpit.modelCatalog?.catalogForAgent({ engine: forkAgent.engine, model: forkAgent.model, models: forkAgent.models });
          const matchedOpt = targetModel === 'default'
            ? catalog?.options.find(opt => opt.value === 'default')
            : catalog?.options.find(opt => opt.value === targetModel);
          validatedEffort = validateSessionEffort(parsed.data.effort, matchedOpt?.supportedEfforts);
        }
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
      const forkReq = {
        requestId: parsed.data.requestId,
        agentId,
        actor,
        fresh: true,
        ...(validatedModel !== undefined ? { model: validatedModel } : {}),
        ...(validatedEffort !== undefined ? { effort: validatedEffort } : {}),
        ...(parsed.data.note ? { note: parsed.data.note } : {}),
        requestedAt: new Date().toISOString(),
      };
      if (parkedFork) {
        const exclusive = deps.controls?.runExclusiveSessionAction
          ? <T>(work: () => Promise<T> | T) => deps.controls!.runExclusiveSessionAction!(item.id, stage.id, false, '休眠会话带摘要新开', work)
          : <T>(work: () => Promise<T> | T) => Promise.resolve(work());
        try {
          await exclusive(async () => {
            const latestItem = store.getWorkItem(item.id);
            const latestStage = store.getStageTask(stage.id);
            if (!latestItem || latestItem.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
            if (!latestStage || latestStage.attempts !== stage.attempts || !deps.cockpit!.executor.isParked(latestStage)) {
              throw new HttpError(409, '会话状态已变化，请刷新后操作');
            }
            const preSession = sessionForWorkItem(deps.cockpit!, latestItem, latestStage);
            userFirst(stage.workItemId);
            const prepared = deps.cockpit!.executor.prepareParkedSwitch(latestStage, forkReq);
            if (!prepared.alreadySwitched) {
              const ok = store.switchParkedSession(latestStage.id, latestStage.attempts, prepared.request, preSession.permissionMode);
              if (!ok) throw new HttpError(409, '会话状态已变化，请刷新后操作');
            }
          });
        } catch (error) {
          if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
        deps.cockpit.executor.notifySessionChange?.(stage.id);
        return send(res, 202, { accepted: true, pending: false });
      }
      let result;
      try {
        userFirst(stage.workItemId);
        result = deps.cockpit.executor.requestSwitch(stage, forkReq);
      } catch (error) { throw new HttpError(409, (error as Error).message); }
      deps.cockpit.executor.notifySessionChange?.(stage.id);
      return send(res, 202, { accepted: true, ...result });
    }
    const sessionAccept = /^\/api\/v1\/stages\/([^/]+)\/accept$/.exec(path);
    if (sessionAccept && method === 'POST') {
      if (!sessionAcceptDeps) {
        const stage = store.getStageTask(decodeURIComponent(sessionAccept[1]));
        if (!stage) throw new HttpError(404, '阶段不存在');
        throw new HttpError(409, '仅本机驾驶舱会话可以验收');
      }
      try {
        await executeSessionAccept(sessionAcceptDeps, {
          stageId: decodeURIComponent(sessionAccept[1]),
          expectedAttempt: url.searchParams.get('attempt'),
          actor,
          acceptedBy: 'human',
          allowStopActiveDelegations: url.searchParams.get('stopActiveDelegations') === '1',
          beforeStoppingChildren,
          triggerUserFirst: userFirst,
          recordHumanIntervention: true,
        });
      } catch (error) {
        if (error instanceof SessionAcceptError) throw new HttpError(error.status, error.message, error.details);
        throw error;
      }
      return send(res, 202, { accepted: true });
    }
    const permissionMode = /^\/api\/v1\/stages\/([^/]+)\/permission-mode$/.exec(path);
    if (permissionMode && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(permissionMode[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${permissionMode[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以切换权限模式');
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const parsed = PermissionModeSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '权限模式无效');
      const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
      const engine = agent?.engine ?? 'claude-code';
      let mode: CockpitPermissionMode;
      try { mode = normalizePermissionMode(engine, parsed.data.mode); }
      catch (error) { throw new HttpError(400, (error as Error).message); }
      if (auth.kind === 'device') {
        const capCheck = hostIdentity.exceedsRemotePermissionCap(mode);
        if (capCheck.blocked) {
          throwDeviceForbidden(
            `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，不允许切换为 ${mode}`,
            `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，不允许切换为 ${mode}`,
          );
        }
      }
      if (item.parentWorkItemId) {
        const parentItem = store.getWorkItem(item.parentWorkItemId);
        const parentStage = store.listStageTasks(item.parentWorkItemId)[0];
        const rawParentMode = parentItem && parentStage
          ? sessionForWorkItem(deps.cockpit, parentItem, parentStage).permissionMode
          : parentItem?.permissionMode;
        const parentUnified = coerceStoredPermissionMode(rawParentMode);
        const targetUnified = coerceStoredPermissionMode(mode);
        if (capDelegationPermission(targetUnified, parentUnified) !== targetUnified) {
          throw new HttpError(409, '协作子会话权限不能高于主会话当前权限上限');
        }
      }
      try {
        if (!deps.cockpit.executor.setPermissionMode) throw new HttpError(409, '当前本机执行器不支持权限模式切换');
        userFirst(stage.workItemId);
        const change = await deps.cockpit.executor.setPermissionMode(stage, mode, actor);
        if (change.from !== mode) store.recordPermissionModeChange(stage, change.from, mode, change.seq, actor);
        if (!item.parentWorkItemId && delegationCoordinator) {
          await delegationCoordinator.syncChildPermissionsFromParent(item.id, coerceStoredPermissionMode(mode));
        }
      } catch (error) { throw new HttpError(409, (error as Error).message); }
      return send(res, 202, { permissionMode: mode });
    }
    const sessionModel = /^\/api\/v1\/stages\/([^/]+)\/model$/.exec(path);
    if (sessionModel && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(sessionModel[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${sessionModel[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以切换模型');
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const parsed = SessionModelChangeSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '模型名称无效');
      const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
      const engine = agent?.engine ?? 'claude-code';
      let target: string;
      try {
        target = validateSessionModel(engine, parsed.data.model, deps.cockpit.modelCatalog?.knownAgyModelValues());
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
      let targetEffort: string | undefined;
      if (parsed.data.effort !== undefined) {
        try { targetEffort = validateSessionEffort(parsed.data.effort); }
        catch (error) { throw new HttpError(400, (error as Error).message); }
      }
      let targetServiceTier: string | undefined;
      if (parsed.data.serviceTier !== undefined) {
        try { targetServiceTier = validateSessionServiceTier(parsed.data.serviceTier, undefined, { engine }); }
        catch (error) { throw new HttpError(400, (error as Error).message); }
      }
      if (!deps.cockpit.executor.setModel) throw new HttpError(409, '当前本机执行器不支持模型切换');
      try {
        userFirst(stage.workItemId);
        const change = await deps.cockpit.executor.setModel(stage, target, actor, targetEffort, targetServiceTier);
        if (change.from !== change.to) store.recordModelChange(stage, change.from, change.to, change.seq, actor);
        if (change.effortFrom !== undefined && change.effortTo !== undefined && change.effortFrom !== change.effortTo) {
          store.recordEffortChange(stage, change.effortFrom, change.effortTo, change.seq, actor);
        }
        if (change.serviceTierFrom !== undefined && change.serviceTierTo !== undefined && change.serviceTierFrom !== change.serviceTierTo) {
          store.recordServiceTierChange(stage, change.serviceTierFrom, change.serviceTierTo, change.seq, actor);
        }
        return send(res, 202, {
          model: change.to,
          ...(change.effortTo !== undefined ? { effort: change.effortTo } : {}),
          ...(change.serviceTierTo !== undefined ? { serviceTier: change.serviceTierTo } : {}),
          ...(change.appliesNextTurn ? { appliesNextTurn: true } : {}),
          session: sessionForWorkItem(deps.cockpit, item, stage),
        });
      } catch (error) {
        const message = (error as Error).message;
        throw new HttpError(/不支持模型|模型名称格式无效|不支持思考强度|思考强度格式无效|不支持速度档位|不支持加速档位|速度档位格式无效/.test(message) ? 400 : 409, message);
      }
    }
    const sessionEffort = /^\/api\/v1\/stages\/([^/]+)\/effort$/.exec(path);
    if (sessionEffort && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(sessionEffort[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${sessionEffort[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以切换思考强度');
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const parsed = SessionEffortChangeSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '思考强度无效');
      let target: string;
      try { target = validateSessionEffort(parsed.data.effort); }
      catch (error) { throw new HttpError(400, (error as Error).message); }
      if (!deps.cockpit.executor.setEffort) throw new HttpError(409, '当前本机执行器不支持思考强度切换');
      try {
        userFirst(stage.workItemId);
        const change = await deps.cockpit.executor.setEffort(stage, target, actor);
        if (change.from !== change.to) store.recordEffortChange(stage, change.from, change.to, change.seq, actor);
        return send(res, 202, {
          effort: change.to,
          ...(change.appliesNextTurn ? { appliesNextTurn: true } : {}),
          session: sessionForWorkItem(deps.cockpit, item, stage),
        });
      } catch (error) {
        const message = (error as Error).message;
        throw new HttpError(/不支持思考强度|思考强度格式无效/.test(message) ? 400 : 409, message);
      }
    }
    const sessionServiceTier = /^\/api\/v1\/stages\/([^/]+)\/service-tier$/.exec(path);
    if (sessionServiceTier && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(sessionServiceTier[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${sessionServiceTier[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话可以切换速度档位');
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const parsed = SessionServiceTierChangeSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '速度档位无效');
      const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
      const engine = agent?.engine ?? 'claude-code';
      let target: string;
      try { target = validateSessionServiceTier(parsed.data.serviceTier, undefined, { engine }); }
      catch (error) { throw new HttpError(400, (error as Error).message); }
      if (!deps.cockpit.executor.setServiceTier) throw new HttpError(409, '当前本机执行器不支持速度档位切换');
      try {
        userFirst(stage.workItemId);
        const change = await deps.cockpit.executor.setServiceTier(stage, target, actor);
        if (change.from !== change.to) store.recordServiceTierChange(stage, change.from, change.to, change.seq, actor);
        return send(res, 202, {
          serviceTier: change.to,
          ...(change.appliesNextTurn ? { appliesNextTurn: true } : {}),
          session: sessionForWorkItem(deps.cockpit, item, stage),
        });
      } catch (error) {
        const message = (error as Error).message;
        throw new HttpError(/不支持速度档位|不支持加速档位|速度档位格式无效/.test(message) ? 400 : 409, message);
      }
    }
    // 附件（驾驶舱会话）：上传是文件原始字节，文件名放在 X-Attachment-Name（URI 编码）
    if (path === '/api/v1/attachments' && method === 'POST') {
      if (!deps.attachments) throw new HttpError(409, '核心没有启用附件（只有本机驾驶舱支持）');
      const bytes = await readBytes(req, MAX_ATTACHMENT_BYTES);
      let name = '';
      try { name = decodeURIComponent(String(req.headers['x-attachment-name'] ?? '')); } catch { throw new HttpError(400, '文件名编码无效'); }
      try { return send(res, 201, deps.attachments.save(name, String(req.headers['content-type'] ?? ''), bytes)); }
      catch (error) { if (error instanceof AttachmentError) throw new HttpError(error.status, error.message); throw error; }
    }
    const attachment = /^\/api\/v1\/attachments\/([^/]+)$/.exec(path);
    if (attachment && method === 'GET') {
      const id = decodeURIComponent(attachment[1]);
      const meta = deps.attachments?.get(id);
      const content = meta && deps.attachments?.read(id);
      if (!meta || !content) throw new HttpError(404, '附件不存在');
      // 只有识别出的图片按图片类型返回（预览）；其他一律下载，避免在桌面端的 WebView 里被当成页面打开
      res.writeHead(200, { 'content-type': meta.kind === 'image' ? meta.mediaType : 'application/octet-stream', 'content-length': content.length,
        'x-content-type-options': 'nosniff', 'content-disposition': `${meta.kind === 'image' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
        'cache-control': 'private, max-age=86400' });
      return void res.end(content);
    }
    const input = /^\/api\/v1\/stages\/([^/]+)\/input$/.exec(path);
    if (input && method === 'POST') {
      const stageId = decodeURIComponent(input[1]);
      if (!store.getStageTask(stageId)) throw new HttpError(404, `阶段不存在: ${input[1]}`);
      if (!deps.liveInput) throw new HttpError(409, '核心没有打开运行中输入（worker.liveInput）');
      const parsed = StageInputSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      const headerIdem = typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'].trim() : '';
      const clientMessageId = parsed.data.clientMessageId ?? (headerIdem ? headerIdem.slice(0, 128) : undefined);
      const result = await withStageInputLock(stageId, async () => {
        let stage = store.getStageTask(stageId);
        if (!stage) throw new HttpError(404, `阶段不存在: ${input[1]}`);
        let item = store.getWorkItem(stage.workItemId);
        if (auth.kind === 'device' && (item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
          throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
        }
        if (item) assertDevicePermissionCap(item, stage, '发送消息');
        // 幂等去重：客户端回包丢失重试同一 clientMessageId 时返回上次受理结果；
        // 若核心在落盘唤醒/重启文件后、调用 controlWorkItem 前崩溃，按原输入文件补完一次调度，绝不假返回 202 而停留在 needs_attention
        if (clientMessageId && deps.cockpit && typeof deps.cockpit.executor.lookupClientInput === 'function') {
          const existing = deps.cockpit.executor.lookupClientInput(stage.id, clientMessageId, stage);
          if (existing) {
            if (existing.pendingDispatch && item) {
              if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
              if (!deps.controls) throw new HttpError(503, '该核心未启用调度，无法恢复会话');
              try {
                const { mode, attempt } = existing.pendingDispatch;
                const workItemId = item.id;
                await intakeQueue.withExecutionSlot(workItemId, () => deps.controls!.controlWorkItem(workItemId, mode, { stageId, attempt }, actor));
              } catch (error) {
                if (error instanceof IntakeQueueError) throw error;
                if (existing.pendingDispatch.wakeupId) deps.cockpit.executor.cancelWakeup(stage, existing.pendingDispatch.wakeupId);
                if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
                throw new HttpError(409, (error as Error).message);
              }
              deps.cockpit.executor.recordClientInput?.(stage.id, clientMessageId, 0);
            }
            return { seq: existing.seq, deduplicated: true };
          }
        }
        const local = deps.cockpit?.executor;
        let preview: RoutingPreview | undefined;
        if (auth.kind === 'admin' && local && local === deps.liveInput && local.previewRoutingTree
          && performanceEnabled('collaboration') && (parsed.data.deliveryMode ?? 'auto') === 'auto'
          && item?.template === 'session' && !item.parentWorkItemId && item.collaboration?.enabled
          && stage.status === 'claimed' && delegationCoordinator) {
          preview = await local.previewRoutingTree(stage, collaborationPolicySignature(delegationCoordinator.effectivePolicy(item.id)));
          authorize();
          const fresh = store.getStageTask(stageId);
          const current = store.getWorkItem(item.id);
          if (!current || current.archivedAt || current.projectId !== item.projectId
            || !fresh || fresh.status !== stage.status || fresh.attempts !== stage.attempts
            || fresh.controlVersion !== stage.controlVersion || fresh.owner !== stage.owner || fresh.agentId !== stage.agentId) {
            throw new HttpError(409, '会话已变化，请刷新后再发送');
          }
          stage = fresh;
          item = current;
        }
        if (item?.parentWorkItemId && delegationCoordinator) {
          const d = store.getDelegationByChildStage(stage.id);
          const canSupplement = d && (!d.task || (!d.deliveredToParent && !d.task.hold && !d.task.stopping && !d.task.stopped
            && (d.status === 'running' || (d.task.owner === 'user' && (d.status === 'completed' || d.status === 'needs_clarification')))));
          if (!canSupplement) throw new HttpError(409, '当前工作轮不可追加输入');
          const expected = parsed.data.delegation;
          if (d.task && (!clientMessageId || expected?.revision !== d.task.revision || expected.runNo !== d.task.runNo || expected.attemptNo !== d.task.attemptNo))
            throw new HttpError(409, '执行已变化，请刷新后再补充指令');
          delegationCoordinator.validateChild(stage.id, undefined, true);
        }
        // 附件只交给本机驾驶舱会话：Docker / 远端 Worker 读不到核心机器上的文件
        if (parsed.data.attachments?.length && !(deps.cockpit && item?.template === 'session')) throw new HttpError(409, '附件只适用于本机驾驶舱会话');
        const attachments = resolveAttachments(deps.attachments, parsed.data.attachments);
        let intervention: Parameters<typeof store.recordStageInput>[4];
        if (deps.cockpit && item?.template === 'session') {
          const agent = deps.cockpit.agents.find(candidate => candidate.id === item.requestedAgents?.develop);
          const session = sessionForWorkItem(deps.cockpit, item, stage);
          const pendingApproval = session.approvals.some(request => request.status === 'pending');
          const category = ['question', 'waiting'].includes(session.state) || pendingApproval ? 'called' as const : 'proactive' as const;
          const subtype = pendingApproval ? 'tool_approval_followup' : session.state === 'question' ? 'answer_question'
            : session.state === 'waiting' ? 'answer_unspecified' : session.state === 'review' ? 'rework' : 'running_input';
          intervention = { sourceKey: `input:${stage.id}:${stage.attempts}:pending`, projectId: item.projectId, workItemId: item.parentWorkItemId ?? item.id, stageId: stage.id,
            attempt: stage.attempts, agentId: stage.agentId ?? agent?.id, category, subtype, permissionMode: session.permissionMode, actor };
        }
        let resolvedSkills: SkillRef[] = [];
        if (parsed.data.skills?.length) {
          if (!(deps.cockpit && item?.template === 'session')) throw new HttpError(409, '显式 Skill 调用只适用于本机驾驶舱会话');
          const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
          const project = findAnyProject(item.projectId);
          const worktree = deps.cockpit.executor.sessionWorktree?.(stage);
          if (agent && isSessionModelEngine(agent.engine) && deps.cockpit.skillCatalog) {
            resolvedSkills = deps.cockpit.skillCatalog.resolveAllowedSkills({
              engine: agent.engine,
              requested: parsed.data.skills,
              project,
              ...(worktree ? { worktree } : {}),
            });
          }
        }
        // V3 由执行器在用户输入落盘后、启动 relay 前同步记录约束。旧版保留原 HTTP 入口。
        const shouldBeginCollabChain = Boolean(
          deps.cockpit && item?.template === 'session' && !item.parentWorkItemId && item.collaboration?.enabled
          && item.collaboration.version !== 3 && delegationCoordinator,
        );
        if (deps.cockpit && item?.template === 'session' && (deps.cockpit.executor.isParked(stage) || Boolean(deps.cockpit.executor.canWakeResume?.(stage)))) {
          userFirst(stage.workItemId);
          await wakeWithSlot(item, stage, () =>
            deps.cockpit!.executor.queueWakeupInput(stage, parsed.data.body, actor, attachments, resolvedSkills, clientMessageId),
          undefined, actor);
          deps.cockpit.executor.recordClientInput?.(stage.id, clientMessageId, 0);
          if (shouldBeginCollabChain) delegationCoordinator!.beginUserChain(item!.id, parsed.data.body);
          if (item.parentWorkItemId) {
            delegationCoordinator?.onManualChildInput(stage.id, parsed.data.body, clientMessageId);
            const parentStage = store.listStageTasks(item.parentWorkItemId)[0];
            if (parentStage) deps.cockpit.executor.notifySessionChange(parentStage.id);
          }
          if (intervention) intervention.sourceKey = `input:${stage.id}:${stage.attempts}:wakeup-${randomUUID().slice(0, 8)}`;
          const names = attachments.map(attachment => attachment.name).join('、');
          store.recordStageInput(stage, 0, [parsed.data.body, names ? `（附件：${names}）` : ''].filter(Boolean).join('\n'), actor, intervention);
          return { seq: 0 };
        }
        if (deps.cockpit && item?.template === 'session' && Boolean(deps.cockpit.executor.canRestartWithInput?.(stage))) {
          if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
          if (!deps.controls) throw new HttpError(503, '该核心未启用调度，无法重启会话');
          const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
          let wakeupId: string | undefined;
          try {
            userFirst(stage.workItemId);
            await intakeQueue.withExecutionSlot(item.id, () => {
              wakeupId = deps.cockpit!.executor.queueRestartInput(stage, parsed.data.body, actor, agent?.engine ?? 'claude-code', attachments, resolvedSkills, clientMessageId);
              return deps.controls!.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, actor);
            });
          } catch (error) {
            if (wakeupId) deps.cockpit.executor.cancelWakeup(stage, wakeupId);
            if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
            throw new HttpError(409, (error as Error).message);
          }
          deps.cockpit.executor.recordClientInput?.(stage.id, clientMessageId, 0);
          if (shouldBeginCollabChain) delegationCoordinator!.beginUserChain(item!.id, parsed.data.body);
          if (item.parentWorkItemId) delegationCoordinator?.onManualChildInput(stage.id, parsed.data.body, clientMessageId);
          if (intervention) intervention.sourceKey = `input:${stage.id}:${stage.attempts}:restart-${randomUUID().slice(0, 8)}`;
          const names = attachments.map(attachment => attachment.name).join('、');
          store.recordStageInput(stage, 0, [parsed.data.body, names ? `（附件：${names}）` : ''].filter(Boolean).join('\n'), actor, intervention);
          return { seq: 0 };
        }
        const deliveryMode: FollowUpDeliveryMode = parsed.data.deliveryMode ?? 'auto';
        if (followUpCoordinator && deps.cockpit && item?.template === 'session' && !item.parentWorkItemId && deliveryMode !== 'auto') {
          const submitted = await followUpCoordinator.submitInputLocked(stage.id, {
            text: parsed.data.body,
            actor,
            attachments,
            skills: resolvedSkills,
            clientMessageId,
            deliveryMode,
          });
          return submitted;
        }
        let seq: number;
        try {
          userFirst(stage.workItemId);
          seq = await intakeQueue.withExecutionSlot(stage.workItemId, () => preview && local
            ? local.sendInput(stage, parsed.data.body, actor, attachments, resolvedSkills, clientMessageId,
              undefined, undefined, false, { preview })
            : deps.liveInput!.sendInput(
              stage, parsed.data.body, actor, attachments.length ? attachments : undefined,
              resolvedSkills.length ? resolvedSkills : undefined, clientMessageId,
            ));
        } catch (error) {
          if (error instanceof IntakeQueueError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
        deps.cockpit?.executor.recordClientInput?.(stage.id, clientMessageId, seq);
        if (shouldBeginCollabChain) delegationCoordinator!.beginUserChain(item!.id, parsed.data.body);
        if (intervention) intervention.sourceKey = `input:${stage.id}:${stage.attempts}:${seq}`;
        // 事件正文只记文字与附件名；只有附件时用附件名代替正文
        const names = attachments.map(attachment => attachment.name).join('、');
        store.recordStageInput(stage, seq, [parsed.data.body, names ? `（附件：${names}）` : ''].filter(Boolean).join('\n'), actor, intervention);
        if (deps.cockpit && item?.parentWorkItemId) {
          delegationCoordinator?.onManualChildInput(stage.id, parsed.data.body, clientMessageId);
          const parentStage = store.listStageTasks(item.parentWorkItemId)[0];
          if (parentStage) deps.cockpit.executor.notifySessionChange(parentStage.id);
        }
        return { seq };
      });
      return send(res, 202, result);
    }
    // 运行中引导队列管理（MF-01）：编辑 / 撤回 / 立即引导 / 恢复排空
    const stageQueueResumeMatch = /^\/api\/v1\/stages\/([^/]+)\/queue\/resume$/.exec(path);
    if (stageQueueResumeMatch && method === 'POST') {
      const stageId = decodeURIComponent(stageQueueResumeMatch[1]);
      const stage = store.getStageTask(stageId);
      if (!stage) throw new HttpError(404, `阶段不存在: ${stageQueueResumeMatch[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (auth.kind === 'device' && (item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
        throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
      }
      if (!followUpCoordinator || !item || item.template !== 'session') {
        throw new HttpError(409, '仅本机驾驶舱会话支持引导队列');
      }
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      assertDevicePermissionCap(item, stage, '恢复队列');
      const resumed = await followUpCoordinator.resumeQueue(stage.id);
      return send(res, 202, resumed);
    }
    const stageQueueSteerMatch = /^\/api\/v1\/stages\/([^/]+)\/queue\/([^/]+)\/steer$/.exec(path);
    if (stageQueueSteerMatch && method === 'POST') {
      const stageId = decodeURIComponent(stageQueueSteerMatch[1]);
      const queueId = decodeURIComponent(stageQueueSteerMatch[2]);
      const stage = store.getStageTask(stageId);
      if (!stage) throw new HttpError(404, `阶段不存在: ${stageQueueSteerMatch[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (auth.kind === 'device' && (item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
        throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
      }
      if (!followUpCoordinator || !item || item.template !== 'session') {
        throw new HttpError(409, '仅本机驾驶舱会话支持运行中引导');
      }
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      assertDevicePermissionCap(item, stage, '立即引导');
      const rawBody = await readJson(req);
      if (rawBody !== undefined && rawBody !== null && typeof rawBody === 'object' && Object.keys(rawBody as Record<string, unknown>).length > 0) {
        const parsed = StageQueueSteerSchema.safeParse(rawBody);
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '引导参数无效');
      }
      const steered = await followUpCoordinator.steerItem(stage.id, queueId, actor);
      return send(res, 202, steered);
    }
    const stageQueueItemMatch = /^\/api\/v1\/stages\/([^/]+)\/queue\/([^/]+)$/.exec(path);
    if (stageQueueItemMatch && (method === 'PATCH' || method === 'DELETE')) {
      const stageId = decodeURIComponent(stageQueueItemMatch[1]);
      const queueId = decodeURIComponent(stageQueueItemMatch[2]);
      const stage = store.getStageTask(stageId);
      if (!stage) throw new HttpError(404, `阶段不存在: ${stageQueueItemMatch[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (auth.kind === 'device' && (item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
        throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
      }
      if (!followUpCoordinator || !item || item.template !== 'session') {
        throw new HttpError(409, '仅本机驾驶舱会话支持引导队列');
      }
      if (method === 'DELETE') {
        await followUpCoordinator.cancelItem(stage.id, queueId);
        return send(res, 200, { ok: true });
      }
      const parsed = StageQueueUpdateSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '更新队列参数无效');
      const attachments = parsed.data.attachments !== undefined
        ? resolveAttachments(deps.attachments, parsed.data.attachments)
        : undefined;
      let resolvedSkills: SkillRef[] | undefined;
      if (parsed.data.skills !== undefined) {
        resolvedSkills = [];
        if (parsed.data.skills.length && deps.cockpit) {
          const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
          const project = findAnyProject(item.projectId);
          const worktree = deps.cockpit.executor.sessionWorktree?.(stage);
          if (agent && isSessionModelEngine(agent.engine) && deps.cockpit.skillCatalog) {
            resolvedSkills = deps.cockpit.skillCatalog.resolveAllowedSkills({
              engine: agent.engine,
              requested: parsed.data.skills,
              project,
              ...(worktree ? { worktree } : {}),
            });
          }
        }
      }
      const updated = await followUpCoordinator.updateItem(stage.id, queueId, {
        ...(parsed.data.body !== undefined ? { text: parsed.data.body } : {}),
        ...(attachments !== undefined ? { attachments } : {}),
        ...(resolvedSkills !== undefined ? { skills: resolvedSkills } : {}),
        ...(parsed.data.moveToTop !== undefined ? { moveToTop: parsed.data.moveToTop } : {}),
      });
      return send(res, 200, { queued: updated });
    }
    const retryInputMatch = /^\/api\/v1\/stages\/([^/]+)\/retry-input$/.exec(path);
    if (retryInputMatch && method === 'POST') {
      const stageId = decodeURIComponent(retryInputMatch[1]);
      if (!store.getStageTask(stageId)) throw new HttpError(404, `阶段不存在: ${retryInputMatch[1]}`);
      const parsed = StageRetryInputSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '重试参数无效');
      const { attempt, seq: srcSeq, kind, inputId, mode = 'retry', accountId } = parsed.data;
      const result = await withStageInputLock(stageId, async () => {
        const stage = store.getStageTask(stageId);
        if (!stage) throw new HttpError(404, `阶段不存在: ${retryInputMatch[1]}`);
        const item = store.getWorkItem(stage.workItemId);
        if (auth.kind === 'device' && (item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
          throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
        }
        if (!deps.cockpit || !item || item.template !== 'session') throw new HttpError(409, '仅本机驾驶舱会话支持失败消息重试');
        if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再重试');
        assertDevicePermissionCap(item, stage, '重试失败消息');
        if (item.parentWorkItemId && store.getWorkItem(item.parentWorkItemId)?.collaboration?.version === 3)
          throw new HttpError(409, '协作子任务只能从任务控制入口重试或改派');
        if (item.collaboration?.version === 3) await guardActiveDelegations(item.id, '重试主会话');
        const currentView = sessionForWorkItem(deps.cockpit, item, stage);
        if (stage.status === 'ready' || currentView.state === 'running' || currentView.pendingInputs.length > 0) {
          throw new HttpError(409, '会话正在执行或唤醒中，请稍候');
        }
        const matchedRounds = currentView.rounds.filter(round => {
          const src = round.error?.retrySource;
          if (!src || !round.error || round.error.kind === 'user_cancelled') return false;
          if (src.inputId) {
            return Boolean(inputId) && src.inputId === inputId && src.kind === kind;
          }
          if (inputId) return false;
          return src.attempt === attempt && src.seq === srcSeq && src.kind === kind;
        });
        if (matchedRounds.length !== 1) {
          throw new HttpError(409, matchedRounds.length > 1
            ? '存在多条同序号失败消息，请刷新后精确选择要重试的消息'
            : '该失败消息不存在或已重试，请刷新后查看');
        }
        const matchedRound = matchedRounds[0]!;
        const matchedError = matchedRound.error;
        const canonicalSource = matchedError?.retrySource;
        if (!matchedError || !canonicalSource) {
          throw new HttpError(409, '该失败消息不存在或已重试，请刷新后查看');
        }
        if (mode === 'retry') {
          if (!matchedError.retryable || matchedError.hadSideEffects) {
            throw new HttpError(409, '该轮已有工具副作用或包含多条输入，仅支持「继续执行」');
          }
          if (deps.cockpit.executor.isInputRetried(stage.id, canonicalSource)) {
            throw new HttpError(409, '该消息已重试，请勿重复提交');
          }
        }
        const retryPayload = mode === 'continue'
          ? { text: '上一轮因中断未完成，请核对当前工作区现状后继续完成刚才的任务。', attachments: [] as AttachmentMeta[], skills: [] as SkillRef[], goalAction: undefined }
          : (() => {
              try {
                return deps.cockpit!.executor.resolveRetryPayload(stage, item, canonicalSource);
              } catch (error) {
                throw new HttpError(409, (error as Error).message);
              }
            })();
        const agent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
        const engine = agent?.engine ?? 'claude-code';
        let resolvedSkills = retryPayload.skills;
        if (resolvedSkills.length && isSessionModelEngine(engine) && deps.cockpit.skillCatalog) {
          const project = findAnyProject(item.projectId);
          const worktree = deps.cockpit.executor.sessionWorktree?.(stage);
          resolvedSkills = deps.cockpit.skillCatalog.resolveAllowedSkills({
            engine,
            requested: resolvedSkills.map(s => ({ name: s.name, ...(s.scope ? { scope: s.scope } : {}) })),
            project,
            ...(worktree ? { worktree } : {}),
          });
        }
        let prevAccountId = item.accountId;
        let prevAccountPinned = item.accountPinned ?? false;
        let switchedAccount = false;
        let targetAccount: { id: string; label: string } | undefined;
        if (accountId) {
          if (!deps.cockpit.engineAccounts) throw new HttpError(409, '当前核心未启用多账号管理');
          const acct = deps.cockpit.engineAccounts.getAccount(accountId);
          if (!acct || acct.engine !== engine || !acct.enabled) throw new HttpError(409, '目标账号不可用');
          if (deps.cockpit.accountPool && isSessionModelEngine(engine)) {
            const eligible = deps.cockpit.accountPool.pickAccount({
              engine,
              projectId: item.projectId,
              sessionAccountId: acct.id,
              sessionAccountPinned: true,
            });
            if (eligible.kind === 'none') throw new HttpError(409, eligible.reason);
          } else if (acct.status !== 'ready') {
            throw new HttpError(409, `目标账号「${acct.label}」当前未就绪`);
          }
          targetAccount = { id: acct.id, label: acct.label };
          // 先确认旧账号常驻进程已真正停驻，成功后再持久化新账号，绝不留下“配置已切、进程未切”的半提交状态
          if (stage.status === 'claimed') {
            let parkRes;
            try {
              userFirst(stage.workItemId);
              parkRes = await deps.cockpit.executor.parkSession(stage, {
                reason: 'account_changed',
                message: `已切换至账号「${acct.label}」，准备重试`,
              });
            } catch (error) {
              throw new HttpError(409, `切换账号前无法安全停驻原进程：${(error as Error).message}`);
            }
            if (!parkRes.parked) {
              throw new HttpError(409, parkRes.reason ?? '原进程仍在运行，无法安全切换账号，请稍后再试');
            }
            const deadline = Date.now() + 2500;
            while (Date.now() < deadline) {
              const cur = store.getStageTask(stage.id);
              if (cur && cur.status !== 'claimed') break;
              await new Promise(resolve => setTimeout(resolve, 25));
            }
            if (store.getStageTask(stage.id)?.status === 'claimed') {
              throw new HttpError(409, '原进程尚未完成休眠落盘，请稍后重试切号');
            }
          }
          const latestBeforeSwitch = store.getWorkItem(item.id);
          if (latestBeforeSwitch?.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再重试');
          prevAccountId = latestBeforeSwitch?.accountId ?? prevAccountId;
          prevAccountPinned = latestBeforeSwitch?.accountPinned ?? prevAccountPinned;
          userFirst(stage.workItemId);
          store.updateWorkItemAccount(item.id, acct.id, prevAccountPinned);
          switchedAccount = true;
        }
        const rollbackAccount = () => {
          if (!switchedAccount || !targetAccount) return;
          try {
            const current = store.getWorkItem(item.id);
            if (!current || current.accountId !== targetAccount.id || Boolean(current.accountPinned) !== prevAccountPinned) {
              return;
            }
            store.updateWorkItemAccount(item.id, prevAccountId ?? null, prevAccountPinned);
          } catch { /* ignore */ }
        };
        try {
          const latestStage = store.getStageTask(stage.id) ?? stage;
          const latestItem = store.getWorkItem(item.id) ?? item;
          if (latestItem.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再重试');
          userFirst(stage.workItemId);
          const isLive = (await deps.cockpit.executor.liveState(latestStage)).available;
          if (isLive && !switchedAccount) {
            const nextSeq = await intakeQueue.withExecutionSlot(latestItem.id, () => deps.cockpit!.executor.sendInput(
              latestStage,
              retryPayload.text,
              actor,
              retryPayload.attachments,
              resolvedSkills,
              undefined,
              retryPayload.goalAction,
              undefined, true,
            ));
            if (mode === 'retry') deps.cockpit.executor.markInputRetried(latestStage, canonicalSource);
            return { ok: true as const, seq: nextSeq, mode, delivery: 'live' as const };
          }
          if (deps.cockpit.executor.isParked(latestStage) || deps.cockpit.executor.canWakeResume(latestStage)) {
            await wakeWithSlot(latestItem, latestStage, () =>
              deps.cockpit!.executor.queueWakeupInput(
                latestStage,
                retryPayload.text,
                actor,
                retryPayload.attachments,
                resolvedSkills,
                undefined,
                retryPayload.goalAction,
                undefined, true,
              ),
              undefined,
              actor,
            );
            if (mode === 'retry') deps.cockpit.executor.markInputRetried(latestStage, canonicalSource);
            return { ok: true as const, seq: 0, mode, delivery: 'resume' as const };
          }
          if (deps.cockpit.executor.canRestartWithInput(latestStage)) {
            if (!deps.controls) throw new HttpError(503, '该核心未启用调度，无法重启会话');
            let wakeupId: string | undefined;
            try {
              await intakeQueue.withExecutionSlot(latestItem.id, async () => {
                if (canonicalSource.kind !== 'initial' || mode === 'continue') {
                  wakeupId = deps.cockpit!.executor.queueRestartInput(
                    latestStage,
                    retryPayload.text,
                    actor,
                    engine,
                    retryPayload.attachments,
                    resolvedSkills,
                    undefined,
                    retryPayload.goalAction,
                    true,
                  );
                }
                await deps.controls!.controlWorkItem(latestItem.id, 'retry', { stageId: latestStage.id, attempt: latestStage.attempts }, actor);
              });
            } catch (error) {
              if (wakeupId) deps.cockpit.executor.cancelWakeup(latestStage, wakeupId);
              if (error instanceof WorkItemControlError || error instanceof HttpError) throw error;
              throw new HttpError(409, (error as Error).message);
            }
            if (mode === 'retry') deps.cockpit.executor.markInputRetried(latestStage, canonicalSource);
            return { ok: true as const, seq: 0, mode, delivery: 'restart' as const };
          }
          throw new HttpError(409, '当前会话状态暂不支持直接重试，请检查账号或工作区状态');
        } catch (error) {
          rollbackAccount();
          throw error;
        }
      });
      return send(res, 202, result);
    }
    const stageCommand = /^\/api\/v1\/stages\/([^/]+)\/command$/.exec(path);
    if (stageCommand && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(stageCommand[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${stageCommand[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) throw new HttpError(409, '仅本机驾驶舱会话支持原生命令');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const parsed = StageCommandSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '命令请求无效');
      if (!deps.cockpit.executor.runCommand) throw new HttpError(409, '当前执行器不支持原生命令');
      // 派发前先快照会话状态，避免写入 inbox 后 session.state 变为 running 而误判介入分类
      const preAgent = deps.cockpit.agents.find(candidate => candidate.id === (stage.agentId ?? item.requestedAgents?.develop));
      const preSession = sessionForWorkItem(deps.cockpit, item, stage);
      const prePendingApproval = preSession.approvals.some(request => request.status === 'pending');
      const preCategory = ['question', 'waiting'].includes(preSession.state) || prePendingApproval ? 'called' as const : 'proactive' as const;
      const preSubtype = prePendingApproval ? 'tool_approval_followup' : preSession.state === 'question' ? 'answer_question'
        : preSession.state === 'waiting' ? 'answer_unspecified' : preSession.state === 'review' ? 'rework' : 'running_input';
      userFirst(stage.workItemId);
      if (deps.cockpit.executor.isParked(stage) || Boolean(deps.cockpit.executor.canWakeResume?.(stage))) {
        const queued = await wakeWithSlot(
          item,
          stage,
          () => deps.cockpit!.executor.queueWakeupCommand(stage, parsed.data.name, parsed.data.args, actor),
          error => new HttpError(/暂不支持原生命令/.test(error.message) ? 400 : 409, error.message),
          actor,
        );
        if (!queued.isMaintenanceCommand) {
          const cmdBody = parsed.data.args ? `/${parsed.data.name} ${parsed.data.args}` : `/${parsed.data.name}`;
          store.recordStageInput(stage, 0, cmdBody, actor, {
            sourceKey: `input:${stage.id}:${stage.attempts}:wakeup-cmd-${randomUUID().slice(0, 8)}`,
            projectId: item.projectId, workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
            agentId: stage.agentId ?? preAgent?.id, category: preCategory, subtype: preSubtype,
            permissionMode: preSession.permissionMode, actor,
          });
        }
        return send(res, 202, { accepted: true as const, seq: 0, isMaintenanceCommand: queued.isMaintenanceCommand, ...(queued.event ? { event: queued.event } : {}) });
      }
      try {
        const result = await intakeQueue.withExecutionSlot(item.id, () => deps.cockpit!.executor.runCommand!(stage, parsed.data.name, parsed.data.args, actor));
        if (!result.isMaintenanceCommand) {
          const cmdBody = parsed.data.args ? `/${parsed.data.name} ${parsed.data.args}` : `/${parsed.data.name}`;
          store.recordStageInput(stage, result.seq, cmdBody, actor, {
            sourceKey: `input:${stage.id}:${stage.attempts}:${result.seq}`,
            projectId: item.projectId, workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
            agentId: stage.agentId ?? preAgent?.id, category: preCategory, subtype: preSubtype,
            permissionMode: preSession.permissionMode, actor,
          });
        }
        return send(res, 202, result);
      } catch (error) {
        const message = (error as Error).message;
        throw new HttpError(/暂不支持原生命令/.test(message) ? 400 : 409, message);
      }
    }
    // ===== 驾驶舱三引擎自主协作与主从子会话编排接口（CD-03） =====
    if (path.startsWith('/api/v1/intake/')) {
      const handled = await handleIntakeRoute(req, res, method, path, url, {
        stopWorkItem: async (id, reason) => {
          const item = store.getWorkItem(id);
          const stage = store.listStageTasks(id)[0];
          const project = item && findAnyProject(item.projectId);
          if (!deps.cockpit || !deps.controls?.runExclusiveSessionAction || !item || item.template !== 'session'
            || item.parentWorkItemId || !stage || !project || project.managedSource) {
            throw new IntakeQueueError(409, '无法独占停止关联驾驶舱会话', 'CANCEL_STOP_FAILED');
          }
          if (store.listActiveDelegations(id).length) {
            throw new IntakeQueueError(409, '请先在会话中停止活跃协作子任务，再取消队列任务', 'ACTIVE_DELEGATIONS');
          }
          userFirst(item.id);
          await changeSessionArchive(item, stage, project, true, actor, reason);
        },
        queue: intakeQueue,
        webhooks: outboundWebhooks,
        hostMeta: () => ({ hostId: hostIdentity.getHostId(), hostName: hostIdentity.getDisplayName() }),
        isAdmin: auth.kind === 'admin',
        authContext: auth.kind === 'device' ? { kind: 'device', scope: auth.scope } : { kind: 'admin' },
        actor,
        readJson,
        send,
      });
      if (handled) return;
    }

    if (path.startsWith('/api/v1/collaboration/brain')) {
      const handled = await handleCollabBrainRoute(req, res, url, {
        brainStore: collabBrainStore,
        dreamRunner: collabDreamRunner,
        isValidProject: pid => getCockpitProjectSet().has(pid),
        isAdmin: auth.kind === 'admin',
        forbiddenCode: auth.kind === 'device' ? forbiddenCodeForScope(auth.scope) : 'DESKTOP_ONLY',
        modelReflectorAvailable: Boolean(customDreamReflector || toollessTextRunner?.hasConfiguredSupportedAccount()),
        ...(customDreamReflector ? {} : (toollessTextRunner ? { supportedReflectorEngines: toollessTextRunner.supportedEngines() } : {})),
        readJson,
        send,
      });
      if (handled) return;
    }

    if (path === '/api/v1/collaboration/routes' && method === 'GET') {
      if (!delegationCoordinator) throw new HttpError(409, '当前核心未启用本机驾驶舱协作');
      const stageId = url.searchParams.get('stageId');
      const stage = stageId && store.getStageTask(stageId);
      const item = stage && store.getWorkItem(stage.workItemId);
      const project = item ? item.projectId : url.searchParams.get('projectId');
      if (!project || !getCockpitProjectSet().has(project) || (stageId && !item)) throw new HttpError(404, '驾驶舱项目不存在');
      return send(res, 200, { routes: item ? delegationCoordinator.routesForParent(item.id) : delegationCoordinator.routesForProject(project) });
    }
    if (path === '/api/v1/collaboration/defaults') {
      if (!delegationCoordinator) throw new HttpError(409, '当前核心未启用本机驾驶舱协作');
      if (method === 'GET') {
        const projectId = url.searchParams.get('projectId')?.trim() || undefined;
        if (projectId && !getCockpitProjectSet().has(projectId)) {
          throw new HttpError(404, '驾驶舱项目不存在');
        }
        const stored = store.getCollaborationDefault(projectId);
        return send(res, 200, stored ? { policy: stored.policy, scope: stored.scope } : { policy: null, scope: 'none' });
      }
      if (method === 'PUT') {
        const parsed = CollaborationDefaultUpdateSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '默认协作策略无效');
        const { scope = 'global', projectId, allowedAgentIds, ...policyFields } = parsed.data;
        if (scope === 'project' && (!projectId || !getCockpitProjectSet().has(projectId))) {
          throw new HttpError(400, '项目级默认策略需要有效的驾驶舱项目');
        }
        const saved = store.saveCollaborationDefault(
          { ...policyFields, version: 3, ...(allowedAgentIds !== undefined ? { allowedAgentIds: allowedAgentIds ?? undefined } : {}) },
          { scope, projectId, actor },
        );
        return send(res, 200, { policy: saved, scope });
      }
      throw new HttpError(405, '不支持的请求方法');
    }

    const stageCollabMatch = /^\/api\/v1\/stages\/([^/]+)\/collaboration(?:\/(pause|extend-limit|dismiss|plan-decision))?$/.exec(path);
    if (stageCollabMatch) {
      if (!deps.cockpit || !delegationCoordinator) throw new HttpError(409, '当前核心未启用本机驾驶舱协作');
      const stage = store.getStageTask(decodeURIComponent(stageCollabMatch[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!item || item.template !== 'session' || item.parentWorkItemId || !getCockpitProjectSet().has(item.projectId)) {
        throw new HttpError(409, '仅本机驾驶舱主会话支持协作配置');
      }
      const sub = stageCollabMatch[2];
      if (!sub && method === 'PATCH') {
        const parsed = StageCollaborationPatchSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '协作配置无效');
        if (auth.kind === 'device' && auth.scope === 'mobile_cockpit' && intakeQueue.getItemByWorkItemId(item.id)) {
          const current = store.getWorkItem(item.id)?.collaboration;
          if (!current) throw new IntakeQueueError(409, '无法确认值守会话的当前协作策略');
          assertMobileIntakeSessionPatch(parsed.data, current);
        }
        // 在 body 解析完成后于 SQLite 事务内重新读取并原子合并增量字段，避免并发 PATCH 互相覆盖
        userFirst(item.id);
        const { previous: current, policy: nextPolicy } = store.patchWorkItemCollaboration(item.id, parsed.data, actor);
        if (nextPolicy.enabled && !current.enabled) {
          const liveEnv = deps.cockpit.executor.hasLiveCollaborationEnv(stage);
          if (liveEnv.live && !liveEnv.hasEnv) {
            try { await deps.cockpit.executor.parkSession(stage, { reason: 'config_changed', deferIfBusy: true }); } catch { /* best-effort */ }
          }
        }
        deps.cockpit.executor.notifySessionChange(stage.id);
        return send(res, 200, { collaboration: delegationCoordinator.buildCollaborationState(item.id) });
      }
      if (sub === 'pause' && method === 'POST') {
        const parsed = StageCollaborationPauseSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
        userFirst(item.id);
        const collaboration = await delegationCoordinator.setAutoResumePaused(item.id, parsed.data.paused);
        return send(res, 200, { collaboration });
      }
      if (sub === 'extend-limit' && method === 'POST') {
        const raw = req.headers['content-length'] === '0' || !req.headers['content-type'] ? {} : await readJson(req);
        const parsed = StageCollaborationExtendSchema.safeParse(raw);
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
        userFirst(item.id);
        const collaboration = await delegationCoordinator.extendChainLimit(item.id, parsed.data.delta, parsed.data.resumeNow ?? true);
        return send(res, 200, { collaboration });
      }
      if (sub === 'dismiss' && method === 'POST') {
        const raw = req.headers['content-length'] === '0' || !req.headers['content-type'] ? {} : await readJson(req);
        const parsed = StageCollaborationDismissSchema.safeParse(raw);
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
        userFirst(item.id);
        const collaboration = await delegationCoordinator.dismissCollaborationBlock(item.id, parsed.data, actor);
        return send(res, 200, { collaboration });
      }
      if (sub === 'plan-decision' && method === 'POST') {
        const parsed = StageCollaborationPlanDecisionSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '方案审批参数无效');
        if (parsed.data.action !== 'reject') {
          assertDevicePermissionCap(item, stage, '审批执行方案');
        }
        // A plain approval keeps the existing agreement. A correction or new answers change it.
        if (parsed.data.action !== 'approve' || parsed.data.note || Object.keys(parsed.data.answers ?? {}).length)
          userFirst(item.id);
        const collaboration = await delegationCoordinator.decidePlan(item.id, parsed.data, actor);
        return send(res, 200, { collaboration });
      }
      throw new HttpError(405, '不支持的请求方法');
    }

    const stageDelegationsMatch = /^\/api\/v1\/stages\/([^/]+)\/delegations(?:\/(dispatch))?$/.exec(path);
    if (stageDelegationsMatch) {
      if (!deps.cockpit || !delegationCoordinator) throw new HttpError(409, '当前核心未启用本机驾驶舱协作');
      const stage = store.getStageTask(decodeURIComponent(stageDelegationsMatch[1]));
      if (!stage) throw new HttpError(404, '阶段不存在');
      const item = store.getWorkItem(stage.workItemId);
      if (!item || item.template !== 'session') throw new HttpError(409, '仅本机驾驶舱会话支持协作查询');
      const sub = stageDelegationsMatch[2];
      if (!sub && method === 'GET') {
        return send(res, 200, { collaboration: delegationCoordinator.buildCollaborationState(item.id) });
      }
      if (sub === 'dispatch' && method === 'POST') {
        if (item.parentWorkItemId || !getCockpitProjectSet().has(item.projectId)) {
          throw new HttpError(409, '仅本机驾驶舱主会话支持补派协作校验');
        }
        const raw = req.headers['content-length'] === '0' || !req.headers['content-type'] ? {} : await readJson(req);
        const parsed = StageDelegationDispatchSchema.safeParse(raw);
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '补派协作参数无效');
        userFirst(item.id);
        const result = await delegationCoordinator.dispatchManualDelegations(item.id, parsed.data);
        return send(res, 201, result);
      }
      throw new HttpError(405, '不支持的请求方法');
    }

    const delegationMatch = /^\/api\/v1\/delegations\/([^/]+)(?:\/(cancel|reassign|diff|start-approval|control))?$/.exec(path);
    if (delegationMatch) {
      if (!deps.cockpit || !delegationCoordinator) throw new HttpError(409, '当前核心未启用本机驾驶舱协作');
      const delegationId = decodeURIComponent(delegationMatch[1]);
      const action = delegationMatch[2];
      const delegation = store.getDelegation(delegationId);
      if (!delegation) throw new HttpError(404, `协作子任务不存在：${delegationId}`);
      if (auth.kind === 'device') {
        const parentItem = store.getWorkItem(delegation.parentWorkItemId, { includeDeleted: true });
        if (!parentItem || parentItem.template !== 'session' || !isCockpitProjectIncludingHidden(parentItem.projectId)) {
          throwDeviceForbidden('移动端仅允许访问本机驾驶舱协作子任务', '远端桌面仅允许访问本机驾驶舱协作子任务');
        }
      }
      if (!action && method === 'GET') {
        const childItem = store.getWorkItem(delegation.childWorkItemId, { includeDeleted: true });
        const childStage = store.getStageTask(delegation.childStageId);
        if (!childItem || !childStage) throw new HttpError(404, '协作子会话记录不存在');
        const built = buildCockpitSessionItem(deps.cockpit, childItem, childStage, {
          summary: false,
          limit: 50,
          includeChangeStatus: false,
        });
        const chainSummary = delegationCoordinator.buildChainSummary(delegation.parentWorkItemId, delegation.chainId);
        return send(res, 200, {
          delegation,
          ...built.item,
          ...(chainSummary ? { chainSummary } : {}),
          ...(delegation.task ? {
            attempts: store.delegationHistory(delegationId), controls: store.controlLog(delegationId),
          } : {}),
        });
      }
      if (action === 'control' && method === 'POST') {
        const parsed = TaskCommandSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '干预参数无效');
        if (parsed.data.action !== 'approve' || parsed.data.reason) userFirst(delegation.parentWorkItemId);
        const updated = await delegationCoordinator.control(delegationId, parsed.data, actor);
        return send(res, 200, { delegation: updated, collaboration: delegationCoordinator.buildCollaborationState(delegation.parentWorkItemId) });
      }
      if (delegation.task && method === 'POST') throw new HttpError(409, '此任务需要带控制版本的操作，请升级客户端');
      if (action === 'cancel' && method === 'POST') {
        const raw = req.headers['content-length'] === '0' || !req.headers['content-type'] ? {} : await readJson(req);
        const parsed = DelegationCancelSchema.safeParse(raw);
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '取消请求无效');
        userFirst(delegation.parentWorkItemId);
        const updated = await delegationCoordinator.cancelDelegation(delegationId, parsed.data.reason);
        return send(res, 200, { delegation: updated, collaboration: delegationCoordinator.buildCollaborationState(delegation.parentWorkItemId) });
      }
      if (action === 'start-approval' && method === 'POST') {
        const parsed = DelegationStartApprovalSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '可写委派审批参数无效');
        if (!parsed.data.allow || parsed.data.reason) userFirst(delegation.parentWorkItemId);
        const updated = await delegationCoordinator.resolveStartApproval(delegationId, parsed.data.allow, parsed.data.reason, actor);
        return send(res, 200, { delegation: updated, collaboration: delegationCoordinator.buildCollaborationState(delegation.parentWorkItemId) });
      }
      if (action === 'reassign' && method === 'POST') {
        const parsed = DelegationReassignSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '改派请求无效');
        userFirst(delegation.parentWorkItemId);
        const reassigned = await delegationCoordinator.reassignDelegation(delegationId, parsed.data.targetAgentId, parsed.data.targetModel, parsed.data.targetEffort);
        return send(res, 200, { delegation: reassigned, collaboration: delegationCoordinator.buildCollaborationState(delegation.parentWorkItemId) });
      }
      if (action === 'diff' && method === 'GET') {
        const parentStage = store.getStageTask(delegation.parentStageId);
        const ws = parentStage ? deps.cockpit.executor.workspaceContextForWorkItem(parentStage) : undefined;
        if (!ws?.worktree) throw new HttpError(404, '无法定位协作子任务工作区');
        const selectedFile = url.searchParams.get('file') ?? undefined;
        return send(res, 200, deps.cockpit.executor.delegationDiff(ws.worktree, delegation.beforeTree ?? '', delegation.afterTree ?? '', selectedFile));
      }
      throw new HttpError(405, '不支持的请求方法');
    }

    const stageGoal = /^\/api\/v1\/stages\/([^/]+)\/goal(?:\/(pause|resume))?$/.exec(path);
    if (stageGoal && (method === 'POST' || (method === 'DELETE' && !stageGoal[2]))) {
      const stage = store.getStageTask(decodeURIComponent(stageGoal[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${stageGoal[1]}`);
      const item = store.getWorkItem(stage.workItemId);
      if (!deps.cockpit || item?.template !== 'session' || !getCockpitProjectSet().has(item.projectId)) {
        throw new HttpError(409, '仅本机驾驶舱会话支持原生目标模式');
      }
      if (item.parentWorkItemId) {
        throw new HttpError(409, '协作子会话不支持开启原生目标模式');
      }
      if (item.archivedAt) throw new HttpError(409, '会话已归档，请先取消归档后再操作');
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      const action = stageGoal[2];
      if (method === 'POST' && action !== 'pause') {
        assertDevicePermissionCap(item, stage, '启动或恢复目标模式');
      }
      if (item.collaboration?.version === 3 && method === 'POST' && action !== 'pause') await guardActiveDelegations(item.id, '启动目标');
      const mapGoalError = (error: Error) => new HttpError(
        /不能为空|不支持设置 token 预算|不支持暂停目标|不支持恢复目标|不支持原生目标模式/.test(error.message) ? 400 : 409,
        error.message,
      );

      if (method === 'POST' && !action) {
        const parsed = StageGoalSetSchema.safeParse(await readJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '目标设置参数无效');
        if (typeof deps.cockpit.executor.setGoal !== 'function') throw new HttpError(409, '当前执行器不支持目标模式');
        userFirst(stage.workItemId);
        if (deps.cockpit.executor.isParked(stage) || Boolean(deps.cockpit.executor.canWakeResume?.(stage))) {
          const queued = await wakeWithSlot(
            item,
            stage,
            () => deps.cockpit!.executor.queueWakeupGoal(stage, {
              kind: 'set',
              objective: parsed.data.objective,
              ...(parsed.data.tokenBudget !== undefined ? { tokenBudget: parsed.data.tokenBudget } : {}),
            }, actor),
            mapGoalError,
            actor,
          );
          const { wakeupId: _wakeupId, ...publicQueued } = queued;
          return send(res, 202, publicQueued);
        }
        try {
          const result = await intakeQueue.withExecutionSlot(item.id, () => deps.cockpit!.executor.setGoal!(stage, parsed.data, actor));
          return send(res, 202, result);
        } catch (error) {
          throw mapGoalError(error as Error);
        }
      }

      if (method === 'POST' && action === 'pause') {
        if (typeof deps.cockpit.executor.pauseGoal !== 'function') throw new HttpError(409, '当前执行器不支持暂停目标');
        try {
          userFirst(stage.workItemId);
          const result = await deps.cockpit.executor.pauseGoal(stage, actor);
          return send(res, 202, result);
        } catch (error) {
          throw mapGoalError(error as Error);
        }
      }

      if (method === 'POST' && action === 'resume') {
        const parsed = StageGoalResumeSchema.safeParse(await readOptionalJson(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '恢复目标参数无效');
        if (typeof deps.cockpit.executor.resumeGoal !== 'function') throw new HttpError(409, '当前执行器不支持恢复目标');
        userFirst(stage.workItemId);
        if (deps.cockpit.executor.isParked(stage) || Boolean(deps.cockpit.executor.canWakeResume?.(stage))) {
          const queued = await wakeWithSlot(
            item,
            stage,
            () => deps.cockpit!.executor.queueWakeupGoal(stage, {
              kind: 'resume',
              ...(parsed.data.tokenBudget !== undefined ? { tokenBudget: parsed.data.tokenBudget } : {}),
            }, actor),
            mapGoalError,
            actor,
          );
          const { wakeupId: _wakeupId, ...publicQueued } = queued;
          return send(res, 202, publicQueued);
        }
        try {
          const result = await intakeQueue.withExecutionSlot(item.id, () => deps.cockpit!.executor.resumeGoal!(stage, parsed.data, actor));
          return send(res, 202, result);
        } catch (error) {
          throw mapGoalError(error as Error);
        }
      }

      // DELETE /api/v1/stages/:id/goal
      const parsedBody = StageGoalClearSchema.safeParse(await readOptionalJson(req));
      if (!parsedBody.success) throw new HttpError(400, parsedBody.error.issues[0]?.message ?? '解除目标参数无效');
      const queryConfirm = url.searchParams.get('confirmInterrupt');
      const confirmInterrupt = parsedBody.data.confirmInterrupt ?? (queryConfirm === 'true' || queryConfirm === '1');
      if (typeof deps.cockpit.executor.clearGoal !== 'function') throw new HttpError(409, '当前执行器不支持解除目标');
      userFirst(stage.workItemId);
      if (deps.cockpit.executor.isParked(stage) || Boolean(deps.cockpit.executor.canWakeResume?.(stage))) {
        if (deps.cockpit.executor.tryClearParkedGoalLocally?.(stage)) {
          return send(res, 202, { ok: true });
        }
        const queued = await wakeWithSlot(
          item,
          stage,
          () => deps.cockpit!.executor.queueWakeupGoal(stage, { kind: 'clear' }, actor),
          mapGoalError,
          actor,
        );
        const { wakeupId: _wakeupId, ...publicQueued } = queued;
        return send(res, 202, publicQueued);
      }
      try {
        const result = await deps.cockpit.executor.clearGoal(stage, { confirmInterrupt }, actor);
        return send(res, result.requiresConfirmation ? 200 : 202, result);
      } catch (error) {
        throw mapGoalError(error as Error);
      }
    }
    // 直接接管 / 打断这一步 / 交还（PC-07 第二片）：接管期间总管只旁观，交还前核对基线
    const stageControl = /^\/api\/v1\/stages\/([^/]+)\/(takeover|interrupt|handback)$/.exec(path);
    if (stageControl && method === 'POST') {
      const stage = store.getStageTask(decodeURIComponent(stageControl[1]));
      if (!stage) throw new HttpError(404, `阶段不存在: ${stageControl[1]}`);
      if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
      if (!deps.liveInput) throw new HttpError(409, TAKEOVER_UNAVAILABLE);
      const live = deps.liveInput;
      if (stageControl[2] === 'takeover') {
        const state = await live.liveState(stage);
        if (!state.available) throw new HttpError(409, state.reason ?? '这次执行不能接管');
        userFirst(stage.workItemId);
        const held = store.takeOver(stage.id, stage.attempts, ADMIN_ACTOR);
        // 先记下接管再写标记：标记写不进（执行刚好结束输入）时撤回接管并说明
        try { await live.takeOver(held, ADMIN_ACTOR); }
        catch (error) {
          store.endTakeover(stage.id, stage.attempts, ADMIN_ACTOR, 'cancelled', { reason: (error as Error).message });
          throw new HttpError(409, (error as Error).message);
        }
        return send(res, 200, { stageTask: held });
      }
      const controlItem = store.getWorkItem(stage.workItemId);
      if (auth.kind === 'device' && (controlItem?.template !== 'session' || !isCockpitProjectIncludingHidden(controlItem.projectId))) {
        throwDeviceForbidden('移动端仅允许操作本机驾驶舱会话', '远端桌面仅允许操作本机驾驶舱会话');
      }
      const ownerTakeoverAllowed = controlItem?.template === 'session'
        ? Boolean(stage.takeover?.by && isOwnerActor(stage.takeover.by) && isOwnerActor(actor))
        : stage.takeover?.by === ADMIN_ACTOR;
      if (!ownerTakeoverAllowed) throw new HttpError(409, stage.takeover ? `这次执行由 ${stage.takeover.by} 接管` : '这次执行没有被接管，先接管再打断或交还');
      userFirst(stage.workItemId);
      if (stageControl[2] === 'interrupt') {
        const item = controlItem;
        // Q12：父会话被打断时级联取消所有活跃协作子任务
        if (delegationCoordinator && item && !item.parentWorkItemId) {
          await delegationCoordinator.cancelActiveDelegationsForParent(item.id, '父会话被打断，级联取消子任务');
        }
        if (followUpCoordinator && item?.template === 'session') {
          await followUpCoordinator.onManualInterrupt(stage.id);
        }
        let seq: number;
        try { seq = await live.interrupt(stage, actor); }
        catch (error) { throw new HttpError(409, (error as Error).message); }
        let intervention: Parameters<typeof store.recordTakeoverInterrupt>[3];
        if (deps.cockpit && item?.template === 'session') {
          const agent = deps.cockpit.agents.find(candidate => candidate.id === item.requestedAgents?.develop);
          const session = sessionForWorkItem(deps.cockpit, item, stage);
          intervention = { sourceKey: `interrupt:${stage.id}:${stage.attempts}:${seq}`, projectId: item.projectId, workItemId: item.id, stageId: stage.id,
            attempt: stage.attempts, agentId: stage.agentId ?? agent?.id, category: 'proactive', subtype: 'interrupt', permissionMode: session.permissionMode, actor };
        }
        store.recordTakeoverInterrupt(stage, seq, actor, intervention);
        return send(res, 202, { seq });
      }
      let snapshot: TakeoverSnapshot;
      try { snapshot = await live.handBack(stage); }
      catch (error) { throw new HttpError(409, (error as Error).message); }
      return send(res, 200, { stageTask: store.endTakeover(stage.id, stage.attempts, actor, 'handed_back', { snapshot }), snapshot });
    }
    // 工具审批（PC-07 第三片）：接管期间白名单外的工具调用由接管的人允许这一次或拒绝
    const approval = /^\/api\/v1\/stages\/([^/]+)\/approvals\/([^/]+)$/.exec(path);
    if (approval && method === 'POST') {
      const stageId = decodeURIComponent(approval[1]);
      const requestId = decodeURIComponent(approval[2]);
      if (!store.getStageTask(stageId)) throw new HttpError(404, `阶段不存在: ${approval[1]}`);
      if (!deps.liveInput) throw new HttpError(409, TAKEOVER_UNAVAILABLE);
      const parsed = StageApprovalDecisionSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? '请求无效');
      const result = await withStageInputLock(stageId, async () => {
        const stage = store.getStageTask(stageId);
        if (!stage) throw new HttpError(404, `阶段不存在: ${approval[1]}`);
        if (String(stage.attempts) !== url.searchParams.get('attempt')) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
        const item = store.getWorkItem(stage.workItemId);
        if (item?.archivedAt) throw new HttpError(409, '会话已归档，不能审批');
        if (auth.kind === 'device' && (item?.template !== 'session' || !isCockpitProjectIncludingHidden(item.projectId))) {
          throwDeviceForbidden('移动端仅允许审批本机驾驶舱工具请求', '远端桌面仅允许审批本机驾驶舱工具请求');
        }
        if (deps.cockpit && item?.template === 'session') {
          if (deps.cockpit.executor.isSessionLeaving?.(stage) || deps.cockpit.executor.hasExternalProcessForStage?.(stage)) {
            throw new HttpError(409, '当前会话正在交接、已结束或被外部终端占用');
          }
        }
        const ownerApprovalAllowed = item?.template === 'session'
          ? Boolean(stage.takeover?.by && isOwnerActor(stage.takeover.by) && isOwnerActor(actor))
          : stage.takeover?.by === ADMIN_ACTOR;
        if (!ownerApprovalAllowed) throw new HttpError(409, stage.takeover ? `这次执行由 ${stage.takeover.by} 接管` : '只有接管之后才能审批');
        const allowed = parsed.data.decision === 'allow';
        const slotOwnerId = item?.parentWorkItemId ?? stage.workItemId;
        let decided: { seq: number; request: ApprovalView };
        try {
          decided = await intakeQueue.withExecutionSlot(slotOwnerId, () => deps.liveInput!.decide(
            stage, requestId, allowed, actor, parsed.data.message, parsed.data.answers,
          ));
        } catch (error) {
          if (error instanceof IntakeQueueError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
        let intervention: Parameters<typeof store.recordApproval>[3];
        if (deps.cockpit && item?.template === 'session') {
          const agent = deps.cockpit.agents.find(candidate => candidate.id === item.requestedAgents?.develop);
          const session = sessionForWorkItem(deps.cockpit, item, stage);
          const isChild = Boolean(item.parentWorkItemId);
          const parentStage = isChild ? store.listStageTasks(item.parentWorkItemId!)[0] : undefined;
          const subtype = isChild
            ? (decided.request.questions?.length ? 'delegation_question' : 'delegation_approval')
            : 'tool_approval';
          intervention = {
            sourceKey: `approval:${stage.id}:${stage.attempts}:${decided.request.id}`,
            projectId: item.projectId,
            workItemId: item.parentWorkItemId ?? item.id,
            stageId: parentStage?.id ?? stage.id,
            attempt: parentStage?.attempts ?? stage.attempts,
            agentId: stage.agentId ?? agent?.id,
            category: 'called',
            subtype,
            permissionMode: session.permissionMode,
            actor,
            ...(!allowed && parsed.data.message?.trim() ? { reason: parsed.data.message.trim() } : {}),
          };
        }
        store.recordApproval(stage, { requestId: decided.request.id, tool: decided.request.tool, detail: decided.request.detail, scope: decided.request.scope, allowed, inputSeq: decided.seq }, actor, intervention);
        if (deps.cockpit && item?.parentWorkItemId) {
          const parentStage = store.listStageTasks(item.parentWorkItemId)[0];
          if (parentStage) deps.cockpit.executor.notifySessionChange(parentStage.id, { immediate: true });
        }
        return { seq: decided.seq, approval: decided.request };
      });
      return send(res, 202, result);
    }

    if (path === '/api/v1/events' && method === 'GET') {
      return streamEvents(
        req, res, url, deps, auth, isCockpitProjectIncludingHidden,
        projectId => Boolean(stewardCompanion?.isDeviceAllowedForProject(auth, projectId)),
      );
    }
    if (path === '/api/v1/work-items') {
      if (method === 'GET') {
        return send(res, 200, { workItems: store.listWorkItems(url.searchParams.get('projectId') ?? undefined) });
      }
      if (method === 'POST') {
        const parsed = NewWorkItemSchema.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new HttpError(400, parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；'));
        }
        if (!activeProjectIds().has(parsed.data.projectId)) throw new HttpError(400, `项目未配置: ${parsed.data.projectId}`);
        const { agents: requestedAgents, attachments: attachmentIds, skills: requestedSkills, ...input } = parsed.data;
        if (auth.kind === 'device' && input.template !== 'session') {
          throwDeviceForbidden('移动端仅允许创建本机驾驶舱会话（template: session）', '远端桌面仅允许创建本机驾驶舱会话（template: session）');
        }
        if (attachmentIds?.length && input.template !== 'session') throw new HttpError(400, '附件只适用于本机驾驶舱会话');
        if (requestedSkills?.length && input.template !== 'session') throw new HttpError(400, '显式 Skill 调用只适用于本机驾驶舱会话');
        const attachments = resolveAttachments(deps.attachments, attachmentIds);
        let validatedSkills: SkillRef[] = [];
        if (input.template === 'session') {
          if (!deps.cockpit || !getCockpitProjectSet().has(input.projectId)) throw new HttpError(400, '会话模板需要本机驾驶舱项目');
          if (input.machineId) throw new HttpError(400, '驾驶舱会话在本机执行，不绑定远端机器');
          if (!deps.cockpit.agents.some(agent => agent.id === requestedAgents?.develop)) throw new HttpError(400, '请选择已接入驾驶舱的 Agent');
          if (!cockpitAgentProjects(requestedAgents!.develop!).includes(input.projectId)) throw new HttpError(400, `Agent ${requestedAgents!.develop} 不能用于项目 ${input.projectId}`);
          const selectedAgent = deps.cockpit.agents.find(agent => agent.id === requestedAgents?.develop)!;
          const project = findActiveProject(input.projectId)!;
          const workspaceMode = input.workspaceMode ?? 'local';
          if (workspaceMode === 'local' && input.workspaceBaseRef) {
            throw new HttpError(400, '本地模式无需指定 Worktree 基准分支');
          }
          const gitInfo = typeof deps.cockpit.executor.inspectProjectGit === 'function'
            ? deps.cockpit.executor.inspectProjectGit(project.workspaceDir)
            : undefined;
          if (gitInfo && gitInfo.pathExists === false) {
            throw new HttpError(400, '项目本地目录不存在，请先重新定位文件夹后再新建会话');
          }
          if (workspaceMode === 'worktree') {
            if (gitInfo && !gitInfo.isGitRepo) throw new HttpError(400, '当前项目目录不是 Git 仓库，仅支持本地模式');
            if (input.workspaceBaseRef) {
              try { deps.cockpit.executor.validateBaseRef?.(project.workspaceDir, input.workspaceBaseRef); }
              catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
            } else if (gitInfo && !gitInfo.headSha) {
              throw new HttpError(400, '项目仓库还没有任何提交，请先提交一次或使用本地模式');
            }
          }
          input.workspaceMode = workspaceMode;
          if (requestedSkills?.length && deps.cockpit.skillCatalog && isSessionModelEngine(selectedAgent.engine)) {
            validatedSkills = deps.cockpit.skillCatalog.resolveAllowedSkills({
              engine: selectedAgent.engine,
              requested: requestedSkills,
              project,
            });
          }
          if (input.goalMode?.enabled) {
            if (input.goalMode.tokenBudget !== undefined && input.goalMode.tokenBudget !== null && selectedAgent.engine !== 'codex') {
              throw new HttpError(400, '仅 Codex 支持设置目标 token 预算上限');
            }
          }
          try {
            const explicitPermission = input.permissionMode !== undefined;
            const resolvedPerm = normalizePermissionMode(selectedAgent.engine, input.permissionMode ?? selectedAgent.permissionMode ?? 'auto');
            if (auth.kind === 'device') {
              const capCheck = hostIdentity.exceedsRemotePermissionCap(resolvedPerm);
              if (capCheck.blocked) {
                if (explicitPermission) {
                  throwDeviceForbidden(
                    `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，不允许以 ${resolvedPerm} 创建会话`,
                    `目标 Mac 已将远端权限上限锁定为 ${capCheck.cap}，不允许以 ${resolvedPerm} 创建会话`,
                  );
                }
                input.permissionMode = hostIdentity.capRemotePermissionMode(resolvedPerm);
              } else {
                input.permissionMode = resolvedPerm;
              }
            } else {
              input.permissionMode = resolvedPerm;
            }
            if (input.model !== undefined) {
              input.model = validateSessionModel(selectedAgent.engine, input.model, deps.cockpit.modelCatalog?.knownAgyModelValues());
            }
            if (input.effort !== undefined) {
              const targetModel = normalizeRequestedModel(input.model ?? selectedAgent.model);
              const catalog = deps.cockpit.modelCatalog?.catalogForAgent({ engine: selectedAgent.engine, model: selectedAgent.model, models: selectedAgent.models });
              const matchedOpt = catalog?.options.find(opt => opt.value === targetModel) ?? catalog?.options.find(opt => opt.value === 'default');
              input.effort = validateSessionEffort(input.effort, matchedOpt?.supportedEfforts);
            }
            if (input.serviceTier !== undefined) {
              const targetModel = normalizeRequestedModel(input.model ?? selectedAgent.model);
              const catalog = deps.cockpit.modelCatalog?.catalogForAgent({ engine: selectedAgent.engine, model: selectedAgent.model, models: selectedAgent.models });
              const matchedOpt = catalog?.options.find(opt => opt.value === targetModel)
                ?? (targetModel === 'default' ? catalog?.options.find(opt => opt.value === 'default') : undefined);
              input.serviceTier = validateSessionServiceTier(input.serviceTier, matchedOpt?.serviceTiers, {
                engine: selectedAgent.engine,
                knownModel: Boolean(matchedOpt),
              });
            }
          }
          catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
        } else {
          if (input.permissionMode) throw new HttpError(400, '权限模式仅适用于本机驾驶舱会话');
          if (input.model !== undefined) throw new HttpError(400, '启动模型仅适用于本机驾驶舱会话');
          if (input.effort !== undefined) throw new HttpError(400, '思考强度仅适用于本机驾驶舱会话');
          if (input.serviceTier !== undefined) throw new HttpError(400, '速度档位仅适用于本机驾驶舱会话');
          if (input.workspaceMode !== undefined || input.workspaceBaseRef !== undefined) throw new HttpError(400, '工作区模式仅适用于本机驾驶舱会话');
          if (input.goalMode !== undefined) throw new HttpError(400, '目标模式仅适用于本机驾驶舱会话');
          if (input.collaboration !== undefined) throw new HttpError(400, '自主协作仅适用于本机驾驶舱会话');
        }
        if (input.machineId) {
          throw new HttpError(400, '远端机器执行已随工厂模式移除，请在当前核心本机执行');
        }
        if (requestedAgents && Object.keys(requestedAgents).length) {
          if (!deps.controls) throw new HttpError(503, '该核心未启用调度，不能指定执行 Agent');
          const reason = deps.controls.requestedAgentsReason(input.projectId, requestedAgents);
          if (reason) throw new HttpError(400, reason);
        }
        const inheritedCollaboration = input.template === 'session'
          && !input.collaboration
          && delegationCoordinator
          ? (() => {
              const def = store.getCollaborationDefault(input.projectId);
              return def ? toCollaborationDefaultInput(def.policy) : undefined;
            })()
          : undefined;
        const sessionOrigin: WorkItem['sessionOrigin'] = input.template === 'session'
          ? (auth.kind === 'admin' && localRequest ? 'local_admin' : auth.kind === 'device' ? 'device' : 'remote_admin')
          : undefined;
        return send(res, 201, workItemView(store.createWorkItem({
          ...input,
          ...(sessionOrigin ? { sessionOrigin } : {}),
          ...(inheritedCollaboration ? { collaboration: inheritedCollaboration } : {}),
          ...(requestedAgents ? { requestedAgents } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(validatedSkills.length ? { skills: validatedSkills } : {}),
        }).id));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/v1/work-items/archive' && method === 'POST') {
      const parsed = WorkItemArchiveSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, `归档请求无效：${parsed.error.issues[0]?.message ?? ''}`);
      if (parsed.data.archived && delegationCoordinator) {
        for (const id of parsed.data.ids) delegationCoordinator.clearActiveChain(id);
      }
      return send(res, 200, store.archiveWorkItems(parsed.data.ids, parsed.data.archived, ADMIN_ACTOR));
    }
    const control = /^\/api\/v1\/work-items\/([^/]+)\/(retry|stop|resume)$/.exec(path);
    if (control) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
      const id = decodeURIComponent(control[1]);
      const target = store.getWorkItem(id);
      if (auth.kind === 'device') {
        if (!target || target.template !== 'session' || !isCockpitProjectIncludingHidden(target.projectId)) {
          return throwDeviceForbidden('移动端仅允许控制本机驾驶舱会话', '远端桌面仅允许控制本机驾驶舱会话');
        }
        if (control[2] !== 'stop') {
          const primaryStage = store.listStageTasks(target.id)[0];
          assertDevicePermissionCap(target, primaryStage, '恢复或重试会话');
        }
      }
      if (!deps.controls) throw new HttpError(503, '该核心未启用任务控制');
      const parsed = WorkItemControlSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues.map(issue => issue.message).join('；'));
      if (target?.parentWorkItemId && store.getWorkItem(target.parentWorkItemId)?.collaboration?.version === 3)
        throw new HttpError(409, '请从协作任务入口操作，避免重复执行');
      if (target?.collaboration?.version === 3 && control[2] !== 'stop') await guardActiveDelegations(id, '重启主会话');
      // 接着会话（PC-07 第五片）：会话记录要还在；其余校验与重试相同，由调度器负责
      if (control[2] === 'resume') {
        const stage = store.getStageTask(parsed.data.stageId);
        if (!stage || stage.workItemId !== id) throw new HttpError(404, `阶段不存在: ${parsed.data.stageId}`);
        if (parsed.data.attempt !== undefined && parsed.data.attempt !== stage.attempts) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
        const state = deps.liveInput ? await deps.liveInput.resumeState(stage) : { available: false, reason: TAKEOVER_UNAVAILABLE };
        if (!state.available) throw new HttpError(409, state.reason ?? '不能接着这次会话');
      }
      if (control[2] === 'retry' && store.getWorkItem(id)?.template === 'session' && deps.cockpit) {
        const stage = store.getStageTask(parsed.data.stageId);
        if (!stage || stage.workItemId !== id) throw new HttpError(404, `阶段不存在: ${parsed.data.stageId}`);
        if (parsed.data.attempt !== undefined && parsed.data.attempt !== stage.attempts) throw new HttpError(409, '执行尝试已变化，请刷新后操作');
        const state = await deps.cockpit.executor.restartState(stage);
        if (!state.available) throw new HttpError(409, state.reason ?? '当前会话不能重新开始');
        if (state.kind === 'switch' && parsed.data.agentId && state.targetAgentId && parsed.data.agentId !== state.targetAgentId) {
          throw new HttpError(400, '重试本会话交接只能沿用原交接目标 Agent');
        }
      }
      userFirst(id);
      const execute = () => deps.controls!.controlWorkItem(id, control[2] as 'retry' | 'stop' | 'resume', parsed.data, actor);
      if (control[2] === 'stop') await execute();
      else await intakeQueue.withExecutionSlot(id, execute);
      invalidateHostSummary();
      return send(res, 200, workItemView(id));
    }
    const history = /^\/api\/v1\/work-items\/([^/]+)\/events$/.exec(path);
    if (history && method === 'GET') {
      const id = decodeURIComponent(history[1]);
      const workItem = store.getWorkItem(id);
      if (!workItem) throw new HttpError(404, `工作项不存在: ${id}`);
      const events = store.listWorkItemEvents(id);
      // 创建事件不在结果中：较早事件已清理，或未包含在最近 2000 条中。
      const truncated = events[0]?.type !== 'work_item.created';
      return send(res, 200, { events, truncated });
    }
    const match = /^\/api\/v1\/work-items\/([^/]+)$/.exec(path);
    if (match) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法');
      return send(res, 200, workItemView(decodeURIComponent(match[1])));
    }
    throw new HttpError(404, '接口不存在');
  }

  const corsOrigins = new Set(deps.corsOrigins ?? []);
  const handler = ((req: IncomingMessage, res: ServerResponse) => {
    // CORS：只对白名单来源回显 Origin；令牌仍走 Authorization 头，不依赖 Cookie
    const origin = req.headers.origin;
    if (origin && corsOrigins.has(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type, last-event-id, x-attachment-name, x-idempotency-key');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(origin && corsOrigins.has(origin) ? 204 : 403).end();
      return;
    }
    priority.during(before => route(req, res, before)).catch(error => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof PairingError || error instanceof PushRelayError || error instanceof HostIdentityError || error instanceof IntakeQueueError || error instanceof OutboundWebhookError) {
        return send(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      if (error instanceof FollowUpQueueError) {
        return send(res, error.status, { error: error.message, code: error.code });
      }
      if (error instanceof HttpError || error instanceof WorkItemControlError || error instanceof SetupError) {
        return send(res, error.status, { error: error.message, ...(error instanceof HttpError && error.extra ? error.extra : {}) });
      }
      // 配置提交可能包含模型 Key；不要把请求相关异常对象写入日志。
      if ((req.url ?? '').startsWith('/api/v1/setup')) console.error('[task-center] 接入配置处理失败');
      else console.error('[task-center] 请求处理失败', error);
      send(res, 500, { error: '内部错误' });
    });
  }) as ((req: IncomingMessage, res: ServerResponse) => void) & { __disposeDelegation?: () => void; __disposeKeepAwake?: () => void; __disposeCliInstaller?: () => void; __disposeFollowUp?: () => void; __disposeSummary?: () => void };
  handler.__disposeSummary = () => {
    if (stewardMemory && typeof deps.cockpit?.executor.setStewardMemoryHook === 'function') {
      deps.cockpit.executor.setStewardMemoryHook(undefined);
    }
    if (stewardAttention) {
      pushRelay?.setStewardAttentionHooks(undefined);
      stewardAttention.dispose();
    }
    stewardLearning?.dispose();
    stewardResults?.dispose();
    stewardRework?.dispose();
    stewardAccept?.dispose();
    stewardDecisions?.dispose();
    stewardEvidence?.dispose();
    conversation?.dispose();
    dispatch?.dispose();
    priority.dispose();
    steward?.dispose();
    stopHostIdentitySummarySub();
    stopSessionSummarySub?.();
  };
  handler.__disposeDelegation = () => {
    collabDreamRunner.stop();
    if (delegationCoordinator && !deps.cockpit?.delegationCoordinator) {
      delegationCoordinator.stop();
    }
  };
  if (followUpCoordinator) {
    handler.__disposeFollowUp = () => followUpCoordinator.dispose();
  }
  if (ownedKeepAwake) {
    handler.__disposeKeepAwake = () => hostKeepAwake.stop();
  }
  if (cliInstaller && !deps.cockpit?.cliInstaller) {
    handler.__disposeCliInstaller = () => {
      if (engineCoordinator && !deps.cockpit?.engineCoordinator) engineCoordinator.stop();
      cliInstaller.stopAll();
    };
  } else if (engineCoordinator && !deps.cockpit?.engineCoordinator) {
    handler.__disposeCliInstaller = () => engineCoordinator.stop();
  }
  return handler;
}

/** 创建管理 API 服务器；配置了 TLS 时使用 HTTPS */
export function createTaskCenterServer(deps: TaskCenterApiDeps, tls?: TaskCenterConfig['listen']['tls']): Server {
  const handler = createTaskCenterHandler(deps) as ((req: IncomingMessage, res: ServerResponse) => void) & { __disposeDelegation?: () => void; __disposeKeepAwake?: () => void; __disposeCliInstaller?: () => void; __disposeFollowUp?: () => void; __disposeSummary?: () => void };
  const server = tls
    ? createHttpsServer({ cert: readFileSync(tls.certPath), key: readFileSync(tls.keyPath) }, handler)
    : createServer(handler);
  if (handler.__disposeDelegation || handler.__disposeKeepAwake || handler.__disposeCliInstaller || handler.__disposeFollowUp || handler.__disposeSummary) {
    server.once('close', () => {
      handler.__disposeDelegation?.();
      handler.__disposeKeepAwake?.();
      handler.__disposeCliInstaller?.();
      handler.__disposeFollowUp?.();
      handler.__disposeSummary?.();
    });
  }
  return server;
}
